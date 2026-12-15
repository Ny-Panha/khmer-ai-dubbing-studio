import { persistTimelineOperationApi } from '../../services/api.js';
import {
  saveTimelineOperationToLocalStorage,
  recordPendingTimelinePersist,
  clearPendingTimelinePersist,
} from '../../utils/projectStorage.js';
import {
  normalizeEffectConfigKey,
  normalizeVoiceSpeedKey,
  isFilenameCompatibleWithVoice,
} from '../../utils/voiceCacheUtils.js';
import { recomputeSegmentAudioOverrun } from '../../utils/audioSyncUtils.js';
import { getSegmentKhmerText } from '../../utils/canonicalSchemas.js';
export { recomputeSegmentAudioOverrun };

export const FALLBACK_VOICE_CATALOG = {
  provider: 'edge-tts',
  defaultVoice: 'km-KH-PisethNeural',
  voices: [
    {
      id: 'km-KH-PisethNeural',
      displayName: 'Microsoft Edge — ប្រុស (ពិសិដ្ឋ)',
      gender: 'MALE',
      lang: 'km-KH',
      isDefault: true,
    },
    {
      id: 'km-KH-SreymomNeural',
      displayName: 'Microsoft Edge — ស្រី (ស្រីមុំ)',
      gender: 'FEMALE',
      lang: 'km-KH',
      isDefault: false,
    },
  ],
};

// Retry confirmed upstream 429 or transient 1006 empty-stream drops once, never an ambiguous network timeout.
// The pending request belongs to one text revision and one episode.
export async function retryEditedClipTts(
  generate,
  {
    isCurrent,
    onCooldown = () => {},
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
  } = {}
) {
  const readErrCode = (err) => {
    const data = err && err.data ? err.data : null;
    if (err && err.code) return err.code;
    return data ? data.code : null;
  };

  const isTransientStreamDrop = (err, errCode) => {
    const transientCodes = new Set(['TTS_EMPTY_STREAM', 'TTS_BUSY']);
    if (transientCodes.has(errCode)) return true;
    const dataCode = err && err.data ? err.data.code : null;
    return err && err.status === 503 && transientCodes.has(dataCode);
  };

  const isRateLimitedErr = (err, errCode) => {
    if (errCode === 'TTS_RATE_LIMIT') return true;
    const dataCode = err && err.data ? err.data.code : null;
    return err && err.status === 429 && dataCode === 'TTS_RATE_LIMIT';
  };

  const classifyRetryableError = (err) => {
    const errCode = readErrCode(err);
    const rateLimited = isRateLimitedErr(err, errCode);
    const emptyStreamDrop = isTransientStreamDrop(err, errCode);
    const fallbackSeconds = emptyStreamDrop ? 2 : 60;
    const dataRetry = err && err.data ? err.data.retryAfterSec : undefined;
    const errRetry = err ? err.retryAfterSec : undefined;
    const seconds = Number(errRetry ?? dataRetry ?? fallbackSeconds);
    const validWindow = Number.isFinite(seconds) && seconds >= 0 && seconds <= 120;
    return { canRetry: (rateLimited || emptyStreamDrop) && validWindow, seconds };
  };

  const waitCooldown = async (deadline) => {
    while (now() < deadline) {
      if (!isCurrent()) return false;
      await sleep(Math.min(250, Math.max(1, deadline - now())));
    }
    return isCurrent();
  };

  try {
    if (!isCurrent()) return null;
    try {
      return await generate();
    } catch (err) {
      if (!isCurrent()) return null;
      const { canRetry, seconds } = classifyRetryableError(err);
      if (!canRetry) throw err;
      const deadline = now() + Math.max(1000, seconds * 1000) + 250;
      onCooldown(deadline);
      const stillCurrent = await waitCooldown(deadline);
      if (!stillCurrent) return null;
      onCooldown(null);
      return await generate();
    }
  } finally {
    onCooldown(null);
  }
}

