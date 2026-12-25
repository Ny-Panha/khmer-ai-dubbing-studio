/**
 * Khmer AI Neural TTS & Demucs Vocal Separation Audio API
 * DragonDub AI Studio - Frontend Services
 */

import { parseResponseJson, fetchInteractiveApi, fetchResilientGet } from './client.js';

const interactiveTtsInFlight = new Map();
const INTERACTIVE_TTS_SAFETY_TIMEOUT_MS = 45000;

// Single-flight for an identical request. One deadline includes response-body
// parsing; never retry a POST automatically after an ambiguous timeout.
function requestInteractiveTts(payload, signal, timeoutMs = INTERACTIVE_TTS_SAFETY_TIMEOUT_MS) {
  const cancelledError = () => Object.assign(new Error('TTS request superseded'), { code: 'TTS_CANCELLED' });
  if (signal?.aborted) return Promise.reject(cancelledError());
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : INTERACTIVE_TTS_SAFETY_TIMEOUT_MS;

  let entry = interactiveTtsInFlight.get(payload);
  if (entry?.controller.signal.aborted) {
    interactiveTtsInFlight.delete(payload);
    entry = null;
  }
  if (!entry) {
    const controller = new AbortController();
    let timedOut = false;
    const request = (async () => {
      const timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, effectiveTimeoutMs);
      try {
        const res = await fetchInteractiveApi('/api/generate-audio', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload, signal: controller.signal,
        });
        const data = await parseResponseJson(res, 'Failed to generate single audio segment');
        return data.segment;
      } catch (err) {
        if (timedOut) {
          const timeoutSec = Math.round(effectiveTimeoutMs / 1000);
          throw Object.assign(
            new Error(`សេវាបង្កើតសំឡេងឆ្លើយតបយឺត — សូមសាកម្ដងទៀត (${timeoutSec}s)`),
            { code: 'TTS_TIMEOUT' }
          );
        }
        if (controller.signal.aborted || err.name === 'AbortError') throw cancelledError();
        throw err;
      } finally {
        clearTimeout(timeout);
      }
    })();
    entry = { controller, request, subscribers: 0, settled: false };
    interactiveTtsInFlight.set(payload, entry);
    const clear = () => {
      entry.settled = true;
      if (interactiveTtsInFlight.get(payload) === entry) interactiveTtsInFlight.delete(payload);
    };
    request.then(clear, clear);
  }

  entry.subscribers += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      entry.subscribers -= 1;
      if (entry.subscribers === 0 && !entry.settled) entry.controller.abort();
      if (error) reject(error); else resolve(value);
    };
    const onAbort = () => finish(cancelledError());
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    entry.request.then((value) => finish(null, value), (error) => finish(error));
  });
}

/**
 * Fetch verified supported TTS voices from backend
 */
export async function fetchTtsVoices() {
  const res = await fetchResilientGet('/api/tts/voices');
  return await parseResponseJson(res, 'Failed to fetch supported TTS voices');
}

/**
 * Generate real short voice preview audio from backend
 * @param {Object} params
 * @param {string} params.text
 * @param {string} [params.voiceId='km']
 * @param {string} [params.speed='normal']
 */
export async function previewVoiceApi({ text, voiceId = 'km-KH-PisethNeural', speed = 'normal' }) {
  const res = await fetchInteractiveApi('/api/tts/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voiceId, speed }),
  });
  return await parseResponseJson(res, 'Failed to generate voice preview');
}

/**
 * Generate Khmer Speech Audio via TTS API (Microsoft Edge Neural TTS)
 * @param {Array|Object} params - segments array OR { segments, voiceId, speed, seriesId, episodeId }
 */
