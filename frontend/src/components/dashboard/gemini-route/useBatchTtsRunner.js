import { fetchInteractiveApi } from '../../../services/api/client';
import { subscribeToStepProgress } from '../../../services/stepProgressStream';
import { checkEpisodeHasScript, hasVerifiedVoicePlacement } from '../geminiRouteHelpers';
import {
  sortEpisodesNumerically,
  buildEpisodeForceRerunClearPatch,
} from '../../../features/gemini-route/utils/batchStageSelection';
import {
  firstTruthy,
  buildEpisodeSpeakerVoiceMap,
  isEpisodeZeroGeminiTts,
} from './geminiRouteBatchHelpers';
import {
  fetchFreshServerEpisodes,
  resolveEpisodeSegmentsForTts,
  buildTtsProgressPollFn,
} from './geminiRouteApiHelpers';

function countEmptyKhmerSegments(segs) {
  return segs.filter((s) => !String(firstTruthy(s.khmer, s.khmerText, s.khmerTranslatedText) || '').trim()).length;
}

function appendTtsMilestoneLogs(logs, { pData, epId, cur, tot, epPct, lastReportedRef }) {
  const nextLogs = [...logs];
  if (cur > lastReportedRef.current) {
    lastReportedRef.current = cur;
    const lastFilename = pData.lastFile ? pData.lastFile.replace(/\.mp3$/, '') : `ឃ្លា #${cur}`;
    nextLogs.push({
      time: new Date().toLocaleTimeString(),
      progress: epPct,
      message: `⚡ សំយោគឃ្លា #${cur}/${tot} រួចរាល់ (${epPct}%) [${lastFilename}]`,
    });
  }
  const isSyncing = (pData.stage === 'syncing' || epPct >= 95) && !pData.isDone;
  if (isSyncing && !nextLogs.some((l) => l.message && l.message.includes('FFmpeg Hierarchical'))) {
    nextLogs.push({
      time: new Date().toLocaleTimeString(),
      progress: 95,
      message: '🎧 FFmpeg Hierarchical Audio Sync: កំពុងតម្រឹម & ផ្គុំសំឡេងខ្មែរ Master Narration...',
    });
  }
  const isDone = Boolean(pData.isDone || pData.status === 'completed');
  if (isDone && !nextLogs.some((l) => l.message && l.message.includes('Master Narration រួចរាល់'))) {
    nextLogs.push({
      time: new Date().toLocaleTimeString(),
      progress: 100,
      message: `✅ Master Narration រួចរាល់ ១០០% (${epId}_narration_khmer.mp3)`,
    });
  }
  return { isDone, logs: nextLogs.slice(-40) };
}

function buildNextTtsStatsOnDelta(prevStats, epId, pData, totalExpectedSegs, lastReportedRef) {
  const cur = pData.current || 0;
  const tot = pData.total || totalExpectedSegs;
  const fallbackPct = tot > 0 ? Math.min(100, Math.round((cur / tot) * 100)) : 0;
  const epPct = Number.isFinite(pData.progress) ? Math.min(100, pData.progress) : fallbackPct;
  const baseLogs = (prevStats && prevStats.logs) || [];
  const { isDone, logs } = appendTtsMilestoneLogs(baseLogs, { pData, epId, cur, tot, epPct, lastReportedRef });
  return { current: cur, total: tot, percent: epPct, isDone, logs };
}

function clearScopedTimers(timersMap, targetSeriesId, targetEpisodeId) {
  for (const [timer, scope] of timersMap) {
    const epMatches = !targetEpisodeId || scope.episodeId === targetEpisodeId;
    if (scope.seriesId === targetSeriesId && epMatches) {
      timer();
      timersMap.delete(timer);
    }
  }
}

function appendTtsStatsLog(prevStats, { isDone, isFailed, percent, message, current, total }) {
  const base = prevStats || {};
  const nextPercent = percent !== undefined ? percent : (base.percent || 0);
  const nextLogs = [
    ...(base.logs || []),
    { time: new Date().toLocaleTimeString(), progress: nextPercent, message },
  ].slice(-40);
  return {
    ...base,
    ...(current !== undefined ? { current } : {}),
    ...(total !== undefined ? { total } : {}),
    percent: nextPercent,
    ...(isDone !== undefined ? { isDone } : {}),
    ...(isFailed !== undefined ? { isFailed } : {}),
    logs: nextLogs,
  };
}

