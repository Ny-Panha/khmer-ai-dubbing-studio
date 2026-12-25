import { completedReviewFields, reviewMessage } from './scriptReview.js';
import {
  startGenerationJob,
  getJobStatus,
  generateAudioApi,
  syncTimelineAudioApi,
  startRepairBrokenJobApi,
  separateAudioApi,
  getSeparationProgressApi,
  getSeparationStatusApi,
  killSeparationApi,
  autoFitSpeechSpeedApi,
  retranslateAllSegmentsApi,
} from '../../services/api';
import {
  fetchInteractiveApi,
  fetchResilientGet,
  isTransientNetworkFetchError,
} from '../../services/api/client';
import {
  checkEpisodeHasScript,
  checkEpisodeHasAudioReady,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  getEpisodeBrokenSummary,
} from '../../components/dashboard/geminiRouteHelpers';
import { shouldSkipNonSpeechTts } from '../../utils/translationQuality';
import {
  subscribeToStepProgress,
  waitForStepProgress,
  subscribeToJobProgress,
  getSharedJobsStreamState,
} from '../../services/stepProgressStream';
import {
  STEP_STATUS,
  normalizeDubbingOptions,
  createStepResult,
} from './dubbingExecutionAdapter';

const PROGRESS_UI_THROTTLE_MS = 350;

function createThrottledProgressDispatcher(handler, intervalMs = PROGRESS_UI_THROTTLE_MS) {
  let lastRunAt = 0;
  let timer = null;
  let pendingArg = null;
  let hasPending = false;
  let cancelled = false;

  const invoke = (arg) => {
    if (cancelled) return;
    lastRunAt = Date.now();
    handler(arg);
  };

  return {
    push(arg, { immediate = false } = {}) {
      if (cancelled) return;
      if (immediate) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        hasPending = false;
        pendingArg = null;
        invoke(arg);
        return;
      }
      const elapsed = Date.now() - lastRunAt;
      if (elapsed >= intervalMs) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        hasPending = false;
        pendingArg = null;
        invoke(arg);
        return;
      }
      pendingArg = arg;
      hasPending = true;
      if (timer === null) {
        timer = setTimeout(() => {
          timer = null;
          if (cancelled || !hasPending) return;
          const nextArg = pendingArg;
          hasPending = false;
          pendingArg = null;
          invoke(nextArg);
        }, Math.max(16, intervalMs - elapsed));
      }
    },
    cancel() {
      cancelled = true;
      hasPending = false;
      pendingArg = null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

function createTimedAbortSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

async function hydrateSingleEpisodeIfNeeded(
  ep,
  seriesId,
  { needVideo = false, needSegments = false, signal = null, throwOnNetworkError = false } = {}
) {
  if (!ep || !seriesId || !ep.id) return ep;
  const hasVideoPath = Boolean(ep.video?.videoPath || ep.video?.videoUrl || ep.videoFile || ep.sourceVideoPath);
  const hasSegments = Array.isArray(ep.scriptData?.segments) && ep.scriptData.segments.length > 0;
  const missingVideo = needVideo && !hasVideoPath;
  const missingSegments = needSegments && !hasSegments && (ep.isSummary || checkEpisodeHasScript(ep));
  if (!missingVideo && !missingSegments) return ep;

  const url = `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(ep.id)}?prioritizeMirror=false`;
  const timed = createTimedAbortSignal(signal, 45000);
  let lastTransientErr = null;
  try {
    const res = await fetchResilientGet(
      url,
      { signal: timed.signal, cache: 'no-store' },
      { retryDelaysMs: [450, 1200, 2500] }
    );
    if (res.ok) {
      const data = await res.json();
      if (data?.episode) return { ...data.episode, isSummary: false };
    } else if (res.status >= 500 || res.status === 429) {
      lastTransientErr = new Error(`Failed to hydrate episode ${ep.id} (HTTP ${res.status})`);
    }
  } catch (err) {
    if (signal?.aborted) return ep;
    if (isTransientNetworkFetchError(err) || err?.name === 'AbortError') {
      lastTransientErr = err?.name === 'AbortError'
        ? new Error(`Episode hydration timed out for ${ep.id}`)
        : err;
    }
  } finally {
    timed.cleanup();
  }

  if (throwOnNetworkError && lastTransientErr && !signal?.aborted) {
    throw lastTransientErr;
  }
  return ep;
}

const TERMINAL_TRANSLATE_STATUSES = new Set(['completed', 'review_needed', 'failed', 'cancelled']);

async function cancelActiveTranslateJob(jobId, seriesId, episodeId) {
  try {
    const latestStatusRes = await getJobStatus(jobId, { seriesId, episodeId }).catch(() => null);
    const latestStatus = latestStatusRes?.status || latestStatusRes?.job?.status;
    const stillActiveOnBackend = !latestStatus || ['running', 'queued', 'processing', 'recovering'].includes(latestStatus);
    if (stillActiveOnBackend) {
      const cancelRes = await fetchInteractiveApi(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId, episodeId }),
      });
      if (!cancelRes.ok && cancelRes.status !== 409 && cancelRes.status !== 404) {
        console.warn(`[DubbingRunner] Cancellation request for job ${jobId} returned HTTP ${cancelRes.status}`);
      }
    }
  } catch (cancelErr) {
    console.error(`[DubbingRunner] Error cancelling job ${jobId}:`, cancelErr.message);
  }
}

function waitForTranslateJobCompletion({
  jobId,
  seriesId,
  episodeId,
  attachedExistingJob = false,
  signal = null,
  onSnapshot = null,
}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let lastSseEventAt = Date.now();
    let fallbackTimer = null;
    let watchdogTimer = null;
    let pollInFlight = false;
    let unsubscribe = () => {};

    const cleanup = () => {
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      signal?.removeEventListener('abort', handleAbort);
      try { unsubscribe(); } catch (_) {}
    };

    const finishResolve = (snapshot) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(snapshot);
    };

    const handleSnapshot = (raw) => {
      if (settled || !raw) return;
      const snapshot = raw.job && !raw.status ? raw.job : raw;
      lastSseEventAt = Date.now();
      try { onSnapshot?.(snapshot); } catch (_) {}
      const status = snapshot.status;
      if (TERMINAL_TRANSLATE_STATUSES.has(status)) {
        finishResolve(snapshot);
      }
    };

    const pollOnce = async () => {
      if (settled || signal?.aborted || pollInFlight) return null;
      pollInFlight = true;
      const pollTimed = createTimedAbortSignal(signal, 12000);
      try {
        const st = await getJobStatus(jobId, { seriesId, episodeId, signal: pollTimed.signal }).catch(() => null);
        if (st && !settled && !signal?.aborted) {
          handleSnapshot(st);
        }
        return st;
      } finally {
        pollInFlight = false;
        pollTimed.cleanup();
      }
    };

    const handleAbort = async () => {
      if (settled) return;
      settled = true;
      cleanup();
      await cancelActiveTranslateJob(jobId, seriesId, episodeId);
      reject(new Error('Translation aborted by user'));
    };

    if (signal?.aborted) {
      void handleAbort();
      return;
    }

    signal?.addEventListener('abort', handleAbort, { once: true });

    unsubscribe = subscribeToJobProgress({
      jobId,
      onProgress: (jobPayload) => handleSnapshot(jobPayload),
      poll: () => getJobStatus(jobId, { seriesId, episodeId, signal }).catch(() => null),
    });

    if (attachedExistingJob || getSharedJobsStreamState() !== 'open') {
      void pollOnce();
    }

    // Fast fallback poll ONLY while SSE stream is not open; idle watchdog recovers missed SSE events.
    fallbackTimer = setInterval(() => {
      if (settled || signal?.aborted) return;
      if (getSharedJobsStreamState() !== 'open') {
        void pollOnce();
      }
    }, 1000);

    watchdogTimer = setInterval(() => {
      if (settled || signal?.aborted) return;
      if (Date.now() - lastSseEventAt >= 4000) {
        void pollOnce();
      }
    }, 4000);
  });
}

/**
 * 1. Translate a Single Episode (Awaits 100% completion before resolving)
 * Skips immediately if episode already has script and options.force is not set (NO repair, NO TTS here).
 */
