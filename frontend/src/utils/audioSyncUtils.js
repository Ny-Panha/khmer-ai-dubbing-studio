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

function safeDecodeScopeUrl(val) {
  if (typeof val !== 'string') return '';
  try {
    return val.includes('%') ? decodeURIComponent(val) : val;
  } catch (_err) {
    return val;
  }
}

function normalizeScopeToken(val) {
  return safeDecodeScopeUrl(String(val || ''))
    .trim()
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uD800-\uDFFF]/g, '')
    .replace(/[/\\?%*:|"<>~#&!$;^{}`\s]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .toLowerCase();
}

export function isAudioUrlForEpisodeScope(url, seriesId = null, episodeId = null) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const norm = safeDecodeScopeUrl(trimmed).split('?')[0].split('#')[0].replace(/\\/g, '/');

  if (seriesId) {
    const projMatch = norm.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/i);
    if (projMatch && projMatch[1]) {
      if (normalizeScopeToken(projMatch[1]) !== normalizeScopeToken(seriesId)) {
        return false;
      }
    }
  }

  if (episodeId) {
    const epMatch = norm.match(/(?:^|\/)episodes\/([^/]+)(?:\/|$)/i);
    if (epMatch && epMatch[1]) {
      if (normalizeScopeToken(epMatch[1]) !== normalizeScopeToken(episodeId)) {
        return false;
      }
    }
  }

  return true;
}

