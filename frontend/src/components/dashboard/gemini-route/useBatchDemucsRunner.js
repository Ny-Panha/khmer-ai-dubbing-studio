import { subscribeToStepProgress } from '../../../services/stepProgressStream';
import { fetchInteractiveApi } from '../../../services/api/client';
import { hasEpisodeVideo, checkEpisodeHasDemucsReady } from '../geminiRouteHelpers';
import {
  sortEpisodesNumerically,
  buildEpisodeForceRerunClearPatch,
} from '../../../features/gemini-route/utils/batchStageSelection';
import { firstTruthy } from './geminiRouteBatchHelpers';
import {
  hydrateModalEpisodeIfSummary,
  buildDemucsProgressPollFn,
  buildDemucsDeltaStats,
  resolveEpisodeVideoRef,
  postDemucsSeparateRequest,
  waitForDemucsRecovery,
} from './geminiRouteApiHelpers';

function clearEpisodeDemucsHandles({ targetSeriesId, episodeId, demucsWaitControllersRef, activeTimersRef }) {
  const progressKey = `${targetSeriesId}:${episodeId}`;
  const controller = demucsWaitControllersRef.current.get(progressKey);
  if (controller) controller.abort();
  demucsWaitControllersRef.current.delete(progressKey);

  for (const [stop, scope] of activeTimersRef.current) {
    if (scope.seriesId === targetSeriesId && scope.episodeId === episodeId) {
      stop();
      activeTimersRef.current.delete(stop);
    }
  }
}