export async function runSingleTranslate(ep, options = {}, signal = null, ctx = {}) {
  const {
    activeSeries,
    seriesId: originSeriesId,
    patchEpisode,
    updateRunnerState,
    setRunnerLiveStats,
    markEpisodeActive,
    markEpisodeInactive,
    updateTrackedJob,
    isBatchRun = false,
  } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const initialSeriesId = originSeriesId || ep?.seriesId || activeSeries?.id || 'drama_project';
  ep = await hydrateSingleEpisodeIfNeeded(ep, initialSeriesId, {
    needVideo: true,
    signal,
    throwOnNetworkError: Boolean(ep.isSummary || ep.hasVideo),
  });
  const norm = normalizeDubbingOptions(ep, 'translate', options, { activeSeries, seriesId: originSeriesId });
  const seriesId = norm.seriesId;
  const videoRef = norm.videoPath;
  const videoId = norm.videoId;

  const hasScript = checkEpisodeHasScript(ep);

  // If episode already has script and neither forcing nor fillMissing: skip immediately (Pure translate, no repair / no TTS)
  if (hasScript && !norm.force && !norm.fillMissing) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'already_has_script' });
  }

  markEpisodeActive(ep.id);
  updateRunnerState('translate', {
    status: 'running',
    currentEpId: ep.id,
    message: norm.fillMissing
      ? `[EP${ep.episodeNumber || ep.id}] កំពុងបំពេញកន្លែងបាត់ (រក្សា Script ចាស់ + លុបឃ្លាស្ទួន)...`
      : `[EP${ep.episodeNumber || ep.id}] កំពុង Translate Script...`,
  });

  try {
    let jobRes;
    let attachedExistingJob = false;
    try {
      jobRes = await startGenerationJob({
        videoId,
        videoPath: videoRef,
        seriesId,
        episodeId: ep.id,
        pipelineMode: norm.pipelineMode,
        generationMode: norm.generationMode,
        ocrOnly: Boolean(norm.ocrOnly),
        dubbingMode: norm.dubbingMode,
        recapStyle: norm.recapStyle,
        genre: norm.genre,
        narratorGender: norm.narratorGender,
        translationProvider: norm.translationProvider || 'auto',
        customPrompt: norm.customPrompt,
        seriesGlossary: norm.seriesGlossary,
        force: norm.force,
        confirmed: norm.confirmed,
        overwriteEditedClips: Boolean(norm.overwriteEditedClips),
        ...(norm.fillMissing ? { fillMissing: true } : {}),
        ...(norm.fillMissing || norm.autoDeduplicate ? { autoDeduplicate: Boolean(norm.autoDeduplicate) } : {}),
      });
    } catch (startErr) {
      const existingJobId = startErr.data?.existingJobId || startErr.data?.jobId;
      const isTrackableJob =
        existingJobId &&
        !startErr.data?.isVirtualLock &&
        existingJobId !== 'episode_lock' &&
        existingJobId !== 'active' &&
        !String(existingJobId).startsWith('lock_');
      if (startErr.status === 409 && isTrackableJob) {
        console.log(`[Translate 📝] Job already active (#${existingJobId}) for EP${ep.episodeNumber || ep.id}. Attaching to existing job...`);
        jobRes = { jobId: existingJobId, status: 'running' };
        attachedExistingJob = true;
      } else if (startErr.status === 409 && (startErr.data?.alreadyCompleted || startErr.data?.requireConfirmation)) {
        console.log(`[Translate 📝] Episode EP${ep.episodeNumber || ep.id} is already completed on backend (${startErr.data?.segmentsCount || 'verified'} segments). Skipping gracefully.`);
        return createStepResult({
          status: STEP_STATUS.SKIPPED,
          skipped: true,
          reason: 'already_completed',
          message: startErr.data?.error || `ភាគ ${ep.id} បាន Translate រួចរាល់ហើយ`,
        });
      } else {
        throw startErr;
      }
    }

    const jobId = jobRes?.jobId || jobRes?.id;
    if (!jobId) {
      throw new Error(jobRes?.error || 'Failed to start translation job');
    }
    try { updateTrackedJob?.({ jobId, videoRef }); } catch (_) {}

  setRunnerLiveStats((prev) => ({
    ...prev,
    translate: {
      ...prev.translate,
      [ep.id]: {
        percent: 5,
        ocrOnly: Boolean(norm.ocrOnly),
        fillMissing: Boolean(norm.fillMissing),
        generationMode: norm.generationMode,
        stageMessage: norm.fillMissing
          ? '🧩 ចាប់ផ្ដើមបំពេញកន្លែងបាត់ (រក្សា Script ចាស់ + លុបឃ្លាស្ទួន)...'
          : (norm.ocrOnly
            ? '📄 Subtitle ចិន (.SRT Only · OCR + SenseVoice ASR)...'
            : (norm.generationMode === 'fast_ocr'
              ? '⚡ ចាប់ផ្ដើមបកប្រែ Script (Fast OCR)...'
              : '🎯 ចាប់ផ្ដើម 10-Step Full (OCR + SenseVoice ASR + បកប្រែខ្មែរ)...')),
        message: norm.fillMissing
          ? '🧩 ចាប់ផ្ដើមបំពេញកន្លែងបាត់ (រក្សា Script ចាស់ + លុបឃ្លាស្ទួន)...'
          : (norm.ocrOnly
            ? '📄 Subtitle ចិន (.SRT Only · OCR + SenseVoice ASR)...'
            : (norm.generationMode === 'fast_ocr'
              ? '⚡ ចាប់ផ្ដើមបកប្រែ Script (Fast OCR)...'
              : '🎯 ចាប់ផ្ដើម 10-Step Full (OCR + SenseVoice ASR + បកប្រែខ្មែរ)...')),
        logs: [
          {
            time: new Date().toLocaleTimeString(),
            progress: 5,
            message: norm.fillMissing
              ? `🧩 ចាប់ផ្ដើមបំពេញកន្លែងបាត់ + លុបឃ្លាស្ទួន (រក្សា Script ចាស់) [EP${ep.episodeNumber || ep.id}]...`
              : (norm.ocrOnly
                ? `📄 ចាប់ផ្ដើមចាប់ Subtitle ចិន (.SRT Only · OCR + SenseVoice ASR) [EP${ep.episodeNumber || ep.id}]...`
                : (norm.generationMode === 'fast_ocr'
                  ? `⚡ ចាប់ផ្ដើម Fast OCR & បកប្រែ Script [EP${ep.episodeNumber || ep.id}]...`
                  : `🎯 ចាប់ផ្ដើម 10-Step Full (OCR + ASR + បកប្រែខ្មែរ) [EP${ep.episodeNumber || ep.id}]...`)),
          },
        ],
        isDone: false,
        isFailed: false,
      },
    },
  }));

  // If user clicked Stop while startGenerationJob POST was in flight, cancel backend job immediately
  if (signal?.aborted) {
    try {
      await fetchInteractiveApi(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId, episodeId: ep.id }),
      });
    } catch (_) {}
    throw new Error('Translation aborted by user');
  }

  const translateFallbackLabel = norm.translationProvider === 'muse4ai'
    ? 'Muse4AI @translator'
    : (norm.translationProvider === 'openai'
      ? 'OpenAI GPT'
      : (norm.translationProvider === 'gemini' ? 'Gemini Translation' : 'AI Translation'));

  // Listen on shared SSE stream (0ms completion detection) with automatic polling fallback
  let lastLoggedProgress = -1;
  const applySnapshot = (st) => {
    const curStatus = st?.status || st?.job?.status;
    const progress = Number(st?.progress || st?.job?.progress || 0);
    const stageMsg = st?.stageMessage || st?.job?.stageMessage || st?.message || '';
    const rawLogs = st?.logs || st?.job?.logs || [];

    updateRunnerState('translate', { progress, message: stageMsg });

    setRunnerLiveStats((prev) => {
      const prevLogs = prev.translate?.[ep.id]?.logs || [];
      let mergedLogs = [...prevLogs];
      if (Array.isArray(rawLogs) && rawLogs.length > 0) {
        mergedLogs = rawLogs;
      } else if (progress !== lastLoggedProgress && stageMsg) {
        mergedLogs.push({
          time: new Date().toLocaleTimeString(),
          progress,
          message: stageMsg,
        });
      }
      return {
        ...prev,
        translate: {
          ...prev.translate,
          [ep.id]: {
            percent: progress,
            ocrOnly: Boolean(norm.ocrOnly),
            generationMode: norm.generationMode,
            stageMessage: stageMsg || (norm.ocrOnly ? `📄 Subtitle ចិន (.SRT): ${progress}%` : `${translateFallbackLabel}: ${progress}%`),
            message: stageMsg || (norm.ocrOnly ? `📄 Subtitle ចិន (.SRT): ${progress}%` : `${translateFallbackLabel}: ${progress}%`),
            logs: mergedLogs,
            isDone: curStatus === 'completed',
            isFailed: curStatus === 'failed',
          },
        },
      };
    });

    if (progress !== lastLoggedProgress) {
      lastLoggedProgress = progress;
      console.log(`[Translate 📝] EP${ep.episodeNumber || ep.id}: ${progress}% - ${stageMsg || 'កំពុងដំណើរការ...'}`);
    }
  };

  let st = await waitForTranslateJobCompletion({
    jobId,
    seriesId,
    episodeId: ep.id,
    attachedExistingJob,
    signal,
    onSnapshot: applySnapshot,
  });

  let curStatus = st?.status || st?.job?.status;
  if ((curStatus === 'completed' || curStatus === 'review_needed') && !st?.finalResult) {
    const detailTimed = createTimedAbortSignal(signal, 12000);
    try {
      const fullSt = await getJobStatus(jobId, { seriesId, episodeId: ep.id, signal: detailTimed.signal }).catch(() => null);
      if (fullSt) {
        st = fullSt;
        curStatus = st?.status || st?.job?.status || curStatus;
      }
    } finally {
      detailTimed.cleanup();
    }
  }
  const stageMsg = st?.stageMessage || st?.job?.stageMessage || st?.message || '';

  const patchTranslateFinalResult = (finalResult, statusValue) => {
    if (typeof patchEpisode !== 'function' || !Array.isArray(finalResult?.segments)) {
      return false;
    }
    try {
      const finalSegs = finalResult.segments;
      const patchedEp = patchEpisode(ep.id, {
        scriptData: {
          ...finalResult,
          hasScript: finalSegs.length > 0,
          updatedAt: Date.now(),
        },
        ...(finalResult.speakerRegistry ? { speakerRegistry: finalResult.speakerRegistry } : {}),
        hasScript: finalSegs.length > 0,
        segmentCount: finalSegs.length,
        generationMode: finalResult.generationMode || norm.generationMode,
        ...(finalResult.step1Timing ? { step1Timing: finalResult.step1Timing } : {}),
        ...(finalResult.ocrOnly !== undefined ? { ocrOnly: Boolean(finalResult.ocrOnly) } : {}),
        status: statusValue,
      }, { syncWorkspace: true, ...(norm.overwriteEditedClips ? { forceReplaceScript: true } : {}) });
      return Boolean(patchedEp);
    } catch (_) {
      return false;
    }
  };

  if (curStatus === 'completed') {
    const fmRep = st?.finalResult?.fillMissingReport || st?.finalResult?.pipelineMeta?.fillMissingReport || null;
    const advisory = completedReviewFields(st.finalResult ?? st.job?.finalResult);
    const doneMsg = norm.fillMissing
      ? (fmRep
        ? `🧩 បំពេញកន្លែងបាត់រួចរាល់ (+${fmRep.addedCount || 0} ឃ្លាថ្មី · រក្សាចាស់ ${fmRep.keptExistingCount || 0} · លុបស្ទួន ${fmRep.removedDuplicatesCount || 0})`
        : '🧩 បំពេញកន្លែងបាត់រួចរាល់ 100%')
      : (norm.ocrOnly ? '📄 ចាប់ Chinese .SRT រួចរាល់ 100%' : 'បកប្រែ Script រួចរាល់ 100%');
    console.log(`[Translate 📝] ✅ EP${ep.episodeNumber || ep.id}: 100% រួចរាល់!${norm.fillMissing && fmRep ? ` (+${fmRep.addedCount || 0}, -${fmRep.removedDuplicatesCount || 0} dup)` : ''}`);
    const completionMessage = advisory.completedWithReview
      ? reviewMessage(advisory.reviewSummary) + (norm.fillMissing ? ' • ' + doneMsg : '')
      : doneMsg;
    setRunnerLiveStats((prev) => ({
      ...prev,
      translate: {
        ...prev.translate,
        [ep.id]: {
          ...(prev.translate?.[ep.id] || {}),
          percent: 100,
          ocrOnly: Boolean(norm.ocrOnly),
          fillMissing: Boolean(norm.fillMissing),
          generationMode: norm.generationMode,
          isDone: true,
          reviewSummary: advisory.reviewSummary ?? null,
          stageMessage: completionMessage,
          message: completionMessage,
        },
      },
    }));

    const patched = patchTranslateFinalResult(st?.finalResult, norm.ocrOnly ? 'ocr_ready' : 'translated');
    return createStepResult({ status: STEP_STATUS.COMPLETED, jobId, data: st, patched, ...advisory });
  }
  if (curStatus === 'review_needed') {
    const reviewMsg = stageMsg || st?.error || st?.job?.error || 'Translation / OCR requires review';
    console.warn(`[Translate 📝] ⚠️ EP${ep.episodeNumber || ep.id} រក្សាទុករួច តែត្រូវការផ្ទៀងផ្ទាត់ (Review Needed):`, reviewMsg);
    setRunnerLiveStats((prev) => ({
      ...prev,
      translate: {
        ...prev.translate,
        [ep.id]: {
          ...(prev.translate?.[ep.id] || {}),
          percent: 99,
          isDone: true,
          isFailed: false,
          reviewNeeded: true,
          stageMessage: `⚠️ ត្រូវការជួសជុល: ${reviewMsg}`,
          message: `⚠️ ត្រូវការជួសជុល: ${reviewMsg}`,
        },
      },
    }));
    const patched = patchTranslateFinalResult(st?.finalResult, 'review_needed');
    return createStepResult({
      status: STEP_STATUS.REVIEW_NEEDED,
      jobId,
      data: st,
      error: reviewMsg,
      patched,
    });
  }
  if (curStatus === 'failed') {
    const rawErr = st?.error || st?.job?.error || stageMsg || 'Translation failed';
    console.error(`[Translate 📝] ❌ EP${ep.episodeNumber || ep.id} បរាជ័យ:`, rawErr);
    setRunnerLiveStats((prev) => ({
      ...prev,
      translate: {
        ...prev.translate,
        [ep.id]: {
          ...(prev.translate?.[ep.id] || {}),
          isFailed: true,
          stageMessage: `បរាជ័យ: ${rawErr}`,
          message: `បរាជ័យ: ${rawErr}`,
        },
      },
    }));
    return createStepResult({
      status: STEP_STATUS.FAILED,
      jobId,
      error: rawErr,
      success: false,
    });
  }

  return createStepResult({ status: STEP_STATUS.CANCELLED, jobId, reason: curStatus || 'aborted', data: st });
} finally {
  markEpisodeInactive(ep.id);
  if (!isBatchRun) {
    updateRunnerState('translate', (prev) => (prev.currentEpId === ep.id ? { ...prev, status: 'idle' } : prev));
  }
  }
}

/**
 * 1B. Repair Broken Text for a Single Episode (Text-only repair: repairs ONLY genuinely broken Khmer text, skips TTS)
 */