export async function generateAudioApi(params) {
  const isObject = !Array.isArray(params) && typeof params === 'object';
  const segments = isObject ? params.segments : params;
  const voiceId = isObject ? (params.voiceId || 'km-KH-PisethNeural') : 'km-KH-PisethNeural';
  // Always generate & cache batch TTS at 1.0x base speed; speed changes preview instantly via playbackRate & export via FFmpeg atempo
  const speed = 'normal';
  const speakerMap = isObject ? (params.speakerMap || {}) : {};
  const projectName = isObject ? params.projectName : undefined;
  const videoId = isObject ? params.videoId : undefined;
  const seriesId = isObject ? params.seriesId : undefined;
  const episodeId = isObject ? params.episodeId : undefined;
  const forceRegen = isObject && params.forceRegen !== undefined ? Boolean(params.forceRegen) : false;
  const autoShortenOverflow = isObject && params.autoShortenOverflow !== undefined ? params.autoShortenOverflow : undefined;
  const disableAiAutoShorten = isObject && params.disableAiAutoShorten !== undefined ? Boolean(params.disableAiAutoShorten) : undefined;
  const isZeroGemini = isObject && params.isZeroGemini !== undefined ? Boolean(params.isZeroGemini) : undefined;
  const episodeConcurrency = isObject && Number.isFinite(Number(params.episodeConcurrency)) && Number(params.episodeConcurrency) > 0
    ? Math.floor(Number(params.episodeConcurrency))
    : undefined;
  const signal = isObject ? params.signal : undefined;

  const res = await fetch('/api/generate-audio', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(signal ? { signal } : {}),
    body: JSON.stringify({
      segments,
      voiceId,
      speakerMap,
      projectName,
      videoId,
      seriesId,
      episodeId,
      fitScriptSlots: params?.fitScriptSlots,
      forceRegen,
      autoShortenOverflow,
      disableAiAutoShorten,
      isZeroGemini,
      ...(episodeConcurrency ? { episodeConcurrency } : {}),
    }),
  });

  const data = await parseResponseJson(res, 'Failed to generate audio speech with TTS').catch(error => {
    // Review is a saved, partial result. Keep the fitted cues and invalidate the old master.
    if (res.ok && error.data?.placementChecked && error.data.reviewNeeded) return error.data;
    throw error;
  });

  return {
    success: data.success !== false,
    alreadyCompleted: Boolean(data.alreadyCompleted),
    placementChecked: data.placementChecked,
    reviewNeeded: data.reviewNeeded,
    reviewCues: data.reviewCues,
    autoFitRuntime: data.autoFitRuntime,
    masterAudioSignature: data.masterAudioSignature,
    updatedAt: data.updatedAt,
    masterSyncPending: data.masterSyncPending,
    summaryMessage: data.summaryMessage,
    projectName: data.projectName,
    seriesId: data.seriesId || seriesId,
    episodeId: data.episodeId || episodeId,
    voiceId: data.voiceId || voiceId,
    speed: data.speed || speed,
    fullAudioPath: data.fullAudioPath,
    fullAudioUrl: data.fullAudioUrl,
    segments: data.segments,
    failedCount: Number(data.failedCount || 0),
    skippedEmptyCount: Number(data.skippedEmptyCount || 0),
    validCount: Number(data.validCount || 0),
    telemetry: data.telemetry,
    error: data.error,
  };
}

/**
 * Regenerate TTS audio for a single segment
 * @param {Object} segment 
 * @param {string|Object} [options='normal'] - speed string or { speed, voiceId, projectName, videoId, seriesId, episodeId }
 */
