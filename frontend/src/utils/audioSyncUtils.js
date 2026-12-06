import { parseTimeToSeconds } from './timestampUtils.js';
import { getSegmentSpeedDraftPreviewKey } from './sliderDraftPreview.js';
import { resolveMediaUrl } from './mediaUrls.js';
import { isSegmentMuted, isSegmentSkipTts, getSegmentKhmerText } from './canonicalSchemas.js';

export const ACOUSTIC_SAFETY_CUSHION_SEC = 0.045; // 45ms acoustic safety cushion (within 35ms–50ms)
export const MIN_ACOUSTIC_SAFETY_CUSHION_SEC = 0.035; // 35ms hard floor protecting Khmer aspirated consonants (ក ខ ច ឆ ត ថ ប ផ ស)

export const CLIP_SPEED_MIN = 0.5;
export const CLIP_SPEED_MAX = 2.0;
export const CLIP_SPEED_STEP = 0.05;
export const CLIP_SPEED_PRESETS = [
  { label: '0.75x', val: 0.75 },
  { label: '1.0x', val: 1.0 },
  { label: '1.25x', val: 1.25 },
  { label: '1.30x', val: 1.3 },
  { label: '1.35x', val: 1.35 },
  { label: '1.40x', val: 1.4 },
  { label: '1.45x', val: 1.45 },
  { label: '1.50x', val: 1.5 },
  { label: '1.60x', val: 1.6 },
  { label: '1.70x', val: 1.7 },
  { label: '1.80x', val: 1.8 },
];

export function stepClipSpeed(currentSpeed, delta = CLIP_SPEED_STEP) {
  const base = Number(currentSpeed);
  const safeBase = Number.isFinite(base) && base > 0 ? base : 1.0;
  const stepDelta = Number(delta);
  const safeDelta = Number.isFinite(stepDelta) ? stepDelta : 0;
  const stepped = Math.round((safeBase + safeDelta) * 100) / 100;
  return Number(Math.min(CLIP_SPEED_MAX, Math.max(CLIP_SPEED_MIN, stepped)).toFixed(2));
}

export function normalizeKhmerVolume(value, fallback = 1) {
  if (value === null || value === undefined || value === '') return fallback;
  const volume = Number(value);
  return Number.isFinite(volume) ? Math.min(3, Math.max(0, volume)) : fallback;
}