export async function runSingleTextRepair(ep, options = {}, signal = null, ctx = {}) {
  const {
    activeSeries,
    seriesId: originSeriesId,
    updateRunnerState = () => {},
    setRunnerLiveStats = () => {},
    markEpisodeActive = () => {},
    markEpisodeInactive = () => {},
    isBatchRun = false,
  } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const norm = normalizeDubbingOptions(ep, 'repair', options, { activeSeries, seriesId: originSeriesId });
  const seriesId = norm.seriesId;
  const brokenScan = getEpisodeBrokenSummary(ep);
  const textBrokenCount = brokenScan?.textBrokenCount || 0;
  const totalSegments = Array.isArray(ep?.scriptData?.segments)
    ? ep.scriptData.segments.length
    : (Number(ep?.summaryStats?.n || ep?.segmentCount || ep?.scriptData?.totalSegments) || 0);
  const healthyCount = Math.max(0, totalSegments - textBrokenCount);

  if (textBrokenCount === 0) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'no_broken_text' });
  }

  markEpisodeActive(ep.id);
  updateRunnerState('repair', {
    status: 'running',
    currentEpId: ep.id,
    progress: 5,
    message: `[EP${ep.episodeNumber || ep.id}] ជួសជុលឃ្លាអក្សរខូច (${textBrokenCount} ឃ្លា)...`,
  });

  const baseRepairConfig = {
    mode: 'repair_broken',
    isRepairBroken: true,
    repairText: true,
    repairVoice: false,
    skipTts: true,
    repairScope: 'text_only',
    episodeNumber: ep.episodeNumber || null,
    initialTextBroken: textBrokenCount,
    initialVoiceBroken: 0,
    initialTotalBroken: textBrokenCount,
  };

  setRunnerLiveStats((prev) => ({
    ...prev,
    repair: {
      ...(prev.repair || {}),
      [ep.id]: {
        jobId: null,
        episodeId: ep.id,
        episodeNumber: ep.episodeNumber || null,
        mode: 'repair_broken',
        status: 'running',
        config: baseRepairConfig,
        currentStage: 'repair_scan',
        progress: 5,
        percent: 5,
        repairStats: {
          scope: 'text_only',
          episodeNumber: ep.episodeNumber || null,
          totalSegments,
          totalBroken: textBrokenCount,
          repairedCount: 0,
          remainingBroken: textBrokenCount,
          healthyCount,
        },
        stageMessage: `រកឃើញឃ្លាខូច: ${textBrokenCount} ឃ្លា`,
        message: `រកឃើញឃ្លាខូច: ${textBrokenCount} ឃ្លា`,
        logs: [
          {
            time: new Date().toLocaleTimeString(),
            progress: 5,
            stage: 'repair_scan',
            message: `រកឃើញឃ្លាខូច: ${textBrokenCount} ឃ្លា`,
          },
        ],
        isDone: false,
        isFailed: false,
      },
    },
  }));

  try {
    const res = await startRepairBrokenJobApi({
      seriesId,
      episodeIds: [ep.id],
      apiKey: options.apiKey || undefined,
      modelName: options.modelName || undefined,
      translationProvider: norm?.translationProvider || options?.translationProvider || 'auto',
      repairText: true,
      repairVoice: false,
      skipTts: true,
    });

    const firstJob = Array.isArray(res?.jobs) && res.jobs[0] ? res.jobs[0] : null;
    const firstConflict = Array.isArray(res?.conflicts) && res.conflicts[0] ? res.conflicts[0] : null;
    const jobId =
      firstJob?.jobId ||
      firstJob?.id ||
      res?.jobId ||
      res?.jobIds?.[0] ||
      firstConflict?.existingJobId ||
      null;

    if (!jobId) {
      const scanTotal = Number(res?.scanBefore?.textBrokenCount ?? res?.scanBefore?.totalBrokenCount ?? -1);
      if (res?.success && res?.enqueuedCount === 0 && scanTotal === 0) {
        return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'no_broken_text', count: 0 });
      }
      const errMsg = res?.error || 'Backend did not return a repair jobId';
      throw new Error(errMsg);
    }

    setRunnerLiveStats((prev) => ({
      ...prev,
      repair: {
        ...(prev.repair || {}),
        [ep.id]: {
          ...(prev.repair?.[ep.id] || {}),
          jobId,
        },
      },
    }));

    const pollIntervalMs = Number(options?.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : 1500;
    let lastLoggedRepair = -1;

    if (signal?.aborted) {
      try {
        await fetchInteractiveApi(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seriesId, episodeId: ep.id }),
        });
      } catch (_) {}
      return createStepResult({ status: STEP_STATUS.CANCELLED, jobId, reason: 'aborted' });
    }

    while (!signal?.aborted) {
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(() => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          resolve();
        }, pollIntervalMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });

      if (signal?.aborted) {
        try {
          const latestRes = await getJobStatus(jobId, { seriesId, episodeId: ep.id }).catch(() => null);
          const latestStatus = latestRes?.status || latestRes?.job?.status;
          const stillActiveOnBackend = !latestStatus || ['running', 'queued', 'processing', 'recovering'].includes(latestStatus);
          if (stillActiveOnBackend) {
            const cancelRes = await fetchInteractiveApi(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ seriesId, episodeId: ep.id }),
            });
            if (!cancelRes.ok && cancelRes.status !== 409 && cancelRes.status !== 404) {
              console.warn(`[Repair 🔧] Cancellation request for job ${jobId} returned HTTP ${cancelRes.status}`);
            }
          }
        } catch (cancelErr) {
          console.error(`[Repair 🔧] Error cancelling job ${jobId}:`, cancelErr.message);
        }
        setRunnerLiveStats((prev) => ({
          ...prev,
          repair: {
            ...(prev.repair || {}),
            [ep.id]: {
              ...(prev.repair?.[ep.id] || {}),
              status: 'cancelled',
              stageMessage: 'ការជួសជុលត្រូវបានបញ្ឈប់ (Cancelled)',
              message: 'ការជួសជុលត្រូវបានបញ្ឈប់ (Cancelled)',
            },
          },
        }));
        return createStepResult({ status: STEP_STATUS.CANCELLED, jobId, reason: 'aborted' });
      }

      const repairPollTimed = createTimedAbortSignal(signal, 12000);
      let statusRes = null;
      try {
        statusRes = await getJobStatus(jobId, { seriesId, episodeId: ep.id, signal: repairPollTimed.signal }).catch(() => null);
      } finally {
        repairPollTimed.cleanup();
      }
      if (!statusRes) continue;

      const curStatus = statusRes?.status || statusRes?.job?.status;
      const pct = Number(statusRes?.progress ?? statusRes?.job?.progress ?? 0);
      const curStage = statusRes?.stage || statusRes?.currentStage || statusRes?.job?.currentStage || 'repair_translate';
      const stageMsg = statusRes?.stageMessage || statusRes?.message || statusRes?.job?.stageMessage || '';
      const rawLogs = statusRes?.logs || statusRes?.job?.logs || [];
      const repairStats =
        statusRes?.repairStats ||
        statusRes?.finalResult?.repairStats ||
        statusRes?.job?.repairStats ||
        null;

      updateRunnerState('repair', { progress: pct, message: stageMsg || `[EP${ep.episodeNumber || ep.id}] កំពុងជួសជុលឃ្លាខូច (${pct}%)...` });

      setRunnerLiveStats((prev) => {
        const prevEntry = prev.repair?.[ep.id] || {};
        const prevLogs = Array.isArray(prevEntry.logs) ? prevEntry.logs : [];
        let mergedLogs = prevLogs;
        if (Array.isArray(rawLogs) && rawLogs.length > 0) {
          mergedLogs = rawLogs;
        } else if (stageMsg && (pct !== lastLoggedRepair || prevEntry.stageMessage !== stageMsg)) {
          mergedLogs = [
            ...prevLogs,
            { time: new Date().toLocaleTimeString(), progress: pct, stage: curStage, message: stageMsg },
          ];
        }
        return {
          ...prev,
          repair: {
            ...(prev.repair || {}),
            [ep.id]: {
              ...prevEntry,
              jobId,
              episodeId: ep.id,
              episodeNumber: ep.episodeNumber || repairStats?.episodeNumber || null,
              mode: 'repair_broken',
              status: curStatus || 'running',
              config: statusRes?.config || prevEntry.config || baseRepairConfig,
              currentStage: curStage,
              progress: pct,
              percent: pct,
              repairStats: repairStats || prevEntry.repairStats,
              stageMessage: stageMsg || prevEntry.stageMessage,
              message: stageMsg || prevEntry.message,
              logs: mergedLogs,
              finalResult: statusRes?.finalResult || prevEntry.finalResult || null,
              isDone: curStatus === 'completed',
              isFailed: curStatus === 'failed',
            },
          },
        };
      });

      if (pct !== lastLoggedRepair) {
        lastLoggedRepair = pct;
        console.log(`[Repair 🔧] EP${ep.episodeNumber || ep.id}: ${pct}% - ${stageMsg || 'កំពុងជួសជុល...'}`);
      }

      if (curStatus === 'completed') {
        const fixedCount = Number(statusRes?.finalResult?.fixedCount ?? statusRes?.finalResult?.textFixed ?? textBrokenCount);
        console.log(`[Repair 🔧] ✅ EP${ep.episodeNumber || ep.id}: 100% ជួសជុលរួចរាល់ (${fixedCount}/${textBrokenCount})!`);
        return createStepResult({
          status: STEP_STATUS.COMPLETED,
          jobId,
          count: fixedCount,
          data: statusRes,
          ...completedReviewFields(statusRes.finalResult?.segments ? statusRes.finalResult : ep.scriptData),
        });
      }

      if (curStatus === 'partial' || curStatus === 'review_needed') {
        const partialMsg = statusRes?.finalResult?.message || stageMsg || 'ជួសជុលបានមួយផ្នែក (Partial / Review needed)';
        const unresolvedSegments = statusRes?.finalResult?.unresolvedSegments;
        if (Array.isArray(unresolvedSegments)) {
          for (const segment of unresolvedSegments) {
            console.error(
              `[Repair 🔧] ❌ EP${ep.episodeNumber || ep.id} segment ${segment?.id ?? 'unknown'} failed:`,
              segment?.reason || 'Unspecified repair failure'
            );
          }
        }
        console.warn(`[Repair 🔧] ⚠️ EP${ep.episodeNumber || ep.id} (${curStatus}):`, partialMsg);
        return createStepResult({
          status: STEP_STATUS.REVIEW_NEEDED,
          jobId,
          count: Number(statusRes?.finalResult?.fixedCount ?? statusRes?.finalResult?.textFixed ?? 0),
          data: statusRes,
          error: partialMsg,
          reason: statusRes?.finalResult?.reason || curStatus,
        });
      }

      if (curStatus === 'cancelled') {
        console.log(`[Repair 🔧] 🛑 EP${ep.episodeNumber || ep.id} ត្រូវបានបញ្ឈប់ (Cancelled)`);
        return createStepResult({
          status: STEP_STATUS.CANCELLED,
          jobId,
          data: statusRes,
          reason: 'cancelled',
        });
      }

      if (curStatus === 'failed') {
        const errMsg = statusRes?.error || statusRes?.job?.error || stageMsg || 'Text repair failed';
        console.error(`[Repair 🔧] ❌ EP${ep.episodeNumber || ep.id} ជួសជុលបរាជ័យ:`, errMsg);
        return createStepResult({
          status: STEP_STATUS.FAILED,
          jobId,
          data: statusRes,
          error: errMsg,
          success: false,
        });
      }
    }

    return createStepResult({ status: STEP_STATUS.CANCELLED, jobId, reason: 'aborted' });
  } catch (err) {
    if (signal?.aborted) {
      return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
    }
    const errMsg = err?.message || 'Text repair failed';
    setRunnerLiveStats((prev) => ({
      ...prev,
      repair: {
        ...(prev.repair || {}),
        [ep.id]: {
          ...(prev.repair?.[ep.id] || {}),
          status: 'failed',
          isFailed: true,
          stageMessage: `បរាជ័យ: ${errMsg}`,
          message: `បរាជ័យ: ${errMsg}`,
        },
      },
    }));
    return createStepResult({ status: STEP_STATUS.FAILED, error: errMsg, success: false });
  } finally {
    markEpisodeInactive(ep.id);
    if (!isBatchRun) {
      updateRunnerState('repair', (prev) => (prev.currentEpId === ep.id ? { ...prev, status: 'idle' } : prev));
    }
  }
}

/**
 * 2. Generate Khmer AI Voice (TTS) for a Single Episode
 * Smart Reuse: Reuses valid audio; regenerates ONLY missing/changed segments unless options.forceRegen is true.
 */