export function useBatchDemucsRunner({
  episodes,
  currentSeriesId,
  separationPreset,
  cleanBgmMode = 'smart',
  queueView,
  batchFields,
  batchSetters,
  refs,
  openStudioDialog,
  onPatchEpisode = null,
  refreshSeriesIfOriginActive,
}) {
  const { selectedEpIds, setSelectedEpIds } = queueView;
  const { completedDemucsEpIds, activeDemucsEpisodeId, demucsLiveStats } = batchFields;
  const {
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
    setCompletedDemucsEpIds,
    setIsSeparatingBatchDemucs,
    setActiveDemucsEpisodeId,
    setActiveDemucsEpisodeIds,
    setDemucsLiveStats,
    setDemucsCurrentEpTitle,
    setDemucsProgressPercent,
  } = batchSetters;
  const { demucsCancelledBySeriesRef, activeTimersRef, demucsWaitControllersRef } = refs;

  const getDemucsCancellationRef = (targetSeriesId) => {
    let ref = demucsCancelledBySeriesRef.current.get(targetSeriesId);
    if (!ref) {
      ref = { current: false };
      demucsCancelledBySeriesRef.current.set(targetSeriesId, ref);
    }
    return ref;
  };

  const handleKillDemucs = async (targetEp = null) => {
    try {
      const targetSeriesId = (targetEp && targetEp.seriesId) || currentSeriesId;
      const activeEp = targetEp || episodes.find((ep) => ep.id === activeDemucsEpisodeId);
      if (!targetSeriesId || !activeEp) {
        throw new Error('Cannot identify the active folder and episode for Demucs cancellation');
      }
      const hydratedKillEp = await hydrateModalEpisodeIfSummary(targetSeriesId, activeEp, { needVideo: true });
      const videoRef = resolveEpisodeVideoRef(hydratedKillEp, activeEp.id);
      const response = await fetchInteractiveApi('/api/audio/separate-kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoPath: videoRef, jobId: videoRef, seriesId: targetSeriesId, episodeId: activeEp.id }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success === false) {
        throw new Error(result.error || `Demucs cancellation failed (HTTP ${response.status})`);
      }

      getDemucsCancellationRef(targetSeriesId).current = true;
      clearEpisodeDemucsHandles({
        targetSeriesId,
        episodeId: activeEp.id,
        demucsWaitControllersRef,
        activeTimersRef,
      });
      setIsSeparatingBatchDemucs(false);
      setActiveDemucsEpisodeId(null);
      setActiveDemucsEpisodeIds(new Set());
      setBatchError('🛑 បានបញ្ឈប់ (Kill) ដំណើរការបំបែកសំឡេង Demucs ដោយជោគជ័យ!');
      await refreshSeriesIfOriginActive(targetSeriesId);
    } catch (err) {
      console.error('[Kill Demucs] Error:', err);
      setBatchError(`⚠️ ${err.message || 'Error stopping Demucs job'}`);
    }
  };

  const recordDemucsEpisodeSuccess = (ep, sepResult) => {
    ep.bgmAudioUrl = sepResult.noVocalsUrl;
    ep.cleanBgmPath = sepResult.noVocalsPath;
    if (sepResult.cleanBgmMode) ep.cleanBgmMode = sepResult.cleanBgmMode;
    ep.isDemucsDone = true;
    ep.hasDemucs = true;
    setCompletedDemucsEpIds((prev) => new Set([...prev, ep.id]));
    setDemucsLiveStats((prev) => ({
      ...prev,
      [ep.id]: {
        percent: 100,
        isDone: true,
        cleanBgmMode: sepResult.cleanBgmMode || null,
        selectiveApplied: Boolean(sepResult.selectiveApplied),
        legacyStemWarning: sepResult.legacyStemWarning || null,
        message: 'Clean BGM រួចរាល់ ១០០%',
        logs: [
          ...((prev[ep.id] && prev[ep.id].logs) || []),
          ...(sepResult.legacyStemWarning ? [{ time: new Date().toLocaleTimeString(), progress: 99, message: `⚠️ ${sepResult.legacyStemWarning}` }] : []),
          { time: new Date().toLocaleTimeString(), progress: 100, message: '✅ បំបែកសំឡេងដើម (Clean BGM) សម្រេចជោគជ័យ ១០០%!' },
        ],
      },
    }));
  };

  const recordDemucsEpisodeFailure = (epId, message) => {
    setDemucsLiveStats((prev) => ({
      ...prev,
      [epId]: {
        ...prev[epId],
        isFailed: true,
        logs: [
          ...((prev[epId] && prev[epId].logs) || []),
          { time: new Date().toLocaleTimeString(), progress: (prev[epId] && prev[epId].percent) || 5, message },
        ],
      },
    }));
  };

  const handleDemucsFailureOutcome = (epId, errorMessage, isNetworkException) => {
    const fallbackText = isNetworkException ? 'Network error' : 'Server error';
    const msg = errorMessage || fallbackText;
    const prefix = isNetworkException ? '❌ បរាជ័យ' : '❌ បរាជ័យក្នុងការបំបែកសំឡេង';
    recordDemucsEpisodeFailure(epId, `${prefix}: ${msg}`);

    const pattern = isNetworkException
      ? /memory|alloc_cpu|refused|Failed to fetch|NetworkError/i
      : /DefaultCPUAllocator|ENOMEM|out of memory/i;
    const isFatal = pattern.test(String(errorMessage || ''));
    if (isFatal) {
      const fatalMsg = isNetworkException
        ? `❌ បរាជ័យក្នុងការតភ្ជាប់បំបែកសំឡេង Demucs (${errorMessage || ''}) — បានបញ្ឈប់ដំណើរការភាគបន្ទាប់ជាស្វ័យប្រវត្តិ!`
        : `❌ ការបំបែកសំឡេង Demucs ជួបបញ្ហា RAM / Memory (${errorMessage || ''}) — បានបញ្ឈប់ដំណើរការភាគបន្ទាប់ជាស្វ័យប្រវត្តិ!`;
      setBatchError(fatalMsg);
    }
    return { succeeded: false, abortLoop: isFatal };
  };

  const executeDemucsEpisodeRequest = async ({ ep, videoRef, targetSeriesId, force, demucsStartedAt, pollDemucsProgress, waitController, latestProgressBox, cancellationRef }) => {
    let { sepResult, postErrorMsg, cancelled } = await postDemucsSeparateRequest({
      videoRef,
      targetSeriesId,
      episodeId: ep.id,
      separationPreset,
      cleanBgmMode,
      force,
      cancellationRef,
    });
    if (cancelled) return { succeeded: false, abortLoop: true };

    if (!sepResult && !postErrorMsg && !cancellationRef.current) {
      const recovered = await waitForDemucsRecovery({
        videoRef,
        targetSeriesId,
        episodeId: ep.id,
        separationPreset,
        cleanBgmMode,
        demucsStartedAt,
        pollDemucsProgress,
        waitController,
        latestProgressBox,
        cancellationRef,
      });
      sepResult = recovered.sepResult;
      postErrorMsg = recovered.postErrorMsg;
    }

    if (cancellationRef.current) return { succeeded: false, abortLoop: true };
    if (sepResult && sepResult.success) {
      recordDemucsEpisodeSuccess(ep, sepResult);
      return { succeeded: true, abortLoop: false };
    }
    console.error(`[Batch Demucs] Failed for ${ep.id}:`, postErrorMsg);
    return handleDemucsFailureOutcome(ep.id, postErrorMsg, false);
  };

  const runSingleEpisodeDemucs = async ({ rawEp, index, total, targetSeriesId, force, cancellationRef }) => {
    const ep = await hydrateModalEpisodeIfSummary(targetSeriesId, rawEp, { needVideo: true });
    const videoRef = resolveEpisodeVideoRef(ep);
    const titleStr = firstTruthy(ep.displayTitle, ep.title) || `EP${ep.episodeNumber || index + 1}`;

    setActiveDemucsEpisodeId(ep.id);
    setDemucsCurrentEpTitle(`${titleStr} (${index + 1}/${total}) - កំពុងបំបែកសំឡេង AI...`);
    setDemucsLiveStats((prev) => ({
      ...prev,
      [ep.id]: {
        percent: 5,
        runStartedAt: Date.now(),
        separationPreset,
        cleanBgmMode,
        isDone: false,
        isFailed: false,
        logs: [{ time: new Date().toLocaleTimeString(), progress: 5, message: `🎧 [ភាគ ${index + 1}/${total}] ចាប់ផ្ដើមបំបែកសំឡេងដើម (Demucs AI Model: htdemucs) សម្រាប់ ${titleStr}...` }],
        message: 'AI Deep Learning Stem Separation...',
        model: 'htdemucs',
      },
    }));

    const demucsStartedAt = Date.now();
    const progressKey = `${targetSeriesId}:${ep.id}`;
    const waitController = new AbortController();
    demucsWaitControllersRef.current.set(progressKey, waitController);
    const latestProgressBox = { current: null };
    const pollDemucsProgress = buildDemucsProgressPollFn(videoRef, targetSeriesId, ep.id);
    const stopDemucsProgress = subscribeToStepProgress({
      step: 'demucs',
      seriesId: targetSeriesId,
      episodeId: ep.id,
      minUpdatedAt: demucsStartedAt,
      poll: pollDemucsProgress,
      onProgress: (dpData) => {
        latestProgressBox.current = dpData;
        if (!dpData || typeof dpData.progress !== 'number') return;
        const dPct = Math.min(100, Math.max(5, dpData.progress));
        setDemucsProgressPercent(dPct);
        setDemucsLiveStats((prev) => ({ ...prev, [ep.id]: buildDemucsDeltaStats(prev[ep.id], dpData, dPct) }));
      },
    });
    activeTimersRef.current.set(stopDemucsProgress, { seriesId: targetSeriesId, episodeId: ep.id });

    try {
      return await executeDemucsEpisodeRequest({
        ep, videoRef, targetSeriesId, force, demucsStartedAt, pollDemucsProgress, waitController, latestProgressBox, cancellationRef,
      });
    } catch (dErr) {
      console.error(`[Batch Demucs] Error for ${ep.id}:`, dErr);
      return handleDemucsFailureOutcome(ep.id, dErr && dErr.message, true);
    } finally {
      stopDemucsProgress();
      activeTimersRef.current.delete(stopDemucsProgress);
      waitController.abort();
      demucsWaitControllersRef.current.delete(progressKey);
      setActiveDemucsEpisodeIds((prev) => {
        const next = new Set(prev);
        next.delete(ep.id);
        return next;
      });
      setDemucsProgressPercent(Math.round(((index + 1) / total) * 100));
    }
  };

  const resolveDemucsTargetList = async (episodesOverride, force) => {
    const effectiveCleanBgmMode = separationPreset === 'fight_sfx' ? 'full' : (cleanBgmMode || null);
    const hasOverride = Array.isArray(episodesOverride) && episodesOverride.length > 0;
    let targetEpisodes = hasOverride ? episodesOverride : episodes.filter((ep) => selectedEpIds.has(ep.id));
    if (targetEpisodes.length === 0) {
      const unDemucs = episodes.filter(
        (ep) => !checkEpisodeHasDemucsReady(ep, completedDemucsEpIds, demucsLiveStats, separationPreset, effectiveCleanBgmMode)
      );
      targetEpisodes = unDemucs.length > 0 ? unDemucs : episodes;
      if (targetEpisodes.length > 0) setSelectedEpIds(new Set(targetEpisodes.map((e) => e.id)));
    }
    if (targetEpisodes.length === 0) {
      setBatchInfo('មិនទាន់មានភាគសម្រាប់បំបែកសំឡេង Demucs ទេ');
      return null;
    }

    const episodesToProcess = force
      ? targetEpisodes
      : targetEpisodes.filter(
          (ep) => !checkEpisodeHasDemucsReady(ep, completedDemucsEpIds, demucsLiveStats, separationPreset, effectiveCleanBgmMode)
        );
    if (episodesToProcess.length === 0) {
      setBatchError(null);
      setBatchInfo(null);
      setBatchSuccess('🎉 ភាគដែលបានជ្រើសរើសទាំងអស់ មានសំឡេង Clean BGM រួចរាល់អស់ហើយ!');
      await openStudioDialog({
        showCancel: false,
        variant: 'success',
        badge: 'CLEAN BGM READY',
        title: 'សំឡេង Clean BGM រួចរាល់អស់ហើយ',
        message: '🎉 ភាគដែលបានជ្រើសរើសទាំងអស់ មានសំឡេង Clean BGM រួចរាល់អស់ហើយ!',
        confirmLabel: 'យល់ព្រម',
      });
      return null;
    }

    const episodesWithVideo = sortEpisodesNumerically(episodesToProcess.filter((ep) => hasEpisodeVideo(ep)));
    if (episodesWithVideo.length === 0) {
      await openStudioDialog({
        showCancel: false,
        variant: 'warning',
        badge: 'MISSING VIDEO',
        title: 'មិនទាន់មានវីដេអូសម្រាប់បំបែកសំឡេងទេ',
        message: 'ភាគដែលបានជ្រើសរើសមិនទាន់មានវីដេអូសម្រាប់បំបែកសំឡេងទេ!',
        confirmLabel: 'យល់ព្រម',
      });
      return null;
    }
    return episodesWithVideo;
  };

  // Trigger Batch Demucs Vocal Separation sequentially one episode at a time
  const handleBatchDemucsSeparation = async (episodesOverride = null, { force = false } = {}) => {
    const episodesWithVideo = await resolveDemucsTargetList(episodesOverride, force);
    if (!episodesWithVideo) return;

    const targetSeriesId = currentSeriesId;
    const cancellationRef = getDemucsCancellationRef(targetSeriesId);
    try {
      setIsSeparatingBatchDemucs(true);
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo(null);
      setDemucsProgressPercent(5);
      cancellationRef.current = false;
      if (force) {
        const rerunIds = new Set(episodesWithVideo.map((e) => e.id));
        setCompletedDemucsEpIds((prev) => {
          const next = new Set(prev);
          for (const id of rerunIds) next.delete(id);
          return next;
        });
        setDemucsLiveStats((prev) => {
          const next = { ...prev };
          for (const id of rerunIds) delete next[id];
          return next;
        });
        if (typeof onPatchEpisode === 'function') {
          for (const targetEp of episodesWithVideo) {
            try {
              onPatchEpisode(
                targetSeriesId,
                targetEp.id,
                (prevEp) => buildEpisodeForceRerunClearPatch(prevEp || targetEp, 'clean_bgm', { separationPreset }),
                { syncWorkspace: true }
              );
            } catch (_) {}
          }
        }
      }
      setActiveDemucsEpisodeIds(new Set(episodesWithVideo.map((e) => e.id)));
      setActiveDemucsEpisodeId(episodesWithVideo[0] ? episodesWithVideo[0].id : null);
      setDemucsCurrentEpTitle(`កំពុងបំបែកសំឡេង Clean BGM តាមលំដាប់លំដោយ (${episodesWithVideo.length} ភាគ)...`);

      let separatedCount = 0;
      for (let i = 0; i < episodesWithVideo.length; i += 1) {
        if (cancellationRef.current) break;
        const { succeeded, abortLoop } = await runSingleEpisodeDemucs({
          rawEp: episodesWithVideo[i],
          index: i,
          total: episodesWithVideo.length,
          targetSeriesId,
          force,
          cancellationRef,
        });
        if (succeeded) separatedCount += 1;
        if (abortLoop) break;
      }

      if (cancellationRef.current) return;
      setDemucsProgressPercent(100);
      setActiveDemucsEpisodeId(null);
      setActiveDemucsEpisodeIds(new Set());
      if (separatedCount > 0) {
        setBatchSuccess(`🎉 បានបំបែកសំឡេងដើម (Demucs AI Clean BGM) សម្រេចជោគជ័យចំនួន ${separatedCount} ភាគ!`);
      } else {
        setBatchError('❌ មិនទាន់អាចបំបែកសំឡេង Demucs បាននៅឡើយទេ សូមពិនិត្យមើល Console ឬដំណើរការម្ដងទៀត');
      }
      await refreshSeriesIfOriginActive(targetSeriesId);
    } catch (err) {
      console.error('[Batch Demucs] Error:', err);
      setBatchError(err.message || 'ការបំបែកសំឡេង Demucs ជួបបញ្ហា');
    } finally {
      setIsSeparatingBatchDemucs(false);
      setActiveDemucsEpisodeId(null);
      setDemucsCurrentEpTitle('');
    }
  };

  return {
    handleKillDemucs,
    handleBatchDemucsSeparation,
  };
}