function getGeneratedVoiceId(audioRef) {
  const filename = String(audioRef || '').split(/[?#]/, 1)[0].replace(/\\/g, '/').split('/').pop() || '';
  const match = filename.match(/(?:^|_)(km-KH-[A-Za-z0-9]+Neural)(?=_|\.|$)/i);
  return match?.[1]?.toLowerCase() || null;
}

function selectVoiceMatchingAudioRef(segment, candidates) {
  const expectedVoiceId = [segment?.voiceOverride, segment?.voiceId, segment?.khmerVoiceId, segment?.voice]
    .find((value) => typeof value === 'string' && /^km-KH-[A-Za-z0-9]+Neural$/i.test(value.trim()));
  const firstVoiceId = getGeneratedVoiceId(candidates[0]);
  if (!expectedVoiceId || !firstVoiceId || firstVoiceId === expectedVoiceId.toLowerCase()) {
    return candidates[0];
  }
  const expectedLower = expectedVoiceId.toLowerCase();
  const directMatch = [segment?.audioPath, segment?.audioFile]
    .find((value) => getGeneratedVoiceId(value) === expectedLower);
  if (directMatch) return directMatch;

  const verifiedVariant = Object.values(segment?.voiceAudioVariants || {}).find((item) =>
    item?.provenanceVerified === true &&
    String(item.voiceId || item.actualVoiceId || '').toLowerCase() === expectedLower
  );
  const variantRef = verifiedVariant?.audioUrl || verifiedVariant?.audioPath || verifiedVariant?.audioFile;
  return variantRef && getGeneratedVoiceId(variantRef) === expectedLower ? variantRef : null;
}

function getCurrentVoiceVariantAudioRef(segment, audioRef) {
  const fileVoiceId = getGeneratedVoiceId(segment?.audioFileName);
  const activeRefVoiceId = getGeneratedVoiceId(audioRef);
  if (!fileVoiceId || fileVoiceId === activeRefVoiceId) return null;
  const expectedVoiceId = [segment?.voiceOverride, segment?.voiceId, segment?.khmerVoiceId, segment?.voice]
    .find((value) => typeof value === 'string' && /^km-KH-[A-Za-z0-9]+Neural$/i.test(value.trim()));
  // Never let a stale audioFileName override an active audioUrl that already matches
  // the segment's current voiceId (e.g. instant cache-hit voice switch A -> B -> A),
  // unless the active file itself is marked missing on disk.
  if (!segment?.audioFileMissing && expectedVoiceId && activeRefVoiceId === expectedVoiceId.toLowerCase()) {
    return null;
  }
  const variant = Object.values(segment?.voiceAudioVariants || {}).find((item) =>
    item?.provenanceVerified === true &&
    String(item.voiceId || item.actualVoiceId || '').toLowerCase() === fileVoiceId
  );
  const variantRef = variant?.audioUrl || variant?.audioPath || variant?.audioFile;
  return getGeneratedVoiceId(variantRef) === fileVoiceId ? variantRef : null;
}

function needsSlotReview(segment) {
  return segment?.slotPlacementBlocked || segment?.autoFitStatus === 'too_long' || segment?.autoFitStatus === 'review';
}

export function resolveSegmentAudioUrl(segment, seriesId = null, episodeId = null) {
  if (needsSlotReview(segment)) return null;
  const candidates = [segment?.audioUrl, segment?.audioPath, segment?.audioFile, segment?.rawAudioPath, segment?.rawAudioFile]
    .filter((value) => typeof value === 'string' && value.trim());
  if (candidates.length === 0) return null;

  const variantRef = getCurrentVoiceVariantAudioRef(segment, candidates[0]);
  const ref = variantRef || selectVoiceMatchingAudioRef(segment, candidates);
  if (!ref) return null;
  const value = ref.trim();
  let resolvedUrl = null;
  if (/^https?:\/\//i.test(value)) {
    resolvedUrl = resolveMediaUrl(value);
  } else {
    const normalized = value.replace(/\\/g, '/');
    const uploadsMarker = normalized.toLowerCase().lastIndexOf('/uploads/');
    if (uploadsMarker >= 0) resolvedUrl = resolveMediaUrl(normalized.slice(uploadsMarker));
    else if (normalized.toLowerCase().startsWith('/uploads/')) resolvedUrl = resolveMediaUrl(normalized);
    else if (/^[a-z]:\//i.test(normalized)) return null;
    else if (normalized.startsWith('/')) return null;
    else if (normalized.startsWith('uploads/')) resolvedUrl = resolveMediaUrl(`/${normalized}`);
    else if (seriesId && episodeId && !normalized.includes('/')) {
      resolvedUrl = resolveMediaUrl(`/uploads/projects/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/audio/${normalized}`);
    } else if (seriesId && episodeId && normalized.startsWith('audio/')) {
      resolvedUrl = resolveMediaUrl(`/uploads/projects/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/${normalized}`);
    } else {
      resolvedUrl = resolveMediaUrl(`/uploads/${normalized}`);
    }
  }

  if (!resolvedUrl || !isAudioUrlForEpisodeScope(resolvedUrl, seriesId, episodeId)) {
    return null;
  }
  return resolvedUrl;
}

export function isSegmentAudioOutdated(segment) {
  return Boolean(segment && (segment.audioOutdated === true || segment.ttsStatus === 'outdated'));
}

export function getEpisodeAudioPlaybackPlan({
  audioBaked = false,
  segments = [],
  audioGenerated = false,
  audioOutdated = false,
  isAudioOutdated = false,
  masterAudioStale = false,
  masterAudioSignature = undefined,
  expectedMasterSignature = undefined,
  fullAudioUrl = null,
  seriesId = null,
  episodeId = null,
} = {}) {
  if (audioBaked) return { mode: 'baked', segmentAudioUrls: [] };
  const activeSegments = (Array.isArray(segments) ? segments : [])
    .filter((segment) => !isSegmentMuted(segment));
  const reviewCues = activeSegments.filter(needsSlotReview);
  const reviewMeta = reviewCues.length ? { reviewCueIds: reviewCues.map(s => s.id) } : {};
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
  const hasOutdatedSpokenSegments = spokenSegments.some(isSegmentAudioOutdated);
  const hasMissingSegmentAudio = activeSegments.some((segment) =>
    segment?.audioFileMissing && !resolveSegmentAudioUrl(segment, seriesId, episodeId)
  );
  const segmentAudioUrls = activeSegments
    .filter((segment) => !isSegmentAudioOutdated(segment))
    .map((segment) => ({ segment, url: resolveSegmentAudioUrl(segment, seriesId, episodeId) }))
    .filter(({ url }) => url);
  const validSpokenSegments = spokenSegments
    .filter((segment) => !isSegmentAudioOutdated(segment) && Boolean(resolveSegmentAudioUrl(segment, seriesId, episodeId)));
  const hasUnlinkedSpokenSegments = spokenSegments.length > 0 && validSpokenSegments.length < spokenSegments.length;
  // Never play a stale or cross-series master narration file
  const scopedFullAudioUrl = (fullAudioUrl && isAudioUrlForEpisodeScope(fullAudioUrl, seriesId, episodeId))
    ? fullAudioUrl
    : null;
  const isMasterOutdated = Boolean(audioOutdated || isAudioOutdated || masterAudioStale || hasOutdatedSpokenSegments || reviewCues.length > 0 || masterAudioSignature === null || (expectedMasterSignature && masterAudioSignature !== expectedMasterSignature));
  const hasMasterNarration = !isMasterOutdated && Boolean(scopedFullAudioUrl) && (Boolean(audioGenerated) || Boolean(scopedFullAudioUrl));
  if (hasMasterNarration && /[?&]slotVerified=1(?:&|$)/.test(scopedFullAudioUrl) && !activeSegments.some(s => s.speedPending)) {
    return { mode: 'master', audioUrl: scopedFullAudioUrl, segmentAudioUrls: [], ...reviewMeta };
  }

  // Prefer Master Narration (fullAudioUrl) whenever it exists and any spoken segment is missing/unlinked
  // so Studio Live Preview matches Export 100% instead of playing 2/123 clips and silencing the other 121.
  if (hasMasterNarration && (hasMissingSegmentAudio || hasUnlinkedSpokenSegments)) {
    return { mode: 'master', audioUrl: scopedFullAudioUrl, segmentAudioUrls: [], ...reviewMeta };
  }
  if (segmentAudioUrls.length > 0) return { mode: 'segments', segmentAudioUrls, ...reviewMeta };
  if (hasMasterNarration) return { mode: 'master', audioUrl: scopedFullAudioUrl, segmentAudioUrls: [], ...reviewMeta };
  return { mode: 'silent', segmentAudioUrls: [], ...reviewMeta };
}

export function shouldLoadSegmentAudioUrl(url, failedUrls) {
  return Boolean(url && !failedUrls?.has(url));
}

export function shouldPreferMasterNarration(options = {}) {
  const {
    fullAudioUrl,
    audioBaked = false,
    audioOutdated = false,
    isAudioOutdated = false,
    masterAudioStale = false,
    masterAudioSignature,
    expectedMasterSignature,
    segments = [],
  } = options;
  if (
    !fullAudioUrl ||
    audioBaked ||
    audioOutdated ||
    isAudioOutdated ||
    masterAudioStale ||
    masterAudioSignature === null ||
    (expectedMasterSignature && masterAudioSignature !== expectedMasterSignature) ||
    (Array.isArray(segments) && segments.some((segment) => isSegmentAudioOutdated(segment) || segment?.speedPending))
  ) return false;
  return getEpisodeAudioPlaybackPlan(options).mode === 'master';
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

export function getSegmentRelativePlaybackRateForSegment(segment) {
  if (!segment || typeof segment !== 'object') return 1;
  const fileSpeed = segment.audioFileSpeed ?? segment.appliedSpeed ?? 1;
  const rawSpeed = segment.speed;
  // A measured Auto-Fit rate is absolute, including small corrections near 1.000.
  if (segment.autoFitStatus === 'fit' && Number.isFinite(rawSpeed) && Number.isFinite(segment.audioFileSpeed)) {
    return getSegmentRelativePlaybackRate(rawSpeed, segment.audioFileSpeed);
  }
  const isDefaultSpeed = rawSpeed === undefined || rawSpeed === null || rawSpeed === '' ||
    rawSpeed === 'normal' || rawSpeed === 'default' ||
    (Number.isFinite(Number(rawSpeed)) && Math.abs(Number(rawSpeed) - 1) <= 0.005);
  const hasBakedSpeed = isDefaultSpeed && !segment.userCustomSpeed && !segment.speedPending && (
    segment.autoFitted ||
    segment.autoStretched ||
    Number(segment.appliedSpeed || segment.audioFileSpeed || 1) > 1.001
  );
  const requestedSpeed = hasBakedSpeed ? 'normal' : (segment.speed ?? segment.appliedSpeed);
  return getSegmentRelativePlaybackRate(requestedSpeed, fileSpeed);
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

export function resolveRenderedVoiceDuration(
  seg,
  { rawStart = 0, rawAudioExtent = null, slotSpan = 2.5, storedSpeed = 1.0, draftSpeed = null } = {}
) {
  const hasAudio = Boolean(seg?.audioUrl || seg?.audioPath || seg?.audioFile);
  if (!hasAudio || rawAudioExtent === null || !Number.isFinite(rawAudioExtent) || rawAudioExtent <= 0) {
    return slotSpan;
  }
  let renderedDuration = rawAudioExtent;
  if (
    seg?.userTrimmed &&
    typeof seg?.audioEndSec === 'number' &&
    !Number.isNaN(seg.audioEndSec) &&
    seg.audioEndSec > rawStart
  ) {
    const baseTrimSpan = seg.audioEndSec - rawStart;
    const userTrimSpan = (
      draftSpeed !== null &&
      Number.isFinite(draftSpeed) &&
      draftSpeed > 0 &&
      Number.isFinite(storedSpeed) &&
      storedSpeed > 0
    )
      ? (baseTrimSpan * storedSpeed) / draftSpeed
      : baseTrimSpan;
    if (userTrimSpan < renderedDuration) {
      renderedDuration = userTrimSpan;
    }
  }
  return renderedDuration;
}

export function recomputeSegmentAudioOverrun(segment, segments, index, fallbackStartSec = 0) {
  if (!segment || typeof segment !== 'object') return false;
  const segmentStart = Number(segment.audioStartSec ?? segment.startSec ?? fallbackStartSec);
  const segmentEnd = Number(segment.audioEndSec);
  if (!Number.isFinite(segmentStart) || !Number.isFinite(segmentEnd)) return false;

  const curRow = typeof segment.trackRow === 'number' && Number.isFinite(segment.trackRow)
    ? segment.trackRow
    : 0;
  let earliestNextStart = Infinity;
  const safeSegments = Array.isArray(segments) ? segments : [];

  for (let i = 0; i < safeSegments.length; i++) {
    if (i === index) continue;
    const item = safeSegments[i];
    if (!item || item === segment || isSegmentMuted(item) || isSegmentSkipTts(item) || item.ttsStatus === 'empty_text') continue;
    const hasSpokenAudio = Boolean(
      item.audioUrl || item.audioPath || item.audioFile ||
      Number(item.audioDurationSec) > 0 ||
      Number(item.finalAudioDuration) > 0
    );
    if (!hasSpokenAudio) continue;

    const itemStart = Number(item.audioStartSec ?? item.startSec);
    if (!Number.isFinite(itemStart) || itemStart <= segmentStart + 0.05) continue;

    const itemRow = typeof item.trackRow === 'number' && Number.isFinite(item.trackRow)
      ? item.trackRow
      : 0;
    if (item.userShifted && itemRow !== curRow) continue;
    if (itemStart < earliestNextStart) earliestNextStart = itemStart;
  }

  if (!Number.isFinite(earliestNextStart)) return false;
  return segmentEnd > earliestNextStart - 0.04;
}

export function applySegmentSpeedDrafts(segments, drafts) {
  if (!Array.isArray(segments) || !(drafts instanceof Map) || drafts.size === 0) return segments;
  return segments.map((segment, index) => {
    const previewSpeed = drafts.get(getSegmentSpeedDraftPreviewKey(segment, index));
    if (!Number.isFinite(previewSpeed) || previewSpeed <= 0) return segment;

    const currentSpeedRaw = Number(segment?.appliedSpeed ?? segment?.speed ?? 1);
    const currentSpeed = Number.isFinite(currentSpeedRaw) && currentSpeedRaw > 0 ? currentSpeedRaw : 1;
    const baseDurRaw = Number(
      segment?.baseAudioDurationSec ||
      segment?.rawAudioDurationSec ||
      segment?.naturalAudioDuration ||
      0
    );
    const currentDurRaw = Number(
      segment?.finalAudioDuration ||
      segment?.audioDurationSec ||
      segment?.audioDuration ||
      segment?.rawAudioDur ||
      0
    );
    const resolvedBaseDur = baseDurRaw > 0
      ? baseDurRaw
      : (currentDurRaw > 0 ? currentDurRaw * currentSpeed : 0);

    if (!(resolvedBaseDur > 0)) {
      return { ...segment, speed: previewSpeed, speedPending: true };
    }

    let nextDur = Number((resolvedBaseDur / previewSpeed).toFixed(4));
    const startSec = Number(segment?.audioStartSec ?? segment?.startSec);
    if (
      segment?.userTrimmed &&
      Number.isFinite(startSec) &&
      typeof segment?.audioEndSec === 'number' &&
      Number.isFinite(segment.audioEndSec) &&
      segment.audioEndSec > startSec
    ) {
      const trimmedDur = ((segment.audioEndSec - startSec) * currentSpeed) / previewSpeed;
      nextDur = Math.min(nextDur, Number(trimmedDur.toFixed(4)));
    }
    nextDur = Math.max(0.1, nextDur);

    const nextPatch = {
      ...segment,
      speed: previewSpeed,
      speedPending: true,
      finalAudioDuration: nextDur,
      audioDurationSec: nextDur,
      audioDuration: nextDur,
      ...(Number.isFinite(startSec) ? { audioEndSec: Number((startSec + nextDur).toFixed(3)) } : {}),
    };
    delete nextPatch.renderedEnd;
    return nextPatch;
  });
}

export function requiresPitchPreservingHtmlPlayback(segment) {
  return Boolean(
    segment?.speedPending ||
    Math.abs(getSegmentRelativePlaybackRateForSegment(segment) - 1) > 0.005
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

export function isSegmentVoiceSwitching(segment) {
  if (!segment?.isVoiceSwitching) return false;
  const hasReadyAudio = segment.ttsStatus === 'ready' &&
    !segment.audioOutdated &&
    !segment.audioFileMissing &&
    Boolean(segment.audioUrl || segment.audioPath || segment.audioFile);
  return !hasReadyAudio;
}

function isSegmentUsableForPlayback(segment) {
  if (!segment || isSegmentMuted(segment) || needsSlotReview(segment)) return false;
  return Boolean(isSegmentVoiceSwitching(segment) || (!segment.audioOutdated && segment.ttsStatus !== 'outdated'));
}

function extractValidStartSec(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = parseTimeToSeconds(trimmed, Number.NaN);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Canonical segment start timestamp resolver (matches backend resolveSegmentStartSec).
 * Handles numeric seconds and legacy string timecodes across audioStartSec, startSec,
 * startSeconds, audioStart, and start.
 */
export function resolveSegmentStartSeconds(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const candidates = [
    seg.audioStartSec,
    seg.startSec,
    seg.startSeconds,
    seg.audioStart,
    seg.start,
  ];
  for (const val of candidates) {
    const parsed = extractValidStartSec(val);
    if (parsed !== null) return parsed;
  }
  return fallback;
}

function getActiveAudioSegmentWindow(segment, timelineNow, lookaheadSec) {
  if (!isSegmentUsableForPlayback(segment)) return null;
  const start = resolveSegmentStartSeconds(segment, 0);
  const duration = Number(segment.finalAudioDuration || segment.audioDurationSec || segment.audioDuration || 2.5);
  const end = Number.isFinite(segment.audioEndSec) && segment.audioEndSec > start
    ? segment.audioEndSec
    : start + (Number.isFinite(duration) && duration > 0 ? duration : 2.5);
  return start <= timelineNow + lookaheadSec && end > timelineNow - 0.05;
}

export function getUncachedActiveSegmentKeys(
  segments,
  timelineNow,
  { seriesId = null, episodeId = null, isCached = () => false, lookaheadSec = 0.35 } = {}
) {
  if (!Array.isArray(segments) || !Number.isFinite(timelineNow)) return [];
  const keys = [];
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!getActiveAudioSegmentWindow(segment, timelineNow, lookaheadSec)) continue;
    const url = resolveSegmentAudioUrl(segment, seriesId, episodeId);
    if (!url || isCached(url)) continue;
    keys.push(String(segment._uid || (segment.id !== undefined && segment.id !== null ? segment.id : index)));
  }
  return keys;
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
export function resolveSegmentTimelineEndBound(seg, segStart = 0, nextSpokenSegStart = null) {
  if (!seg || typeof seg !== 'object') return null;
  const start = Number.isFinite(Number(segStart)) ? Number(segStart) : 0;
  const pickFuture = (val) => {
    const num = Number(val);
    return Number.isFinite(num) && num > start + 0.05 ? num : null;
  };
  const renderedEnd = pickFuture(seg.renderedEnd);
  const endSec = pickFuture(seg.endSec);
  const audioEndSec = pickFuture(seg.audioEndSec);
  const nextStart = pickFuture(nextSpokenSegStart);

  let bound = null;
  if (renderedEnd !== null) {
    bound = renderedEnd;
  } else {
    bound = audioEndSec ?? endSec;
  }

  if (nextStart !== null) {
    bound = bound !== null ? Math.min(bound, nextStart) : nextStart;
  }
  return bound;
}

export function buildNextSpokenSegmentStartMap(segments = []) {
  const nextMap = new Map();
  if (!Array.isArray(segments) || segments.length === 0) return nextMap;
  const entries = [];
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    if (!seg || isSegmentMuted(seg) || isSegmentSkipTts(seg) || seg.ttsStatus === 'empty_text') continue;
    const startSec = resolveSegmentStartSeconds(seg, idx * 4);
    if (!Number.isFinite(startSec)) continue;
    const trackRow = typeof seg.trackRow === 'number' && Number.isFinite(seg.trackRow) ? seg.trackRow : 0;
    entries.push({ idx, seg, startSec, trackRow });
  }
  entries.sort((a, b) => (a.startSec - b.startSec) || (a.idx - b.idx));
  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i];
    for (let j = i + 1; j < entries.length; j++) {
      const next = entries[j];
      if (next.startSec <= cur.startSec + 0.05) continue;
      if (next.seg.userShifted && next.trackRow !== cur.trackRow) continue;
      nextMap.set(cur.seg, next.startSec);
      break;
    }
  }
  return nextMap;
}

export function isStaleParentAudioFileMetadata(seg, realLoadedAudioDur) {
  if (!seg || typeof seg !== 'object') return false;
  const loadedDur = Number(realLoadedAudioDur);
  if (!Number.isFinite(loadedDur) || loadedDur <= 0.2) return false;
  const recordedFileDur = [seg.audioFileDurationSec, seg.originalAudioDuration, seg.rawAudioDur]
    .map((val) => Number(val))
    .find((val) => Number.isFinite(val) && val > 0.2);
  return Number.isFinite(recordedFileDur) && recordedFileDur > (loadedDur + 0.25);
}

export function computeSegmentAudioSyncTarget({
  seg,
  now,
  audioDuration = null,
  detectedLeadSkipSec = 0,
  lookaheadSec = 0.035,
  playbackRate = 1,
  nextSpokenSegStart = null,
}) {
  const segStart = resolveSegmentStartSeconds(seg, 0);

  const segDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
    ? seg.finalAudioDuration
    : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0)
      ? seg.audioDuration
      : ((typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec))
        ? seg.audioDurationSec
        : 2.5));

  const safePlaybackRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const realLoadedAudioDur = (Number.isFinite(audioDuration) && audioDuration > 0.2) ? audioDuration : null;
  const hasStaleParentFileMeta = isStaleParentAudioFileMetadata(seg, realLoadedAudioDur);
  const trueAudioDuration = realLoadedAudioDur !== null
    ? realLoadedAudioDur
    : ((typeof seg.audioFileDurationSec === 'number' && seg.audioFileDurationSec > 0)
      ? seg.audioFileDurationSec
      : ((typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0)
        ? seg.originalAudioDuration
        : ((typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0) ? seg.rawAudioDur : segDur * safePlaybackRate)));

  const rawOffset = (typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset)) ? seg.audioOffset : 0;
  const rawTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
  const isTrimmed = rawTrimmed && !hasStaleParentFileMeta;
  // Compare offset against real media file duration when loaded; when unloaded on a trimmed split slice,
  // avoid misclassifying valid right-slice offsets (where audioOffset >= slice duration) as stale.
  // If recorded parent file duration exceeds the actual loaded file duration by >0.25s, the clip's MP3
  // was replaced by a shorter standalone file while parent split offset/duration stayed stale -> self-heal to 0.
  const offsetGuardDur = realLoadedAudioDur !== null
    ? realLoadedAudioDur
    : (rawTrimmed && rawOffset > 0 ? (rawOffset + segDur) : segDur);
  const segAudioOffset = (hasStaleParentFileMeta || (offsetGuardDur > 0 && rawOffset >= offsetGuardDur))
    ? 0
    : Math.max(0, rawOffset);

  const safeDetectedSkip = (Number.isFinite(detectedLeadSkipSec) && detectedLeadSkipSec > 0) ? detectedLeadSkipSec : 0;
  const autoLeadTrim = (!hasStaleParentFileMeta && segAudioOffset === 0 && !seg.userTrimmed && safeDetectedSkip > 0)
    ? safeDetectedSkip
    : 0;

  const baseStartOffset = parseFloat((segAudioOffset + autoLeadTrim).toFixed(3));
  const elapsed = Math.max(0, (Number.isFinite(now) ? now : 0) - segStart);
  const expectedOffset = parseFloat((baseStartOffset + (elapsed * safePlaybackRate)).toFixed(3));

  const boundEnd = resolveSegmentTimelineEndBound(seg, segStart, nextSpokenSegStart);
  const playableSourceDuration = (baseStartOffset > 0 && trueAudioDuration > baseStartOffset + 0.05)
    ? (trueAudioDuration - baseStartOffset)
    : trueAudioDuration;
  const unclippedSegEnd = segStart + (playableSourceDuration / safePlaybackRate);
  const effectiveSegEnd = boundEnd !== null
    ? parseFloat(Math.min(boundEnd, unclippedSegEnd).toFixed(3))
    : parseFloat(unclippedSegEnd.toFixed(3));
  const isEndClamped = Boolean(boundEnd !== null && boundEnd < unclippedSegEnd - 0.015);

  let clipLen = null;
  if (isTrimmed && typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec) && seg.audioDurationSec > 0) {
    clipLen = seg.audioDurationSec * safePlaybackRate;
  } else if (isTrimmed && typeof seg.audioEndSec === 'number' && typeof seg.audioStartSec === 'number' && seg.audioEndSec > seg.audioStartSec) {
    clipLen = (seg.audioEndSec - seg.audioStartSec) * safePlaybackRate;
  } else if (isEndClamped || boundEnd !== null) {
    clipLen = Math.max(0.05, effectiveSegEnd - segStart) * safePlaybackRate;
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
    isEndClamped,
    boundEnd,
    effectiveSegEnd,
    segAudioOffset,
    autoLeadTrim,
    baseStartOffset,
    expectedOffset,
    segAudioEndLimit,
    inRange,
  };
}