export async function runSingleVoice(ep, options = {}, signal = null, ctx = {}) {
  const {
    activeSeries,
    seriesId: originSeriesId,
    refreshSeries,
    patchEpisode,
    refreshEpisode,
    onInvalidateRenderedPreviewRef,
    updateRunnerState,
    setRunnerLiveStats,
    markEpisodeActive,
    markEpisodeInactive,
    isBatchRun = false,
    onRateLimitDetected = null,
  } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const norm = normalizeDubbingOptions(ep, 'voice', options, { activeSeries, seriesId: originSeriesId });
  const seriesId = norm.seriesId;
  const videoId = norm.videoId;

  let segments = ep.scriptData?.segments || [];
  // If segments are empty, hydrate fresh episode from server with resilient retry.
  // Never silently convert a transient ERR_NETWORK_CHANGED into STEP_STATUS.SKIPPED ('no_segments')!
  if ((!Array.isArray(segments) || segments.length === 0) && checkEpisodeHasScript(ep)) {
    ep = await hydrateSingleEpisodeIfNeeded(ep, seriesId, {
      needSegments: true,
      signal,
      throwOnNetworkError: true,
    });
    segments = ep.scriptData?.segments || [];
  }

  if (!Array.isArray(segments) || segments.length === 0) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'no_segments' });
  }

  const hasUnresolvedSpokenSegments = segments.some((s) => {
    if (
      !s ||
      s.skipTts === true ||
      s.skipTTS === true ||
      s.ttsStatus === 'skipped_non_speech' ||
      s.status === 'skipped_non_speech' ||
      s.ttsStatus === 'empty_text' ||
      shouldSkipNonSpeechTts(s)
    ) {
      return false;
    }
    const isSpoken = (s.isSpoken !== false) && Boolean(s.khmer || s.khmerText || s.khmerTranslatedText || s.text);
    if (!isSpoken) return false;
    const statusLower = String(s.ttsStatus || s.status || '').toLowerCase();
    return (
      s.audioOutdated === true ||
      statusLower === 'outdated' ||
      statusLower === 'error' ||
      statusLower === 'failed' ||
      (!s.audioUrl && !s.audioFile && !s.audioPath)
    );
  });

  const hasAudio = checkEpisodeHasAudioReady(ep, null, null);
  const needsNonSpeechCleanup = segments.some(s => shouldSkipNonSpeechTts(s) && (s.ttsStatus !== 'skipped_non_speech' || s.audioUrl || s.audioPath || s.audioFile));
  if (ep.autoFitVersion === "decoded_slots_v1" && ep.autoFitted && ep.fullAudioUrl && hasAudio && !hasUnresolvedSpokenSegments && !needsNonSpeechCleanup && !norm.force) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'already_has_audio' });
  }

  markEpisodeActive(ep.id);
  updateRunnerState('voice', {
    status: 'running',
    currentEpId: ep.id,
    message: `[EP${ep.episodeNumber || ep.id}] បង្កើតសំឡេងខ្មែរ AI (${segments.length} ឃ្លា)...`,
  });

  let pollTimer = null;
  try {
  const voiceRunStartedAt = Date.now();
  setRunnerLiveStats((prev) => ({
    ...prev,
    tts: {
      ...prev.tts,
      [ep.id]: {
        percent: 15,
        runStartedAt: voiceRunStartedAt,
        logs: [
          {
            time: new Date().toLocaleTimeString(),
            progress: 15,
            message: `🎙️ ចាប់ផ្ដើមបង្កើតសំឡេងខ្មែរ AI (${segments.length} ឃ្លា)...`,
          },
        ],
        message: 'កំពុងបង្កើតសំឡេងខ្មែរ AI...',
        isDone: false,
        isFailed: false,
      },
    },
  }));

  const speakerMap = norm.speakerMap;
  const voiceId = norm.voiceId;
  const speed = norm.speed;

  console.log(`[Voice 🎙️] EP${ep.episodeNumber || ep.id}: កំពុងបង្កើតសំឡេង AI (${segments.length} ឃ្លា)...`);

  let lastReportedCurrent = 0;
  let lastReportedPct = 10;
  const applyVoiceProgressUi = (pData) => {
    if (!pData) return;
    const cur = Math.max(lastReportedCurrent, pData.current || 0);
    const tot = pData.total || segments.length;
    const rawPct = pData.status === 'completed'
      ? 100
      : (pData.stage === 'syncing'
      ? 96
      : (tot > 0 ? Math.min(95, Math.max(10, Math.round((cur / tot) * 100))) : 15));
    const pct = Math.max(lastReportedPct, rawPct);
    lastReportedPct = pct;
    const stageText = pData.stage === 'syncing'
      ? `[EP${ep.episodeNumber || ep.id}] ផ្គុំ Master Narration (${pct}%)...`
      : `[EP${ep.episodeNumber || ep.id}] សំយោគ ${cur}/${tot} ឃ្លា (${pct}%)...`;
    updateRunnerState('voice', { progress: pct, message: stageText });
    setRunnerLiveStats((prev) => {
      const prevStats = prev.tts?.[ep.id] || { logs: [] };
      const currentLogs = [...(prevStats.logs || [])];
      if (cur > lastReportedCurrent) {
        lastReportedCurrent = cur;
        currentLogs.push({
          time: new Date().toLocaleTimeString(),
          progress: pct,
          message: `🎙️ សំយោគសំឡេង: ${cur}/${tot} ឃ្លា (${pct}%)`,
        });
      }
      return {
        ...prev,
        tts: {
          ...prev.tts,
          [ep.id]: {
            current: cur,
            total: tot,
            percent: pct,
            isDone: pData.status === 'completed',
            isFailed: ['error', 'failed'].includes(pData.status),
            message: pData.stage === 'syncing'
              ? '🎧 FFmpeg Hierarchical Sync: កំពុងផ្គុំសំឡេងខ្មែរ Master Narration...'
              : `កំពុងសំយោគ ${cur}/${tot} ឃ្លា (${pct}%)...`,
            logs: currentLogs,
          },
        },
      };
    });
  };
  const throttledVoiceProgress = createThrottledProgressDispatcher(applyVoiceProgressUi);
  const pollTtsProgress = async () => {
    try {
      const pRes = await fetchResilientGet(
        `/api/tts/progress?seriesId=${encodeURIComponent(seriesId)}&episodeId=${encodeURIComponent(ep.id)}&total=${segments.length}`,
        { signal, cache: 'no-store' },
        { retryDelaysMs: [350] }
      );
      const data = await pRes.json();
      return data?.success
        ? {
            ...data,
            status: data.isDone || data.stage === 'completed'
              ? 'completed'
              : (data.isRunning ? 'running' : (data.isFailed ? 'error' : 'idle')),
          }
        : null;
    } catch (_) {
      return null;
    }
  };
  const ttsStartedAt = Date.now();
  pollTimer = subscribeToStepProgress({
    step: 'tts',
    seriesId,
    episodeId: ep.id,
    minUpdatedAt: ttsStartedAt,
    poll: pollTtsProgress,
    onProgress: (pData) => {
      if (pData) {
        if (pData.rateLimited || (Number(pData.rateLimitPauseUntil) > Date.now())) {
          try {
            onRateLimitDetected?.({
              status: pData.rateLimitStatus || 429,
              pauseUntil: Number(pData.rateLimitPauseUntil) || (Date.now() + 30000),
              pauseMs: 30000,
              episodeId: ep.id,
            });
          } catch (_) {}
        }
        const isTerminalOrStageBoundary =
          pData.status === 'completed' ||
          pData.status === 'error' ||
          pData.status === 'failed' ||
          pData.stage === 'syncing';
        throttledVoiceProgress.push(pData, { immediate: isTerminalOrStageBoundary });
      }
    },
  });

  let ttsRes;
  const epTransSrc = String(ep?.translationSource || ep?.scriptData?.translationSource || ep?.scriptData?.source || '').trim().toLowerCase();
  const isZeroGeminiTts =
    epTransSrc === 'chatgpt_srt_bridge' ||
    epTransSrc === 'imported_khmer_subtitles' ||
    epTransSrc === 'khmer_direct' ||
    (Array.isArray(segments) && segments.length > 0 && segments.every((s) => {
      const src = String(s?.translationSource || s?.source || '').trim().toLowerCase();
      return src === 'chatgpt_srt_bridge' || src === 'imported_khmer_subtitles' || src === 'khmer_direct';
    }));
  try {
    ttsRes = await generateAudioApi({
      segments,
      voiceId,
      speed,
      seriesId,
      episodeId: ep.id,
      videoId,
      speakerMap,
      fitScriptSlots: true,
      forceRegen: norm.forceRegen,
      ...(Number.isFinite(Number(options?.episodeConcurrency)) && Number(options?.episodeConcurrency) > 0
        ? { episodeConcurrency: Math.floor(Number(options.episodeConcurrency)) }
        : {}),
      ...(isZeroGeminiTts ? { disableAiAutoShorten: true, isZeroGemini: true } : {}),
      signal,
    });
  } finally {
    throttledVoiceProgress.cancel();
    if (pollTimer) pollTimer();
  }

  const isTtsSuccess = Boolean(ttsRes?.success || ttsRes?.alreadyCompleted);
  if (ttsRes?.telemetry?.rateLimitDetected) {
    try {
      onRateLimitDetected?.({
        status: ttsRes.telemetry.rateLimitStatus || 429,
        pauseUntil: Number(ttsRes.telemetry.rateLimitPauseUntil) || (Date.now() + 30000),
        pauseMs: 30000,
        episodeId: ep.id,
      });
    } catch (_) {}
  }
  if (!isTtsSuccess && !ttsRes?.placementChecked && !ttsRes?.failedCount) {
    const errDetail = ttsRes?.error || 'TTS Generation failed';
    setRunnerLiveStats((prev) => ({
      ...prev,
      tts: {
        ...prev.tts,
        [ep.id]: {
          ...(prev.tts[ep.id] || {}),
          isFailed: true,
          isDone: false,
          message: `❌ បរាជ័យ: ${errDetail}`,
        },
      },
    }));
    console.error(`[Voice 🎙️] ❌ EP${ep.episodeNumber || ep.id} បរាជ័យ:`, errDetail);
    throw new Error(errDetail);
  }

  // Sync timeline audio tracks ONLY if backend /api/generate-audio did not already sync or schedule master narration.
  // In batch runs, /api/generate-audio persists segments and runs bounded (max 2) background FFmpeg master merge;
  // awaiting /api/sync-audio here for 6 concurrent episodes spawns 6 simultaneous heavy FFmpeg merges and stalls the queue at 100%.
  const finalSegments = Array.isArray(ttsRes?.segments) && ttsRes.segments.length > 0
    ? ttsRes.segments
    : segments;
  const backendHandledMasterSync = Boolean(
    isBatchRun || ttsRes?.placementChecked || ttsRes?.failedCount ||
    ttsRes?.alreadyCompleted ||
    ttsRes?.masterSyncPending ||
    ttsRes?.fullAudioUrl
  );
  if (!backendHandledMasterSync) {
    try {
      if (typeof syncTimelineAudioApi === 'function') {
        await syncTimelineAudioApi(finalSegments, ep.title || `EP${ep.episodeNumber || ep.id}`, videoId, ep.id, seriesId);
      }
    } catch (_) {}
  }

  const failedCount = Number(ttsRes?.failedCount || 0);
  if (typeof patchEpisode === 'function') {
    try {
      patchEpisode(ep.id, {
        scriptData: { ...ep.scriptData, segments: finalSegments, updatedAt: ttsRes.updatedAt ?? Date.now(),
          ...(ttsRes.placementChecked ? { autoFitVersion: "decoded_slots_v1", autoFitted: !ttsRes.reviewNeeded } : {}) },
        ...(ttsRes.placementChecked ? { autoFitVersion: "decoded_slots_v1", autoFitted: !ttsRes.reviewNeeded, autoFitClearedForRerun: false, fullAudioUrl: ttsRes.fullAudioUrl, fullAudioPath: ttsRes.fullAudioPath,
          masterAudioSignature: ttsRes.masterAudioSignature ?? null, autoFitRuntime: ttsRes.autoFitRuntime } : {}),
        ...(ttsRes?.fullAudioUrl ? { fullAudioUrl: ttsRes.fullAudioUrl } : {}),
        ...(ttsRes?.fullAudioPath ? { fullAudioPath: ttsRes.fullAudioPath } : {}),
        ...(failedCount === 0 && (ttsRes?.fullAudioUrl || ttsRes?.masterSyncPending || Number(ttsRes?.validCount || 0) > 0)
          ? { hasAudio: true }
          : {}),
        audioGenerated: !ttsRes.reviewNeeded && failedCount === 0,
        audioOutdated: ttsRes.reviewNeeded || failedCount > 0,
        isAudioOutdated: ttsRes.reviewNeeded || failedCount > 0,
      }, { syncWorkspace: true });
    } catch (_) {}
  } else if (typeof refreshEpisode === 'function') {
    try { await refreshEpisode(ep.id); } catch (_) {}
  } else if (typeof refreshSeries === 'function') {
    try {
      await refreshSeries();
    } catch (_) {}
  }

  if (!ttsRes?.alreadyCompleted || failedCount > 0) {
    const invFn = onInvalidateRenderedPreviewRef?.current;
    if (typeof invFn === 'function') {
      try {
        invFn(ep.id);
      } catch (_) {}
    }
  }
  if (ttsRes.reviewNeeded) {
    const reviewCues = Array.isArray(ttsRes.reviewCues) ? ttsRes.reviewCues : [];
    const cueIds = reviewCues.slice(0, 6).map((c) => `#${c.id}`).join(', ');
    const extraCues = reviewCues.length > 6 ? `, +${reviewCues.length - 6}` : '';
    const slotReviewCount = reviewCues.length || Number(ttsRes.tooLongCount || 0);
    const reviewMsg = failedCount > 0
      ? (ttsRes.summaryMessage || `⚠️ បង្កើតសំឡេងមាន ${failedCount} ឃ្លាបរាជ័យ`)
      : (slotReviewCount > 0
        ? `⚠️ សំឡេង TTS រួចរាល់ តែមាន ${slotReviewCount} ឃ្លាលើស slot${cueIds ? ` (${cueIds}${extraCues})` : ''} — ត្រូវការពិនិត្យ`
        : (ttsRes.summaryMessage || '⚠️ ត្រូវការពិនិត្យសំឡេងលើស slot'));
    const reviewPct = failedCount > 0 && segments.length > 0
      ? Math.round((Math.max(0, segments.length - failedCount) / segments.length) * 100)
      : 100;
    setRunnerLiveStats((prev) => ({
      ...prev,
      tts: {
        ...prev.tts,
        [ep.id]: {
          ...(prev.tts?.[ep.id] || {}),
          percent: reviewPct,
          status: 'review_needed',
          isDone: false,
          isFailed: failedCount > 0,
          reviewNeeded: true,
          failedCount,
          tooLongCount: Number(ttsRes.tooLongCount || 0),
          reviewCues,
          message: reviewMsg,
          logs: [
            ...(prev.tts?.[ep.id]?.logs || []),
            {
              time: new Date().toLocaleTimeString(),
              progress: reviewPct,
              message: ttsRes.summaryMessage ? `${reviewMsg} (${ttsRes.summaryMessage})` : reviewMsg,
            },
          ],
        },
      },
    }));
    return createStepResult({ status: STEP_STATUS.REVIEW_NEEDED, error: ttsRes.summaryMessage || reviewMsg, data: ttsRes });
  }
  if (failedCount > 0) {
    const succeededCount = Math.max(0, segments.length - failedCount);
    const isPartialSuccess = succeededCount > 0;
    const partialPct = segments.length > 0
      ? Math.round((succeededCount / segments.length) * 100)
      : 0;
    setRunnerLiveStats((prev) => ({
      ...prev,
      tts: {
        ...prev.tts,
        [ep.id]: {
          ...(prev.tts[ep.id] || {}),
          percent: partialPct,
          isFailed: true,
          isDone: false,
          message: `⚠️ បង្កើតសំឡេងមាន ${failedCount} ឃ្លាបរាជ័យ (រក្សាទុក audioOutdated = true)`,
          logs: [
            ...(prev.tts[ep.id]?.logs || []),
            {
              time: new Date().toLocaleTimeString(),
              progress: partialPct,
              message: `⚠️ បង្កើតសំឡេងមាន ${failedCount} ឃ្លាមិនទាន់ជោគជ័យ សូម Re-TTS ឃ្លាដែលនៅសល់`,
            },
          ],
        },
      },
    }));
    return createStepResult({
      status: isPartialSuccess ? STEP_STATUS.REVIEW_NEEDED : STEP_STATUS.FAILED,
      error: `${failedCount} segments failed TTS synthesis`,
      data: ttsRes,
    });
  }

  const advisory = completedReviewFields({ segments: finalSegments });
  const reviewText = advisory.completedWithReview ? reviewMessage(advisory.reviewSummary) : '';
  setRunnerLiveStats((prev) => ({
    ...prev,
    tts: {
      ...prev.tts,
      [ep.id]: {
        ...(prev.tts[ep.id] || {}),
        percent: 100,
        isDone: true,
        isFailed: false,
        reviewSummary: advisory.reviewSummary ?? null,
        message: reviewText || '✅ សំឡេងខ្មែរ AI រួចរាល់ 100%!',
        logs: [
          ...(prev.tts[ep.id]?.logs || []),
          {
            time: new Date().toLocaleTimeString(),
            progress: 100,
            message: reviewText || `✅ បង្កើតសំឡេង ${segments.length} ឃ្លារួចរាល់ 100%!`,
          },
        ],
      },
    },
  }));

  console.log(`[Voice 🎙️] ✅ EP${ep.episodeNumber || ep.id}: 100% បង្កើតសំឡេងរួចរាល់!`);

    return createStepResult({ status: STEP_STATUS.COMPLETED, data: ttsRes, count: segments.length, ...advisory });
  } finally {
    if (pollTimer) pollTimer();
    markEpisodeInactive(ep.id);
    if (!isBatchRun) {
      updateRunnerState('voice', (prev) => (prev.currentEpId === ep.id ? { ...prev, status: 'idle' } : prev));
    }
  }
}

