import { useEffect, useLayoutEffect, useRef } from 'react';
import {
  checkEpisodeHasAudioReady,
  checkEpisodeHasDemucsReady,
  isTranslateQueueEnqueueBanner,
} from '../geminiRouteHelpers';
import { summarizeRepairJobOutcomes } from './geminiRouteBatchHelpers';
import {
  fetchFreshServerEpisodes,
  pollRepairJobSnapshots,
  matchActiveDemucsEpisode,
} from './geminiRouteApiHelpers';

const TERMINAL_REPAIR_STATUSES = new Set(['completed', 'partial', 'review_needed', 'failed', 'cancelled']);

function areIdSetsEqual(a, b) {
  if (a === b) return true;
  if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function computeCompletedSets(episodes, liveTts, liveDemucs) {
  const audioDone = new Set();
  const demucsDone = new Set();
  for (const ep of episodes) {
    if (checkEpisodeHasAudioReady(ep, null, liveTts)) audioDone.add(ep.id);
    if (checkEpisodeHasDemucsReady(ep, null, liveDemucs)) demucsDone.add(ep.id);
  }
  return { audioDone, demucsDone };
}

function collectCompletedSeriesJobs(activeJobs, currentSeriesId) {
  const entries = [];
  for (const job of activeJobs) {
    if (!job || (job.status !== 'completed' && job.status !== 'partial')) continue;
    if (currentSeriesId && job.seriesId && String(job.seriesId) !== String(currentSeriesId)) continue;
    const key = `${job.jobId || job.id || job.episodeId}:${job.status}:${job.completedAt || job.updatedAt || 'done'}`;
    entries.push({ key, episodeId: job.episodeId ? String(job.episodeId) : null });
  }
  return entries;
}

function applyDemucsReconnectState(pData, targetEp, setters) {
  setters.setIsSeparatingBatchDemucs(true);
  setters.setActiveDemucsEpisodeId(targetEp.id);
  setters.setActiveDemucsEpisodeIds(new Set([targetEp.id]));
  const dPct = Math.min(100, Math.max(5, pData.progress || 5));
  const fallbackLogs = [
    {
      time: new Date().toLocaleTimeString(),
      progress: dPct,
      message: pData.message || `⏳ Demucs Progress: ${dPct}%`,
    },
  ];
  const logs = Array.isArray(pData.logs) && pData.logs.length > 0 ? pData.logs : fallbackLogs;
  setters.setDemucsLiveStats((prev) => ({
    ...prev,
    [targetEp.id]: {
      percent: dPct,
      isDone: false,
      logs,
      message: pData.message || `Demucs AI Stem Separation... (${dPct}%)`,
      model: pData.model || 'htdemucs',
    },
  }));
}

function applyRepairFinalOutcome(outcome, setters) {
  if (outcome.totalRemaining > 0) {
    setters.setBatchError(null);
    setters.setBatchSuccess(null);
    const quotaNote = outcome.anyQuota ? ' (quota)' : '';
    setters.setBatchInfo(
      `កែបាន ${outcome.totalFixed} • នៅសល់ ${outcome.totalRemaining}${quotaNote} — ចុចម្ដងទៀតដើម្បីបន្ត`
    );
    return;
  }
  if (outcome.firstError && outcome.totalFixed === 0) {
    setters.setBatchSuccess(null);
    setters.setBatchInfo(null);
    setters.setBatchError(`❌ ${outcome.firstError}`);
    return;
  }
  setters.setBatchError(null);
  setters.setBatchInfo(null);
  setters.setBatchSuccess(
    outcome.allTextOnly
      ? `✅ ជួសជុលអត្ថបទខូចរួចរាល់ 100% (${outcome.totalFixed} ឃ្លា)!`
      : `✅ ជួសជុលឃ្លាខូច & Generate សំឡេងរួចរាល់ 100% (${outcome.totalFixed} ឃ្លា)!`
  );
}

function triggerCompletedJobRefresh({
  newlyCompletedEpIds,
  currentSeriesId,
  onRefreshSeries,
  onRefreshEpisode,
  refreshEpisodeIfOriginActive,
}) {
  const usePerEpisode =
    newlyCompletedEpIds.size > 0 &&
    newlyCompletedEpIds.size <= 3 &&
    typeof onRefreshEpisode === 'function' &&
    Boolean(currentSeriesId);
  if (usePerEpisode) {
    Promise.all(
      Array.from(newlyCompletedEpIds).map((epId) => refreshEpisodeIfOriginActive(currentSeriesId, epId))
    ).catch((err) => console.warn('[GeminiRoute] SSE episode refresh notice:', err?.message || err));
    return;
  }
  if (typeof onRefreshSeries === 'function') {
    try {
      onRefreshSeries();
    } catch (err) {
      console.warn('[GeminiRoute] SSE series refresh notice:', err?.message || err);
    }
  }
}

export function useBatchQueueSync({
  isOpen,
  onClose,
  episodes,
  currentSeriesId,
  activeJobs,
  isJobsLoading,
  hasActiveTranslateQueue,
  batchFields,
  batchSetters,
  refs,
  onRefreshSeries,
  onRefreshEpisode,
  refreshSeriesIfOriginActive,
  refreshEpisodeIfOriginActive,
}) {
  const {
    isStartingBatch,
    isGeneratingBatchTTS,
    ttsLiveStats,
    isSeparatingBatchDemucs,
    demucsLiveStats,
    trackedRepairJobIds,
  } = batchFields;

  const {
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
    setTtsLiveStats,
    setCompletedTtsEpIds,
    setCompletedDemucsEpIds,
    setIsSeparatingBatchDemucs,
    setActiveDemucsEpisodeId,
    setActiveDemucsEpisodeIds,
    setDemucsLiveStats,
    setIsRepairingBroken,
    setTrackedRepairJobIds,
    setRepairProgressSummary,
  } = batchSetters;

  const {
    isGeneratingBatchTtsRef,
    isSeparatingBatchDemucsRef,
    ttsLiveStatsRef,
    demucsLiveStatsRef,
    activeSeriesIdRef,
    activeTimersRef,
  } = refs;

  const episodesRef = useRef(episodes);
  const seenCompletedJobsRef = useRef(new Set());
  const hasInitializedSseRef = useRef(false);
  const prevSeriesForSseRef = useRef(currentSeriesId);
  const wasTranslateQueueActiveRef = useRef(false);

  useLayoutEffect(() => {
    episodesRef.current = episodes;
    isGeneratingBatchTtsRef.current = isGeneratingBatchTTS;
    isSeparatingBatchDemucsRef.current = isSeparatingBatchDemucs;
    ttsLiveStatsRef.current = ttsLiveStats;
    demucsLiveStatsRef.current = demucsLiveStats;
    activeSeriesIdRef.current = currentSeriesId;
  }, [
    episodes,
    isGeneratingBatchTTS,
    isSeparatingBatchDemucs,
    ttsLiveStats,
    demucsLiveStats,
    currentSeriesId,
    isGeneratingBatchTtsRef,
    isSeparatingBatchDemucsRef,
    ttsLiveStatsRef,
    demucsLiveStatsRef,
    activeSeriesIdRef,
  ]);

  // Reconcile completed episodes cleanly from current episodes & server truth without busting Set identity
  useEffect(() => {
    const { audioDone, demucsDone } = computeCompletedSets(episodes, ttsLiveStats, demucsLiveStats);
    setCompletedTtsEpIds((prev) => (areIdSetsEqual(prev, audioDone) ? prev : audioDone));
    setCompletedDemucsEpIds((prev) => (areIdSetsEqual(prev, demucsDone) ? prev : demucsDone));
  }, [episodes, ttsLiveStats, demucsLiveStats, setCompletedTtsEpIds, setCompletedDemucsEpIds]);

  // Direct server truth sync when modal opens (resets stale live stats + reconnects active Demucs)
  useEffect(() => {
    if (!isOpen) return undefined;
    let cancelled = false;
    if (!isGeneratingBatchTtsRef.current) setTtsLiveStats({});
    if (!isSeparatingBatchDemucsRef.current) setDemucsLiveStats({});

    fetch('/api/audio/separation-progress')
      .then((res) => res.json())
      .then((pData) => {
        if (cancelled) return;
        const targetEp = matchActiveDemucsEpisode(pData, episodesRef.current, currentSeriesId);
        if (targetEp) {
          applyDemucsReconnectState(pData, targetEp, {
            setIsSeparatingBatchDemucs,
            setActiveDemucsEpisodeId,
            setActiveDemucsEpisodeIds,
            setDemucsLiveStats,
          });
        }
      })
      .catch((err) => console.warn('[GeminiRoute] Separation reconnect notice:', err?.message || err));

    if (currentSeriesId) {
      fetchFreshServerEpisodes(currentSeriesId).then((serverEpisodes) => {
        if (cancelled || serverEpisodes.length === 0) return;
        const liveTts = isGeneratingBatchTtsRef.current ? ttsLiveStatsRef.current : {};
        const liveDemucs = isSeparatingBatchDemucsRef.current ? demucsLiveStatsRef.current : {};
        const { audioDone, demucsDone } = computeCompletedSets(serverEpisodes, liveTts, liveDemucs);
        setCompletedTtsEpIds(audioDone);
        setCompletedDemucsEpIds(demucsDone);
      });
    }

    if (typeof onRefreshSeries === 'function') {
      try {
        onRefreshSeries();
      } catch (err) {
        console.warn('[GeminiRoute] Open refresh notice:', err?.message || err);
      }
    }
    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    currentSeriesId,
    onRefreshSeries,
    isGeneratingBatchTtsRef,
    isSeparatingBatchDemucsRef,
    ttsLiveStatsRef,
    demucsLiveStatsRef,
    setTtsLiveStats,
    setDemucsLiveStats,
    setIsSeparatingBatchDemucs,
    setActiveDemucsEpisodeId,
    setActiveDemucsEpisodeIds,
    setCompletedTtsEpIds,
    setCompletedDemucsEpIds,
  ]);

  // Close on Escape key when no nested confirm or quota modal is on top
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e) => {
      const hasLayeredModal =
        document.querySelector('[data-testid="gemini-quota-modal"]') ||
        document.querySelector('[data-testid="studio-confirm-modal"]');
      if (e.key === 'Escape' && !hasLayeredModal) onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Clean up progress timers ONLY on true unmount
  useEffect(() => {
    const timersMap = activeTimersRef.current;
    return () => {
      timersMap.forEach((_, stop) => stop());
      timersMap.clear();
    };
  }, [activeTimersRef]);

  // Trigger series/episode refresh automatically whenever a queued/running translate job finishes via SSE
  useEffect(() => {
    if (prevSeriesForSseRef.current !== currentSeriesId) {
      prevSeriesForSseRef.current = currentSeriesId;
      seenCompletedJobsRef.current.clear();
      hasInitializedSseRef.current = false;
      wasTranslateQueueActiveRef.current = false;
    }

    const completedEntries = collectCompletedSeriesJobs(activeJobs, currentSeriesId);
    if (!hasInitializedSseRef.current) {
      if (isJobsLoading && activeJobs.length === 0) return;
      hasInitializedSseRef.current = true;
      completedEntries.forEach((e) => seenCompletedJobsRef.current.add(e.key));
      return;
    }

    const newlyCompletedEpIds = new Set();
    let hasNewlyCompleted = false;
    for (const entry of completedEntries) {
      if (seenCompletedJobsRef.current.has(entry.key)) continue;
      seenCompletedJobsRef.current.add(entry.key);
      hasNewlyCompleted = true;
      if (entry.episodeId) newlyCompletedEpIds.add(entry.episodeId);
    }

    if (hasNewlyCompleted) {
      triggerCompletedJobRefresh({
        newlyCompletedEpIds,
        currentSeriesId,
        onRefreshSeries,
        onRefreshEpisode,
        refreshEpisodeIfOriginActive,
      });
    }

    if (hasNewlyCompleted && !hasActiveTranslateQueue && !isStartingBatch) {
      setBatchSuccess((prev) => (isTranslateQueueEnqueueBanner(prev) ? null : prev));
    }
  }, [
    activeJobs,
    isJobsLoading,
    currentSeriesId,
    onRefreshSeries,
    onRefreshEpisode,
    refreshEpisodeIfOriginActive,
    hasActiveTranslateQueue,
    isStartingBatch,
    setBatchSuccess,
  ]);

  // Clear stale enqueue queue banner once active translate jobs drain from > 0 to 0
  useEffect(() => {
    if (hasActiveTranslateQueue) {
      wasTranslateQueueActiveRef.current = true;
      return;
    }
    if (wasTranslateQueueActiveRef.current && !isStartingBatch) {
      wasTranslateQueueActiveRef.current = false;
      setBatchSuccess((prev) => (isTranslateQueueEnqueueBanner(prev) ? null : prev));
    }
  }, [hasActiveTranslateQueue, isStartingBatch, setBatchSuccess]);

  // Track submitted repair-broken queued jobs to report exact completed vs partial outcome
  useEffect(() => {
    if (!Array.isArray(trackedRepairJobIds) || trackedRepairJobIds.length === 0) return undefined;
    let cancelled = false;

    const runCheck = async () => {
      const snapshots = await pollRepairJobSnapshots(trackedRepairJobIds, activeJobs);
      if (cancelled) return;
      const runningOne = snapshots.find((s) => s.status === 'running' || s.status === 'queued');
      if (runningOne) {
        setRepairProgressSummary(runningOne.stageMessage || 'កំពុងជួសជុលឃ្លាខូច...');
      }
      const allTerminal =
        snapshots.length >= trackedRepairJobIds.length &&
        snapshots.every((j) => j && TERMINAL_REPAIR_STATUSES.has(j.status));
      if (!allTerminal) return;

      const outcome = summarizeRepairJobOutcomes(snapshots);
      setTrackedRepairJobIds([]);
      setIsRepairingBroken(false);
      setRepairProgressSummary(null);
      await refreshSeriesIfOriginActive(currentSeriesId);
      if (!cancelled) {
        applyRepairFinalOutcome(outcome, { setBatchError, setBatchSuccess, setBatchInfo });
      }
    };

    runCheck();
    return () => {
      cancelled = true;
    };
  }, [
    trackedRepairJobIds,
    activeJobs,
    currentSeriesId,
    refreshSeriesIfOriginActive,
    setTrackedRepairJobIds,
    setIsRepairingBroken,
    setRepairProgressSummary,
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
  ]);

  return { quotaNowMs: null };
}