function removeFromIdSet(setter, id) {
  setter((prev) => {
    const next = new Set(prev);
    next.delete(id);
    return next;
  });
}

function resolveBatchTtsTargetEpisodes(episodes, episodesOverride, selectedEpIds, setSelectedEpIds) {
  const hasOverride = Array.isArray(episodesOverride) && episodesOverride.length > 0;
  let targetEpisodes = hasOverride ? episodesOverride : episodes.filter((ep) => selectedEpIds.has(ep.id));
  if (targetEpisodes.length === 0) {
    const unAudio = episodes.filter((ep) => checkEpisodeHasScript(ep) && !hasVerifiedVoicePlacement(ep));
    targetEpisodes = unAudio.length > 0 ? unAudio : episodes.filter((ep) => checkEpisodeHasScript(ep));
    if (targetEpisodes.length > 0) setSelectedEpIds(new Set(targetEpisodes.map((e) => e.id)));
  }
  return sortEpisodesNumerically(targetEpisodes);
}

export function useBatchTtsRunner({
  episodes,
  activeSeries,
  currentSeriesId,
  selectedEpIds,
  setSelectedEpIds,
  batchFields,
  batchSetters,
  refs,
  onPatchEpisode = null,
  refreshSeriesIfOriginActive,
}) {
  const { activeTtsEpisodeId } = batchFields;
  const {
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
    setIsGeneratingBatchTTS,
    setActiveTtsEpisodeId,
    setActiveTtsEpisodeIds,
    setTtsCurrentEpTitle,
    setTtsProgressPercent,
    setTtsLiveStats,
    setCompletedTtsEpIds,
  } = batchSetters;
  const { activeTimersRef } = refs;

  const recordEpisodeTtsCompletion = (epId, data, totalExpectedSegs, emptySegsCount) => {
    setCompletedTtsEpIds((prev) => new Set([...prev, epId]));
    const skippedEmpty = typeof data.skippedEmptyCount === 'number' ? data.skippedEmptyCount : emptySegsCount;
    const validCount = typeof data.validCount === 'number' ? data.validCount : (totalExpectedSegs - skippedEmpty);
    const skippedMsg = skippedEmpty > 0 ? ` (រំលង ${skippedEmpty} ឃ្លា គ្មានអត្ថបទ)` : '';
    const message = `🎉 សំឡេងខ្មែរ AI (${validCount} ឃ្លា) និង Master Narration សម្រេចជោគជ័យ${skippedMsg}!`;
    setTtsLiveStats((prev) => ({
      ...prev,
      [epId]: appendTtsStatsLog(prev[epId], {
        current: totalExpectedSegs,
        total: totalExpectedSegs,
        percent: 100,
        isDone: true,
        message,
      }),
    }));
  };

  const executeGenerateAudioFetch = async ({ targetSeriesId, ep, serverEp, segs, force, emptySegsCount, stopTtsProgress }) => {
    const speakerMap = buildEpisodeSpeakerVoiceMap(ep, serverEp, activeSeries);
    const isZeroGeminiTts = isEpisodeZeroGeminiTts(ep, serverEp, segs);
    const extraFlags = isZeroGeminiTts ? { disableAiAutoShorten: true, isZeroGemini: true } : {};

    try {
      const res = await fetch('/api/generate-audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesId: targetSeriesId,
          episodeId: ep.id,
          segments: segs,
          fitScriptSlots: true,
          speed: 'normal',
          speakerMap,
          forceRegen: Boolean(force),
          ...extraFlags,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const msg = data.summaryMessage || data.error || 'Voice generation incomplete';
        throw new Error(msg);
      }
      recordEpisodeTtsCompletion(ep.id, data, segs.length, emptySegsCount);
      return true;
    } catch (epErr) {
      console.error(`[Batch TTS] Failed for episode ${ep.id}:`, epErr);
      const errMsg = `❌ បរាជ័យក្នុងការបង្កើតសំឡេង: ${epErr.message || 'Error'}`;
      setTtsLiveStats((prev) => ({
        ...prev,
        [ep.id]: appendTtsStatsLog(prev[ep.id], { isFailed: true, message: errMsg }),
      }));
      return false;
    } finally {
      stopTtsProgress();
      activeTimersRef.current.delete(stopTtsProgress);
      removeFromIdSet(setActiveTtsEpisodeIds, ep.id);
    }
  };

  const runSingleEpisodeBatchTts = async (ep, { targetSeriesId, freshServerEpisodes, force }) => {
    const serverEp = freshServerEpisodes.find((fe) => String(fe.id) === String(ep.id));
    const effectiveEp = serverEp || ep;

    if (!force && hasVerifiedVoicePlacement(effectiveEp)) {
      console.log(`[Batch TTS] Episode ${ep.id} already has completed narration on disk. Skipping.`);
      setCompletedTtsEpIds((prev) => new Set([...prev, ep.id]));
      removeFromIdSet(setActiveTtsEpisodeIds, ep.id);
      return false;
    }
    if (force) removeFromIdSet(setCompletedTtsEpIds, ep.id);

    const segs = await resolveEpisodeSegmentsForTts(targetSeriesId, ep, serverEp);
    if (segs.length === 0) {
      console.warn(`[Batch TTS] Episode ${ep.id} has no script segments to generate.`);
      removeFromIdSet(setActiveTtsEpisodeIds, ep.id);
      return false;
    }

    const emptySegsCount = countEmptyKhmerSegments(segs);
    const validSegsCount = segs.length - emptySegsCount;
    const totalExpectedSegs = segs.length;
    const skippedNote = emptySegsCount > 0 ? ` (រំលង ${emptySegsCount} ឃ្លា គ្មានអត្ថបទ)` : '';
    const initialLog = {
      time: new Date().toLocaleTimeString(),
      progress: 0,
      message: `🎙️ ចាប់ផ្ដើមដំណើរការបង្កើតសំឡេងខ្មែរ AI (${validSegsCount}/${totalExpectedSegs} ឃ្លា${skippedNote}) តាមរយៈ km-KH-PisethNeural...`,
    };
    setTtsLiveStats((prev) => ({
      ...prev,
      [ep.id]: { current: 0, total: totalExpectedSegs, percent: 0, runStartedAt: Date.now(), isDone: false, isFailed: false, logs: [initialLog] },
    }));

    const lastReportedRef = { current: 0 };
    const stopTtsProgress = subscribeToStepProgress({
      step: 'tts',
      seriesId: targetSeriesId,
      episodeId: ep.id,
      minUpdatedAt: Date.now(),
      poll: buildTtsProgressPollFn(targetSeriesId, ep.id, totalExpectedSegs),
      onProgress: (pData) => {
        if (!pData || pData.success === false) return;
        setTtsLiveStats((prev) => ({
          ...prev,
          [ep.id]: buildNextTtsStatsOnDelta(prev[ep.id], ep.id, pData, totalExpectedSegs, lastReportedRef),
        }));
      },
    });
    activeTimersRef.current.set(stopTtsProgress, { seriesId: targetSeriesId, episodeId: ep.id });

    return executeGenerateAudioFetch({ targetSeriesId, ep, serverEp, segs, force, emptySegsCount, stopTtsProgress });
  };

  // Trigger Batch Khmer TTS for Selected Episodes (Skip Already Completed)
  const handleBatchGenerateTTS = async (episodesOverride = null, { force = false } = {}) => {
    const targetEpisodes = resolveBatchTtsTargetEpisodes(episodes, episodesOverride, selectedEpIds, setSelectedEpIds);
    if (targetEpisodes.length === 0) {
      setBatchInfo('មិនទាន់មានភាគដែលមាន Script សម្រាប់បង្កើតសំឡេង AI ទេ — សូម Translate ជាមុនសិន');
      return;
    }

    const targetSeriesId = currentSeriesId;
    const freshServerEpisodes = await fetchFreshServerEpisodes(targetSeriesId);
    const pendingEpisodes = force
      ? targetEpisodes
      : targetEpisodes.filter((localEp) => {
          const serverEp = freshServerEpisodes.find((fe) => String(fe.id) === String(localEp.id));
          return !hasVerifiedVoicePlacement(serverEp || localEp);
        });

    if (pendingEpisodes.length === 0) {
      setBatchSuccess(`🎉 គ្រប់ភាគដែលបានជ្រើសរើស (${targetEpisodes.length} ភាគ) គឺបានបង្កើតសំឡេង AI រួចរាល់ 100% ហើយ មិនបាច់បង្កើតឡើងវិញទេ!`);
      return;
    }

    try {
      setIsGeneratingBatchTTS(true);
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo(null);
      setTtsProgressPercent(1);
      if (force) {
        const rerunIds = new Set(pendingEpisodes.map((e) => e.id));
        setCompletedTtsEpIds((prev) => {
          const next = new Set(prev);
          for (const id of rerunIds) next.delete(id);
          return next;
        });
        setTtsLiveStats((prev) => {
          const next = { ...prev };
          for (const id of rerunIds) delete next[id];
          return next;
        });
        if (typeof onPatchEpisode === 'function') {
          for (const targetEp of pendingEpisodes) {
            try {
              onPatchEpisode(
                targetSeriesId,
                targetEp.id,
                (prevEp) => buildEpisodeForceRerunClearPatch(prevEp || targetEp, 'voice'),
                { syncWorkspace: true }
              );
            } catch (_) {}
          }
        }
      }
      setActiveTtsEpisodeIds(new Set(pendingEpisodes.map((e) => e.id)));
      setActiveTtsEpisodeId(pendingEpisodes[0]?.id || null);
      setTtsCurrentEpTitle(`គ្រប់ភាគ (${pendingEpisodes.length} ភាគ) កំពុងដំណើរការព្រមគ្នា...`);

      const outcomes = await Promise.all(
        pendingEpisodes.map((ep) => runSingleEpisodeBatchTts(ep, { targetSeriesId, freshServerEpisodes, force }))
      );
      const newlyCompletedCount = outcomes.filter(Boolean).length;

      setTtsProgressPercent(100);
      setActiveTtsEpisodeId(null);
      setActiveTtsEpisodeIds(new Set());
      if (newlyCompletedCount < pendingEpisodes.length) {
        setBatchError(`Voice ready ${newlyCompletedCount}/${pendingEpisodes.length} • Review incomplete episodes`);
      } else setBatchSuccess(`🎉 បានបង្កើតសំឡេងខ្មែរ AI (TTS) សម្រេចជោគជ័យចំនួន ${newlyCompletedCount} ភាគបន្ថែម!`);
      await refreshSeriesIfOriginActive(targetSeriesId);
    } catch (err) {
      console.error('[Batch TTS] Error:', err);
      setBatchError(err.message || 'ការបង្កើតសំឡេង AI ជួបបញ្ហា');
    } finally {
      setIsGeneratingBatchTTS(false);
      setActiveTtsEpisodeId(null);
      setTtsCurrentEpTitle('');
    }
  };

  const applyKillTtsUiState = (targetEp) => {
    if (!targetEp) {
      setIsGeneratingBatchTTS(false);
      setActiveTtsEpisodeId(null);
      setActiveTtsEpisodeIds(new Set());
      setBatchError('🛑 បានបញ្ឈប់ (Kill) ដំណើរការបង្កើតសំឡេង TTS ដោយជោគជ័យ!');
      return;
    }
    removeFromIdSet(setActiveTtsEpisodeIds, targetEp.id);
    if (activeTtsEpisodeId === targetEp.id) setActiveTtsEpisodeId(null);
    setTtsLiveStats((prev) => ({
      ...prev,
      [targetEp.id]: appendTtsStatsLog(prev[targetEp.id], {
        isDone: false,
        message: '🛑 បានបញ្ឈប់ (Kill) ដំណើរការ TTS នៃភាគនេះ!',
      }),
    }));
  };

  const handleKillTTS = async (targetEp = null) => {
    try {
      const targetSeriesId = (targetEp && targetEp.seriesId) || currentSeriesId;
      const targetEpisodeId = (targetEp && targetEp.id) || null;
      const response = await fetchInteractiveApi('/api/tts/kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId: targetSeriesId, episodeId: targetEpisodeId || undefined, all: false }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || result.success === false) {
        throw new Error(result.error || `TTS cancellation failed (HTTP ${response.status})`);
      }

      clearScopedTimers(activeTimersRef.current, targetSeriesId, targetEpisodeId);
      applyKillTtsUiState(targetEp);
      await refreshSeriesIfOriginActive(targetSeriesId);
    } catch (err) {
      console.error('[Kill TTS] Error:', err);
      setBatchError(`⚠️ ${err.message || 'Error stopping TTS job'}`);
    }
  };

  return {
    handleBatchGenerateTTS,
    handleKillTTS,
  };
}