const ACTIVE_SEPARATION_STATUSES = new Set(['separating', 'starting', 'running', 'queued', 'processing']);
const SEPARATION_CONFLICT_POLL_MS = 3000;
const SEPARATION_CONFLICT_WAIT_TIMEOUT_MS = 10 * 60 * 1000;

function isSeparationConflictError(err) {
  if (!err) return false;
  if (err.status === 409 || err.statusCode === 409) return true;
  if (err.data?.busy === true) return true;
  return /\b409\b|conflict|DEMUCS_BUSY/i.test(String(err.message || ''));
}

function isSeparationJobActive(prog) {
  if (!prog) return false;
  return ACTIVE_SEPARATION_STATUSES.has(String(prog.status || '').toLowerCase());
}

function isSameEpisodeSeparationJob(prog, { seriesId, episodeId, separationPreset }) {
  if (!prog || !episodeId) return false;
  if (prog.separationPreset && separationPreset && prog.separationPreset !== separationPreset) {
    return false;
  }
  if (prog.seriesId && seriesId && String(prog.seriesId) !== String(seriesId)) {
    return false;
  }
  const epIdStr = String(episodeId);
  const hasMatchingEpisodeId = Boolean(prog.episodeId && String(prog.episodeId) === epIdStr);
  const hasMatchingJobPrefix = Boolean(prog.jobId && String(prog.jobId).startsWith(`sep_${epIdStr}_`));
  return hasMatchingEpisodeId || hasMatchingJobPrefix;
}

function isBackendSeparationLockBusy(globalProg) {
  if (!globalProg) return false;
  if (isSeparationJobActive(globalProg)) return true;
  // In unscoped (global) view, backend sets activeMedia = currentDemucsMedia (non-null only while isDemucsRunning === true).
  return Boolean(globalProg.activeMedia);
}