export async function generateSingleSegmentAudio(segment, options = {}) {
  const rawText = segment?.khmer || segment?.khmerText || segment?.khmerTranslatedText || segment?.text || '';
  if (!rawText || !String(rawText).trim()) {
    const segNum = segment?.index || segment?.id || '';
    const err = new Error(segNum ? `Segment #${segNum} គ្មានអត្ថបទខ្មែរទេ — សូមបកប្រែ ឬវាយអត្ថបទសិន` : 'គ្មានអត្ថបទខ្មែរទេ — សូមបកប្រែ ឬវាយអត្ថបទសិន');
    err.status = 400;
    throw err;
  }
  const isObj = typeof options === 'object' && options !== null;
  const hasOptSpeed = isObj
    ? (options.speed !== undefined && options.speed !== null && options.speed !== '')
    : (options !== undefined && options !== null && options !== '');
  const speed = hasOptSpeed
    ? (isObj ? options.speed : options)
    : (segment?.userCustomSpeed && segment?.speed !== undefined && segment?.speed !== null && segment?.speed !== '' ? segment.speed : undefined);
  const userCustomSpeed = isObj && options.userCustomSpeed !== undefined ? Boolean(options.userCustomSpeed) : undefined;
  const autoStretch = isObj && options.autoStretch !== undefined ? Boolean(options.autoStretch) : undefined;
  const maxSpeed = isObj && options.maxSpeed !== undefined && Number.isFinite(Number(options.maxSpeed))
    ? Number(options.maxSpeed)
    : undefined;
  const voiceId = (isObj && options.voiceId) || segment?.voiceOverride || segment?.khmerVoiceId || segment?.voiceId || segment?.voice || 'km-KH-PisethNeural';
  const projectName = isObj ? (options.projectName || segment.projectName) : segment.projectName;
  const videoId = isObj ? (options.videoId || segment.videoId) : segment.videoId;
  const seriesId = isObj ? (options.seriesId || segment.seriesId) : segment.seriesId;
  const episodeId = isObj ? (options.episodeId || segment.episodeId) : segment.episodeId;
  const deliveryType = isObj ? (options.deliveryType || segment.deliveryType || 'out_loud') : (segment.deliveryType || 'out_loud');
  const audioEffect = isObj ? (options.audioEffect || segment.audioEffect || (deliveryType === 'inner_thought' ? 'inner_thought_reverb' : 'none')) : (segment.audioEffect || 'none');
  const deliveryOverride = isObj && options.deliveryOverride !== undefined ? options.deliveryOverride : Boolean(segment.deliveryOverride);
  const effectConfig = isObj ? (options.effectConfig || segment.effectConfig) : segment.effectConfig;
  const forceRegen = isObj && options.forceRegen !== undefined ? Boolean(options.forceRegen) : false;
  const preserveTrim = isObj && options.preserveTrim !== undefined ? Boolean(options.preserveTrim) : undefined;
  const interactive = isObj && options.interactive === true;
  const timeoutMs = isObj && typeof options.timeoutMs === 'number'
    ? options.timeoutMs
    : INTERACTIVE_TTS_SAFETY_TIMEOUT_MS;
  const maxAttempts = isObj && typeof options.maxAttempts === 'number' ? options.maxAttempts : 2;
  const signal = isObj ? options.signal : undefined;
  const voiceSwitch = isObj && options.voiceSwitch === true;
  const skipPeerDiskScan = isObj ? Boolean(options.skipPeerDiskScan) : false;
  const sharedAudioFiles = isObj && Array.isArray(options.sharedAudioFiles) ? options.sharedAudioFiles : undefined;
  const speakerUpdate = isObj && options.speakerUpdate && typeof options.speakerUpdate === 'object' ? options.speakerUpdate : undefined;

  // Re-generating text, speed or delivery must not silently become a manual
  // character-voice override. Explicit switches still request forceVoice.
  const forceVoice = Boolean((isObj && options.forceVoice === true) || speakerUpdate ||
    segment?.voiceOverride || segment?.userOverridden || segment?.manualCharacterOverridden ||
    segment?.voiceAssignmentSource === 'manual');
  const payload = JSON.stringify({
    segment: {
      ...segment,
      voice: voiceId,
      voiceId,
      khmerVoiceId: voiceId,
      deliveryType,
      audioEffect,
      deliveryOverride,
      effectConfig,
      audioOutdated: true,
      seriesId,
      episodeId,
    },
    ...(speed !== undefined ? { speed } : {}),
    ...(userCustomSpeed !== undefined ? { userCustomSpeed } : {}),
    ...(autoStretch !== undefined ? { autoStretch } : {}),
    ...(maxSpeed !== undefined ? { maxSpeed } : {}),
    ...(skipPeerDiskScan ? { skipPeerDiskScan: true } : {}),
    ...(preserveTrim !== undefined ? { preserveTrim } : {}),
    ...(isObj && options.interactive === false ? { interactive: false } : (interactive ? { interactive: true } : {})),
    ...(sharedAudioFiles ? { sharedAudioFiles } : {}),
    ...(speakerUpdate ? { speakerUpdate } : {}),
    ...(voiceSwitch ? { voiceSwitch: true } : {}),
    voiceId,
    forceVoice,
    deliveryType,
    audioEffect,
    deliveryOverride,
    effectConfig,
    projectName,
    videoId,
    seriesId,
    episodeId,
    forceRegen,
  });

  if (interactive) return requestInteractiveTts(payload, signal, timeoutMs);

  // Safe retry for transient 502 / ECONNRESET during server reload with configurable timeout
  let res = null;
  let lastErr = null;
  const cancelledError = () => Object.assign(new Error('TTS request superseded'), {
    name: 'AbortError',
    code: 'TTS_CANCELLED',
  });
  const waitBeforeRetry = (delayMs = 1500) => new Promise((resolve, reject) => {
    const safeDelay = Math.max(500, Math.min(8000, Number(delayMs) || 1500));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, safeDelay);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(cancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const isRetryableHttpStatus = (status) => status === 502 || status === 503 || status === 504;
  let data = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw cancelledError();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    signal?.addEventListener('abort', onExternalAbort, { once: true });
    try {
      res = await fetchInteractiveApi('/api/generate-audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        signal: controller.signal,
      });
      if (!isRetryableHttpStatus(res.status)) {
        data = await parseResponseJson(res, 'Failed to generate single audio segment');
        clearTimeout(timeoutId);
        break;
      }
      clearTimeout(timeoutId);
    } catch (err) {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onExternalAbort);
      if (signal?.aborted) throw cancelledError();
      lastErr = err;
      if (attempt + 1 < maxAttempts) {
        await waitBeforeRetry(1500);
        continue;
      }
      if (err.name === 'AbortError') {
        throw new Error(`TTS request timed out after ${(timeoutMs / 1000).toFixed(0)}s`);
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
    }
    if (attempt + 1 < maxAttempts && isRetryableHttpStatus(res.status)) {
      const retryAfterSec = Number(res.headers?.get?.('Retry-After'));
      const retryDelayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 2000;
      await waitBeforeRetry(retryDelayMs);
    }
  }

  if (signal?.aborted) throw cancelledError();
  if (!res) {
    if (lastErr) {
      if (lastErr.name === 'AbortError') {
        throw new Error(`TTS request timed out after ${(timeoutMs / 1000).toFixed(0)}s`);
      }
      throw lastErr;
    }
    throw new Error('Failed to generate single audio segment: No response received from server');
  }

  if (!data) {
    data = await parseResponseJson(res, 'Failed to generate single audio segment');
  }
  if (signal?.aborted) throw cancelledError();
  return data.segment;
}

