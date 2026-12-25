import React, { createContext, useContext, useState, useRef, useCallback, useMemo } from 'react';
import { killSeparationApi } from '../../services/api';
import { batchReviewMessage } from './scriptReview.js';
import { fetchInteractiveApi, fetchResilientGet } from '../../services/api/client';
import {
  checkEpisodeHasScript,
  checkEpisodeHasAudioReady,
  hasVerifiedVoicePlacement,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  checkEpisodeHasAutoFitReady,
  checkEpisodeHasCompactReady,
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
} from '../../components/dashboard/geminiRouteHelpers';
import {
  STEP_STATUS,
  STEP_CONCURRENCY_CONFIG,
  VOICE_MAX_EPISODE_CONCURRENCY,
  VOICE_RATE_LIMIT_PAUSE_MS,
  readAllPersistedStepConcurrencies,
  writePersistedStepConcurrency,
  normalizeDubbingOptions,
  createStepResult,
  isTransientRunnerError,
  isEdgeRateLimitOr503Error,
  isSystemicBackendDownError,
  resolveSequentialStepContinuation,
  resolveEpisodeConcurrency,
  classifyVoiceReviewResult,
  formatRunnerReviewLog,
  resolveRunnerReviewSummaryLabel,
} from './dubbingExecutionAdapter';
import { createDynamicEpisodePool } from './dynamicEpisodePool';
import {
  runSingleTranslate as runSingleTranslateExec,
  runSingleTextRepair as runSingleTextRepairExec,
  runSingleVoice as runSingleVoiceExec,
  runSingleCleanBgm as runSingleCleanBgmExec,
  runSingleAutoFitSpeed as runSingleAutoFitSpeedExec,
  runSingleAutoCompact as runSingleAutoCompactExec,
} from './singleEpisodeRunners';
import {
  sortEpisodesNumerically,
  buildEpisodeForceRerunClearPatch,
} from '../gemini-route/utils/batchStageSelection';

const DubbingRunnerContext =
  (typeof globalThis !== 'undefined' && globalThis.__DRAGONDUB_RUNNER_CONTEXT__) ||
  (() => {
    const ctx = createContext(null);
    if (typeof globalThis !== 'undefined') {
      globalThis.__DRAGONDUB_RUNNER_CONTEXT__ = ctx;
    }
    return ctx;
  })();

// Every runner is owned by (seriesId, stepType). Episode-level progress is owned by
// (seriesId, type, episodeId). A running job registry binds the client loop + backend
// kill payload to the immutable series/episode snapshot captured when the job started,
// so switching the active folder can never retarget an in-flight job.
const STEP_TYPES = ['translate', 'compact', 'repair', 'voice', 'clean_bgm', 'autofit', 'all3'];
// Which live-statistics bucket each step owns (episode progress is stored per bucket+episodeId).
const STEP_LIVE_STATS_TYPE = {
  translate: 'translate',
  repair: 'repair',
  compact: 'compact',
  voice: 'tts',
  clean_bgm: 'demucs',
  autofit: 'autofit',
};
const FALLBACK_SERIES_ID = 'drama_project';

function createStepState(seriesId = null) {
  return {
    seriesId,
    status: 'idle',
    currentEpId: null,
    currentEpIndex: 0,
    totalEps: 0,
    queuedEpIds: [],
    activeEpIds: [],
    rateLimitPausedUntil: 0,
    progress: 0,
    message: '',
  };
}

function createSeriesRunnerStates(seriesId) {
  const states = {};
  STEP_TYPES.forEach((step) => {
    states[step] = createStepState(seriesId);
  });
  return states;
}

function createLiveStatsBucket() {
  return { translate: {}, repair: {}, compact: {}, demucs: {}, tts: {}, autofit: {} };
}

const EMPTY_RUNNER_STATES = createSeriesRunnerStates(null);
const EMPTY_LIVE_STATS = createLiveStatsBucket();

const episodeActiveKey = (seriesId, epId) => `${seriesId}::${epId}`;
const jobKeyFor = (seriesId, stepType) => `${seriesId}::${stepType}`;
const singleJobKeyFor = (seriesId, stepType, episodeId) => `${seriesId}::${stepType}::${episodeId}`;

function resolveEpisodeVideoRef(ep) {
  return ep?.videoPath || ep?.sourceVideoPath || ep?.videoFile ||
    (typeof ep?.video === 'string' ? ep.video : ep?.video?.videoPath) ||
    ep?.video?.videoUrl || ep?.videoUrl || '';
}