function sleepWithAbort(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isSelectiveCompletionVerified(payload) {
  return Boolean(
    payload &&
    String(payload.cleanBgmMode || '').trim().toLowerCase() === 'smart' &&
    payload.selectiveApplied === true &&
    typeof payload.noVocalsUrl === 'string' &&
    payload.noVocalsUrl.includes('selective_clean_bgm.wav')
  );
}

async function inspectSeparationConflictOnce({ videoRef, seriesId, episodeId, separationPreset, cleanBgmMode = 'smart', force, signal }) {
  const matchScope = { seriesId, episodeId, separationPreset };
  const expectsSelective = cleanBgmMode === 'smart' && separationPreset !== 'fight_sfx';
  const scopedProg = await getSeparationProgressApi(videoRef, {
    seriesId,
    episodeId,
    separationPreset,
    signal,
  }).catch(() => null);

  if (isSeparationJobActive(scopedProg) && isSameEpisodeSeparationJob(scopedProg, matchScope)) {
    return { action: 'adopt', progress: scopedProg, fromGlobal: false };
  }

  const globalProg = await getSeparationProgressApi('', { signal }).catch(() => null);
  if (isSeparationJobActive(globalProg) && isSameEpisodeSeparationJob(globalProg, matchScope)) {
    return { action: 'adopt', progress: globalProg, fromGlobal: true };
  }

  if (!globalProg) {
    return { action: 'unreachable', progress: null };
  }

  if (!isBackendSeparationLockBusy(globalProg)) {
    if (
      !force &&
      scopedProg?.status === 'completed' &&
      scopedProg?.noVocalsUrl &&
      isSameEpisodeSeparationJob(scopedProg, matchScope) &&
      (!expectsSelective || isSelectiveCompletionVerified(scopedProg))
    ) {
      return { action: 'completed', progress: scopedProg };
    }
    return { action: 'retry', progress: globalProg };
  }

  return { action: 'wait', progress: globalProg };
}

function doesProgressMatchSeparationJob(prog, { seriesId, episodeId, separationPreset, sepJobId, force, adoptedActiveJob, adoptedJobIdKnown }) {
  const presetMatches = !prog.separationPreset || prog.separationPreset === separationPreset;
  if (!presetMatches) return false;
  if (adoptedActiveJob && !adoptedJobIdKnown) {
    return isSameEpisodeSeparationJob(prog, { seriesId, episodeId, separationPreset });
  }
  return force ? (prog.jobId === sepJobId) : (!prog.jobId || prog.jobId === sepJobId);
}

async function resolveSeparationConflict({
  ep,
  seriesId,
  videoRef,
  separationPreset,
  cleanBgmMode = 'smart',
  force,
  signal,
  pollIntervalMs = SEPARATION_CONFLICT_POLL_MS,
  waitTimeoutMs = SEPARATION_CONFLICT_WAIT_TIMEOUT_MS,
  onWaiting = null,
}) {
  const inspectParams = { videoRef, seriesId, episodeId: ep.id, separationPreset, cleanBgmMode, force, signal };
  const initialDecision = await inspectSeparationConflictOnce(inspectParams);
  if (initialDecision.action !== 'wait' && initialDecision.action !== 'unreachable') {
    return initialDecision;
  }
  return waitForSeparationLockClear({
    ep,
    inspectParams,
    initialDecision,
    signal,
    pollIntervalMs,
    waitTimeoutMs,
    onWaiting,
  });
}

function buildConflictTimeoutError(ep, progress) {
  const blockingLabel = progress?.episodeId || progress?.activeMedia || 'another episode';
  return new Error(`Timed out waiting for Demucs lock (${blockingLabel}) to clear for EP${ep.episodeNumber || ep.id}`);
}

async function waitForSeparationLockClear({
  ep,
  inspectParams,
  initialDecision,
  signal,
  pollIntervalMs,
  waitTimeoutMs,
  onWaiting,
}) {
  let decision = initialDecision;
  const deadline = Date.now() + waitTimeoutMs;
  let unreachableTicks = decision.action === 'unreachable' ? 1 : 0;
  let notifiedWaiting = false;
  const notifyWaitingOnce = (prog) => {
    if (notifiedWaiting) return;
    notifiedWaiting = true;
    onWaiting?.(prog);
  };
  if (decision.action === 'wait') notifyWaitingOnce(decision.progress);

  while (!signal?.aborted) {
    if (unreachableTicks >= 3) return { action: 'retry', progress: null };
    if (Date.now() >= deadline) throw buildConflictTimeoutError(ep, decision.progress);
    const slept = await sleepWithAbort(pollIntervalMs, signal);
    if (!slept || signal?.aborted) break;
    decision = await inspectSeparationConflictOnce(inspectParams);
    if (decision.action === 'unreachable') {
      unreachableTicks += 1;
      continue;
    }
    unreachableTicks = 0;
    if (decision.action !== 'wait') return decision;
    notifyWaitingOnce(decision.progress);
  }

  throw new Error('Demucs separation aborted by user');
}

/**
 * 3. Clean BGM (Demucs AI Vocal Separation) for a Single Episode
 */
export async function runSingleCleanBgm(ep, options = {}, signal = null, ctx = {}) {
  const { activeSeries, seriesId: originSeriesId, refreshSeries, patchEpisode, refreshEpisode, updateRunnerState, setRunnerLiveStats, markEpisodeActive, markEpisodeInactive, isBatchRun = false } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const initialSeriesId = originSeriesId || ep?.seriesId || activeSeries?.id || 'drama_project';
  ep = await hydrateSingleEpisodeIfNeeded(ep, initialSeriesId, {
    needVideo: true,
    signal,
    throwOnNetworkError: Boolean(ep.isSummary || ep.hasVideo),
  });
  const norm = normalizeDubbingOptions(ep, 'clean_bgm', options, { activeSeries, seriesId: originSeriesId });
  const seriesId = norm.seriesId;
  const videoRef = norm.videoPath;

  if (!videoRef) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'no_video' });
  }

  const separationPreset = norm.separationPreset || 'turbo';
  const cleanBgmMode = norm.cleanBgmMode || 'smart';
  const expectsSelective = cleanBgmMode === 'smart' && separationPreset !== 'fight_sfx';
  const hasDemucs = checkEpisodeHasDemucsReady(ep, null, null, separationPreset, options.cleanBgmMode ? cleanBgmMode : null);
  let legacyStemUpgradeReason = null;
  if (hasDemucs && !norm.force) {
    const presetArt = ep?.separationArtifacts?.[separationPreset] || null;
    const knownPureFull = presetArt?.hasPureFullStem === true;
    if (expectsSelective && !knownPureFull) {
      const quickStatus = await getSeparationStatusApi(videoRef, {
        seriesId,
        episodeId: ep.id,
        separationPreset,
        cleanBgmMode,
        signal,
      }).catch(() => null);
      if (quickStatus?.available && quickStatus?.isLegacyStem) {
        legacyStemUpgradeReason = quickStatus.legacyStemWarning ||
          'Cache ចាស់គ្មាន no_vocals_full.wav (no_vocals.wav អាចជា subtitle-hybrid) — ត្រូវរត់ Demucs ឡើងវិញ ១ ដង';
        console.warn(`[Clean BGM 🔇] ⚠️ EP${ep.episodeNumber || ep.id}: ${legacyStemUpgradeReason}`);
      } else {
        return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'already_has_demucs' });
      }
    } else {
      return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'already_has_demucs' });
    }
  }
  let sepJobId = `sep_${ep.id}_${separationPreset}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  try { ctx.updateTrackedJob?.({ videoRef, jobId: sepJobId }); } catch (_) {}
  let adoptedActiveJob = false;
  let adoptedFromGlobal = false;
  let adoptedJobIdKnown = true;
  const modeTag = separationPreset === 'fight_sfx'
    ? ''
    : (cleanBgmMode === 'full' ? ' · Full' : ' · 🎯 Smart');
  const presetLabel = (separationPreset === 'ffmpeg_fast'
    ? '⚡ FFmpeg Instant (5s)'
    : (separationPreset === 'fight_sfx'
      ? '⚔️ Fight SFX Only (កាត់ភ្លេងចិន)'
      : (separationPreset === 'studio' ? '🎧 Studio Quality' : '⚡ Demucs Turbo'))) + modeTag;
  const displayModel = separationPreset === 'ffmpeg_fast'
    ? 'ffmpeg_fast'
    : (separationPreset === 'fight_sfx' ? 'htdemucs (4-stem SFX)' : (options.model || 'htdemucs'));

  markEpisodeActive(ep.id);
  updateRunnerState('clean_bgm', {
    status: 'running',
    currentEpId: ep.id,
    message: `[EP${ep.episodeNumber || ep.id}] កំពុងបិទសំឡេងចិន (${presetLabel})...`,
  });

  const demucsRunStartedAt = Date.now();
  let throttledDemucsProgress = null;
  try {
    setRunnerLiveStats((prev) => ({
      ...prev,
    demucs: {
      ...prev.demucs,
      [ep.id]: {
        percent: 5,
        jobId: sepJobId,
        runStartedAt: demucsRunStartedAt,
        logs: [
          {
            time: new Date().toLocaleTimeString(),
            progress: 5,
            message: legacyStemUpgradeReason
              ? `⚠️ [EP${ep.episodeNumber || ep.id}] ${legacyStemUpgradeReason}`
              : `🎧 [EP${ep.episodeNumber || ep.id}] ចាប់ផ្ដើមបំបែកសំឡេងដើម (${presetLabel} / ${displayModel})...`,
          },
        ],
        message: legacyStemUpgradeReason
          ? `⚠️ Cache ចាស់ (គ្មាន no_vocals_full.wav) — កំពុងរត់ Demucs ១ ដង...`
          : (separationPreset === 'ffmpeg_fast' ? '⚡ FFmpeg Instant Center-Vocal Cut...' : `${presetLabel} Stem Separation...`),
        model: displayModel,
        separationPreset,
        cleanBgmMode,
        legacyStemWarning: legacyStemUpgradeReason || null,
        isDone: false,
        isFailed: false,
      },
    },
  }));

  // 1. Stream real-time worker updates; poll only while the shared SSE stream is disconnected.
  let lastLoggedDemucsPct = -1;

  const pollDemucsProgress = async () => {
    const scoped = await getSeparationProgressApi(videoRef, {
      seriesId,
      episodeId: ep.id,
      separationPreset,
      jobId: sepJobId,
      signal,
    }).catch(() => null);
    if (adoptedFromGlobal && (!scoped || scoped.status === 'idle')) {
      return getSeparationProgressApi('', {
        seriesId,
        episodeId: ep.id,
        separationPreset,
        jobId: sepJobId,
        signal,
      }).catch(() => scoped);
    }
    return scoped;
  };
  const applyDemucsProgressUi = (prog) => {
    if (prog && prog.status !== 'idle') {
        const matches = doesProgressMatchSeparationJob(prog, {
          seriesId,
          episodeId: ep.id,
          separationPreset,
          sepJobId,
          force: norm.force,
          adoptedActiveJob,
          adoptedJobIdKnown,
        });
        if (!matches) return;
        const pct = Math.min(100, Math.max(0, Number(prog.progress || prog.percent || 0)));
        if (pct > 0) {
          updateRunnerState('clean_bgm', {
            progress: pct,
            message: `[EP${ep.episodeNumber || ep.id}] កំពុងបិទសំឡេងចិន (Demucs ${pct}%)...`,
          });
        }

        setRunnerLiveStats((prev) => {
          const prevEp = prev.demucs?.[ep.id] || { logs: [] };
          let mergedLogs = [...(prevEp.logs || [])];

          if (Array.isArray(prog.logs) && prog.logs.length > 0) {
            const seen = new Set(mergedLogs.map((l) => `${l.progress}_${l.message}`));
            for (const sLog of prog.logs) {
              const key = `${sLog.progress}_${sLog.message}`;
              if (!seen.has(key)) {
                mergedLogs.push(sLog);
                seen.add(key);
              }
            }
          } else if (pct > (mergedLogs[mergedLogs.length - 1]?.progress || 0)) {
            mergedLogs.push({
              time: new Date().toLocaleTimeString(),
              progress: pct,
              message: prog.message || `⏳ Demucs Progress: ${pct}%`,
            });
          }

          const isDoneVerified = expectsSelective
            ? isSelectiveCompletionVerified(prog)
            : Boolean(
                prog.status === 'completed' ||
                (prog.isDone && prog.noVocalsUrl) ||
                (pct >= 100 && prog.noVocalsUrl)
              );
          const waitingForSelectivePostProcess = Boolean(
            expectsSelective && !isDoneVerified && (prog.status === 'completed' || prog.isDone || pct >= 100)
          );
          const displayPct = waitingForSelectivePostProcess
            ? 99
            : (pct > 0 ? pct : (prevEp.percent || 5));

          return {
            ...prev,
            demucs: {
              ...prev.demucs,
              [ep.id]: {
                ...prevEp,
                percent: displayPct,
                logs: mergedLogs.slice(-60),
                message: waitingForSelectivePostProcess
                  ? '🎯 កំពុងផ្សំ Selective Clean BGM (រង់ចាំ post-process)...'
                  : (prog.message || `Demucs Separation: ${pct}%`),
                model: prog.model || options.model || 'htdemucs',
                isDone: isDoneVerified,
                isFailed: Boolean(prog.status === 'error' || prog.isFailed),
              },
            },
          };
        });

        if (pct !== lastLoggedDemucsPct && pct > 0) {
          lastLoggedDemucsPct = pct;
          console.log(`[Clean BGM 🔇] EP${ep.episodeNumber || ep.id}: ${pct}% - ${prog.message || 'កំពុងបំបែកសំឡេង Demucs...'}`);
        }
    }
  };
  throttledDemucsProgress = createThrottledProgressDispatcher(applyDemucsProgressUi);
  const handleDemucsProgress = (prog) => {
    if (!prog || prog.status === 'idle') return;
    const pct = Math.min(100, Math.max(0, Number(prog.progress || prog.percent || 0)));
    const isTerminal =
      prog.status === 'completed' ||
      prog.status === 'error' ||
      prog.status === 'failed' ||
      Boolean(prog.isDone || prog.isFailed || pct >= 100);
    throttledDemucsProgress.push(prog, { immediate: isTerminal });
  };

  const triggerSeparateAudioWithLiveProgress = async () => {
    const activePollTimer = subscribeToStepProgress({
      step: 'demucs',
      seriesId,
      episodeId: ep.id,
      minUpdatedAt: Date.now(),
      poll: pollDemucsProgress,
      onProgress: handleDemucsProgress,
    });
    try {
      return await separateAudioApi({
        videoPath: videoRef,
        seriesId,
        episodeId: ep.id,
        separationPreset,
        cleanBgmMode,
        force: norm.force,
        forceDemucs: Boolean(norm.force && !options.remixOnly),
        ...(options.remixOnly ? { remixOnly: true } : {}),
        jobId: sepJobId,
        ...(options.model ? { model: options.model } : {}),
        signal,
      });
    } finally {
      if (activePollTimer) activePollTimer();
    }
  };

  const adoptActiveSeparationJob = (prog, fromGlobal = false) => {
    adoptedActiveJob = true;
    adoptedFromGlobal = Boolean(fromGlobal);
    if (prog?.jobId) {
      sepJobId = String(prog.jobId);
      adoptedJobIdKnown = true;
    } else {
      adoptedJobIdKnown = false;
    }
    console.log(
      `[Clean BGM 🔇] ♻️ 409 Conflict — adopting active Demucs job "${sepJobId}" for EP${ep.episodeNumber || ep.id}`
    );
    handleDemucsProgress(prog);
  };

  const retrySeparateAfterConflict = async () => {
    updateRunnerState('clean_bgm', {
      message: `[EP${ep.episodeNumber || ep.id}] កំពុងបិទសំឡេងចិន (${presetLabel})...`,
    });
    try {
      return await triggerSeparateAudioWithLiveProgress();
    } catch (retryErr) {
      if (signal?.aborted) throw retryErr;
      const isRetryFatal = /memory|alloc_cpu|DefaultCPUAllocator|refused|code 1/i.test(String(retryErr?.message || ''));
      if (isRetryFatal) throw retryErr;
      if (!isSeparationConflictError(retryErr)) {
        console.warn('[DubbingRunner] Separate audio retry POST error, checking progress:', retryErr.message);
        return null;
      }
      const retryInspect = await inspectSeparationConflictOnce({
        videoRef,
        seriesId,
        episodeId: ep.id,
        separationPreset,
        cleanBgmMode,
        force: norm.force,
        signal,
      });
      if (retryInspect.action === 'adopt') {
        adoptActiveSeparationJob(retryInspect.progress, retryInspect.fromGlobal);
        return null;
      }
      throw retryErr;
    }
  };

  const handleSeparationConflict = async (conflictErr) => {
    console.warn('[DubbingRunner] Separate audio returned 409 Conflict, inspecting active separation job:', conflictErr.message);
    const conflictDecision = await resolveSeparationConflict({
      ep,
      seriesId,
      videoRef,
      separationPreset,
      cleanBgmMode,
      force: norm.force,
      signal,
      pollIntervalMs: Number(options.conflictPollIntervalMs) > 0
        ? Number(options.conflictPollIntervalMs)
        : SEPARATION_CONFLICT_POLL_MS,
      waitTimeoutMs: Number(options.conflictWaitTimeoutMs) > 0
        ? Number(options.conflictWaitTimeoutMs)
        : SEPARATION_CONFLICT_WAIT_TIMEOUT_MS,
      onWaiting: (blockingProg) => {
        const blockingLabel = blockingProg?.episodeId || blockingProg?.activeMedia || 'ភាគផ្សេង';
        console.log(
          `[Clean BGM 🔇] ⏳ 409 Conflict — waiting for active Demucs (${blockingLabel}) to finish before starting EP${ep.episodeNumber || ep.id}...`
        );
        updateRunnerState('clean_bgm', {
          message: `[EP${ep.episodeNumber || ep.id}] កំពុងរង់ចាំ Demucs (${blockingLabel}) ចប់សិន...`,
        });
        setRunnerLiveStats((prev) => ({
          ...prev,
          demucs: {
            ...prev.demucs,
            [ep.id]: {
              ...(prev.demucs?.[ep.id] || {}),
              message: `⏳ កំពុងរង់ចាំ Demucs (${blockingLabel}) ចប់សិន...`,
              logs: [
                ...(prev.demucs?.[ep.id]?.logs || []),
                {
                  time: new Date().toLocaleTimeString(),
                  progress: prev.demucs?.[ep.id]?.percent || 5,
                  message: `⏳ កំពុងរង់ចាំ Demucs (${blockingLabel}) ចប់សិន មុនចាប់ផ្ដើម EP${ep.episodeNumber || ep.id}...`,
                },
              ].slice(-60),
            },
          },
        }));
      },
    });

    if (conflictDecision.action === 'adopt') {
      adoptActiveSeparationJob(conflictDecision.progress, conflictDecision.fromGlobal);
      return null;
    }
    if (conflictDecision.action === 'completed') {
      const doneProg = conflictDecision.progress;
      if (doneProg?.jobId) sepJobId = String(doneProg.jobId);
      return {
        success: true,
        noVocalsUrl: doneProg.noVocalsUrl,
        noVocalsPath: doneProg.noVocalsPath,
        separationPreset: doneProg.separationPreset || separationPreset,
        cleanBgmMode: doneProg.cleanBgmMode ?? null,
        selectiveApplied: Boolean(doneProg.selectiveApplied),
        hasPureFullStem: doneProg.hasPureFullStem,
        isLegacyStem: Boolean(doneProg.isLegacyStem),
        legacyStemWarning: doneProg.legacyStemWarning || null,
        jobId: doneProg.jobId || sepJobId,
      };
    }
    return retrySeparateAfterConflict();
  };

  const captureAdoptedJobIdIfNeeded = (prog) => {
    if (!adoptedActiveJob || adoptedJobIdKnown || !prog?.jobId) return;
    if (!isSameEpisodeSeparationJob(prog, { seriesId, episodeId: ep.id, separationPreset })) return;
    sepJobId = String(prog.jobId);
    adoptedJobIdKnown = true;
  };

  let sepRes = null;
  try {
    sepRes = await triggerSeparateAudioWithLiveProgress();
  } catch (err) {
    if (signal?.aborted) {
      await killSeparationApi({ videoPath: videoRef, jobId: sepJobId, seriesId, episodeId: ep.id }).catch(() => {});
      throw err;
    }
    const isFatal = /memory|alloc_cpu|DefaultCPUAllocator|refused|code 1/i.test(String(err?.message || ''));
    if (isFatal) throw err;
    if (isSeparationConflictError(err)) {
      sepRes = await handleSeparationConflict(err);
    } else {
      console.warn('[DubbingRunner] Separate audio initial POST error, checking progress:', err.message);
    }
  }

  // 2. If separateAudioApi returned without success (e.g. adopted active job, transient timeout, or backend reconnect),
  //    keep polling until completed and verify disk cache before failing.
  if (!sepRes?.success || !sepRes?.noVocalsUrl) {
    let idleCount = 0;
    let unreachableCount = 0;
    let selectivePostProcessWaitTicks = 0;
    let hadProgress = adoptedActiveJob;

    const tryRecoverCompletedStemFromDisk = async () => {
      if (norm.force && !hadProgress) return null;
      const diskStatus = await getSeparationStatusApi(videoRef, {
        seriesId,
        episodeId: ep.id,
        separationPreset,
        cleanBgmMode,
        signal,
      }).catch(() => null);
      if (
        diskStatus?.available &&
        diskStatus?.noVocalsUrl &&
        (!diskStatus.separationPreset || diskStatus.separationPreset === separationPreset) &&
        (!norm.force || (diskStatus.jobId && diskStatus.jobId === sepJobId))
      ) {
        if (expectsSelective && !isSelectiveCompletionVerified(diskStatus)) {
          return null;
        }
        return {
          success: true,
          noVocalsUrl: diskStatus.noVocalsUrl,
          noVocalsPath: diskStatus.noVocalsPath,
          separationPreset: diskStatus.separationPreset || separationPreset,
          cleanBgmMode: diskStatus.cleanBgmMode ?? null,
          selectiveApplied: Boolean(diskStatus.selectiveApplied),
          hasPureFullStem: diskStatus.hasPureFullStem,
          isLegacyStem: Boolean(diskStatus.isLegacyStem),
          legacyStemWarning: diskStatus.legacyStemWarning || null,
          jobId: diskStatus.jobId || null,
          recoveredFromDisk: true,
        };
      }
      return null;
    };

    while (!signal?.aborted) {
      const prog = await waitForStepProgress({
        step: 'demucs',
        seriesId,
        episodeId: ep.id,
        timeoutMs: 5000,
        signal,
        poll: pollDemucsProgress,
      });
      if (signal?.aborted) {
        await killSeparationApi({ videoPath: videoRef, jobId: sepJobId, seriesId, episodeId: ep.id }).catch(() => {});
        throw new Error('Demucs separation aborted by user');
      }

      if (prog) {
        unreachableCount = 0;
        captureAdoptedJobIdIfNeeded(prog);
        const isUnscopedIdle = prog.status === 'idle' && !prog.jobId;
        const jobMatches = isUnscopedIdle || doesProgressMatchSeparationJob(prog, {
          seriesId,
          episodeId: ep.id,
          separationPreset,
          sepJobId,
          force: norm.force,
          adoptedActiveJob,
          adoptedJobIdKnown,
        });
        if (!jobMatches) continue;
        const pct = Math.min(100, Math.max(0, Number(prog.progress || prog.percent || 0)));
        if (pct > 0) hadProgress = true;
        handleDemucsProgress(prog);
        updateRunnerState('clean_bgm', {
          progress: expectsSelective && (prog.status === 'completed' || pct >= 100) && !isSelectiveCompletionVerified(prog)
            ? 99
            : pct,
        });

        const progressReachedDone = Boolean(prog.status === 'completed' || prog.isDone || pct >= 100);
        if (expectsSelective) {
          // In Smart mode, progress-only "completed" with full no_vocals.wav is NOT done yet:
          // wait until separation-status confirms cleanBgmMode=smart AND selectiveApplied=true AND selective_clean_bgm.wav.
          if (isSelectiveCompletionVerified(prog)) {
            sepRes = {
              success: true,
              noVocalsUrl: prog.noVocalsUrl,
              noVocalsPath: prog.noVocalsPath,
              separationPreset: prog.separationPreset || separationPreset,
              cleanBgmMode: prog.cleanBgmMode ?? null,
              selectiveApplied: Boolean(prog.selectiveApplied),
              hasPureFullStem: prog.hasPureFullStem,
              isLegacyStem: Boolean(prog.isLegacyStem),
              legacyStemWarning: prog.legacyStemWarning || null,
              jobId: prog.jobId || sepJobId,
            };
            break;
          }
          if (progressReachedDone) {
            const diskStatus = await getSeparationStatusApi(videoRef, {
              seriesId,
              episodeId: ep.id,
              separationPreset,
              cleanBgmMode,
              signal,
            }).catch(() => null);
            if (
              diskStatus?.available &&
              (!diskStatus.separationPreset || diskStatus.separationPreset === separationPreset) &&
              isSelectiveCompletionVerified(diskStatus)
            ) {
              sepRes = {
                success: true,
                noVocalsUrl: diskStatus.noVocalsUrl,
                noVocalsPath: diskStatus.noVocalsPath,
                separationPreset: diskStatus.separationPreset || separationPreset,
                cleanBgmMode: diskStatus.cleanBgmMode ?? null,
                selectiveApplied: Boolean(diskStatus.selectiveApplied),
                hasPureFullStem: diskStatus.hasPureFullStem,
                isLegacyStem: Boolean(diskStatus.isLegacyStem),
                legacyStemWarning: diskStatus.legacyStemWarning || null,
                jobId: diskStatus.jobId || prog.jobId || sepJobId,
                recoveredFromDisk: true,
              };
              break;
            }
            selectivePostProcessWaitTicks += 1;
            const maxSelectiveWaitTicks = Number(options.selectiveWaitMaxTicks) > 0
              ? Number(options.selectiveWaitMaxTicks)
              : 60;
            const selectiveWaitMs = Number(options.selectiveWaitPollMs) > 0
              ? Number(options.selectiveWaitPollMs)
              : 500;
            if (selectivePostProcessWaitTicks >= maxSelectiveWaitTicks) {
              throw new Error('Timed out waiting for Smart selective_clean_bgm.wav post-process to complete');
            }
            await sleepWithAbort(selectiveWaitMs, signal);
            continue;
          }
        } else {
          let outputProgress = prog;
          if (prog.status === 'completed' && !prog.noVocalsUrl) {
            const diskStatus = await getSeparationStatusApi(videoRef, {
              seriesId,
              episodeId: ep.id,
              separationPreset,
              cleanBgmMode,
              signal,
            }).catch(() => null);
            if (diskStatus?.noVocalsUrl) {
              outputProgress = {
                ...diskStatus,
                ...prog,
                noVocalsUrl: prog.noVocalsUrl || diskStatus.noVocalsUrl,
                noVocalsPath: prog.noVocalsPath || diskStatus.noVocalsPath,
                cleanBgmMode: prog.cleanBgmMode ?? diskStatus.cleanBgmMode ?? null,
                selectiveApplied: Boolean(prog.selectiveApplied ?? diskStatus.selectiveApplied),
              };
            }
          }
          const isFinished = Boolean(
            outputProgress.noVocalsUrl &&
            progressReachedDone
          );

          if (isFinished) {
            sepRes = {
              success: true,
              noVocalsUrl: outputProgress.noVocalsUrl,
              noVocalsPath: outputProgress.noVocalsPath,
              separationPreset: outputProgress.separationPreset || prog.separationPreset || separationPreset,
              cleanBgmMode: outputProgress.cleanBgmMode ?? null,
              selectiveApplied: Boolean(outputProgress.selectiveApplied),
              hasPureFullStem: outputProgress.hasPureFullStem,
              isLegacyStem: Boolean(outputProgress.isLegacyStem),
              legacyStemWarning: outputProgress.legacyStemWarning || null,
              jobId: outputProgress.jobId || sepJobId,
            };
            break;
          }
        }
        if (prog.status === 'error' || prog.isFailed) {
          console.error(`[Clean BGM 🔇] ❌ EP${ep.episodeNumber || ep.id} បរាជ័យ:`, prog.error || prog.message);
          throw new Error(prog.error || prog.message || 'Demucs separation failed');
        }
        if (prog.status === 'idle') {
          idleCount++;
          if (hadProgress || idleCount >= 5) {
            const recovered = await tryRecoverCompletedStemFromDisk();
            if (recovered) {
              console.log(`[Clean BGM 🔇] ♻️ EP${ep.episodeNumber || ep.id} recovered completed Clean BGM from disk cache.`);
              sepRes = recovered;
              break;
            }
            console.warn(`[Clean BGM 🔇] Demucs process is idle/stopped for EP${ep.episodeNumber || ep.id}`);
            throw new Error('Demucs process ended unexpectedly (backend temporarily interrupted)');
          }
        } else {
          idleCount = 0;
        }
      } else {
        unreachableCount++;
        if (unreachableCount >= 12) {
          const recovered = await tryRecoverCompletedStemFromDisk();
          if (recovered) {
            sepRes = recovered;
            break;
          }
          throw new Error('Demucs separation endpoint temporarily unreachable');
        }
      }
    }
  }

  // 3. Validate output & preset before marking 100% completed, then refresh episode metadata
  if (!sepRes?.success || !sepRes?.noVocalsUrl) {
    throw new Error(sepRes?.error || 'Demucs separation did not produce a valid Clean BGM output');
  }
  if (sepRes.separationPreset && sepRes.separationPreset !== separationPreset) {
    throw new Error(`Separation preset mismatch: expected "${separationPreset}" but got "${sepRes.separationPreset}"`);
  }
  if (norm.force && sepRes.jobId && sepRes.jobId !== sepJobId) {
    throw new Error(`Separation job mismatch: expected "${sepJobId}" but got "${sepRes.jobId}"`);
  }
  if (expectsSelective && !sepRes.fallbackToFull && !isSelectiveCompletionVerified(sepRes)) {
    throw new Error(
      `Smart Clean BGM completion requires selective_clean_bgm.wav with cleanBgmMode=smart and selectiveApplied=true (got mode=${sepRes.cleanBgmMode}, selectiveApplied=${Boolean(sepRes.selectiveApplied)}, url=${sepRes.noVocalsUrl})`
    );
  }
  const finalCleanBgmMode = sepRes.cleanBgmMode || (
    sepRes.selectiveApplied && String(sepRes.noVocalsUrl || '').includes('selective_clean_bgm.wav')
      ? 'smart'
      : 'full'
  );
  const finalSelectiveApplied = Boolean(sepRes.selectiveApplied);
  const finalLegacyWarning = sepRes.legacyStemWarning || legacyStemUpgradeReason || null;
  if (sepRes.legacyStemWarning) {
    console.warn(`[Clean BGM 🔇] ⚠️ EP${ep.episodeNumber || ep.id}: ${sepRes.legacyStemWarning}`);
  }
  if (typeof patchEpisode === 'function') {
    try {
      patchEpisode(ep.id, (prev) => ({
        isDemucsDone: true,
        hasDemucs: true,
        bgmAudioUrl: sepRes.noVocalsUrl,
        cleanBgmPath: sepRes.noVocalsPath || prev?.cleanBgmPath || null,
        separationPreset,
        cleanBgmMode: finalCleanBgmMode,
        separationPresetsReady: Array.from(new Set([...(prev?.separationPresetsReady || []), separationPreset])),
        separationArtifacts: {
          ...(prev?.separationArtifacts || {}),
          [separationPreset]: {
            bgmAudioUrl: sepRes.noVocalsUrl,
            cleanBgmPath: sepRes.noVocalsPath || null,
            separationPreset,
            cleanBgmMode: finalCleanBgmMode,
            selectiveApplied: finalSelectiveApplied,
            ...(sepRes.hasPureFullStem !== undefined ? { hasPureFullStem: Boolean(sepRes.hasPureFullStem) } : {}),
            ...(sepRes.isLegacyStem !== undefined ? { isLegacyStem: Boolean(sepRes.isLegacyStem) } : {}),
            ...(finalLegacyWarning ? { legacyStemWarning: finalLegacyWarning } : {}),
            completedAt: Date.now(),
          },
        },
      }), { syncWorkspace: true });
    } catch (_) {}
  } else if (typeof refreshEpisode === 'function') {
    await refreshEpisode(ep.id);
  } else if (typeof refreshSeries === 'function') {
    await refreshSeries();
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('demucs-separation-ready', {
        detail: {
          seriesId,
          episodeId: ep.id,
          videoPath: videoRef,
          noVocalsUrl: sepRes.noVocalsUrl,
          separationPreset,
          cleanBgmMode: finalCleanBgmMode,
          selectiveApplied: finalSelectiveApplied,
          hasPureFullStem: sepRes.hasPureFullStem,
          isLegacyStem: Boolean(sepRes.isLegacyStem),
          legacyStemWarning: finalLegacyWarning,
          sfxPreserveIntervals: Array.isArray(sepRes.sfxPreserveIntervals) ? sepRes.sfxPreserveIntervals : [],
        },
      }));
    } catch (_) {}
  }
  console.log(`[Clean BGM 🔇] ✅ EP${ep.episodeNumber || ep.id}: 100% រួចរាល់ (${separationPreset}/${finalCleanBgmMode}, selective=${finalSelectiveApplied}, url=${sepRes.noVocalsUrl})!`);
  setRunnerLiveStats((prev) => ({
    ...prev,
    demucs: {
      ...prev.demucs,
      [ep.id]: {
        ...(prev.demucs?.[ep.id] || {}),
        percent: 100,
        isDone: true,
        isFailed: false,
        cleanBgmMode: finalCleanBgmMode,
        selectiveApplied: finalSelectiveApplied,
        legacyStemWarning: finalLegacyWarning,
        message: sepRes.legacyStemRerunTriggered
          ? 'Clean BGM រួចរាល់ ១០០% (បានបង្កើត no_vocals_full.wav ថ្មី)'
          : 'Clean BGM រួចរាល់ ១០០%',
        logs: [
          ...(prev.demucs?.[ep.id]?.logs || []),
          ...(finalLegacyWarning ? [{
            time: new Date().toLocaleTimeString(),
            progress: 99,
            message: `⚠️ ${finalLegacyWarning}`,
          }] : []),
          {
            time: new Date().toLocaleTimeString(),
            progress: 100,
            message: `🎉 [AudioSeparation] ✅ Clean BGM រួចរាល់ 100% (${finalCleanBgmMode})!`,
          },
        ],
      },
    },
  }));

    return createStepResult({ status: STEP_STATUS.COMPLETED, data: sepRes });
  } finally {
    throttledDemucsProgress?.cancel();
    markEpisodeInactive(ep.id);
    if (!isBatchRun) {
      updateRunnerState('clean_bgm', (prev) => (prev.currentEpId === ep.id ? { ...prev, status: 'idle' } : prev));
    }
  }
}

/**
 * 4B. Auto-Fit Speech Speed for a Single Episode (2-Stage: <= 1.50x natural speed + Smart Ripple on VOICE 1)
 * Keeps consecutive voice clips end-to-end on VOICE 1 (trackRow = 0) with >= 40ms gap and zero word cut-off
 */
export async function runSingleAutoFitSpeed(ep, options = {}, signal = null, ctx = {}) {
  const { activeSeries, seriesId: originSeriesId, refreshSeries, patchEpisode, refreshEpisode, updateRunnerState, setRunnerLiveStats, markEpisodeActive, markEpisodeInactive, onInvalidateRenderedPreviewRef, isBatchRun = false } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const seriesId = originSeriesId || activeSeries?.id || ep.seriesId || 'drama_project';
  const epId = ep.id;

  // Guard: Verify episode has synthesized voice audio before attempting speed fitting
  const hasAudio = checkEpisodeHasAnyVoiceAudio(ep);
  if (!hasAudio) {
    return createStepResult({
      status: STEP_STATUS.SKIPPED,
      reason: 'no_audio',
      error: 'មិនទាន់មានសំឡេងសម្រាប់ Auto-Fit ទេ សូមបង្កើតសំឡេង AI ជាមុនសិន',
    });
  }

  markEpisodeActive(epId);
  updateRunnerState('autofit', {
    status: 'running',
    currentEpId: epId,
    message: `[EP${ep.episodeNumber || epId}] កំពុងពន្លឿនសំឡេង...`,
  });

  try {
    if (signal?.aborted) return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });

    setRunnerLiveStats((prev) => ({
      ...prev,
      autofit: {
        ...prev.autofit,
        [epId]: {
          percent: 15,
          runStartedAt: Date.now(),
          isDone: false,
          isFailed: false,
          message: `⚡ [EP${ep.episodeNumber || epId}] ចាប់ផ្តើមវិភាគសំឡេង...`,
          logs: [{
            time: new Date().toLocaleTimeString(),
            message: `⚡ [EP${ep.episodeNumber || epId}] ចាប់ផ្តើមវិភាគសំឡេងដែលវែងលើស (Red / Trimmed segments)...`,
          }],
        },
      },
    }));

    const res = await autoFitSpeechSpeedApi({
      seriesId,
      episodeId: epId,
      maxSpeed: Math.min(1.25, Math.max(1.0, Number(options.maxSpeed) || 1.25)),
      signal,
    });

    if (res?.success) {
      const speedAdjusted = Number(res.speedAdjustedCount ?? res.fittedCount ?? 0);
      const realigned = Number(res.realignedCount || 0);
      const realignText = realigned > 0 ? ` • តម្រៀប ${realigned} ឃ្លាលើ VOICE 1` : '';
      setRunnerLiveStats((prev) => ({
        ...prev,
        autofit: {
          ...prev.autofit,
          [epId]: {
            percent: 100,
            isDone: true,
            isFailed: false,
            reviewNeeded: Boolean(res.reviewNeeded),
            tooLongCount: Number(res.tooLongCount) || 0,
            remainingOverlapsCount: Number(res.remainingOverlapsCount) || 0,
            shortenedCount: Number(res.shortenedCount) || 0,
            message: res.reviewNeeded ? res.message : `✅ Auto-Fit រួចរាល់: បានពន្លឿន ${speedAdjusted} ឃ្លា${realignText}`,
            logs: Array.isArray(res.logs) && res.logs.length > 0 ? res.logs : [
              {
                time: new Date().toLocaleTimeString(),
                message: `✅ Auto-Fit Speed ជោគជ័យ: បានពន្លឿន ${speedAdjusted} ឃ្លា${realignText}`,
              },
            ],
          },
        },
      }));

      try {
        onInvalidateRenderedPreviewRef?.current?.(epId);
      } catch (_) {}

      try {
        if (typeof patchEpisode === 'function' && Array.isArray(res.segments) && res.segments.length > 0) {
          patchEpisode(epId, {
            scriptData: { segments: res.segments, updatedAt: Date.now() },
            fullAudioUrl: res.fullAudioUrl || null,
            ...(res.reviewNeeded ? { fullAudioPath: null, masterAudioSignature: null } : {}),
            ...(res.fullAudioPath ? { fullAudioPath: res.fullAudioPath } : {}),
            autoFitted: !res.reviewNeeded,
            autoFitClearedForRerun: false,
            autoFitVersion: 'decoded_slots_v1',
            audioGenerated: !res.reviewNeeded,
            audioOutdated: Boolean(res.reviewNeeded),
            isAudioOutdated: Boolean(res.reviewNeeded),
          }, { syncWorkspace: true });
        } else if (typeof refreshEpisode === 'function') {
          await refreshEpisode(epId);
        } else if (typeof refreshSeries === 'function') {
          await refreshSeries();
        }
      } catch (postSyncErr) {
        console.warn(`[DubbingRunner] Auto-fit post-sync warning for EP ${epId} (continuing):`, postSyncErr?.message || postSyncErr);
      }
      return createStepResult({ status: STEP_STATUS.COMPLETED, count: res.fittedCount || 0, data: res });
    }

    setRunnerLiveStats((prev) => ({
      ...prev,
      autofit: {
        ...prev.autofit,
        [epId]: {
          percent: 100,
          isFailed: true,
          isDone: false,
          message: `❌ ${res?.error || 'Auto-fit speed failed'}`,
          logs: [
            { time: new Date().toLocaleTimeString(), message: `❌ ${res?.error || 'Auto-fit speed failed'}` },
          ],
        },
      },
    }));
    return createStepResult({ status: STEP_STATUS.FAILED, error: res?.error || 'Auto-fit speed failed' });
  } catch (err) {
    if (signal?.aborted) return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
    console.error(`[DubbingRunner] Auto-fit speed failed for EP ${epId}:`, err);
    setRunnerLiveStats((prev) => ({
      ...prev,
      autofit: {
        ...prev.autofit,
        [epId]: {
          percent: 100,
          isFailed: true,
          isDone: false,
          message: `❌ បរាជ័យ: ${err.message}`,
          logs: [
            { time: new Date().toLocaleTimeString(), message: `❌ Auto-Fit Error: ${err.message}` },
          ],
        },
      },
    }));
    return createStepResult({ status: STEP_STATUS.FAILED, error: err.message });
  } finally {
    markEpisodeInactive(epId);
    if (!isBatchRun) {
      updateRunnerState('autofit', (prev) => (
        prev.currentEpId === epId && Number(prev.totalEps || 0) <= 1
          ? { ...prev, status: 'idle' }
          : prev
      ));
    }
  }
}

/**
 * 4C. Auto Compact Script for a Single Episode (1-Click Auto Compact: "📝 ខ្លីចំអត្ថន័យ")
 * Calls /api/dubbing/retranslate-all in chunks of 25 segments with style='compact'.
 */
export async function runSingleAutoCompact(ep, options = {}, signal = null, ctx = {}) {
  const { activeSeries, seriesId: originSeriesId, updateRunnerState, setRunnerLiveStats, markEpisodeActive, markEpisodeInactive, refreshSeries, patchEpisode, refreshEpisode, isBatchRun = false } = ctx;
  if (!ep) return createStepResult({ status: STEP_STATUS.FAILED, error: 'No episode provided' });
  const initialSeriesId = originSeriesId || ep?.seriesId || activeSeries?.id || 'drama_project';
  ep = await hydrateSingleEpisodeIfNeeded(ep, initialSeriesId, {
    needSegments: true,
    signal,
    throwOnNetworkError: Boolean(ep.isSummary || checkEpisodeHasScript(ep)),
  });
  const norm = normalizeDubbingOptions(ep, 'translate', options, { activeSeries, seriesId: originSeriesId });
  const seriesId = norm.seriesId;
  const epId = ep.id;

  const allSegments = Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : [];
  const reviewableSegments = allSegments.filter((s) =>
    !s.userAdded && Boolean(String(
      s.originalChineseText || s.chineseText || s.originalText || s.original || s.spokenAudioText ||
      s.originalKhmerText || s.textKh || s.khmerTranslatedText || s.khmerText || s.khmer || ""
    ).trim())
  );
  if (reviewableSegments.length === 0) {
    return createStepResult({ status: STEP_STATUS.SKIPPED, reason: 'no_segments_to_compact' });
  }

  markEpisodeActive(epId);
  updateRunnerState('compact', {
    status: 'running',
    currentEpId: epId,
    message: `[EP${ep.episodeNumber || epId}] កំពុងបម្លែង Script ខ្លីចំអត្ថន័យ...`,
  });

  const count = allSegments.length;

  try {
    if (signal?.aborted) return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
    setRunnerLiveStats?.((prev) => ({
      ...prev,
      compact: { ...(prev?.compact || {}), [epId]: {
        percent: 5,
        stageMessage: `កំពុងពិនិត្យបរិបទភាគទាំងមូល · ${reviewableSegments.length} ឃ្លា...`,
      } },
    }));

    const result = await retranslateAllSegmentsApi({
      segments: allSegments,
      seriesId,
      episodeId: epId,
      options: { style: 'compact', smartReview: true, translationProvider: norm.translationProvider },
      signal,
    });
    if (signal?.aborted) return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
    if (!result?.success || !Array.isArray(result.segments) ||
      result.segments.length !== allSegments.length ||
      result.segments.some((s, idx) => String(s.id) !== String(allSegments[idx].id))) {
      throw new Error('Surgical polish response did not preserve all episode cues');
    }

    const reviewedById = new Map(result.segments.map((s) => [String(s.id), s]));
    const changedCount = Number(result.changedCount) || 0;
    const preservedCount = Number(result.preservedCount) || Math.max(0, count - changedCount);
    const preservedReadyCount = Number(result.preservedReadyCount) || 0;

    setRunnerLiveStats?.((prev) => ({
      ...prev,
      compact: {
        ...(prev?.compact || {}),
        [epId]: {
          percent: 100,
          stageMessage: `បានពិនិត្យ ${result.totalSegments ?? count} ឃ្លា · កែ ${changedCount} · រក្សា ${preservedCount} (TTS ready ${preservedReadyCount})`,
        },
      },
    }));

    const compactedSegments = Array.isArray(ep?.scriptData?.segments)
      ? ep.scriptData.segments.map((s) => reviewedById.get(String(s.id)) || s)
      : null;

    if (typeof patchEpisode === 'function' && Array.isArray(compactedSegments)) {
      try {
        patchEpisode(epId, {
          scriptData: {
            segments: compactedSegments,
            autoCompacted: true,
            updatedAt: Date.now(),
          },
        }, { syncWorkspace: true });
      } catch (_) {}
    } else if (typeof refreshEpisode === 'function') {
      try { await refreshEpisode(epId); } catch (_) {}
    } else if (typeof refreshSeries === 'function') {
      try {
        await refreshSeries();
      } catch (_) {}
    }

    return createStepResult({
      status: STEP_STATUS.COMPLETED,
      totalSegments: Number(result.totalSegments) || count,
      changedCount,
      preservedCount,
      preservedReadyCount,
    });
  } catch (err) {
    if (signal?.aborted) return createStepResult({ status: STEP_STATUS.CANCELLED, reason: 'aborted' });
    console.error(`[DubbingRunner] Auto compact failed for EP ${epId}:`, err);
    return createStepResult({ status: STEP_STATUS.FAILED, error: err.message });
  } finally {
    markEpisodeInactive(epId);
    if (!isBatchRun) {
      updateRunnerState('compact', (prev) => (prev.currentEpId === epId ? { ...prev, status: 'idle' } : prev));
    }
  }
}