export async function updateSegmentSpeedApi({ seriesId, episodeId, segmentId, segmentUid, speed, metadataOnly = true }) {
  const res = await fetchInteractiveApi('/api/audio/segment-speed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId, segmentId, segmentUid, speed, metadataOnly }),
  });
  return await parseResponseJson(res, 'Failed to update clip speed');
}

/**
 * Trigger AI Vocal Separation (Demucs Turbo / Studio / FFmpeg Instant Clean BGM) for a single episode or video
 */
export async function separateAudioApi({ videoPath, seriesId = null, episodeId = null, twoStems = 'vocals', model, separationPreset = 'turbo', cleanBgmMode = 'smart', force = false, forceDemucs = null, remixOnly = false, jobId = null, signal } = {}) {
  const effectiveForce = Boolean(force);
  const effectiveForceDemucs = forceDemucs !== null && forceDemucs !== undefined
    ? Boolean(forceDemucs)
    : Boolean(effectiveForce && !remixOnly);
  const payload = {
    videoPath,
    seriesId,
    episodeId,
    twoStems,
    separationPreset,
    cleanBgmMode,
    force: effectiveForce,
    ...(effectiveForceDemucs ? { forceDemucs: true } : {}),
    ...(remixOnly ? { remixOnly: true } : {}),
  };
  if (model) {
    payload.model = model;
  }
  if (jobId) {
    payload.jobId = jobId;
  }
  const res = await fetchInteractiveApi('/api/audio/separate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return await parseResponseJson(res, 'Failed to trigger audio separation');
}

/**
 * Poll AI Vocal Separation progress for a given videoPath
 */
export async function getSeparationProgressApi(videoPath, { seriesId = null, episodeId = null, separationPreset = null, jobId = null, signal } = {}) {
  const params = new URLSearchParams({ videoPath: videoPath || '' });
  if (seriesId) params.set('seriesId', seriesId);
  if (episodeId) params.set('episodeId', episodeId);
  if (separationPreset) params.set('separationPreset', separationPreset);
  if (jobId) params.set('jobId', jobId);
  const res = await fetchResilientGet(
    `/api/audio/separation-progress?${params.toString()}`,
    { signal },
    { retryDelaysMs: [350] }
  );
  return await parseResponseJson(res, 'Failed to get separation progress');
}

/**
 * Check AI Vocal Separation final status for a given videoPath
 */
export async function getSeparationStatusApi(videoPath, { seriesId = null, episodeId = null, separationPreset = null, cleanBgmMode = null, signal } = {}) {
  const res = await fetchInteractiveApi('/api/audio/separation-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoPath,
      seriesId,
      episodeId,
      ...(separationPreset ? { separationPreset } : {}),
      ...(cleanBgmMode ? { cleanBgmMode } : {}),
    }),
    signal,
  });
  return await parseResponseJson(res, 'Failed to check separation status');
}