function createJobToken() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function DubbingRunnerProvider({
  children,
  activeSeries,
  refreshSeries,
  patchEpisodeInSeries = null,
  refreshEpisodeFromServer = null,
  onInvalidateRenderedPreview,
}) {
  const onInvalidateRenderedPreviewRef = useRef(onInvalidateRenderedPreview);
  onInvalidateRenderedPreviewRef.current = onInvalidateRenderedPreview;

  const activeSeriesId = activeSeries?.id || FALLBACK_SERIES_ID;
  const activeSeriesIdRef = useRef(activeSeriesId);
  activeSeriesIdRef.current = activeSeriesId;

  // { [seriesId]: { [stepType]: runnerState } }
  const [runnerStatesBySeries, setRunnerStatesBySeries] = useState({});
  const [stepConcurrencies, setStepConcurrenciesState] = useState(() => readAllPersistedStepConcurrencies());
  const stepConcurrenciesRef = useRef(stepConcurrencies);
  stepConcurrenciesRef.current = stepConcurrencies;
  const voiceConcurrency = stepConcurrencies.voice;
  const voiceConcurrencyRef = useRef(voiceConcurrency);
  voiceConcurrencyRef.current = voiceConcurrency;
  // { [seriesId]: { translate: { [epId]: stats }, compact: {}, demucs: {}, tts: {}, autofit: {} } }
  const [runnerLiveStatsBySeries, setRunnerLiveStatsBySeries] = useState({});
  // Composite `${seriesId}::${episodeId}` keys so identical episode ids in two folders never collide.
  const [activeEpisodeKeys, setActiveEpisodeKeys] = useState(() => new Set());
  const activeEpisodeCountsRef = useRef({});
  // Immutable origin bindings for sequential runner jobs: `${seriesId}::${stepType}` -> entry.
  const jobRegistryRef = useRef(new Map());
  // Same for one-off single-episode runs (used by Stop to abort/reset only that folder's run).
  const singleJobRegistryRef = useRef(new Map());
  // Owning job token per (seriesId, liveStatsType|stepType, episodeId): stale async responses
  // from a superseded job are dropped instead of overwriting the newer job's progress.
  const jobTokenRegistryRef = useRef(new Map());

  const claimJobToken = useCallback((seriesId, keyType, epId, token) => {
    if (!seriesId || !keyType || !epId || !token) return;
    jobTokenRegistryRef.current.set(`${seriesId}::${keyType}::${epId}`, token);
  }, []);

  const setStepConcurrency = useCallback((stepType, nextVal) => {
    const normalized = writePersistedStepConcurrency(stepType, nextVal);
    stepConcurrenciesRef.current = {
      ...stepConcurrenciesRef.current,
      [stepType]: normalized,
    };
    if (stepType === 'voice') {
      voiceConcurrencyRef.current = normalized;
    }
    setStepConcurrenciesState((prev) => (
      prev[stepType] === normalized ? prev : { ...prev, [stepType]: normalized }
    ));

    let hasRunningVoice = false;
    for (const entry of jobRegistryRef.current.values()) {
      if (entry?.stepType === stepType && typeof entry.onConcurrencyChange === 'function') {
        if (stepType === 'voice') hasRunningVoice = true;
        try {
          entry.onConcurrencyChange(normalized);
        } catch (_) {}
      }
    }
    if (stepType === 'translate' && typeof fetch === 'function') {
      fetchInteractiveApi('/api/jobs/concurrency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ maxConcurrency: normalized }),
      }).catch(() => {});
    }
    if (stepType === 'voice' && hasRunningVoice && typeof fetch === 'function') {
      fetchInteractiveApi('/api/tts/concurrency', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episodeConcurrency: normalized }),
      }).catch(() => {});
    }
    return normalized;
  }, []);

  const setVoiceConcurrency = useCallback((nextVal) => {
    return setStepConcurrency('voice', nextVal);
  }, [setStepConcurrency]);

  /* ------------------------------------------------------------------ */
  /* Scoped writers                                                      */
  /* ------------------------------------------------------------------ */

  const updateRunnerStateForSeries = useCallback((seriesId, step, updates) => {
    if (!seriesId || !step) return;
    setRunnerStatesBySeries((prev) => {
      const seriesStates = prev[seriesId] || createSeriesRunnerStates(seriesId);
      const current = seriesStates[step] || createStepState(seriesId);
      const patch = typeof updates === 'function' ? updates(current) : updates;
      if (!patch) return prev;
      return {
        ...prev,
        [seriesId]: {
          ...seriesStates,
          [step]: { ...current, ...patch, seriesId },
        },
      };
    });
  }, []);

  const updateLiveStatsForSeries = useCallback((seriesId, updater) => {
    if (!seriesId || typeof updater !== 'function') return;
    setRunnerLiveStatsBySeries((prev) => {
      const seriesStats = prev[seriesId] || createLiveStatsBucket();
      const nextSeriesStats = updater(seriesStats);
      if (!nextSeriesStats || nextSeriesStats === seriesStats) return prev;
      return { ...prev, [seriesId]: nextSeriesStats };
    });
  }, []);

  const markEpisodeActiveForSeries = useCallback((seriesId, epId) => {
    if (!seriesId || !epId) return;
    const key = episodeActiveKey(seriesId, epId);
    const current = activeEpisodeCountsRef.current[key] || 0;
    activeEpisodeCountsRef.current[key] = current + 1;
    setActiveEpisodeKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, []);

  const markEpisodeInactiveForSeries = useCallback((seriesId, epId) => {
    if (!seriesId || !epId) return;
    const key = episodeActiveKey(seriesId, epId);
    const current = activeEpisodeCountsRef.current[key] || 0;
    if (current === 0) return;
    const nextCount = current - 1;
    if (nextCount === 0) {
      delete activeEpisodeCountsRef.current[key];
      setActiveEpisodeKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    } else {
      activeEpisodeCountsRef.current[key] = nextCount;
    }
  }, []);

  /* ------------------------------------------------------------------ */
  /* Origin-bound helpers passed to executors                            */
  /* ------------------------------------------------------------------ */

  // Refresh must never re-apply another folder's server state into the active workspace:
  // while the origin series is not the active folder, background completion is a no-op.
  const refreshSeriesForOrigin = useCallback((originSeriesId) => {
    if (typeof refreshSeries !== 'function') return async () => null;
    return async () => {
      if (originSeriesId !== activeSeriesIdRef.current) return null;
      return refreshSeries();
    };
  }, [refreshSeries]);

  const patchEpisodeForOrigin = useCallback((originSeriesId) => {
    if (typeof patchEpisodeInSeries !== 'function') return () => null;
    return (episodeId, patchOrUpdater, options) => {
      if (!episodeId || originSeriesId !== activeSeriesIdRef.current) return null;
      return patchEpisodeInSeries(originSeriesId, episodeId, patchOrUpdater, options);
    };
  }, [patchEpisodeInSeries]);

  const refreshEpisodeForOrigin = useCallback((originSeriesId) => {
    if (typeof refreshEpisodeFromServer === 'function') {
      return async (episodeId, options) => {
        if (!episodeId || originSeriesId !== activeSeriesIdRef.current) return null;
        return refreshEpisodeFromServer(originSeriesId, episodeId, options);
      };
    }
    return refreshSeriesForOrigin(originSeriesId);
  }, [refreshEpisodeFromServer, refreshSeriesForOrigin]);

  const makeRunContext = useCallback((originSeriesId, originSeriesSnapshot, jobMeta = {}) => {
    const scopedSeries = originSeriesSnapshot || (activeSeries?.id === originSeriesId ? activeSeries : null);
    const jobToken = jobMeta?.token || null;
    const liveStatsType = STEP_LIVE_STATS_TYPE[jobMeta?.stepType] || null;
    const isTokenCurrent = (keyType, epId) => {
      if (!jobToken || !epId) return true;
      const currentToken = jobTokenRegistryRef.current.get(`${originSeriesId}::${keyType}::${epId}`);
      return !currentToken || currentToken === jobToken;
    };
    return {
      activeSeries: scopedSeries,
      seriesId: originSeriesId,
      refreshSeries: refreshSeriesForOrigin(originSeriesId),
      patchEpisode: patchEpisodeForOrigin(originSeriesId),
      refreshEpisode: refreshEpisodeForOrigin(originSeriesId),
      // Only invalidate an active rendered preview when the completing job still belongs to the active folder.
      onInvalidateRenderedPreviewRef: {
        current: (epId) => {
          if (originSeriesId !== activeSeriesIdRef.current) return;
          const fn = onInvalidateRenderedPreviewRef.current;
          if (typeof fn === 'function') {
            try { fn(epId); } catch (_) {}
          }
        },
      },
      updateRunnerState: (step, updates) => {
        updateRunnerStateForSeries(originSeriesId, step, (prevState) => {
          const patched = typeof updates === 'function' ? updates(prevState) : updates;
          if (!patched) return prevState;
          // A superseded job must not write progress for an episode now owned by a newer job.
          const scopedEpId = patched.currentEpId || prevState?.currentEpId;
          if (scopedEpId && !isTokenCurrent(step, scopedEpId)) return prevState;
          return patched;
        });
      },
      setRunnerLiveStats: (updater) => {
        if (!liveStatsType || !jobToken) {
          updateLiveStatsForSeries(originSeriesId, updater);
          return;
        }
        updateLiveStatsForSeries(originSeriesId, (seriesStats) => {
          const nextSeriesStats = updater(seriesStats);
          if (!nextSeriesStats || nextSeriesStats === seriesStats) return seriesStats;
          const prevTypeStats = seriesStats[liveStatsType] || {};
          const nextTypeStats = nextSeriesStats[liveStatsType] || {};
          const changedEpIds = new Set();
          for (const epId of Object.keys(nextTypeStats)) {
            if (nextTypeStats[epId] !== prevTypeStats[epId]) changedEpIds.add(epId);
          }
          for (const epId of Object.keys(prevTypeStats)) {
            if (!(epId in nextTypeStats)) changedEpIds.add(epId);
          }
          for (const epId of changedEpIds) {
            if (!isTokenCurrent(liveStatsType, epId)) return seriesStats;
          }
          return nextSeriesStats;
        });
      },
      markEpisodeActive: (epId) => markEpisodeActiveForSeries(originSeriesId, epId),
      markEpisodeInactive: (epId) => markEpisodeInactiveForSeries(originSeriesId, epId),
      isBatchRun: Boolean(jobMeta?.isBatchRun),
      onRateLimitDetected: typeof jobMeta?.onRateLimitDetected === 'function' ? jobMeta.onRateLimitDetected : null,
      updateTrackedJob: typeof jobMeta?.updateTrackedJob === 'function' ? jobMeta.updateTrackedJob : null,
    };
  }, [activeSeries, refreshSeriesForOrigin, patchEpisodeForOrigin, refreshEpisodeForOrigin, updateRunnerStateForSeries, updateLiveStatsForSeries, markEpisodeActiveForSeries, markEpisodeInactiveForSeries]);

  const registerSingleJob = useCallback((originSeriesId, stepType, ep, signal, jobToken = createJobToken()) => {
    const controller = signal ? null : new AbortController();
    const token = jobToken;
    const liveStatsType = STEP_LIVE_STATS_TYPE[stepType] || null;
    singleJobRegistryRef.current.set(singleJobKeyFor(originSeriesId, stepType, ep?.id || ''), {
      seriesId: originSeriesId,
      stepType,
      episodeId: ep?.id || null,
      videoRef: resolveEpisodeVideoRef(ep),
      jobId: '',
      controller,
      token,
      isSingle: true,
    });
    claimJobToken(originSeriesId, stepType, ep?.id, token);
    claimJobToken(originSeriesId, liveStatsType, ep?.id, token);
    return { signal: signal || controller.signal, token };
  }, [claimJobToken]);

  const unregisterSingleJob = useCallback((originSeriesId, stepType, token) => {
    const entry = Array.from(singleJobRegistryRef.current.entries()).find(([, job]) =>
      job.seriesId === originSeriesId && job.stepType === stepType && job.token === token
    );
    if (!entry) return;
    const [key] = entry;
    const current = singleJobRegistryRef.current.get(key);
    if (current?.token === token) singleJobRegistryRef.current.delete(key);
  }, []);

  const clearEpisodesForForceRerun = useCallback((originSeriesId, stepType, targetEpisodes, options = {}) => {
    const list = Array.isArray(targetEpisodes) ? targetEpisodes.filter((ep) => ep && ep.id) : [];
    if (!originSeriesId || list.length === 0) return;
    const targetIdSet = new Set(list.map((ep) => ep.id));
    const bucketsToClear = stepType === 'all3'
      ? ['translate', 'repair', 'compact', 'tts', 'autofit', 'demucs']
      : (stepType === 'translate'
        ? ['translate', 'repair']
        : (STEP_LIVE_STATS_TYPE[stepType] ? [STEP_LIVE_STATS_TYPE[stepType]] : []));

    if (bucketsToClear.length > 0) {
      updateLiveStatsForSeries(originSeriesId, (seriesStats) => {
        let changed = false;
        const nextSeriesStats = { ...seriesStats };
        for (const bucketKey of bucketsToClear) {
          const prevBucket = seriesStats[bucketKey];
          if (!prevBucket || typeof prevBucket !== 'object') continue;
          let bucketChanged = false;
          const nextBucket = { ...prevBucket };
          for (const epId of targetIdSet) {
            if (Object.prototype.hasOwnProperty.call(nextBucket, epId)) {
              delete nextBucket[epId];
              bucketChanged = true;
            }
          }
          if (bucketChanged) {
            nextSeriesStats[bucketKey] = nextBucket;
            changed = true;
          }
        }
        return changed ? nextSeriesStats : seriesStats;
      });
    }

    const patchOrigin = patchEpisodeForOrigin(originSeriesId);
    const forceReplaceScript = stepType === 'translate' || stepType === 'all3';
    for (const ep of list) {
      try {
        patchOrigin(
          ep.id,
          (prevEp) => buildEpisodeForceRerunClearPatch(prevEp || ep, stepType, options),
          { syncWorkspace: true, ...(forceReplaceScript ? { forceReplaceScript: true } : {}) }
        );
      } catch (_) {}
    }
  }, [updateLiveStatsForSeries, patchEpisodeForOrigin]);

  const executeSingleScoped = useCallback(async (executor, stepType, ep, options, signal, execCtx) => {
    const originSeriesId = execCtx?.seriesId || activeSeries?.id || ep?.seriesId || FALLBACK_SERIES_ID;
    const originSeriesSnapshot = execCtx?.activeSeries || (activeSeries?.id === originSeriesId ? activeSeries : null);
    if (options?.force && !execCtx?.isBatchRun && ep?.id) {
      clearEpisodesForForceRerun(originSeriesId, stepType, [ep], options);
    }
    const registration = registerSingleJob(originSeriesId, stepType, ep, signal, execCtx?.jobToken);
    const updateTrackedJob = ({ videoRef: nextVideoRef, jobId: nextJobId } = {}) => {
      const singleEntry = singleJobRegistryRef.current.get(singleJobKeyFor(originSeriesId, stepType, ep?.id || ''));
      if (singleEntry && singleEntry.token === registration.token) {
        if (nextVideoRef) singleEntry.videoRef = nextVideoRef;
        if (nextJobId) singleEntry.jobId = nextJobId;
      }
      const seqEntry = jobRegistryRef.current.get(jobKeyFor(originSeriesId, stepType));
      if (seqEntry && seqEntry.token === registration.token) {
        if (nextVideoRef) seqEntry.videoRef = nextVideoRef;
        if (nextJobId) {
          seqEntry.jobId = nextJobId;
          if (ep?.id && seqEntry.episodeJobIds instanceof Map) {
            seqEntry.episodeJobIds.set(ep.id, nextJobId);
          }
        }
      }
      try { execCtx?.updateTrackedJob?.({ videoRef: nextVideoRef, jobId: nextJobId }); } catch (_) {}
    };
    try {
      return await executor(ep, options, registration.signal, makeRunContext(originSeriesId, originSeriesSnapshot, {
        stepType,
        token: registration.token,
        isBatchRun: Boolean(execCtx?.isBatchRun),
        onRateLimitDetected: execCtx?.onRateLimitDetected || null,
        updateTrackedJob,
      }));
    } finally {
      unregisterSingleJob(originSeriesId, stepType, registration.token);
    }
  }, [activeSeries, makeRunContext, registerSingleJob, unregisterSingleJob]);

  /* ------------------------------------------------------------------ */
  /* Single-episode runners                                              */
  /* ------------------------------------------------------------------ */

  const runSingleTranslate = useCallback(
    (ep, options = {}, signal = null, execCtx = null) =>
      executeSingleScoped(runSingleTranslateExec, 'translate', ep, options, signal, execCtx),
    [executeSingleScoped]
  );

  const runSingleTextRepair = useCallback(
    (ep, options = {}, signal = null, execCtx = null) =>
      executeSingleScoped(runSingleTextRepairExec, 'repair', ep, options, signal, execCtx),
    [executeSingleScoped]
  );

  const runSingleAutoCompact = useCallback(
    (ep, options = {}, signal = null, execCtx = null) =>
      executeSingleScoped(runSingleAutoCompactExec, 'compact', ep, options, signal, execCtx),
    [executeSingleScoped]
  );

  const runSingleVoice = useCallback(
    (ep, options = {}, signal = null, execCtx = null) => {
      return executeSingleScoped(runSingleVoiceExec, 'voice', ep, options, signal, execCtx);
    }, [activeSeries, refreshSeries, onInvalidateRenderedPreview, executeSingleScoped]
  );

  const runSingleCleanBgm = useCallback(
    (ep, options = {}, signal = null, execCtx = null) =>
      executeSingleScoped(runSingleCleanBgmExec, 'clean_bgm', ep, options, signal, execCtx),
    [executeSingleScoped]
  );

  const runSingleAutoFitSpeed = useCallback(
    (ep, options = {}, signal = null, execCtx = null) =>
      executeSingleScoped(runSingleAutoFitSpeedExec, 'autofit', ep, options, signal, execCtx),
    [executeSingleScoped]
  );

  /**
   * 4. Run all 3 steps for 1 single episode
   * Resource-aware Smart Pipeline:
   * - Clean BGM (Demucs) depends only on video; starts in parallel or queues safely.
   * - Script (Fast OCR / Translation) runs.
   * - Voice (TTS) waits for Script completion (strict dependency contract).
   * - Awaits Clean BGM before marking episode complete.
   */
  const runSingleEpisodeAll3 = useCallback(async (ep, options = {}, signal = null, execCtx = null) => {
    const originSeriesId = execCtx?.seriesId || activeSeries?.id || ep?.seriesId || FALLBACK_SERIES_ID;
    const originSeriesSnapshot = execCtx?.activeSeries || (activeSeries?.id === originSeriesId ? activeSeries : null);
    const jobToken = execCtx?.jobToken || createJobToken();

    const stepsStatus = {
      translate: { status: 'pending' },
      voice: { status: 'pending' },
      clean_bgm: { status: 'pending' },
    };

    if (!ep) {
      return {
        ...createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' }),
        failedStep: null,
        steps: stepsStatus,
        error: { code: 'INVALID_EPISODE', message: 'No episode provided' },
      };
    }

    if (signal?.aborted) {
      return {
        ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
        aborted: true,
        failedStep: null,
        steps: {
          translate: { status: 'cancelled' },
          voice: { status: 'pending' },
          clean_bgm: { status: 'cancelled' },
        },
        error: { code: 'ABORTED', message: 'Operation cancelled by user' },
      };
    }

    const registration = registerSingleJob(originSeriesId, 'all3', ep, signal, jobToken);
    const effectiveSignal = registration.signal;
    const originExecCtx = { seriesId: originSeriesId, activeSeries: originSeriesSnapshot, jobToken: registration.token };
    const ctx = makeRunContext(originSeriesId, originSeriesSnapshot, { stepType: 'all3', token: registration.token });
    const updateRunnerState = ctx.updateRunnerState;

    const norm = normalizeDubbingOptions(ep, 'all3', options, { activeSeries: originSeriesSnapshot, seriesId: originSeriesId });
    const seriesId = norm.seriesId;
    const hasDemucs = checkEpisodeHasDemucsReady(ep, null, null, norm.separationPreset);
    let bgmPromise = null;

    try {
      ctx.markEpisodeActive(ep.id);
      updateRunnerState('all3', {
        status: 'running',
        currentEpId: ep.id,
        progress: 0,
        message: `[EP${ep.episodeNumber || ep.id}] ដំណើរការទាំង 3 ជំហាន...`,
      });

      const bgmController = new AbortController();
      const onParentAbortForBgm = () => {
        try { bgmController.abort(); } catch (_) {}
      };
      if (effectiveSignal) {
        if (effectiveSignal.aborted) bgmController.abort();
        else effectiveSignal.addEventListener('abort', onParentAbortForBgm, { once: true });
      }
      let trackedBgmMeta = { videoRef: resolveEpisodeVideoRef(ep), jobId: '' };
      try {
        // 1. Kick off Clean BGM in parallel if not already cached and not skipped
        if ((!hasDemucs || norm.force) && !options.skipCleanBgm) {
          stepsStatus.clean_bgm = { status: 'running' };
          const bgmExecCtx = {
            ...originExecCtx,
            updateTrackedJob: ({ videoRef: nextV, jobId: nextJ } = {}) => {
              if (nextV) trackedBgmMeta.videoRef = nextV;
              if (nextJ) trackedBgmMeta.jobId = nextJ;
            },
          };
          bgmPromise = runSingleCleanBgm(ep, options, bgmController.signal, bgmExecCtx).catch((bgmErr) => ({
            success: false,
            error: bgmErr?.message || 'Clean BGM separation failed',
          }));
        } else {
          stepsStatus.clean_bgm = { status: options.skipCleanBgm ? 'skipped' : 'completed' };
        }

        // 2. Step 1: Script Khmer (Chinese Subtitle OCR -> Khmer Translation)
        if (effectiveSignal?.aborted) {
          return {
            ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
            aborted: true,
            failedStep: null,
            steps: stepsStatus,
            error: { code: 'ABORTED', message: 'Operation cancelled by user' },
          };
        }

        stepsStatus.translate = { status: 'running' };
        let scriptRes = null;
        try {
          scriptRes = await runSingleTranslate(ep, options, effectiveSignal, originExecCtx);
        } catch (sErr) {
          if (effectiveSignal?.aborted) {
            return {
              ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
              aborted: true,
              failedStep: null,
              steps: stepsStatus,
              error: { code: 'ABORTED', message: 'Operation cancelled by user' },
            };
          }
          scriptRes = { success: false, error: sErr?.message || 'Script generation failed' };
        }

        if (effectiveSignal?.aborted) {
          return {
            ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
            aborted: true,
            failedStep: null,
            steps: stepsStatus,
            error: { code: 'ABORTED', message: 'Operation cancelled by user' },
          };
        }

        if (!scriptRes?.success) {
          if (scriptRes?.skipped && checkEpisodeHasScript(ep)) {
            stepsStatus.translate = { status: 'completed' };
          } else {
            stepsStatus.translate = { status: 'failed' };
            return {
              ...createStepResult({
                status: STEP_STATUS.FAILED,
                error: scriptRes?.error || scriptRes?.reason || 'Script generation failed',
              }),
              failedStep: 'translate',
              steps: stepsStatus,
              error: {
                code: 'SCRIPT_GENERATION_FAILED',
                message: scriptRes?.error || scriptRes?.reason || 'Script generation failed',
              },
            };
          }
        } else {
          stepsStatus.translate = { status: 'completed' };
        }
        await ctx.refreshEpisode(ep.id);

        // Hydrate fresh episode from server to ensure fresh script segments reach Voice TTS
        let freshEp = ep;
        try {
          const epRes = await fetchResilientGet(
            `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(ep.id)}`,
            { signal: effectiveSignal, cache: 'no-store' }
          );
          if (epRes.ok) {
            const epData = await epRes.json();
            if (epData?.episode) freshEp = epData.episode;
          }
        } catch (_) {}

        // 3. Step 2: Voice TTS (Strictly depends on Script!)
        if (effectiveSignal?.aborted) {
          return {
            ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
            aborted: true,
            failedStep: null,
            steps: stepsStatus,
            error: { code: 'ABORTED', message: 'Operation cancelled by user' },
          };
        }

        stepsStatus.voice = { status: 'running' };
        let voiceRes = null;
        try {
          voiceRes = await runSingleVoice(freshEp, options, effectiveSignal, originExecCtx);
        } catch (vErr) {
          if (effectiveSignal?.aborted) {
            return {
              ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
              aborted: true,
              failedStep: null,
              steps: stepsStatus,
              error: { code: 'ABORTED', message: 'Operation cancelled by user' },
            };
          }
          voiceRes = { success: false, error: vErr?.message || 'Voice generation failed' };
        }

        if (effectiveSignal?.aborted) {
          return {
            ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
            aborted: true,
            failedStep: null,
            steps: stepsStatus,
            error: { code: 'ABORTED', message: 'Operation cancelled by user' },
          };
        }

        if (!voiceRes?.success) {
          if (voiceRes?.skipped && checkEpisodeHasAudioReady(freshEp, null, null)) {
            stepsStatus.voice = { status: 'completed' };
          } else {
            stepsStatus.voice = { status: voiceRes?.reviewNeeded ? 'review_needed' : 'failed' };
            return {
              ...createStepResult({
                status: voiceRes?.reviewNeeded ? STEP_STATUS.REVIEW_NEEDED : STEP_STATUS.FAILED,
                error: voiceRes?.error || voiceRes?.reason || 'Voice generation failed',
              }),
              failedStep: 'voice',
              steps: stepsStatus,
              error: {
                code: 'VOICE_GENERATION_FAILED',
                message: voiceRes?.error || voiceRes?.reason || 'Voice generation failed',
              },
            };
          }
        } else {
          stepsStatus.voice = { status: 'completed' };
        }
        await ctx.refreshEpisode(ep.id);

        // 4. Step 3: Await Clean BGM if running in background
        if (effectiveSignal?.aborted) {
          return {
            ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
            aborted: true,
            failedStep: null,
            steps: stepsStatus,
            error: { code: 'ABORTED', message: 'Operation cancelled by user' },
          };
        }

        if (bgmPromise) {
          const bgmRes = await bgmPromise;
          if (effectiveSignal?.aborted) {
            return {
              ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
              aborted: true,
              failedStep: null,
              steps: stepsStatus,
              error: { code: 'ABORTED', message: 'Operation cancelled by user' },
            };
          }
          if (!bgmRes?.success && !options.skipCleanBgm) {
            if (bgmRes?.skipped && checkEpisodeHasDemucsReady(freshEp, null, null, norm.separationPreset)) {
              stepsStatus.clean_bgm = { status: 'completed' };
            } else {
              stepsStatus.clean_bgm = { status: 'failed' };
              return {
                ...createStepResult({
                  status: STEP_STATUS.FAILED,
                  error: bgmRes?.error || 'Clean BGM separation failed',
                }),
                failedStep: 'clean_bgm',
                steps: stepsStatus,
                error: {
                  code: 'BGM_GENERATION_FAILED',
                  message: bgmRes?.error || 'Clean BGM separation failed',
                },
              };
            }
          } else {
            stepsStatus.clean_bgm = { status: 'completed' };
          }
        } else if ((!hasDemucs || norm.force) && !options.skipCleanBgm) {
          stepsStatus.clean_bgm = { status: 'running' };
          let directBgmRes = null;
          try {
            directBgmRes = await runSingleCleanBgm(freshEp, options, effectiveSignal, originExecCtx);
          } catch (bErr) {
            if (effectiveSignal?.aborted) {
              return {
                ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
                aborted: true,
                failedStep: null,
                steps: stepsStatus,
                error: { code: 'ABORTED', message: 'Operation cancelled by user' },
              };
            }
            directBgmRes = { success: false, error: bErr?.message || 'Clean BGM separation failed' };
          }

          if (effectiveSignal?.aborted) {
            return {
              ...createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' }),
              aborted: true,
              failedStep: null,
              steps: stepsStatus,
              error: { code: 'ABORTED', message: 'Operation cancelled by user' },
            };
          }

          if (!directBgmRes?.success && !options.skipCleanBgm) {
            if (directBgmRes?.skipped && checkEpisodeHasDemucsReady(freshEp, null, null, norm.separationPreset)) {
              stepsStatus.clean_bgm = { status: 'completed' };
            } else {
              stepsStatus.clean_bgm = { status: 'failed' };
              return {
                ...createStepResult({
                  status: STEP_STATUS.FAILED,
                  error: directBgmRes?.error || 'Clean BGM separation failed',
                }),
                failedStep: 'clean_bgm',
                steps: stepsStatus,
                error: {
                  code: 'BGM_GENERATION_FAILED',
                  message: directBgmRes?.error || 'Clean BGM separation failed',
                },
              };
            }
          } else {
            stepsStatus.clean_bgm = { status: 'completed' };
          }
        } else {
          stepsStatus.clean_bgm = { status: options.skipCleanBgm ? 'skipped' : 'completed' };
        }

        await ctx.refreshEpisode(ep.id);

        return {
          ...createStepResult({ status: STEP_STATUS.COMPLETED }),
          failedStep: null,
          steps: stepsStatus,
        };
      } finally {
        if (effectiveSignal) {
          effectiveSignal.removeEventListener('abort', onParentAbortForBgm);
        }
        // Prevent orphaned Demucs run when Translate or Voice exits early with failure
        if (bgmPromise && stepsStatus.clean_bgm?.status === 'running') {
          try { bgmController.abort(); } catch (_) {}
          if (trackedBgmMeta.videoRef) {
            killSeparationApi({
              videoPath: trackedBgmMeta.videoRef,
              jobId: trackedBgmMeta.jobId || trackedBgmMeta.videoRef,
              seriesId,
              episodeId: ep.id,
            }).catch(() => {});
          }
        }
        ctx.markEpisodeInactive(ep.id);
        updateRunnerState('all3', (prev) => (prev.currentEpId === ep.id ? { ...prev, status: 'idle' } : prev));
      }
    } finally {
      unregisterSingleJob(originSeriesId, 'all3', registration.token);
    }
  }, [activeSeries, makeRunContext, registerSingleJob, unregisterSingleJob, runSingleCleanBgm, runSingleTranslate, runSingleVoice]);

  /**
   * 5. Batch queue runner. Voice and Auto-Fit use bounded worker pools; other stages stay sequential.
   * The originating series is captured once here: all state writes, backend kills and
   * refresh calls stay bound to it even after the user switches folders.
   */
  const runSequentialStep = useCallback(async (stepType, episodesList = [], options = {}, execCtx = null) => {
    const originSeriesSnapshot = execCtx?.activeSeries || activeSeries;
    const originSeriesId = execCtx?.seriesId || originSeriesSnapshot?.id || FALLBACK_SERIES_ID;
    const originExecCtx = { seriesId: originSeriesId, activeSeries: originSeriesSnapshot };
    const registryKeyEarly = jobKeyFor(originSeriesId, stepType);
    const existingRunningJob = jobRegistryRef.current.get(registryKeyEarly);
    if (existingRunningJob && !existingRunningJob.controller?.signal?.aborted) {
      return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'already_running' });
    }
    let activeRunToken = null;
    const updateRunnerState = (updates) => {
      if (activeRunToken && jobRegistryRef.current.get(registryKeyEarly)?.token !== activeRunToken) {
        return;
      }
      updateRunnerStateForSeries(originSeriesId, stepType, updates);
    };
    const refreshOriginEpisode = refreshEpisodeForOrigin(originSeriesId);

    const allEpisodes = Array.isArray(originSeriesSnapshot?.episodes) ? originSeriesSnapshot.episodes : [];

    // Smart Auto-Targeting: If episodesList is empty, auto-target episodes needing this step
    // unless caller explicitly requires explicit targets (e.g. Redo with 0 selected).
    let queue = Array.isArray(episodesList) && episodesList.length > 0 ? [...episodesList] : [];
    const candidates = queue.length > 0 ? queue : (options.requireExplicitTargets ? [] : allEpisodes);

    const isOcrOnlyRun = Boolean(
      stepType === 'translate' &&
      (options?.ocrOnly || options?.pipelineMode === 'ocr_only' || options?.generationMode === 'ocr_only')
    );
    const isFillMissingRun = Boolean(stepType === 'translate' && options?.fillMissing);

    if (stepType === 'repair') {
      // Text repair strictly targets episodes with genuinely broken Khmer text ONLY.
      // Never silently enqueue voice-only broken episodes or failed unscripted episodes.
      queue = candidates.filter((ep) => {
        if (isEpisodeOcrOnlyPending(ep)) return false;
        const scan = getEpisodeBrokenSummary(ep);
        return (scan?.textBrokenCount || 0) > 0;
      });
      if (queue.length === 0) {
        updateRunnerState({ status: 'idle', message: '✅ គ្រប់ភាគទាំងអស់មានអត្ថបទត្រឹមត្រូវ (គ្មានឃ្លាអក្សរខូចទេ)' });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'no_broken_segments' });
      }
    } else if (stepType === 'autofit') {
      if (options.force) {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep));
      } else {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep) && !checkEpisodeHasAutoFitReady(ep));
      }

      if (queue.length === 0) {
        const hasVoiced = candidates.some((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep));
        updateRunnerState({
          status: 'idle',
          message: !hasVoiced
            ? 'មិនទាន់មានភាគដែលមានសំឡេងសម្រាប់ Auto-Fit ទេ'
            : 'គ្រប់ភាគទាំងអស់បាន Auto-Fit Speed រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'already_autofitted' });
      }
    } else if (stepType === 'compact') {
      if (options.force) {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep));
      } else {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep) && !checkEpisodeHasCompactReady(ep));
      }

      if (queue.length === 0) {
        const hasScript = candidates.some((ep) => checkEpisodeHasScript(ep));
        updateRunnerState({
          status: 'idle',
          message: !hasScript
            ? 'មិនទាន់មានភាគដែលមាន Script សម្រាប់បម្លែងទេ'
            : 'គ្រប់ភាគទាំងអស់បានបម្លែង Script ខ្លីរួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'already_compacted' });
      }
    } else if (stepType === 'translate') {
      if (options.force) {
        if (options.todoOnly) {
          queue = candidates.filter((ep) => !checkEpisodeHasScript(ep) || (!isEpisodeOcrOnlyPending(ep) && (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0));
        } else {
          queue = candidates;
        }
      } else if (options.fillMissing) {
        // Non-destructive Fill Missing mode: run on ALL targeted episodes including those that already have a script
        queue = candidates;
      } else {
        const unscripted = candidates.filter((ep) => !checkEpisodeHasScript(ep));
        if (unscripted.length > 0) {
          queue = unscripted;
        } else if (isOcrOnlyRun) {
          // OCR Only mode never triggers Gemini text repair
          queue = [];
        } else {
          // If all episodes have scripts but some have broken sentences, seamlessly repair them
          const brokenTarget = candidates.filter((ep) => !isEpisodeOcrOnlyPending(ep) && (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0);
          if (brokenTarget.length > 0) {
            return runSequentialStep('repair', brokenTarget, options, originExecCtx);
          }
          queue = [];
        }
      }

      if (queue.length === 0) {
        updateRunnerState({
          status: 'idle',
          message: options.fillMissing
            ? 'សូមជ្រើសរើសភាគជាមុនសិន ដើម្បីបំពេញកន្លែងបាត់'
            : 'គ្រប់ភាគទាំងអស់មាន Script រួចរាល់ 100% ហើយ — បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ"',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: options.fillMissing ? 'no_targets' : 'already_has_script' });
      }
    } else if (stepType === 'voice') {
      if (options.force) {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep));
      } else {
        queue = candidates.filter((ep) => checkEpisodeHasScript(ep) && !hasVerifiedVoicePlacement(ep));
      }

      if (queue.length === 0) {
        const hasScript = candidates.some((ep) => checkEpisodeHasScript(ep));
        updateRunnerState({
          status: 'idle',
          message: !hasScript
            ? 'មិនទាន់មានភាគដែលមាន Script សម្រាប់បង្កើតសំឡេង AI ទេ'
            : 'គ្រប់ភាគទាំងអស់មានសំឡេង AI រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'already_voiced' });
      }
    } else if (stepType === 'clean_bgm') {
      const targetSepPreset = options.separationPreset || 'turbo';
      const targetCleanBgmMode = options.cleanBgmMode || null;
      if (options.force) {
        queue = candidates;
      } else {
        queue = candidates.filter((ep) => !checkEpisodeHasDemucsReady(ep, null, null, targetSepPreset, targetCleanBgmMode));
      }

      if (queue.length === 0) {
        updateRunnerState({
          status: 'idle',
          message: 'គ្រប់ភាគទាំងអស់មាន Clean BGM រួចរាល់ 100% ហើយ — បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ"',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'already_clean_bgm' });
      }
    } else if (stepType === 'all3') {
      const targetSepPreset = options.separationPreset || 'turbo';
      if (options.force) {
        queue = candidates;
      } else {
        queue = candidates.filter((ep) => {
          const hasScript = checkEpisodeHasScript(ep);
          const textBroken = getEpisodeBrokenSummary(ep)?.textBrokenCount || 0;
          const hasAudio = hasVerifiedVoicePlacement(ep);
          const hasDemucs = checkEpisodeHasDemucsReady(ep, null, null, targetSepPreset);
          return !(hasScript && textBroken === 0 && hasAudio && hasDemucs);
        });
      }

      if (queue.length === 0) {
        updateRunnerState({
          status: 'idle',
          message: 'គ្រប់ភាគទាំងអស់បានបញ្ចប់គ្រប់ដំណាក់កាលរួចរាល់ 100% ហើយ',
        });
        return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0, reason: 'all_already_done' });
      }
    }

    if (queue.length === 0) {
      updateRunnerState({ status: 'idle', message: 'គ្រប់ភាគទាំងអស់រួចរាល់ហើយ' });
      return createStepResult({ status: STEP_STATUS.COMPLETED, count: 0 });
    }

    // Always process episodes in strict numeric order (EP1, EP2, ..., EP32, ...)
    queue = sortEpisodesNumerically(queue);

    // Explicit Redo ("Again / ធ្វើឡើងវិញ") clears stale episode outputs/status & live stats FIRST
    // so stage counters drop from 100% immediately and cards visibly switch to Running/Queued.
    if (options.force) {
      clearEpisodesForForceRerun(originSeriesId, stepType, queue, options);
    }

    const targetSeriesId = originSeriesId;
    const usesWorkers = stepType === 'translate' || stepType === 'voice' || stepType === 'autofit';
    const initialRemainingIds = (usesWorkers ? queue : queue.slice(1)).map((e) => e.id);
    const completedEpIds = [];
    const failedEpIds = [];
    const reviewEpIds = [];
    const reviewKinds = new Set();
    const completedWithReviewEpIds = [];
    const activeEpIds = new Set();

    // One abort controller + immutable origin payload per (series, step) running job.
    const controller = new AbortController();
    const token = createJobToken();
    activeRunToken = token;
    const episodeControllers = new Map();
    const episodeJobIds = new Map();
    const stepExecCtx = { ...originExecCtx, jobToken: token, isBatchRun: true };
    const registryKey = jobKeyFor(targetSeriesId, stepType);
    const liveStatsType = STEP_LIVE_STATS_TYPE[stepType] || null;
    const buildRegistryEntry = (currentEp) => ({
      seriesId: targetSeriesId,
      stepType,
      episodeId: currentEp?.id || null,
      videoRef: resolveEpisodeVideoRef(currentEp),
      jobId: '',
      controller,
      episodeControllers,
      episodeJobIds,
      token,
      activeEpIds,
      queuedEpIds: initialRemainingIds,
      isSingle: false,
    });
    jobRegistryRef.current.set(registryKey, buildRegistryEntry(queue[0]));
    claimJobToken(targetSeriesId, stepType, queue[0]?.id, token);
    claimJobToken(targetSeriesId, liveStatsType, queue[0]?.id, token);
    const refreshOwnEntry = (currentEp, jobId) => {
      const entry = jobRegistryRef.current.get(registryKey);
      if (!entry || entry.token !== token) return;
      entry.episodeId = currentEp?.id || entry.episodeId;
      entry.videoRef = resolveEpisodeVideoRef(currentEp) || entry.videoRef;
      if (jobId) entry.jobId = jobId;
    };

    updateRunnerState({
      seriesId: targetSeriesId,
      status: 'running',
      ocrOnly: isOcrOnlyRun,
      currentEpIndex: usesWorkers ? 0 : 1,
      totalEps: queue.length,
      currentEpId: usesWorkers ? null : (queue[0]?.id || null),
      queuedEpIds: initialRemainingIds,
      activeEpIds: [],
      completedEpIds: [],
      failedEpIds: [],
      reviewEpIds: [],
      completedWithReviewEpIds: [],
      rateLimitPausedUntil: 0,
      force: Boolean(options.force),
      fillMissing: isFillMissingRun,
      progress: 0,
      message: isFillMissingRun
        ? `🧩 ចាប់ផ្តើមបំពេញកន្លែងបាត់ (រក្សា Script ចាស់ + លុបឃ្លាស្ទួន) លើ ${queue.length} ភាគ...`
        : (isOcrOnlyRun
          ? `📄 ចាប់ផ្តើមរត់ 1-by-1 ចាប់ Subtitle ចិន (.SRT) លើ ${queue.length} ភាគ...`
          : `ចាប់ផ្តើមរត់ 1-by-1 លើ ${queue.length} ភាគ...`),
    });

    try {
      let lastStepResult = null;
      let wasCancelled = false;
      const refreshWithTimeout = (epId, timeoutMs = 30000) => {
        if (controller.signal.aborted) return Promise.resolve(null);
        const refreshController = new AbortController();
        const onBatchAbort = () => {
          try { refreshController.abort(); } catch (_) {}
        };
        controller.signal.addEventListener('abort', onBatchAbort, { once: true });
        let timer = null;
        return Promise.race([
          Promise.resolve(refreshOriginEpisode(epId, { signal: refreshController.signal })).finally(() => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            controller.signal.removeEventListener('abort', onBatchAbort);
          }),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              timer = null;
              try { refreshController.abort(); } catch (_) {}
              controller.signal.removeEventListener('abort', onBatchAbort);
              console.warn(`[1-by-1 Runner] ⏱️ Episode refresh timed out after ${Math.round(timeoutMs / 1000)}s for ${epId}; continuing queue.`);
              resolve(null);
            }, timeoutMs);
          }),
        ]);
      };

      if (usesWorkers) {
        let consecutiveBackendDown = 0;
        const hasExplicitConcurrency =
          options?.episodeConcurrency !== undefined &&
          options?.episodeConcurrency !== null &&
          options?.episodeConcurrency !== '';
        const stepPersistedConcurrency = stepConcurrenciesRef.current?.[stepType];
        const effectivePoolOptions =
          !hasExplicitConcurrency && stepPersistedConcurrency !== undefined
            ? { ...options, episodeConcurrency: stepPersistedConcurrency }
            : options;
        const initialConcurrency = resolveEpisodeConcurrency(stepType, effectivePoolOptions);
        const stepMaxConcurrency = STEP_CONCURRENCY_CONFIG[stepType]?.max || VOICE_MAX_EPISODE_CONCURRENCY;
        if (stepType === 'translate' && typeof fetch === 'function') {
          fetchInteractiveApi('/api/jobs/concurrency', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ maxConcurrency: initialConcurrency }),
          }).catch(() => {});
        }
        const sleepWithAbort = (ms) => new Promise((resolve) => {
          if (controller.signal.aborted) { resolve(false); return; }
          const onAbort = () => { clearTimeout(timer); resolve(false); };
          const timer = setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve(true);
          }, ms);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });

        let pool = null;
        const triggerRateLimitPause = ({
          status = 429,
          pauseUntil = null,
          pauseMs = VOICE_RATE_LIMIT_PAUSE_MS,
          episodeId = null,
        } = {}) => {
          if (stepType !== 'voice' || controller.signal.aborted) return;
          const until = pool?.pauseDispatch(pauseMs, pauseUntil);
          if (until) {
            const secs = Math.max(1, Math.ceil((until - Date.now()) / 1000));
            console.warn(`[Episode Queue] ⏸️ Edge TTS ${status}${episodeId ? ` (${episodeId})` : ''} — pausing new episodes for ${secs}s while active cues retry with backoff.`);
          }
        };
        const poolExecCtx = {
          ...stepExecCtx,
          ...(stepType === 'voice' ? { onRateLimitDetected: triggerRateLimitPause } : {}),
        };

        pool = createDynamicEpisodePool({
          items: queue,
          initialConcurrency,
          minConcurrency: 1,
          maxConcurrency: stepMaxConcurrency,
          signal: controller.signal,
          onDispatchPauseChange: (pausedUntil) => {
            if (stepType === 'voice') {
              updateRunnerState({ rateLimitPausedUntil: pausedUntil || 0 });
            }
          },
          worker: async (currentEp, idx, poolCtrl) => {
            activeEpIds.add(currentEp.id);
            markEpisodeActiveForSeries(targetSeriesId, currentEp.id);
            claimJobToken(targetSeriesId, stepType, currentEp.id, token);
            claimJobToken(targetSeriesId, liveStatsType, currentEp.id, token);
            refreshOwnEntry(currentEp);
            const queuedIdsNow = queue.slice(poolCtrl.getNextQueueIndex()).map((ep) => ep.id);
            const entry = jobRegistryRef.current.get(registryKey);
            if (entry?.token === token) {
              entry.activeEpIds.add(currentEp.id);
              entry.queuedEpIds = queuedIdsNow;
            }
            console.log(
              `%c[Episode Queue] 🚀 [${targetSeriesId} EP${currentEp.episodeNumber || currentEp.id}] Starting ${stepType.toUpperCase()} (Running ${activeEpIds.size}/${queue.length}, limit=${poolCtrl.getLimit()})...`,
              'color: #f472b6; font-weight: bold;'
            );
            updateRunnerState({
              seriesId: targetSeriesId,
              status: 'running',
              currentEpIndex: idx + 1,
              totalEps: queue.length,
              currentEpId: currentEp.id,
              activeEpIds: [...activeEpIds],
              queuedEpIds: queuedIdsNow,
              completedEpIds: [...completedEpIds],
              failedEpIds: [...failedEpIds],
              reviewEpIds: [...reviewEpIds],
              message: stepType === 'autofit'
                ? `⚡ កំពុង Auto-Fit Speed EP${currentEp.episodeNumber || currentEp.id} (${idx + 1}/${queue.length})...`
                : (stepType === 'translate'
                  ? (isFillMissingRun
                    ? `🧩 កំពុងបំពេញកន្លែងបាត់ EP${currentEp.episodeNumber || currentEp.id} (Running ${activeEpIds.size}/${queue.length})...`
                    : (isOcrOnlyRun
                      ? `📄 កំពុងចាប់ Subtitle ចិន EP${currentEp.episodeNumber || currentEp.id} (Running ${activeEpIds.size}/${queue.length})...`
                      : `📝 កំពុង Translate EP${currentEp.episodeNumber || currentEp.id} (Running ${activeEpIds.size}/${queue.length})...`))
                  : `កំពុងរត់ EP${currentEp.episodeNumber || currentEp.id} (Running ${activeEpIds.size}/${queue.length})...`),
            });

            const epController = new AbortController();
            const onBatchAbortForEp = () => {
              try { epController.abort(); } catch (_) {}
            };
            if (controller.signal.aborted) epController.abort();
            else controller.signal.addEventListener('abort', onBatchAbortForEp, { once: true });
            episodeControllers.set(currentEp.id, epController);

            try {
              let stepResult = null;
              const maxTransientRetries = stepType === 'voice' ? 3 : 2;
              for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
                if (epController.signal.aborted) {
                  stepResult = createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
                  break;
                }
                try {
                  if (stepType === 'voice') {
                    stepResult = await runSingleVoice(currentEp, { ...options, episodeConcurrency: poolCtrl.getLimit() }, epController.signal, poolExecCtx);
                  } else if (stepType === 'translate') {
                    stepResult = await runSingleTranslate(currentEp, options, epController.signal, poolExecCtx);
                  } else {
                    stepResult = await runSingleAutoFitSpeed(currentEp, options, epController.signal, poolExecCtx);
                  }
                  if (stepResult?.jobId) refreshOwnEntry(currentEp, stepResult.jobId);
                  const errText = String(stepResult?.error?.message || stepResult?.error || '');
                  const isRateLimit = stepType === 'voice' && isEdgeRateLimitOr503Error(errText);
                  if (isRateLimit) {
                    triggerRateLimitPause({ status: /\b503\b/i.test(errText) ? 503 : 429, episodeId: currentEp.id });
                  }
                  if (
                    stepResult && !stepResult.success && !stepResult.skipped &&
                    (isTransientRunnerError(errText) || isRateLimit) &&
                    attempt < maxTransientRetries && !epController.signal.aborted
                  ) {
                    const backoffMs = isRateLimit ? Math.min(30000, 3000 * (2 ** attempt)) : 2500 * (attempt + 1);
                    console.warn(`[1-by-1 Runner] ⏳ [EP${currentEp.episodeNumber || currentEp.id}] Transient backend error (${errText}), retrying (${attempt + 1}/${maxTransientRetries}) in ${backoffMs}ms...`);
                    const okSleep = await sleepWithAbort(backoffMs);
                    if (!okSleep || epController.signal.aborted) break;
                    continue;
                  }
                  break;
                } catch (stepErr) {
                  if (epController.signal.aborted) {
                    stepResult = createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
                    break;
                  }
                  const errMsg = String(stepErr?.message || '');
                  const isRateLimit = stepType === 'voice' && isEdgeRateLimitOr503Error(stepErr);
                  if (isRateLimit) {
                    triggerRateLimitPause({ status: Number(stepErr?.status) === 503 ? 503 : 429, episodeId: currentEp.id });
                  }
                  if (
                    (isTransientRunnerError(errMsg) || isRateLimit) &&
                    attempt < maxTransientRetries && !epController.signal.aborted
                  ) {
                    const backoffMs = isRateLimit ? Math.min(30000, 3000 * (2 ** attempt)) : 2500 * (attempt + 1);
                    console.warn(`[1-by-1 Runner] ⏳ [EP${currentEp.episodeNumber || currentEp.id}] Transient network exception (${errMsg}), retrying (${attempt + 1}/${maxTransientRetries}) in ${backoffMs}ms...`);
                    const okSleep = await sleepWithAbort(backoffMs);
                    if (!okSleep || epController.signal.aborted) break;
                    continue;
                  }
                  if (
                    (stepType === 'autofit' ||
                      (stepType === 'voice' && (isRateLimit || (queue.length > 1 && isTransientRunnerError(errMsg)))) ||
                      (stepType === 'translate' && queue.length > 1 && isTransientRunnerError(errMsg))) &&
                    !controller.signal.aborted
                  ) {
                    stepResult = createStepResult({
                      status: STEP_STATUS.FAILED,
                      error: errMsg || `${stepType} step failed`,
                    });
                    break;
                  }
                  throw stepErr;
                }
              }

              lastStepResult = stepResult;
              const failedErrText = stepResult && !stepResult.success && !stepResult.skipped
                ? String(stepResult?.error?.message || stepResult?.error || '')
                : '';
              if (failedErrText) {
                consecutiveBackendDown = isSystemicBackendDownError(failedErrText)
                  ? consecutiveBackendDown + 1
                  : 0;
              } else {
                consecutiveBackendDown = 0;
              }
              const continuation = resolveSequentialStepContinuation(
                stepType,
                stepResult,
                controller.signal.aborted,
                {
                  consecutiveBackendDown,
                  continueTransientFailure:
                    (stepType === 'voice' && queue.length > 1 && (isEdgeRateLimitOr503Error(failedErrText) || isTransientRunnerError(failedErrText))) ||
                    (stepType === 'translate' && queue.length > 1 && Boolean(failedErrText) && isTransientRunnerError(failedErrText)),
                }
              );
              if (continuation === 'abort') {
                wasCancelled = true;
                poolCtrl.stop();
                if (!controller.signal.aborted) controller.abort();
              } else if (continuation === 'continue_review') {
                if (!reviewEpIds.includes(currentEp.id)) reviewEpIds.push(currentEp.id);
                if (stepType === 'voice') reviewKinds.add(classifyVoiceReviewResult(stepResult).kind);
                const epLabel = `EP${currentEp.episodeNumber || currentEp.id}`;
                console.warn(formatRunnerReviewLog(stepType, epLabel, stepResult));
              } else if (continuation === 'continue_failed') {
                if (!failedEpIds.includes(currentEp.id)) failedEpIds.push(currentEp.id);
              } else if (continuation === 'halt_failed') {
                if (!failedEpIds.includes(currentEp.id)) failedEpIds.push(currentEp.id);
                throw new Error(stepResult?.error?.message || stepResult?.error || `Episode ${stepType} step failed`);
              } else if (!completedEpIds.includes(currentEp.id)) {
                completedEpIds.push(currentEp.id);
                if (stepResult?.completedWithReview) completedWithReviewEpIds.push(currentEp.id);
              }
              if (continuation !== 'abort' && activeEpIds.delete(currentEp.id)) {
                markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
              }
              const remainingActiveIds = Array.from(activeEpIds);
              const nextQueuedIds = queue.slice(poolCtrl.getNextQueueIndex()).map((ep) => ep.id);
              const entryAfterResult = jobRegistryRef.current.get(registryKey);
              if (entryAfterResult?.token === token) {
                entryAfterResult.episodeId = remainingActiveIds[remainingActiveIds.length - 1] || null;
                entryAfterResult.queuedEpIds = nextQueuedIds;
              }
              updateRunnerState({
                status: controller.signal.aborted ? 'idle' : 'running',
                currentEpId: remainingActiveIds[remainingActiveIds.length - 1] || null,
                activeEpIds: remainingActiveIds,
                queuedEpIds: nextQueuedIds,
                completedEpIds: [...completedEpIds],
                failedEpIds: [...failedEpIds],
                reviewEpIds: [...reviewEpIds],
              });
              if (continuation !== 'abort' && !stepResult?.skipped && !stepResult?.patched) {
                await refreshWithTimeout(currentEp.id).catch((refErr) => {
                  console.warn('[1-by-1 Runner] Refresh after episode completion notice:', refErr?.message || refErr);
                });
              }
            } finally {
              controller.signal.removeEventListener('abort', onBatchAbortForEp);
              if (episodeControllers.get(currentEp.id) === epController) {
                episodeControllers.delete(currentEp.id);
              }
              episodeJobIds.delete(currentEp.id);
              if (activeEpIds.delete(currentEp.id)) {
                markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
              }
              const entryAfterEpisode = jobRegistryRef.current.get(registryKey);
              const remainingActiveIds = Array.from(activeEpIds);
              const nextQueuedIds = queue.slice(poolCtrl.getNextQueueIndex()).map((ep) => ep.id);
              if (entryAfterEpisode?.token === token) {
                entryAfterEpisode.episodeId = remainingActiveIds[remainingActiveIds.length - 1] || null;
                entryAfterEpisode.queuedEpIds = nextQueuedIds;
              }
              updateRunnerState({
                status: controller.signal.aborted ? 'idle' : 'running',
                currentEpId: remainingActiveIds[remainingActiveIds.length - 1] || null,
                activeEpIds: remainingActiveIds,
                queuedEpIds: nextQueuedIds,
                completedEpIds: [...completedEpIds],
                failedEpIds: [...failedEpIds],
                reviewEpIds: [...reviewEpIds],
              });
            }
          },
        });

        const registeredEntry = jobRegistryRef.current.get(registryKey);
        if (registeredEntry?.token === token) {
          registeredEntry.onConcurrencyChange = (nextVal) => pool.setConcurrency(nextVal);
          if (stepType === 'voice') {
            registeredEntry.pauseDispatch = (ms, until) => pool.pauseDispatch(ms, until);
          }
        }

        await pool.run();
      }

      let consecutiveBackendDown = 0;
      for (let idx = usesWorkers ? queue.length : 0; idx < queue.length; idx++) {
        if (controller.signal.aborted) {
          console.log(`[1-by-1 Runner] 🛑 បញ្ឈប់ដំណើរការ ${stepType} ដោយអ្នកប្រើប្រាស់ (series ${targetSeriesId})`);
          break;
        }
        const currentEp = queue[idx];
        const remainingEpIds = queue.slice(idx + 1).map((e) => e.id);

        markEpisodeActiveForSeries(targetSeriesId, currentEp.id);
        activeEpIds.add(currentEp.id);
        claimJobToken(targetSeriesId, stepType, currentEp.id, token);
        claimJobToken(targetSeriesId, liveStatsType, currentEp.id, token);
        refreshOwnEntry(currentEp);
        const activeEntry = jobRegistryRef.current.get(registryKey);
        if (activeEntry && activeEntry.token === token) {
          activeEntry.activeEpIds.add(currentEp.id);
          activeEntry.queuedEpIds = remainingEpIds;
        }
        updateRunnerState({
          seriesId: targetSeriesId,
          status: 'running',
          ocrOnly: isOcrOnlyRun,
          currentEpIndex: idx + 1,
          totalEps: queue.length,
          currentEpId: currentEp.id,
          activeEpIds: [...activeEpIds],
          queuedEpIds: remainingEpIds,
          completedEpIds: [...completedEpIds],
          failedEpIds: [...failedEpIds],
          message: isFillMissingRun
            ? `🧩 កំពុងបំពេញកន្លែងបាត់ EP${currentEp.episodeNumber || currentEp.id} (${idx + 1}/${queue.length})...`
            : (isOcrOnlyRun
              ? `📄 កំពុងចាប់ Subtitle ចិន EP${currentEp.episodeNumber || currentEp.id} (${idx + 1}/${queue.length})...`
              : `កំពុងរត់ EP${currentEp.episodeNumber || currentEp.id} (${idx + 1}/${queue.length})...`),
        });

        console.log(`%c[1-by-1 Runner] 🚀 [${targetSeriesId} EP${currentEp.episodeNumber || currentEp.id}] ចាប់ផ្ដើម ${stepType.toUpperCase()} (${idx + 1}/${queue.length})...`, 'color: #38bdf8; font-weight: bold;');

        // Await 100% completion of single episode step before proceeding to next!
        // Retries up to 2 times with backoff on transient backend restart / 502 / ECONNRESET errors.
        let stepResult = null;
        const maxTransientRetries = 2;
        for (let attempt = 0; attempt <= maxTransientRetries; attempt++) {
          try {
            if (stepType === 'translate') {
              stepResult = await runSingleTranslate(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'repair') {
              stepResult = await runSingleTextRepair(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'voice') {
              stepResult = await runSingleVoice(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'clean_bgm') {
              stepResult = await runSingleCleanBgm(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'compact') {
              stepResult = await runSingleAutoCompact(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'autofit') {
              stepResult = await runSingleAutoFitSpeed(currentEp, options, controller.signal, stepExecCtx);
            } else if (stepType === 'all3') {
              stepResult = await runSingleEpisodeAll3(currentEp, options, controller.signal, stepExecCtx);
            }
            if (stepResult?.jobId) refreshOwnEntry(currentEp, stepResult.jobId);
            const errText = String(stepResult?.error?.message || stepResult?.error || '');
            const isTransient = Boolean(
              stepResult && !stepResult.success && !stepResult.skipped &&
              isTransientRunnerError(errText)
            );
            if (isTransient && attempt < maxTransientRetries && !controller.signal.aborted) {
              console.warn(`[1-by-1 Runner] ⏳ [EP${currentEp.episodeNumber || currentEp.id}] Transient backend error (${errText}), retrying (${attempt + 1}/${maxTransientRetries})...`);
              await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
              continue;
            }
            break;
          } catch (stepErr) {
            const errMsg = String(stepErr?.message || '');
            if (isTransientRunnerError(errMsg) && attempt < maxTransientRetries && !controller.signal.aborted) {
              console.warn(`[1-by-1 Runner] ⏳ [EP${currentEp.episodeNumber || currentEp.id}] Transient network exception (${errMsg}), retrying (${attempt + 1}/${maxTransientRetries})...`);
              await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
              continue;
            }
            if ((stepType === 'autofit' || stepType === 'clean_bgm') && !controller.signal.aborted) {
              stepResult = createStepResult({
                status: STEP_STATUS.FAILED,
                error: errMsg || `${stepType} step failed`,
              });
              break;
            }
            if (stepType === 'translate' && queue.length > 1 && isTransientRunnerError(errMsg) && !controller.signal.aborted) {
              stepResult = createStepResult({
                status: STEP_STATUS.FAILED,
                error: errMsg,
              });
              break;
            }
            throw stepErr;
          }
        }
        lastStepResult = stepResult;

        if (stepResult && !stepResult.success && !stepResult.skipped) {
          const failedErrText = String(stepResult?.error?.message || stepResult?.error || '');
          consecutiveBackendDown = isSystemicBackendDownError(failedErrText)
            ? consecutiveBackendDown + 1
            : 0;
        } else {
          consecutiveBackendDown = 0;
        }

        const continuation = resolveSequentialStepContinuation(stepType, stepResult, controller.signal.aborted, {
          consecutiveBackendDown,
          continueTransientFailure: stepType === 'translate' && queue.length > 1 &&
            Boolean(stepResult && !stepResult.success && !stepResult.skipped &&
              isTransientRunnerError(String(stepResult?.error?.message || stepResult?.error || ''))),
        });
        if (continuation === 'abort') {
          break;
        }
        if (continuation === 'continue_review') {
          if (!reviewEpIds.includes(currentEp.id)) {
            reviewEpIds.push(currentEp.id);
          }
          if (stepType === 'voice') reviewKinds.add(classifyVoiceReviewResult(stepResult).kind);
          const epLabel = `EP${currentEp.episodeNumber || currentEp.id}`;
          console.warn(formatRunnerReviewLog(stepType, epLabel, stepResult));
          activeEpIds.delete(currentEp.id);
          markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
          updateRunnerState({
            activeEpIds: [...activeEpIds],
            queuedEpIds: queue.slice(idx + 1).map((e) => e.id),
            completedEpIds: [...completedEpIds],
            failedEpIds: [...failedEpIds],
            reviewEpIds: [...reviewEpIds],
          });
          await refreshWithTimeout(currentEp.id).catch((refErr) => {
            console.warn('[1-by-1 Runner] Refresh after review_needed notice:', refErr?.message || refErr);
          });
          continue;
        }
        if (continuation === 'continue_failed') {
          if (!failedEpIds.includes(currentEp.id)) {
            failedEpIds.push(currentEp.id);
          }
          const errDetail = stepResult?.error?.message || stepResult?.error || `Episode ${stepType} step failed`;
          console.warn(`[1-by-1 Runner] ⚠️ [EP${currentEp.episodeNumber || currentEp.id}] ${stepType.toUpperCase()} បរាជ័យ (${errDetail}) — រំលងបន្តទៅភាគបន្ទាប់...`);
          activeEpIds.delete(currentEp.id);
          markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
          updateRunnerState({
            activeEpIds: [...activeEpIds],
            queuedEpIds: queue.slice(idx + 1).map((e) => e.id),
            completedEpIds: [...completedEpIds],
            failedEpIds: [...failedEpIds],
            reviewEpIds: [...reviewEpIds],
          });
          if (!/Episode hydration timed out/i.test(String(errDetail || ''))) {
            await refreshWithTimeout(currentEp.id).catch((refErr) => {
              console.warn('[1-by-1 Runner] Refresh after episode failure notice:', refErr?.message || refErr);
            });
          }
          continue;
        }
        if (continuation === 'halt_failed') {
          failedEpIds.push(currentEp.id);
          activeEpIds.delete(currentEp.id);
          markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
          updateRunnerState({
            activeEpIds: [...activeEpIds],
            queuedEpIds: queue.slice(idx + 1).map((e) => e.id),
            completedEpIds: [...completedEpIds],
            failedEpIds: [...failedEpIds],
            reviewEpIds: [...reviewEpIds],
          });
          throw new Error(stepResult?.error?.message || stepResult?.error || `Episode ${stepType} step failed`);
        }

        if (!completedEpIds.includes(currentEp.id)) {
          completedEpIds.push(currentEp.id);
          if (stepResult?.completedWithReview) completedWithReviewEpIds.push(currentEp.id);
        }
        activeEpIds.delete(currentEp.id);
        markEpisodeInactiveForSeries(targetSeriesId, currentEp.id);
        updateRunnerState({
          activeEpIds: [...activeEpIds],
          queuedEpIds: queue.slice(idx + 1).map((e) => e.id),
          completedEpIds: [...completedEpIds],
          failedEpIds: [...failedEpIds],
        });

        if (!stepResult?.skipped && !stepResult?.patched) {
          await refreshWithTimeout(currentEp.id).catch((refErr) => {
            console.warn('[1-by-1 Runner] Refresh after episode completion notice:', refErr?.message || refErr);
          });
        }
      }

      if (controller.signal.aborted || wasCancelled || lastStepResult?.aborted || lastStepResult?.status === STEP_STATUS.CANCELLED || lastStepResult?.status === 'cancelled') {
        updateRunnerState({ status: 'idle', currentEpId: null, activeEpIds: [], queuedEpIds: [], rateLimitPausedUntil: 0, message: 'បានបញ្ឈប់ដោយអ្នកប្រើប្រាស់' });
        return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
      }

      const reviewLabel = resolveRunnerReviewSummaryLabel(stepType, reviewKinds);
      const failedEpisodeLabels = queue
        .filter((ep) => failedEpIds.includes(ep.id))
        .map((ep) => `EP${ep.episodeNumber || ep.id}`);
      const finalSummaryMsg = (reviewEpIds.length > 0 || failedEpIds.length > 0)
        ? `រួចរាល់ ${completedEpIds.length}/${queue.length} ភាគ${reviewEpIds.length > 0 ? ` (${reviewEpIds.length} ភាគត្រូវការ ${reviewLabel})` : ''}${failedEpIds.length > 0 ? ` • បរាជ័យ ${failedEpIds.length} ភាគ: ${failedEpisodeLabels.join(', ')}` : ''}`
        : 'រួចរាល់ 100%!';

      console.log(`%c[1-by-1 Runner] 🎉 បញ្ចប់គ្រប់ ${queue.length} ភាគសម្រាប់ ${stepType.toUpperCase()} (${reviewEpIds.length} review needed, ${failedEpIds.length} failed, series ${targetSeriesId})!`, 'color: #34d399; font-weight: bold;');

      updateRunnerState({
        status: 'idle',
        currentEpId: null,
        currentEpIndex: 0,
        totalEps: 0,
        activeEpIds: [],
        queuedEpIds: [],
        rateLimitPausedUntil: 0,
        completedEpIds: [...completedEpIds],
        failedEpIds: [...failedEpIds],
        reviewEpIds: [...reviewEpIds],
        progress: 100,
        completedWithReviewEpIds,
        message: batchReviewMessage(finalSummaryMsg, completedWithReviewEpIds, queue),
      });

      return createStepResult({
        status: STEP_STATUS.COMPLETED,
        count: queue.length,
        ...(completedWithReviewEpIds.length ? { completedWithReviewEpIds } : {}),
        ...(reviewEpIds.length > 0 ? { reviewCount: reviewEpIds.length } : {}),
        ...(failedEpIds.length > 0 ? { failedCount: failedEpIds.length } : {}),
      });
    } catch (err) {
      if (controller.signal.aborted) {
        updateRunnerState({ status: 'idle', currentEpId: null, activeEpIds: [], queuedEpIds: [], rateLimitPausedUntil: 0, message: 'បានបញ្ឈប់ដោយអ្នកប្រើប្រាស់' });
        return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
      }
      const errMessage = err?.message || 'ជួបបញ្ហាពេលដំណើរការ';
      console.warn(`[1-by-1 Runner] ⚠️ ${stepType.toUpperCase()} stopped with error (series ${targetSeriesId}):`, errMessage);
      updateRunnerState({ status: 'failed', activeEpIds: [], rateLimitPausedUntil: 0, message: errMessage });
      return createStepResult({ status: STEP_STATUS.FAILED, error: errMessage });
    } finally {
      const ownedEntry = jobRegistryRef.current.get(registryKey);
      if (ownedEntry?.token === token) {
        jobRegistryRef.current.delete(registryKey);
      }
      for (const remainingEpId of Array.from(activeEpIds)) {
        activeEpIds.delete(remainingEpId);
        markEpisodeInactiveForSeries(targetSeriesId, remainingEpId);
      }
    }
  }, [activeSeries, updateRunnerStateForSeries, markEpisodeActiveForSeries, markEpisodeInactiveForSeries, claimJobToken, clearEpisodesForForceRerun, runSingleTranslate, runSingleTextRepair, runSingleVoice, runSingleCleanBgm, runSingleAutoFitSpeed, runSingleAutoCompact, runSingleEpisodeAll3, refreshEpisodeForOrigin]);

  /**
   * Stop an active runner cleanly (Guarantees both UI loop & Backend processes are terminated).
   * The backend target is resolved ONLY from the immutable job registry captured when the job
   * started — never from the currently selected folder.
   */
  const stopStep = useCallback(async (stepType, opts = {}) => {
    const requestedSeriesId = opts && typeof opts === 'object' ? opts.seriesId : null;
    const requestedEpisodeId = opts && typeof opts === 'object' ? opts.episodeId : null;
    const requestedJobId = opts && typeof opts === 'object' ? opts.jobId : null;
    const lookupSeriesId = requestedSeriesId || activeSeriesIdRef.current || FALLBACK_SERIES_ID;
    const registryKey = jobKeyFor(lookupSeriesId, stepType);
    const sequentialEntry = jobRegistryRef.current.get(registryKey) || null;
    const sequentialMatches = sequentialEntry &&
      (!requestedEpisodeId ||
        sequentialEntry.episodeId === requestedEpisodeId ||
        sequentialEntry.activeEpIds?.has(requestedEpisodeId)) &&
      (!requestedJobId || sequentialEntry.jobId === requestedJobId);
    const singleMatches = Array.from(singleJobRegistryRef.current.values()).filter((job) =>
      job.seriesId === lookupSeriesId &&
      job.stepType === stepType &&
      (!requestedEpisodeId || job.episodeId === requestedEpisodeId) &&
      (!requestedJobId || job.jobId === requestedJobId)
    );
    const trackedJob = (sequentialMatches && sequentialEntry) || singleMatches[singleMatches.length - 1] ||
      (!requestedEpisodeId && !requestedJobId ? sequentialEntry : null);

    // Per-episode Stop inside a concurrent Voice/Auto-Fit/Translate batch pool:
    // abort & kill ONLY the requested episode so sibling episodes and queued items continue unaffected.
    const isSingleEpInsideConcurrentPool = Boolean(
      requestedEpisodeId &&
      trackedJob &&
      trackedJob === sequentialEntry &&
      (stepType === 'voice' || stepType === 'autofit' || stepType === 'translate') &&
      trackedJob.episodeControllers instanceof Map &&
      trackedJob.episodeControllers.has(requestedEpisodeId) &&
      (trackedJob.activeEpIds?.size > 1 || (trackedJob.queuedEpIds?.length || 0) > 0)
    );
    if (isSingleEpInsideConcurrentPool) {
      const epCtrl = trackedJob.episodeControllers.get(requestedEpisodeId);
      try { epCtrl?.abort(); } catch (_) {}
      const targetSeriesId = trackedJob.seriesId || lookupSeriesId;
      const killUrl = stepType === 'autofit'
        ? '/api/audio/autofit-kill'
        : (stepType === 'translate' ? '/api/jobs/kill' : '/api/tts/kill');
      const trackedEpJobId = trackedJob.episodeJobIds?.get(requestedEpisodeId) || undefined;
      const killBody = stepType === 'autofit'
        ? { seriesId: targetSeriesId, episodeId: requestedEpisodeId }
        : (stepType === 'translate'
          ? { jobId: trackedEpJobId, seriesId: targetSeriesId, episodeId: requestedEpisodeId, all: false }
          : { seriesId: targetSeriesId, episodeId: requestedEpisodeId, all: false });
      let stopFailed = false;
      try {
        const res = await fetchInteractiveApi(killUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(killBody),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok && res.status !== 404) stopFailed = true;
        else if (result.success === false && res.status !== 404) stopFailed = true;
      } catch (_) {
        stopFailed = true;
      }
      return {
        success: !stopFailed,
        stopped: true,
        seriesId: targetSeriesId,
        episodeId: requestedEpisodeId,
      };
    }

    // 1. Abort the exact in-flight client loop owned by this folder's job.
    if (trackedJob?.controller) {
      try { trackedJob.controller.abort(); } catch (_) {}
    }

    const targetSeriesId = trackedJob?.seriesId || lookupSeriesId;
    const currentEpId = trackedJob?.episodeId || null;
    const videoRef = trackedJob?.videoRef || '';
    const jobId = trackedJob?.jobId || '';

    let stopFailed = false;
    let stopErrorMessage = '';

    // 2. Transmit scoped kill command to the exact originating backend job only.
    if (trackedJob) {
      try {
        if (stepType === 'clean_bgm' || stepType === 'all3') {
          if (!videoRef) {
            stopFailed = true;
            stopErrorMessage = 'មិនអាចកំណត់ Video Path ដើមរបស់ Job បានទេ (origin target missing)';
          } else {
            const killSepRes = await killSeparationApi({
              videoPath: videoRef,
              jobId: jobId || videoRef,
              seriesId: targetSeriesId,
              episodeId: currentEpId,
            })
              .catch((err) => ({ success: false, error: err.message }));
            if (killSepRes && killSepRes.success === false) {
              console.warn('[DubbingRunner] Demucs kill returned error:', killSepRes.error);
              stopFailed = true;
              stopErrorMessage = killSepRes.error || 'បរាជ័យក្នុងការបញ្ឈប់ Demucs';
            }
          }
        }
        if (stepType === 'voice' || stepType === 'all3') {
          const trackedActiveEpIds = stepType === 'voice' && trackedJob.activeEpIds instanceof Set
            ? Array.from(trackedJob.activeEpIds)
            : [];
          const voiceEpisodeIds = trackedActiveEpIds.length > 0
            ? trackedActiveEpIds
            : [currentEpId].filter(Boolean);
          const killPromises = [];
          for (const episodeId of voiceEpisodeIds) {
            killPromises.push(
              fetchInteractiveApi('/api/tts/kill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  seriesId: targetSeriesId,
                  episodeId,
                  all: false,
                }),
              }).then(async (res) => {
                const result = await res.json().catch(() => ({}));
                if (!res.ok || result.success === false) {
                  stopFailed = true;
                  stopErrorMessage = result.error || `TTS cancellation failed (HTTP ${res.status})`;
                }
              })
            );
          }
          await Promise.all(killPromises);
        }
        if (stepType === 'autofit') {
          const trackedActiveEpIds = trackedJob.activeEpIds instanceof Set
            ? Array.from(trackedJob.activeEpIds)
            : [];
          const autofitEpisodeIds = trackedActiveEpIds.length > 0
            ? trackedActiveEpIds
            : [currentEpId].filter(Boolean);
          await Promise.all(
            autofitEpisodeIds.map((episodeId) =>
              fetchInteractiveApi('/api/audio/autofit-kill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ seriesId: targetSeriesId, episodeId }),
              }).then(async (res) => {
                const result = await res.json().catch(() => ({}));
                if (!res.ok || result.success === false) {
                  stopFailed = true;
                  stopErrorMessage = result.error || `Auto-Fit cancellation failed (HTTP ${res.status})`;
                }
              })
            )
          );
        }
        if (stepType === 'translate' || stepType === 'repair' || stepType === 'all3') {
          const trackedActiveEpIds = stepType === 'translate' && trackedJob.activeEpIds instanceof Set
            ? Array.from(trackedJob.activeEpIds)
            : [];
          const killTargets = trackedActiveEpIds.length > 0
            ? trackedActiveEpIds
            : [currentEpId];
          await Promise.all(
            killTargets.map(async (targetEpId) => {
              const targetJobId = targetEpId && trackedJob.episodeJobIds?.get(targetEpId);
              const res = await fetchInteractiveApi('/api/jobs/kill', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  jobId: targetJobId || undefined,
                  seriesId: targetSeriesId,
                  episodeId: targetEpId || undefined,
                  all: false,
                }),
              });
              // 404 => no longer active/queued for that exact series+episode (already finished): treat as stopped.
              if (!res.ok && res.status !== 404) {
                const errData = await res.json().catch(() => ({}));
                console.warn(`[DubbingRunner] Kill jobs returned HTTP ${res.status}:`, errData.error);
                stopFailed = true;
                stopErrorMessage = errData.error || `Server ឆ្លើយតប error HTTP ${res.status}`;
              }
            })
          );
        }
      } catch (killErr) {
        console.error('[DubbingRunner] Error in stopStep kill call:', killErr.message);
        stopFailed = true;
        stopErrorMessage = killErr.message;
      }
    }

    // 3. Reset ONLY the originating folder's step state.
    const remainingSingleJob = Array.from(singleJobRegistryRef.current.values()).find((job) =>
      job.seriesId === targetSeriesId && job.stepType === stepType && job.token !== trackedJob?.token
    );
    const remainingSequentialJob = jobRegistryRef.current.get(registryKey);
    const remainingJob = remainingSequentialJob?.token !== trackedJob?.token
      ? remainingSequentialJob
      : remainingSingleJob;
    const remainingActiveEpIds = remainingJob?.activeEpIds instanceof Set
      ? Array.from(remainingJob.activeEpIds)
      : (remainingJob?.episodeId ? [remainingJob.episodeId] : []);

    if (stopFailed) {
      updateRunnerStateForSeries(targetSeriesId, stepType, {
        status: remainingJob ? 'running' : 'error',
        currentEpId: remainingJob?.episodeId || currentEpId,
        activeEpIds: remainingActiveEpIds,
        message: remainingJob
          ? `កំពុងដំណើរការ EP${remainingJob.episodeId}...`
          : `⚠️ ការបញ្ឈប់បរាជ័យ: ${stopErrorMessage}`,
        error: stopErrorMessage,
      });
    } else {
      updateRunnerStateForSeries(targetSeriesId, stepType, {
        status: remainingJob ? 'running' : 'idle',
        currentEpId: remainingJob?.episodeId || null,
        currentEpIndex: remainingJob?.currentEpIndex || 0,
        totalEps: remainingJob?.totalEps || 0,
        activeEpIds: remainingActiveEpIds,
        queuedEpIds: remainingJob?.queuedEpIds || [],
        rateLimitPausedUntil: 0,
        progress: 0,
        message: remainingJob
          ? `កំពុងដំណើរការ EP${remainingJob.episodeId}...`
          : '🛑 បានបញ្ឈប់ (Stopped UI & Backend)',
      });
    }

    // 4. Drop the registry entry only if it still belongs to the job we stopped.
    if (trackedJob) {
      const sequentialEntry = jobRegistryRef.current.get(registryKey);
      if (sequentialEntry && sequentialEntry.token === trackedJob.token) jobRegistryRef.current.delete(registryKey);
      const singleEntryKey = singleJobKeyFor(targetSeriesId, stepType, trackedJob.episodeId || '');
      const singleEntry = singleJobRegistryRef.current.get(singleEntryKey);
      if (singleEntry && singleEntry.token === trackedJob.token) singleJobRegistryRef.current.delete(singleEntryKey);
    }

    return {
      success: !stopFailed,
      stopped: Boolean(trackedJob),
      seriesId: targetSeriesId,
      episodeId: currentEpId,
    };
  }, [updateRunnerStateForSeries]);

  /* ------------------------------------------------------------------ */
  /* Scoped public views (consumers keep reading the active folder only) */
  /* ------------------------------------------------------------------ */

  const runnerStates = useMemo(
    () => runnerStatesBySeries[activeSeriesId] || EMPTY_RUNNER_STATES,
    [runnerStatesBySeries, activeSeriesId]
  );

  const runnerLiveStats = useMemo(
    () => runnerLiveStatsBySeries[activeSeriesId] || EMPTY_LIVE_STATS,
    [runnerLiveStatsBySeries, activeSeriesId]
  );

  const activeEpisodeIds = useMemo(() => {
    const prefix = `${activeSeriesId}::`;
    const ids = new Set();
    for (const key of activeEpisodeKeys) {
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
    }
    return ids;
  }, [activeEpisodeKeys, activeSeriesId]);

  const runningRunnerJobs = useMemo(() => {
    const running = [];
    for (const [seriesId, steps] of Object.entries(runnerStatesBySeries)) {
      STEP_TYPES.forEach((stepType) => {
        const state = steps?.[stepType];
        if (state?.status === 'running') running.push({ seriesId, stepType, state });
      });
    }
    return running;
  }, [runnerStatesBySeries]);

  const markEpisodeActive = useCallback(
    (epId, seriesId = null) => markEpisodeActiveForSeries(seriesId || activeSeriesIdRef.current, epId),
    [markEpisodeActiveForSeries]
  );
  const markEpisodeInactive = useCallback(
    (epId, seriesId = null) => markEpisodeInactiveForSeries(seriesId || activeSeriesIdRef.current, epId),
    [markEpisodeInactiveForSeries]
  );

  const value = useMemo(() => ({
    runnerStates,
    activeEpisodeIds,
    markEpisodeActive,
    markEpisodeInactive,
    runnerLiveStats,
    // Global (all folders) views for dashboards/badges; UI cards must use the scoped views above.
    allRunnerStates: runnerStatesBySeries,
    allRunnerLiveStats: runnerLiveStatsBySeries,
    runningRunnerJobs,
    activeSeriesId,
    runSingleTranslate,
    runSingleAutoCompact,
    runSingleTextRepair,
    runSingleVoice,
    runSingleCleanBgm,
    runSingleAutoFitSpeed,
    runSingleEpisodeAll3,
    runSequentialStep,
    stopStep,
    stepConcurrencies,
    setStepConcurrency,
    voiceConcurrency,
    setVoiceConcurrency,
  }), [
    runnerStates, activeEpisodeIds, markEpisodeActive, markEpisodeInactive, runnerLiveStats,
    runnerStatesBySeries, runnerLiveStatsBySeries, runningRunnerJobs, activeSeriesId,
    runSingleTranslate, runSingleAutoCompact, runSingleTextRepair, runSingleVoice,
    runSingleCleanBgm, runSingleAutoFitSpeed, runSingleEpisodeAll3, runSequentialStep, stopStep,
    stepConcurrencies, setStepConcurrency, voiceConcurrency, setVoiceConcurrency,
  ]);

  return (
    <DubbingRunnerContext.Provider value={value}>
      {children}
    </DubbingRunnerContext.Provider>
  );
}

export function useDubbingRunnerContext() {
  return useContext(DubbingRunnerContext);
}