function getVideoClipRange(clip) {
  if (!clip || typeof clip !== 'object') return null;
  const start = Number(clip.start);
  const end = Number(clip.end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return { start, end };
}

function isVideoClipFlagMuted(clip) {
  return Boolean(clip && (clip.isMuted === true || clip.muted === true));
}

/**
 * Determine whether a timeline clip covering `evalTime` is muted.
 * Includes a small lead-in cushion (30ms) so browser audio pipelines mute before
 * the playhead crosses into a muted clip (e.g. `#7 🔇` or `Gap 🔇`), and bridges
 * sub-frame rounding cracks between consecutive muted clips.
 */
export function isVideoClipMutedAtTime(
  videoClips,
  evalTime,
  {
    ignoreAutoMutedDialogue = false,
    leadCushionSec = 0.03,
    tailCushionSec = 0.005,
  } = {}
) {
  if (!Array.isArray(videoClips) || videoClips.length === 0) return false;
  const t = Number.isFinite(Number(evalTime)) ? Number(evalTime) : 0;

  const isClipMutedForScope = (clip) => {
    if (!isVideoClipFlagMuted(clip)) return false;
    if (ignoreAutoMutedDialogue && clip.autoMuted === true && clip.userMuted !== true) {
      return false;
    }
    return true;
  };

  let activeClip = null;
  for (const clip of videoClips) {
    const range = getVideoClipRange(clip);
    if (!range) continue;
    if (t >= range.start && t < range.end) {
      activeClip = clip;
      break;
    }
  }

  if (activeClip && isClipMutedForScope(activeClip)) {
    return true;
  }

  // Pre-mute slightly before entering a muted clip (prevents 1-frame burst) and bridge
  // tiny floating-point gaps between adjacent muted clips (e.g. #7 🔇 -> Gap 🔇).
  for (const clip of videoClips) {
    if (!isClipMutedForScope(clip)) continue;
    const range = getVideoClipRange(clip);
    if (!range) continue;
    if (t >= range.start - leadCushionSec && t < range.end + tailCushionSec) {
      return true;
    }
  }

  return false;
}

/**
 * Pure audio routing & mute state computation for Live Preview (<video> original audio
 * + Clean Demucs BGM / Custom BGM) so React props, RAF sync, slider drags, and seek/play
 * handlers share one single source of truth with zero original Chinese audio leakage.
 */
export function computeLiveVideoAudioPlan({
  time = 0,
  videoClips = [],
  duckVal = 0.15,
  isSpeaking = true,
  hasSpeakingIntervals = false,
  isCustomBgmActive = false,
  isYoutubeSafeAudio = false,
  isDemucsActive = false,
  isVideoTrackMuted = false,
  isNonSpeechAudioWindow = false,
  cleanBgmMode = 'full',
  exactBgVolume = false,
} = {}) {
  const safeDuck = Number.isFinite(Number(duckVal)) ? Math.max(0, Number(duckVal)) : 0.15;
  const normalizedCleanBgmMode = String(cleanBgmMode || 'full').trim().toLowerCase() === 'smart'
    ? 'smart'
    : 'full';
  const isSelectiveSmart = Boolean(
    normalizedCleanBgmMode === 'smart' &&
    isDemucsActive &&
    !isCustomBgmActive &&
    !isYoutubeSafeAudio
  );
  const isCurrentVideoClipMuted = isVideoClipMutedAtTime(videoClips, time, {
    ignoreAutoMutedDialogue: false,
  });
  const isBgClipMuted = !isCustomBgmActive && isVideoClipMutedAtTime(videoClips, time, {
    ignoreAutoMutedDialogue: true,
  });

  // Preserve pure non-speech vocalizations (e.g. laughter, crying) from original audio
  // during Full Demucs Clean BGM preview while never overlapping spoken Chinese dialogue.
  // In Smart selective mode, selective_clean_bgm.wav already preserves 100% original audio outside speech.
  const keepOriginalNonSpeech = Boolean(
    isNonSpeechAudioWindow &&
    !isSpeaking &&
    isDemucsActive &&
    !isSelectiveSmart &&
    !isCustomBgmActive &&
    !isYoutubeSafeAudio &&
    !isVideoTrackMuted &&
    !isBgClipMuted &&
    safeDuck > 0.005
  );

  // 1. Raw <video> element original audio (Chinese dialogue + source audio)
  let videoMuted = false;
  let videoGain = 0;
  if (keepOriginalNonSpeech) {
    const normalBg = hasSpeakingIntervals && safeDuck > 0.05
      ? Math.min(1.0, safeDuck * 1.4)
      : Math.min(1.0, safeDuck);
    videoMuted = false;
    videoGain = Math.min(1.0, Math.max(0.75, normalBg));
  } else if (isYoutubeSafeAudio || isDemucsActive || isVideoTrackMuted || isCurrentVideoClipMuted) {
    videoMuted = true;
    videoGain = 0;
  } else if (safeDuck <= 0.001) {
    // 0% ducking: mute during Khmer speech cues, unmute during unmuted non-speech gaps
    videoMuted = Boolean(isSpeaking);
    videoGain = isSpeaking ? 0 : 1;
  } else {
    videoMuted = false;
    videoGain = isSpeaking
      ? Math.min(1.0, Math.max(0, safeDuck))
      : (hasSpeakingIntervals && safeDuck > 0.05
          ? Math.min(1.0, safeDuck * 1.4)
          : Math.min(1.0, Math.max(0, safeDuck)));
  }

  // 2. Clean Demucs BGM / Custom BGM audio element
  let bgMuted = false;
  let bgGain = 0;
  if (keepOriginalNonSpeech || isYoutubeSafeAudio || (!isCustomBgmActive && isVideoTrackMuted) || isBgClipMuted || safeDuck <= 0.005) {
    bgMuted = true;
    bgGain = 0;
  } else if (isDemucsActive) {
    bgMuted = false;
    if (isSelectiveSmart) {
      // Smart selective BGM: play at 100% original level (or user boost >100%) outside speech intervals,
      // and duck only while Khmer dialogue is actively speaking.
      bgGain = (hasSpeakingIntervals && isSpeaking)
        ? Math.min(2.0, Math.max(0, safeDuck))
        : Math.min(2.0, Math.max(1.0, safeDuck));
    } else {
      bgGain = isSpeaking
        ? Math.min(2.0, Math.max(0, safeDuck))
        : (hasSpeakingIntervals && safeDuck > 0.05
            ? Math.min(2.0, safeDuck * 1.4)
            : Math.min(2.0, Math.max(0, safeDuck)));
    }
  } else {
    bgMuted = true;
    bgGain = 0;
  }

  return {
    isCurrentVideoClipMuted,
    isBgClipMuted,
    keepOriginalNonSpeech,
    isSelectiveSmart,
    cleanBgmMode: normalizedCleanBgmMode,
    videoMuted,
    videoGain,
    bgMuted,
    bgGain,
    gateKey: `${videoMuted ? 1 : 0}|${bgMuted ? 1 : 0}|${isSpeaking ? 1 : 0}|${keepOriginalNonSpeech ? 1 : 0}|${isSelectiveSmart ? 1 : 0}`,
  };
}