/**
 * Kill active AI Vocal Separation process
 */
export async function killSeparationApi({ videoPath = '', jobId = '', seriesId = null, episodeId = null } = {}) {
  const res = await fetchInteractiveApi('/api/audio/separate-kill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoPath, jobId, seriesId, episodeId }),
  });
  return await parseResponseJson(res, 'Failed to kill separation');
}

/**
 * Auto-Fit Speech Speed (2-Stage: up to 1.50x natural speed + Smart Ripple on VOICE 1)
 */
export async function autoFitSpeechSpeedApi({
  seriesId,
  episodeId,
  maxSpeed = 1.5,
  targetSegmentIds = null,
  segments = null,
  totalDuration = null,
  signal = null,
  timeoutMs = 120000,
} = {}) {
  const payload = { seriesId, episodeId, maxSpeed, targetSegmentIds, segments };
  if (Number.isFinite(Number(totalDuration)) && Number(totalDuration) > 0) {
    payload.totalDuration = Number(totalDuration);
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
    } else if (typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const effectiveTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : 120000;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  try {
    const res = await fetch('/api/audio/autofit-speed', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return await parseResponseJson(res, 'Failed to auto-fit speech speed');
  } catch (err) {
    if (timedOut) {
      if (seriesId && episodeId) {
        fetchInteractiveApi('/api/audio/autofit-kill', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seriesId, episodeId }),
        }).catch(() => {});
      }
      throw new Error(`Auto-Fit request timed out after ${Math.round(effectiveTimeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Scan audio pitch (F0) per segment to classify boy/girl/uncertain.
 * Auto-prefers Step 4 vocals.wav stem on backend; falls back to original video/audio.
 * Supports both Studio (with optional segments + videoPath/videoUrl) and Batch ({ seriesId, episodeId }).
 * User-triggered only (never auto-run).
 */
export async function scanSpeakerGenderApi({
  seriesId,
  episodeId,
  segments = null,
  videoPath = null,
  videoUrl = null,
  signal = null,
} = {}) {
  const resolvedVideoPath = videoPath || videoUrl || null;
  const payload = {
    seriesId,
    episodeId,
    ...(resolvedVideoPath ? { videoPath: resolvedVideoPath } : {}),
    ...(videoUrl ? { videoUrl } : {}),
    ...(Array.isArray(segments) && segments.length > 0 ? { segments } : {}),
  };
  const res = await fetchInteractiveApi('/api/audio/speaker-gender-scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
  return await parseResponseJson(res, 'Failed to scan speaker gender');
}

/**
 * Poll active speaker gender pitch scan progress for an episode.
 */
export async function getSpeakerGenderScanProgressApi({ seriesId, episodeId, signal = null } = {}) {
  const params = new URLSearchParams();
  if (seriesId) params.set('seriesId', seriesId);
  if (episodeId) params.set('episodeId', episodeId);
  const res = await fetchResilientGet(`/api/audio/speaker-gender-scan/progress?${params.toString()}`, {
    ...(signal ? { signal } : {}),
  });
  return await parseResponseJson(res, 'Failed to get speaker gender scan progress');
}

/**
 * Stop an active speaker gender pitch scan immediately.
 */
export async function stopSpeakerGenderScanApi({ seriesId, episodeId } = {}) {
  const res = await fetchInteractiveApi('/api/audio/speaker-gender-scan/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ seriesId, episodeId }),
  });
  return await parseResponseJson(res, 'Failed to stop speaker gender scan');
}