const isCustomClipSpeed = (spd) => {
  if (spd === undefined || spd === null || spd === '') return false;
  if (typeof spd === 'string') {
    const norm = spd.trim().toLowerCase().replace(/x$/, '');
    const defaultTokens = new Set(['', 'normal', 'default', '+0%', '-0%', '0%']);
    if (defaultTokens.has(norm)) return false;
    const parsed = Number(norm);
    return Number.isFinite(parsed) ? Math.abs(parsed - 1) > 1e-6 : true;
  }
  if (typeof spd === 'number') {
    return !Number.isFinite(spd) || Math.abs(spd - 1) > 1e-6;
  }
  return true;
};

export { isCustomClipSpeed };

export function firstTruthy(...values) {
  for (const val of values) {
    if (val) return val;
  }
  return null;
}

export function firstDefined(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

export function firstFiniteNumber(...values) {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

export function resolveProjectName(selectedVideo, scriptData) {
  const fileLabel = firstTruthy(selectedVideo?.fileName, selectedVideo?.name, selectedVideo?.title);
  if (fileLabel) return String(fileLabel).replace(/\.[^/.]+$/, '').trim();
  const idLabel = firstTruthy(selectedVideo?.videoId, selectedVideo?.id);
  if (idLabel) return String(idLabel).replace(/\.[^/.]+$/, '').replace(/_source$/, '').trim();
  if (scriptData?.title) return scriptData.title.trim();
  return 'drama_project';
}

export function resolveVideoId(selectedVideo) {
  return firstTruthy(selectedVideo?.videoId, selectedVideo?.id, selectedVideo?.filename);
}

export function resolveSegmentIndex(segments, segIdOrIndex, targetIndex = null, matchUid = false) {
  if (!Array.isArray(segments)) return -1;
  if (typeof targetIndex === 'number' && targetIndex >= 0 && targetIndex < segments.length) {
    return targetIndex;
  }
  const targetStr = String(segIdOrIndex);
  return segments.findIndex((seg, idx) => {
    if (matchUid && seg?._uid && String(seg._uid) === targetStr) return true;
    return seg?.id === segIdOrIndex || idx === segIdOrIndex || String(seg?.id) === targetStr || String(idx) === targetStr;
  });
}

export function resolveVoiceAppearance(voiceId) {
  const isFemale = String(voiceId || '').toLowerCase().includes('sreymom');
  return {
    isFemale,
    voiceLabel: isFemale ? 'ស្រីមុំ (Sreymom)' : 'ពិសិដ្ឋ (Piseth)',
    avatar: isFemale ? '👩' : '👨',
    badgeColor: isFemale ? '#ec4899' : '#38bdf8',
  };
}

export function resolveSegmentVoiceId(seg, fallbackVoiceId = null) {
  const explicit = firstTruthy(seg?.voiceOverride, seg?.khmerVoiceId, seg?.voiceId, seg?.voice, seg?.actualVoiceId);
  if (explicit) return explicit;
  if (fallbackVoiceId) return fallbackVoiceId;
  return seg?.speakerGender === 'FEMALE' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
}

export function resolveEffectiveDelivery(seg) {
  const deliveryType = seg?.deliveryType || 'out_loud';
  const defaultEffect = deliveryType === 'inner_thought' ? 'inner_thought_reverb' : 'none';
  const audioEffect = seg?.audioEffect || defaultEffect;
  return { deliveryType, audioEffect };
}

export function buildVoiceVariantEntry({
  voiceId,
  actualVoiceId,
  audioUrl,
  audioFile,
  audioPath,
  audioDurationSec,
  audioStartSec,
  audioEndSec,
  finalAudioDuration,
  speed,
  appliedSpeed,
  audioFileSpeed,
  autoStretch,
  autoFitted,
  autoStretched,
  pitch,
  deliveryType,
  audioEffect,
  effectConfig = null,
  text,
  textHash = null,
  audioSignature = null,
  provenanceVerified = true,
}) {
  return {
    voiceId,
    actualVoiceId: actualVoiceId || voiceId,
    audioUrl,
    audioFile,
    audioPath,
    audioDurationSec,
    ...(audioStartSec !== undefined ? { audioStartSec } : {}),
    ...(audioEndSec !== undefined ? { audioEndSec } : {}),
    ...(finalAudioDuration !== undefined ? { finalAudioDuration } : {}),
    speed,
    ...(appliedSpeed !== undefined ? { appliedSpeed } : {}),
    ...(audioFileSpeed !== undefined ? { audioFileSpeed } : {}),
    ...(autoStretch !== undefined ? { autoStretch: Boolean(autoStretch) } : {}),
    ...(autoFitted !== undefined ? { autoFitted: Boolean(autoFitted) } : {}),
    ...(autoStretched !== undefined ? { autoStretched: Boolean(autoStretched) } : {}),
    pitch: pitch || '+0Hz',
    deliveryType,
    audioEffect,
    effectConfig,
    effectConfigKey: normalizeEffectConfigKey(deliveryType, audioEffect, effectConfig),
    text,
    ...(textHash !== undefined ? { textHash } : {}),
    ...(audioSignature ? { audioSignature } : {}),
    provenanceVerified: Boolean(provenanceVerified),
    timestamp: Date.now(),
  };
}

export function addCacheBuster(url) {
  if (!url) return null;
  return url.includes('?t=') ? url : `${url}?t=${Date.now()}`;
}

export function replaceCacheBuster(url) {
  if (!url) return null;
  return `${url.split('?')[0]}?t=${Date.now()}`;
}

export function safeSaveTimelineLocalStorage(seriesId, episodeId, payload) {
  if (!seriesId || !episodeId) return false;
  try {
    saveTimelineOperationToLocalStorage(seriesId, episodeId, payload);
    return true;
  } catch (err) {
    console.warn('[useAudioDubbing] localStorage save notice:', err?.message || err);
    return false;
  }
}

export function safePersistTimelineUpdate(seriesId, episodeId, segments, contextLabel = 'useAudioDubbing', options = {}) {
  if (!seriesId || !episodeId) return Promise.resolve(null);
  const updatedAt = Number(options.updatedAt) || Date.now();
  const pendingKey = options.pendingKey || `${seriesId}:${episodeId}:segments`;
  recordPendingTimelinePersist({
    seriesId,
    episodeId,
    pendingKey,
    operation: 'update_segments',
    segments,
    updatedAt,
  });
  return persistTimelineOperationApi({
    seriesId,
    episodeId,
    operation: 'update_segments',
    segments,
    updatedAt,
    keepalive: Boolean(options.keepalive),
  })
    .then((res) => {
      clearPendingTimelinePersist(seriesId, episodeId, updatedAt, pendingKey);
      return res;
    })
    .catch((err) => {
      console.warn(`[${contextLabel}] Background timeline persist notice:`, err?.message || err);
      return null;
    });
}

/**
 * Reliably persist a compact single-segment patch (`< 2 KB`) with `keepalive: true` and
 * pending-write crash/refresh recovery so refresh or episode switch never drops clip edits.
 */
export function persistSegmentPatchReliably({
  seriesId,
  episodeId,
  seg,
  segIdx = 0,
  patch,
  updatedAt = Date.now(),
  contextLabel = 'useAudioDubbing',
  setScriptData = null,
  scriptDataRef = null,
  isScopeCurrent = null,
} = {}) {
  if (!seriesId || !episodeId || !seg || !patch || typeof patch !== 'object') {
    return Promise.resolve(null);
  }
  const segPendingId = seg._uid || seg.id || seg.segmentId || segIdx;
  const pendingKey = `${seriesId}:${episodeId}:seg:${segPendingId}`;
  recordPendingTimelinePersist({
    seriesId,
    episodeId,
    pendingKey,
    operation: 'patch_segment',
    segmentId: seg.id ?? seg.segmentId,
    segmentUid: seg._uid || null,
    segmentIndex: typeof segIdx === 'number' ? segIdx : null,
    patch,
    updatedAt,
  });
  return persistTimelineOperationApi({
    seriesId,
    episodeId,
    operation: 'patch_segment',
    segmentId: seg.id ?? seg.segmentId,
    segmentUid: seg._uid || null,
    segmentIndex: typeof segIdx === 'number' ? segIdx : null,
    patch,
    keepalive: true,
  })
    .then((res) => {
      clearPendingTimelinePersist(seriesId, episodeId, updatedAt, pendingKey);
      const stillInScope = typeof isScopeCurrent === 'function' ? Boolean(isScopeCurrent()) : true;
      if (res?.updatedAt && stillInScope) {
        if (scriptDataRef?.current) {
          scriptDataRef.current = {
            ...scriptDataRef.current,
            updatedAt: Math.max(Number(scriptDataRef.current.updatedAt || 0), res.updatedAt),
          };
        }
        if (typeof setScriptData === 'function') {
          setScriptData((prev) => (
            prev ? { ...prev, updatedAt: Math.max(Number(prev.updatedAt || 0), res.updatedAt) } : prev
          ));
        }
      }
      return res;
    })
    .catch((err) => {
      console.warn(`[${contextLabel}] Background segment patch notice:`, err?.message || err);
      return null;
    });
}

export function resolveNumericSpeed(val) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
  const s = String(val ?? 'normal').trim().toLowerCase();
  const presets = { normal: 1.0, fast: 1.25, slow: 0.75 };
  if (presets[s]) return presets[s];
  const num = Number(s.replace(/x$/i, ''));
  return Number.isFinite(num) && num > 0 ? num : 1.0;
}

export function resolveSegmentRawAudioFields(seg, targetVoiceId) {
  const matches = seg?.rawVoiceId === targetVoiceId && isFilenameCompatibleWithVoice(seg?.rawAudioPath, targetVoiceId);
  return {
    rawAudioPath: matches ? seg.rawAudioPath : null,
    rawAudioFile: matches ? seg.rawAudioFile : null,
    rawVoiceId: matches ? seg.rawVoiceId : null,
  };
}

function isDeliveryVoiceCompatible(variant, activeVoiceId) {
  if (variant.voiceId !== activeVoiceId) return false;
  if (variant.actualVoiceId && variant.actualVoiceId !== activeVoiceId) return false;
  const mediaRef = firstTruthy(variant.audioFile, variant.audioPath, variant.audioUrl);
  return isFilenameCompatibleWithVoice(mediaRef, activeVoiceId);
}

export function isVerifiedDeliveryCacheHit(cachedTargetVariant, criteria) {
  if (!cachedTargetVariant?.audioUrl || cachedTargetVariant.provenanceVerified !== true) return false;
  if (String(cachedTargetVariant.text || '').trim() !== criteria.currentKhmerText) return false;
  if (!isDeliveryVoiceCompatible(cachedTargetVariant, criteria.activeVoiceId)) return false;
  if (normalizeVoiceSpeedKey(cachedTargetVariant.speed) !== normalizeVoiceSpeedKey(criteria.activeSpeed)) return false;
  if (String(cachedTargetVariant.pitch || '+0Hz') !== String(criteria.pitch || '+0Hz')) return false;
  const expectedKey = normalizeEffectConfigKey(criteria.nextDelivery, criteria.audioEffect, criteria.effectConfig);
  const cachedKey = firstTruthy(
    cachedTargetVariant.effectConfigKey,
    normalizeEffectConfigKey(criteria.nextDelivery, criteria.audioEffect, cachedTargetVariant.effectConfig || null)
  );
  return cachedKey === expectedKey;
}

export function readSegmentKhmerText(seg) {
  return getSegmentKhmerText(seg);
}