export function resolveSegmentAudioUrl(segment, seriesId = null, episodeId = null) {
  const ref = [segment?.audioUrl, segment?.rawAudioPath, segment?.audioPath, segment?.rawAudioFile, segment?.audioFile]
    .find((value) => typeof value === 'string' && value.trim());
  if (!ref) return null;

  const value = ref.trim();
  if (/^https?:\/\//i.test(value)) return resolveMediaUrl(value);

  const normalized = value.replace(/\\/g, '/');
  const uploadsMarker = normalized.toLowerCase().lastIndexOf('/uploads/');
  if (uploadsMarker >= 0) return resolveMediaUrl(normalized.slice(uploadsMarker));
  if (normalized.toLowerCase().startsWith('/uploads/')) return resolveMediaUrl(normalized);
  if (/^[a-z]:\//i.test(normalized)) return null;
  if (normalized.startsWith('/')) return null;
  if (normalized.startsWith('uploads/')) return resolveMediaUrl(`/${normalized}`);

  if (seriesId && episodeId && !normalized.includes('/')) {
    return resolveMediaUrl(`/uploads/projects/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/audio/${normalized}`);
  }
  if (seriesId && episodeId && normalized.startsWith('audio/')) {
    return resolveMediaUrl(`/uploads/projects/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/${normalized}`);
  }
  return resolveMediaUrl(`/uploads/${normalized}`);
}

export function getEpisodeAudioPlaybackPlan({
  audioBaked = false,
  segments = [],
  audioGenerated = false,
  fullAudioUrl = null,
  seriesId = null,
  episodeId = null,
} = {}) {
  if (audioBaked) return { mode: 'baked', segmentAudioUrls: [] };
  const activeSegments = (Array.isArray(segments) ? segments : [])
    .filter((segment) => !isSegmentMuted(segment));
  const isNonSpeechSegment = (segment) => Boolean(
    isSegmentSkipTts(segment) ||
    segment?.ttsStatus === 'empty_text'
  );
  const spokenSegments = activeSegments.filter((segment) => {
    if (isNonSpeechSegment(segment)) return false;
    const text = getSegmentKhmerText(segment) || String(segment?.text || '').trim();
    const hasAudioRef = Boolean(
      segment?.audioUrl || segment?.audioPath || segment?.audioFile || segment?.rawAudioPath || segment?.rawAudioFile
    );
    return Boolean(text || hasAudioRef || Number(segment?.audioDurationSec) > 0 || Number(segment?.finalAudioDuration) > 0);
  });
  const hasMissingSegmentAudio = activeSegments.some((segment) => segment?.audioFileMissing);
  const segmentAudioUrls = activeSegments
    .filter((segment) => !segment?.audioFileMissing)
    .map((segment) => ({ segment, url: resolveSegmentAudioUrl(segment, seriesId, episodeId) }))
    .filter(({ url }) => url);
  const validSpokenSegments = spokenSegments
    .filter((segment) => !segment?.audioFileMissing && Boolean(resolveSegmentAudioUrl(segment, seriesId, episodeId)));
  const hasUnlinkedSpokenSegments = spokenSegments.length > 0 && validSpokenSegments.length < spokenSegments.length;
  const hasMasterNarration = Boolean(fullAudioUrl) && (Boolean(audioGenerated) || Boolean(fullAudioUrl));

  // Prefer Master Narration (fullAudioUrl) whenever it exists and any spoken segment is missing/unlinked
  // so Studio Live Preview matches Export 100% instead of playing 2/123 clips and silencing the other 121.
  if (hasMasterNarration && (hasMissingSegmentAudio || hasUnlinkedSpokenSegments)) {
    return { mode: 'master', audioUrl: fullAudioUrl, segmentAudioUrls: [] };
  }
  if (segmentAudioUrls.length > 0) return { mode: 'segments', segmentAudioUrls };
  if (hasMasterNarration) return { mode: 'master', audioUrl: fullAudioUrl, segmentAudioUrls: [] };
  return { mode: 'silent', segmentAudioUrls: [] };
}

export function shouldPreferMasterNarration({
  fullAudioUrl = null,
  audioOutdated = false,
  segments = [],
  audioBaked = false,
} = {}) {
  if (!fullAudioUrl || audioOutdated || audioBaked) return false;
  return !(Array.isArray(segments) && segments.some((segment) => segment?.audioOutdated || segment?.speedPending));
}

export function playAudioElement(audio, { muted = false, volume, playbackRate } = {}) {
  if (!audio || typeof audio.play !== 'function') return null;
  audio.muted = Boolean(muted);
  if (Number.isFinite(volume)) audio.volume = Math.min(1, Math.max(0, volume));
  if ('preservesPitch' in audio) audio.preservesPitch = true;
  if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
  if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
  if (Number.isFinite(playbackRate) && playbackRate > 0) audio.playbackRate = playbackRate;
  return audio.play();
}

export function startSegmentAudioAtOffset(audio, activeItem, expectedOffset, playOptions = {}) {
  if (!audio || !Number.isFinite(expectedOffset)) return null;

  const naturalStart = Math.abs(expectedOffset) <= 0.055;
  const resetTolerance = naturalStart ? 0.02 : 0.04;
  const currentTime = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
  const needsReset = audio.ended || (naturalStart
    ? currentTime > expectedOffset + resetTolerance
    : Math.abs(currentTime - expectedOffset) > 0.035);

  if (needsReset && audio.readyState >= 1 && !audio.seeking) {
    const maxPosition = Number.isFinite(audio.duration) && audio.duration > 0
      ? Math.max(0, audio.duration - 0.02)
      : expectedOffset;
    try {
      audio.currentTime = Math.max(0, Math.min(expectedOffset, maxPosition));
    } catch (error) {
      console.warn('Segment audio start seek notice:', error);
    }
  }

  if (activeItem) activeItem.hasEnded = false;
  return playAudioElement(audio, playOptions);
}

export function getSegmentRelativePlaybackRate(speed, fileSpeed = 1) {
  const sourceSpeed = Number(fileSpeed);
  // 'normal' / empty speed means "keep the file's own baked speed" (relative rate 1.0), never slow down a 1.18x file.
  const isDefaultSpeed = speed === 'normal' || speed === 'default' || speed === undefined || speed === null || speed === '';
  const requestedSpeed = isDefaultSpeed
    ? sourceSpeed
    : (speed === 'slow' ? 0.75 : (speed === 'fast' ? 1.25 : Number(speed)));
  if (!Number.isFinite(requestedSpeed) || requestedSpeed <= 0 ||
      !Number.isFinite(sourceSpeed) || sourceSpeed <= 0) {
    return 1;
  }
  return Math.min(4, Math.max(0.25, requestedSpeed / sourceSpeed));
}

export function mergeSegmentSpeedAudioResult(currentSegment, speedResult) {
  if (!currentSegment || !speedResult) return currentSegment;

  const audioFields = [
    'audioUrl',
    'audioPath',
    'audioFile',
    'audioFileName',
    'rawAudioPath',
    'rawAudioFile',
    'audioFileSpeed',
    'audioFileDurationSec',
    'baseAudioDurationSec',
    'rawAudioDurationSec',
    'naturalAudioDuration',
    'audioDurationSec',
    'audioDuration',
    'finalAudioDuration',
    'originalAudioDuration',
    'rawAudioDur',
    'speed',
    'appliedSpeed',
    'speedPending',
    'audioOutdated',
    'textStatus',
  ];
  const merged = { ...currentSegment };
  for (const field of audioFields) {
    if (speedResult[field] !== undefined) merged[field] = speedResult[field];
  }

  const responseStart = Number(speedResult.audioStartSec);
  const responseEnd = Number(speedResult.audioEndSec);
  const responseDuration = Number.isFinite(responseStart) && Number.isFinite(responseEnd) && responseEnd > responseStart
    ? responseEnd - responseStart
    : Number(speedResult.finalAudioDuration || speedResult.audioDurationSec || speedResult.audioDuration);
  const currentStart = Number(currentSegment.audioStartSec ?? currentSegment.startSec);
  if (Number.isFinite(currentStart) && Number.isFinite(responseDuration) && responseDuration > 0) {
    merged.audioEndSec = Number((currentStart + responseDuration).toFixed(3));
  }

  const previousFileSpeed = Number(currentSegment.audioFileSpeed || currentSegment.appliedSpeed || 1);
  const nextFileSpeed = Number(speedResult.audioFileSpeed || speedResult.appliedSpeed || previousFileSpeed);
  const offsetScale = previousFileSpeed / nextFileSpeed;
  for (const field of ['audioOffset', 'audioTrimStartSec', 'audioTrimEndSec']) {
    const currentValue = Number(currentSegment[field]);
    if (Number.isFinite(currentValue) && Number.isFinite(offsetScale) && offsetScale > 0) {
      merged[field] = Number((currentValue * offsetScale).toFixed(4));
    }
  }

  return merged;
}

export function applySegmentSpeedDrafts(segments, drafts) {
  if (!Array.isArray(segments) || !(drafts instanceof Map) || drafts.size === 0) return segments;
  return segments.map((segment, index) => {
    const previewSpeed = drafts.get(getSegmentSpeedDraftPreviewKey(segment, index));
    if (!Number.isFinite(previewSpeed)) return segment;
    return { ...segment, speed: previewSpeed, speedPending: true };
  });
}

export function requiresPitchPreservingHtmlPlayback(segment) {
  const fileSpeed = Number(segment?.audioFileSpeed ?? segment?.appliedSpeed ?? 1);
  const requestedSpeed = Number(segment?.speed ?? segment?.appliedSpeed ?? fileSpeed);
  return Boolean(
    segment?.speedPending ||
    (Number.isFinite(fileSpeed) && fileSpeed > 0 &&
      Number.isFinite(requestedSpeed) && requestedSpeed > 0 &&
      Math.abs(requestedSpeed - fileSpeed) > 0.005)
  );
}

export function getSegmentPlaybackEnginePlan(segments, isEnabled, isSupported) {
  const allSegments = Array.isArray(segments) ? segments : [];
  if (!isEnabled || !isSupported) {
    return { useWebAudio: false, webAudioSegments: [], htmlAudioSegments: allSegments };
  }

  const webAudioSegments = [];
  const htmlAudioSegments = [];
  for (const segment of allSegments) {
    (requiresPitchPreservingHtmlPlayback(segment) ? htmlAudioSegments : webAudioSegments).push(segment);
  }
  return { useWebAudio: true, webAudioSegments, htmlAudioSegments };
}

export function shouldUseHtmlAudioFallback(enginePlan, audioContextState) {
  return Boolean(!enginePlan?.useWebAudio || audioContextState !== 'running');
}

export function isSegmentPlaybackWindowActive(now, start, end, lookaheadSec = 0.035) {
  if (![now, start, end, lookaheadSec].every(Number.isFinite) || end <= start || lookaheadSec < 0) {
    return false;
  }
  return now >= start - lookaheadSec && now < end;
}

/**
 * Scan decoded Web Audio PCM channel buffers to locate the exact leading silence
 * duration (dead Edge TTS padding) while preserving an acoustic safety cushion
 * (default 45ms, floor >= 35ms) so initial aspirated Khmer consonants
 * (ក ខ ច ឆ ត ថ ប ផ ស) never clip or sound choppy.
 *
 * @param {Array<Float32Array|Array<number>>} channels
 * @param {number} sampleRate
 * @param {Object} [options]
 * @returns {number} Seconds to skip at playback start (0 .. maxSkipSec)
 */
export function findLeadingSilenceFromChannels(channels, sampleRate, options = {}) {
  const {
    threshold = 0.003,
    maxScanSec = 0.65,
    minSilenceSec = 0.075,
    cushionSec = ACOUSTIC_SAFETY_CUSHION_SEC,
    maxSkipSec = 0.35,
  } = options;

  if (!Array.isArray(channels) || channels.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return 0;
  }

  let scanLen = Math.floor(sampleRate * maxScanSec);
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    if (!ch || typeof ch.length !== 'number') return 0;
    if (ch.length < scanLen) scanLen = ch.length;
  }
  if (scanLen <= 0) return 0;

  let firstSoundIdx = -1;
  for (let i = 0; i < scanLen; i++) {
    for (let c = 0; c < channels.length; c++) {
      if (Math.abs(channels[c][i]) >= threshold) {
        firstSoundIdx = i;
        break;
      }
    }
    if (firstSoundIdx !== -1) break;
  }

  if (firstSoundIdx === -1) return 0;

  const safeCushion = Math.max(MIN_ACOUSTIC_SAFETY_CUSHION_SEC, Number(cushionSec) || ACOUSTIC_SAFETY_CUSHION_SEC);
  const onsetSec = firstSoundIdx / sampleRate;
  if (onsetSec <= minSilenceSec) return 0;

  const skip = Math.min(maxSkipSec, Math.max(0, onsetSec - safeCushion));
  return parseFloat(skip.toFixed(3));
}

/**
 * Scan decoded Web Audio PCM channel buffers from the end to find trailing dead silence
 * while preserving an acoustic safety cushion (default 45ms, floor >= 35ms) so final
 * Khmer syllables and tail consonants never cut off abruptly.
 *
 * @param {Array<Float32Array|Array<number>>} channels
 * @param {number} sampleRate
 * @param {Object} [options]
 * @returns {number} Trailing dead silence seconds safe to trim (0 if within cushion)
 */
export function findTrailingSilenceFromChannels(channels, sampleRate, options = {}) {
  const {
    threshold = 0.003,
    maxScanSec = 1.2,
    minSilenceSec = 0.090,
    cushionSec = ACOUSTIC_SAFETY_CUSHION_SEC,
  } = options;

  if (!Array.isArray(channels) || channels.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return 0;
  }

  let totalLen = Infinity;
  for (let c = 0; c < channels.length; c++) {
    const ch = channels[c];
    if (!ch || typeof ch.length !== 'number') return 0;
    if (ch.length < totalLen) totalLen = ch.length;
  }
  if (!Number.isFinite(totalLen) || totalLen <= 0) return 0;

  const scanStart = Math.max(0, totalLen - Math.floor(sampleRate * maxScanSec));
  let lastSoundIdx = -1;
  for (let i = totalLen - 1; i >= scanStart; i--) {
    for (let c = 0; c < channels.length; c++) {
      if (Math.abs(channels[c][i]) >= threshold) {
        lastSoundIdx = i;
        break;
      }
    }
    if (lastSoundIdx !== -1) break;
  }

  if (lastSoundIdx === -1) return 0;

  const safeCushion = Math.max(MIN_ACOUSTIC_SAFETY_CUSHION_SEC, Number(cushionSec) || ACOUSTIC_SAFETY_CUSHION_SEC);
  const trailingSec = (totalLen - 1 - lastSoundIdx) / sampleRate;
  if (trailingSec <= minSilenceSec) return 0;

  return parseFloat(Math.max(0, trailingSec - safeCushion).toFixed(3));
}

/**
 * Compute playback window, source file seek offset, and end limit for a segment audio element.
 * Incorporates detected leading-silence trimming ONLY when playing from offset 0
 * (never shifts split right-slices or user-trimmed left edges) and pre-rolls playback
 * start by lookaheadSec to compensate browser <audio>.play() audio-pipeline latency.
 *
 * @param {Object} params
 * @param {Object} params.seg
 * @param {number} params.now
 * @param {number|null} [params.audioDuration]
 * @param {number} [params.detectedLeadSkipSec=0]
 * @param {number} [params.lookaheadSec=0.035]
 */
export function computeSegmentAudioSyncTarget({
  seg,
  now,
  audioDuration = null,
  detectedLeadSkipSec = 0,
  lookaheadSec = 0.035,
  playbackRate = 1,
}) {
  const segStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
    ? seg.audioStartSec
    : (typeof seg.startSec === 'number' && !isNaN(seg.startSec)
      ? seg.startSec
      : parseTimeToSeconds(seg.audioStart ?? seg.start, 0));

  const segDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
    ? seg.finalAudioDuration
    : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0)
      ? seg.audioDuration
      : ((typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec))
        ? seg.audioDurationSec
        : 2.5));

  const safePlaybackRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const trueAudioDuration = (Number.isFinite(audioDuration) && audioDuration > 0.2)
    ? audioDuration
    : ((typeof seg.audioFileDurationSec === 'number' && seg.audioFileDurationSec > 0)
      ? seg.audioFileDurationSec
      : ((typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0)
        ? seg.originalAudioDuration
        : ((typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0) ? seg.rawAudioDur : segDur * safePlaybackRate)));

  const isTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
  const effectiveSegEnd = (isTrimmed && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > segStart + 0.05)
    ? seg.audioEndSec
    : (segStart + (trueAudioDuration / safePlaybackRate));

  const rawOffset = (typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset)) ? seg.audioOffset : 0;
  // Compare offset against real media file duration when loaded; when unloaded on a trimmed split slice,
  // avoid misclassifying valid right-slice offsets (where audioOffset >= slice duration) as stale.
  const offsetGuardDur = (Number.isFinite(audioDuration) && audioDuration > 0.2)
    ? audioDuration
    : (isTrimmed && rawOffset > 0 ? (rawOffset + segDur) : segDur);
  const segAudioOffset = (offsetGuardDur > 0 && rawOffset >= offsetGuardDur) ? 0 : Math.max(0, rawOffset);

  const safeDetectedSkip = (Number.isFinite(detectedLeadSkipSec) && detectedLeadSkipSec > 0) ? detectedLeadSkipSec : 0;
  const autoLeadTrim = (segAudioOffset === 0 && !seg.userTrimmed && safeDetectedSkip > 0)
    ? safeDetectedSkip
    : 0;

  const baseStartOffset = parseFloat((segAudioOffset + autoLeadTrim).toFixed(3));
  const elapsed = Math.max(0, (Number.isFinite(now) ? now : 0) - segStart);
  const expectedOffset = parseFloat((baseStartOffset + (elapsed * safePlaybackRate)).toFixed(3));

  let clipLen = null;
  if (isTrimmed && typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec) && seg.audioDurationSec > 0) {
    clipLen = seg.audioDurationSec * safePlaybackRate;
  } else if (isTrimmed && typeof seg.audioEndSec === 'number' && typeof seg.audioStartSec === 'number' && seg.audioEndSec > seg.audioStartSec) {
    clipLen = (seg.audioEndSec - seg.audioStartSec) * safePlaybackRate;
  }

  const segAudioEndLimit = clipLen !== null
    ? parseFloat((baseStartOffset + clipLen).toFixed(3))
    : null;

  const safeLookahead = Number.isFinite(lookaheadSec) && lookaheadSec >= 0 ? lookaheadSec : 0.035;
  const safeNow = Number.isFinite(now) ? now : 0;
  const inRange = safeNow >= (segStart - safeLookahead) && safeNow < effectiveSegEnd;

  return {
    segStart,
    segDur,
    trueAudioDuration,
    isTrimmed,
    effectiveSegEnd,
    segAudioOffset,
    autoLeadTrim,
    baseStartOffset,
    expectedOffset,
    segAudioEndLimit,
    inRange,
  };
}
