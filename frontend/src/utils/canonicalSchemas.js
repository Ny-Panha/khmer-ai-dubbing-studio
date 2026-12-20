/**
 * Canonical Data Schema & Normalizers (Frontend Mirror — Single Source of Truth, Phase 2B)
 * Mirrors `backend/models/segmentModel.js` and `backend/models/episodeModel.js` so frontend
 * and backend share identical field names, fallback rules, and grouped VoiceSettings contracts.
 */

import { parseTimeToSeconds } from './timestampUtils.js';
import { isBlockedGrandparentPronounMeta } from './pronounUtils.js';
import { isShortEnglishDialogueCue } from './translationQuality.js';

/**
 * @typedef {Object} CanonicalSegment
 * @property {string} id
 * @property {number} startSec
 * @property {number} endSec
 * @property {string} textZh
 * @property {string} textKh
 * @property {string} speaker
 * @property {string} voiceId
 * @property {'male'|'female'|'unknown'} gender
 * @property {number} speed
 * @property {number} baseAudioDurationSec
 * @property {number} finalAudioDuration
 * @property {string|null} audioUrl
 * @property {string|null} audioPath
 * @property {boolean} muted
 * @property {boolean} skipTts
 * @property {boolean} keepOriginal
 * @property {boolean} audioOutdated
 * @property {number} trackRow
 */

/**
 * @typedef {Object} CanonicalVoiceSettings
 * @property {{ bgVolume: number, khmerVolume: number, enableCustomBgm: boolean, customBgmUrl: string|null, customBgmPath: string|null, customBgmName: string|null, customBgmDuration: number }} audioMix
 * @property {{ voiceId: string, speed: number, previewText: string }} ttsDefaults
 * @property {{ burnSubtitles: boolean, subtitleColor: string, subtitleSize: string, aspectRatio: string|null, verticalStyle: string, enableMirrorFlip: boolean, zoomScale: number, enableColorGrade: boolean, youtubeSafeAudio: boolean, enableWatermark: boolean, watermarkText: string, watermarkPosition: string, watermarkColor: string, enableAntiTheft: boolean, marqueeText: string, marqueeSpeed: string, marqueePosition: string, marqueeTextColor: string, antiTheftBgStyle: string, antiTheftBlur: number, antiTheftHeight: number|null, enableCornerMask: boolean, cornerMaskText: string, cornerMaskStyle: string, cornerMaskPosition: string, cornerMaskWidth: number, cornerMaskHeight: number, cornerMaskOpacity: number, cornerMaskBlur: number, cornerMaskOffsetX: number, cornerMaskOffsetY: number, cornerMaskXPercent: number|null, cornerMaskYPercent: number|null }} exportVideo
 * @property {{ enabled: boolean, preset: string }} cleanBgm
 */

/**
 * @typedef {Object} CanonicalEpisode
 * @property {string} id
 * @property {string} title
 * @property {string|null} videoUrl
 * @property {string|null} videoPath
 * @property {string|null} fullAudioUrl
 * @property {string|null} bgmAudioUrl
 * @property {string|null} cleanBgmPath
 * @property {string} separationPreset
 * @property {boolean} audioGenerated
 * @property {boolean} audioOutdated
 * @property {boolean} isDemucsDone
 * @property {Array<CanonicalSegment>} segments
 */

export const DEFAULT_CANONICAL_VOICE_SETTINGS = Object.freeze({
  audioMix: Object.freeze({
    bgVolume: 0.15,
    khmerVolume: 1.3,
    enableCustomBgm: false,
    customBgmUrl: null,
    customBgmPath: null,
    customBgmName: null,
    customBgmDuration: 0,
  }),
  ttsDefaults: Object.freeze({
    voiceId: 'km-KH-PisethNeural',
    speed: 1.0,
    previewText: 'សួស្តី! នេះជាសំឡេងខ្មែរ AI សម្រាប់បញ្ចូលសំឡេងរឿងភាគ',
  }),
  exportVideo: Object.freeze({
    burnSubtitles: true,
    subtitleColor: 'white',
    subtitleSize: 'medium',
    aspectRatio: null,
    verticalStyle: 'pad',
    enableMirrorFlip: false,
    zoomScale: 1.0,
    enableColorGrade: false,
    youtubeSafeAudio: false,
    enableWatermark: true,
    watermarkText: 'រក្សាសិទ្ធិដោយ ៖ Holiday Kh Drama',
    watermarkPosition: 'above-ticker',
    watermarkColor: '#38BDF8',
    enableAntiTheft: false,
    marqueeText: '«ហាមផុសបន្ត • សូមឱ្យតម្លៃលើការខិតខំរបស់ម្ចាស់ដើម»',
    marqueeSpeed: 'normal',
    marqueePosition: 'bottom',
    marqueeTextColor: '#FFE600',
    antiTheftBgStyle: 'dark',
    antiTheftBlur: 18,
    antiTheftHeight: null,
    enableCornerMask: false,
    cornerMaskText: '«រឿងប្រឌិតសុទ្ធសាធ • ហាមចម្លង»',
    cornerMaskStyle: 'badge',
    cornerMaskPosition: 'top-right',
    cornerMaskWidth: 220,
    cornerMaskHeight: 54,
    cornerMaskOpacity: 0.95,
    cornerMaskBlur: 18,
    cornerMaskOffsetX: 14,
    cornerMaskOffsetY: 14,
    cornerMaskXPercent: null,
    cornerMaskYPercent: null,
  }),
  cleanBgm: Object.freeze({
    enabled: true,
    preset: 'turbo',
  }),
});

function parseSecValue(raw, fallback = 0) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum)) return asNum;
    const parsed = parseTimeToSeconds(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function resolveBoundedNumber(candidates, min, max, fallback) {
  for (const val of candidates) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num)) return Math.max(min, Math.min(max, num));
  }
  return fallback;
}

function resolveOptionalPositiveNumber(...candidates) {
  for (const val of candidates) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return parseFloat(num.toFixed(3));
  }
  return 0;
}

/**
 * Single canonical check for whether a segment is muted (`muted` or legacy `isMuted`).
 * @param {Object|null|undefined} seg
 * @returns {boolean}
 */
export function isSegmentMuted(seg) {
  return Boolean(seg && (seg.muted === true || seg.isMuted === true));
}

/**
 * Single canonical check for whether a segment skips TTS (`skipTts` or legacy `skipTTS`).
 * @param {Object|null|undefined} seg
 * @returns {boolean}
 */
export function isSegmentSkipTts(seg) {
  const source = String(
    seg?.chineseText || seg?.originalChineseText || seg?.textZh ||
    seg?.originalText || seg?.original || seg?.chinese || ''
  ).trim();
  if (isShortEnglishDialogueCue(source)) return false;
  return Boolean(
    seg && (
      seg.skipTts === true ||
      seg.skipTTS === true ||
      seg.keepOriginal === true ||
      seg.ttsStatus === 'skipped_non_speech' ||
      seg.status === 'skipped_non_speech'
    )
  );
}

/**
 * Unified segment start time getter in seconds.
 * @param {Object|null|undefined} seg
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function getSegmentStartSec(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const raw = seg.startSec ?? seg.startSeconds ?? seg.audioStartSec ?? seg.startTime ?? seg.start;
  return parseSecValue(raw, fallback);
}

/**
 * Unified segment end time getter in seconds.
 * @param {Object|null|undefined} seg
 * @param {number} [fallback=0]
 * @returns {number}
 */
export function getSegmentEndSec(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const raw = seg.endSec ?? seg.endSeconds ?? seg.audioEndSec ?? seg.endTime ?? seg.end;
  return parseSecValue(raw, fallback);
}

function firstNonEmptyText(...values) {
  for (const val of values) {
    if (val === null || val === undefined) continue;
    const str = String(val).trim();
    if (str) return str;
  }
  return '';
}

/**
 * Unified source Chinese text getter across canonical `textZh` and legacy aliases.
 * @param {Object|null|undefined} seg
 * @returns {string}
 */
export function getSegmentChineseText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return firstNonEmptyText(
    seg.originalChineseText,
    seg.chineseText,
    seg.textZh,
    seg.originalText,
    seg.original,
    seg.sourceText
  );
}

/**
 * Unified translated Khmer text getter across canonical `textKh` and legacy aliases.
 * Prioritizes actively edited `khmerText`/`khmerTranslatedText`/`khmer` over `textKh` so
 * a stale `textKh` from an older save can never revert newer user edits.
 * @param {Object|null|undefined} seg
 * @returns {string}
 */
export function getSegmentKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return firstNonEmptyText(
    seg.khmerText,
    seg.khmerTranslatedText,
    seg.khmer,
    seg.textKh,
    seg.khmer_dialogue
  );
}

/**
 * Normalizes gender to canonical `'male' | 'female' | 'unknown'`.
 * @param {string|null|undefined} rawGender
 * @returns {'male'|'female'|'unknown'}
 */
export function normalizeSegmentGender(rawGender) {
  const token = String(rawGender || '').trim().toLowerCase();
  if (token === 'female' || token === 'f') return 'female';
  if (token === 'male' || token === 'm') return 'male';
  return 'unknown';
}

/**
 * Normalizes playback speed to a canonical numeric multiplier (0.5–2.5).
 * @param {number|string|null|undefined} rawSpeed
 * @param {Object|null} [seg=null]
 * @returns {number}
 */
export function normalizeSegmentSpeed(rawSpeed, seg = null) {
  const baked = Number(seg?.audioFileSpeed ?? seg?.appliedSpeed);
  const fileFallback = Number.isFinite(baked) && baked > 0 && !seg?.userCustomSpeed ? baked : 1.0;

  if (rawSpeed === undefined || rawSpeed === null || rawSpeed === '') {
    return parseFloat(Math.max(0.5, Math.min(2.5, fileFallback)).toFixed(3));
  }
  if (typeof rawSpeed === 'string') {
    const token = rawSpeed.trim().toLowerCase();
    if (!token || token === 'normal' || token === 'medium' || token === 'default') {
      return parseFloat(Math.max(0.5, Math.min(2.5, fileFallback)).toFixed(3));
    }
    if (token === 'slow') return 0.85;
    if (token === 'fast') return 1.2;
    const parsed = Number(token.replace(/x$/i, ''));
    if (Number.isFinite(parsed) && parsed > 0) {
      return parseFloat(Math.max(0.5, Math.min(2.5, parsed)).toFixed(3));
    }
    return parseFloat(Math.max(0.5, Math.min(2.5, fileFallback)).toFixed(3));
  }
  const num = Number(rawSpeed);
  if (Number.isFinite(num) && num > 0) {
    return parseFloat(Math.max(0.5, Math.min(2.5, num)).toFixed(3));
  }
  return parseFloat(Math.max(0.5, Math.min(2.5, fileFallback)).toFixed(3));
}

/**
 * Canonical background/ducking volume getter (`bgVolume` <- `audioMix.bgVolume` | `bgVolume` | `duckingVolume` | `bgDuckVolume`).
 * @param {Object|null|undefined} settings
 * @param {number} [fallback=0.15]
 * @returns {number}
 */
export function getCanonicalBgVolume(settings, fallback = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix.bgVolume) {
  if (!settings || typeof settings !== 'object') return fallback;
  return resolveBoundedNumber(
    [settings.audioMix?.bgVolume, settings.bgVolume, settings.duckingVolume, settings.bgDuckVolume],
    0,
    2.0,
    fallback
  );
}

/**
 * Canonical Khmer narration volume getter.
 * @param {Object|null|undefined} settings
 * @param {number} [fallback=1.3]
 * @returns {number}
 */
export function getCanonicalKhmerVolume(settings, fallback = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix.khmerVolume) {
  if (!settings || typeof settings !== 'object') return fallback;
  return resolveBoundedNumber(
    [settings.audioMix?.khmerVolume, settings.khmerVolume],
    0,
    3.0,
    fallback
  );
}

/**
 * Normalizes a segment at frontend read/write boundaries with optional legacy mirrors.
 * @param {Object} raw
 * @param {number} [index=0]
 * @param {{ preserveLegacyAliases?: boolean }} [options]
 * @returns {Object}
 */
export function normalizeSegment(raw = {}, index = 0, options = {}) {
  if (!raw || typeof raw !== 'object') return raw;
  const preserveLegacyAliases = options.preserveLegacyAliases !== false;

  const id = raw.id !== undefined && raw.id !== null && String(raw.id) !== ''
    ? String(raw.id)
    : (raw.segmentId !== undefined && raw.segmentId !== null && String(raw.segmentId) !== ''
      ? String(raw.segmentId)
      : `seg_${index + 1}`);
  const startSec = parseFloat(getSegmentStartSec(raw, index * 4).toFixed(3));
  const rawEndSec = getSegmentEndSec(raw, startSec + 2.5);
  const endSec = parseFloat((rawEndSec > startSec ? rawEndSec : startSec).toFixed(3));
  const textZh = getSegmentChineseText(raw);
  const textKh = getSegmentKhmerText(raw);
  const speaker = String(raw.speaker || raw.speakerName || '').trim();
  const gender = normalizeSegmentGender(raw.gender || raw.voiceGender || raw.speakerGender);
  const voiceId = String(raw.voiceId || raw.khmerVoiceId || raw.voiceOverride || raw.voice || '').trim();
  const speed = normalizeSegmentSpeed(raw.speed, raw);
  const finalAudioDuration = resolveOptionalPositiveNumber(raw.finalAudioDuration, raw.audioDurationSec, raw.audioDuration);
  const baseAudioDurationSec = resolveOptionalPositiveNumber(
    raw.baseAudioDurationSec,
    raw.rawAudioDurationSec,
    raw.rawAudioDur,
    raw.originalAudioDuration,
    finalAudioDuration > 0 ? finalAudioDuration * (Number(raw.audioFileSpeed ?? raw.appliedSpeed) || 1.0) : 0
  );
  const audioPath = raw.audioPath || raw.audioFile || null;
  const audioUrl = raw.audioUrl || (raw.audioFile && !String(raw.audioFile).includes(':\\') ? `/uploads/${String(raw.audioFile).replace(/^[/\\]?uploads[/\\]?/i, '')}` : null);
  const muted = isSegmentMuted(raw);
  const skipTts = isSegmentSkipTts(raw);
  const shortEnglishDialogueCue = isShortEnglishDialogueCue(textZh);
  const keepOriginal = !shortEnglishDialogueCue && raw.keepOriginal === true;
  const ttsStatus = shortEnglishDialogueCue && raw.ttsStatus === 'skipped_non_speech'
    ? 'pending'
    : raw.ttsStatus;
  const translationStatus = shortEnglishDialogueCue && raw.translationStatus === 'skipped_non_speech'
    ? (textKh ? 'translated' : 'review_needed')
    : raw.translationStatus;
  const status = shortEnglishDialogueCue && raw.status === 'skipped_non_speech'
    ? (textKh ? 'translated' : 'review_needed')
    : raw.status;
  const audioOutdated = Boolean(raw.audioOutdated || raw.ttsStatus === 'outdated');
  const trackRow = (typeof raw.trackRow === 'number' && Number.isFinite(raw.trackRow) && raw.trackRow >= 0)
    ? Math.floor(raw.trackRow)
    : 0;

  if (!preserveLegacyAliases) {
    return {
      id,
      startSec,
      endSec,
      textZh,
      textKh,
      speaker,
      voiceId,
      gender,
      speed,
      baseAudioDurationSec,
      finalAudioDuration,
      audioUrl,
      audioPath,
      muted,
      skipTts,
      keepOriginal,
      ...(ttsStatus !== undefined ? { ttsStatus } : {}),
      ...(translationStatus !== undefined ? { translationStatus } : {}),
      ...(status !== undefined ? { status } : {}),
      audioOutdated,
      trackRow,
    };
  }

  const normalized = {
    ...raw,
    id: raw.id !== undefined && raw.id !== null ? raw.id : id,
    startSec,
    endSec,
    textZh,
    textKh,
    speaker: speaker || raw.speaker || '',
    voiceId: voiceId || raw.voiceId || null,
    gender,
    speed,
    baseAudioDurationSec,
    finalAudioDuration,
    audioUrl,
    audioPath,
    muted,
    skipTts,
    keepOriginal,
    ...(ttsStatus !== undefined ? { ttsStatus } : {}),
    ...(translationStatus !== undefined ? { translationStatus } : {}),
    ...(status !== undefined ? { status } : {}),
    audioOutdated,
    trackRow,
    khmerText: textKh,
    khmerTranslatedText: textKh,
    khmer: textKh,
    originalChineseText: textZh,
    chineseText: textZh,
    ...(raw.audioDurationSec !== undefined || finalAudioDuration > 0 ? { audioDurationSec: finalAudioDuration } : {}),
  };

  delete normalized.isMuted;
  delete normalized.skipTTS;
  if (isBlockedGrandparentPronounMeta(normalized)) {
    delete normalized.addressee;
    delete normalized.relationshipType;
    delete normalized.pronounPair;
  }
  return normalized;
}

/**
 * Strict canonical Segment projection.
 * @param {Object} raw
 * @param {number} [index=0]
 * @returns {CanonicalSegment}
 */
export function toCanonicalSegment(raw = {}, index = 0) {
  return normalizeSegment(raw, index, { preserveLegacyAliases: false });
}

/**
 * Normalizes VoiceSettings into canonical 4-group layout (`audioMix`, `ttsDefaults`, `exportVideo`, `cleanBgm`),
 * optionally preserving flat legacy aliases for backward-compatible React components.
 * @param {Object|null|undefined} raw
 * @param {{ preserveFlatLegacy?: boolean }} [options]
 * @returns {Object}
 */
export function normalizeVoiceSettings(raw = {}, options = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const preserveFlatLegacy = options.preserveFlatLegacy !== false;
  const defMix = DEFAULT_CANONICAL_VOICE_SETTINGS.audioMix;
  const defTts = DEFAULT_CANONICAL_VOICE_SETTINGS.ttsDefaults;
  const defExp = DEFAULT_CANONICAL_VOICE_SETTINGS.exportVideo;
  const defBgm = DEFAULT_CANONICAL_VOICE_SETTINGS.cleanBgm;

  const srcMix = src.audioMix && typeof src.audioMix === 'object' ? src.audioMix : {};
  const srcTts = src.ttsDefaults && typeof src.ttsDefaults === 'object' ? src.ttsDefaults : {};
  const srcExp = src.exportVideo && typeof src.exportVideo === 'object' ? src.exportVideo : {};
  const srcClean = src.cleanBgm && typeof src.cleanBgm === 'object' ? src.cleanBgm : {};

  const bgVolume = getCanonicalBgVolume(src, defMix.bgVolume);
  const khmerVolume = getCanonicalKhmerVolume(src, defMix.khmerVolume);

  const audioMix = {
    bgVolume,
    khmerVolume,
    enableCustomBgm: Boolean(srcMix.enableCustomBgm ?? src.enableCustomBgm ?? defMix.enableCustomBgm),
    customBgmUrl: srcMix.customBgmUrl ?? src.customBgmUrl ?? defMix.customBgmUrl,
    customBgmPath: srcMix.customBgmPath ?? src.customBgmPath ?? src.bgmPath ?? defMix.customBgmPath,
    customBgmName: srcMix.customBgmName ?? src.customBgmName ?? defMix.customBgmName,
    customBgmDuration: resolveBoundedNumber([srcMix.customBgmDuration, src.customBgmDuration], 0, 86400, defMix.customBgmDuration),
  };

  const ttsDefaults = {
    voiceId: String(srcTts.voiceId || src.voiceId || src.defaultVoice || defTts.voiceId),
    speed: normalizeSegmentSpeed(srcTts.speed ?? src.speed, null),
    previewText: String(srcTts.previewText ?? src.previewText ?? defTts.previewText),
  };

  const rawZoom = srcExp.zoomScale ?? src.zoomScale ?? src.zoom;
  const zoomScale = parseFloat(resolveBoundedNumber([rawZoom], 1.0, 1.15, defExp.zoomScale).toFixed(2));
  const exportVideo = {
    burnSubtitles: (srcExp.burnSubtitles ?? src.burnSubtitles) !== undefined ? Boolean(srcExp.burnSubtitles ?? src.burnSubtitles) : defExp.burnSubtitles,
    subtitleColor: srcExp.subtitleColor ?? src.subtitleColor ?? defExp.subtitleColor,
    subtitleSize: srcExp.subtitleSize ?? src.subtitleSize ?? defExp.subtitleSize,
    aspectRatio: srcExp.aspectRatio ?? src.aspectRatio ?? defExp.aspectRatio,
    verticalStyle: srcExp.verticalStyle ?? src.verticalStyle ?? defExp.verticalStyle,
    enableMirrorFlip: Boolean(srcExp.enableMirrorFlip ?? src.enableMirrorFlip ?? defExp.enableMirrorFlip),
    zoomScale,
    enableColorGrade: Boolean(srcExp.enableColorGrade ?? src.enableColorGrade ?? defExp.enableColorGrade),
    youtubeSafeAudio: Boolean(srcExp.youtubeSafeAudio ?? src.youtubeSafeAudio ?? defExp.youtubeSafeAudio),
    enableWatermark: (srcExp.enableWatermark ?? src.enableWatermark) !== undefined ? Boolean(srcExp.enableWatermark ?? src.enableWatermark) : defExp.enableWatermark,
    watermarkText: srcExp.watermarkText ?? src.watermarkText ?? defExp.watermarkText,
    watermarkPosition: srcExp.watermarkPosition ?? src.watermarkPosition ?? defExp.watermarkPosition,
    watermarkColor: srcExp.watermarkColor ?? src.watermarkColor ?? defExp.watermarkColor,
    enableAntiTheft: Boolean(srcExp.enableAntiTheft ?? src.enableAntiTheft ?? defExp.enableAntiTheft),
    marqueeText: srcExp.marqueeText ?? src.marqueeText ?? defExp.marqueeText,
    marqueeSpeed: srcExp.marqueeSpeed ?? src.marqueeSpeed ?? defExp.marqueeSpeed,
    marqueePosition: srcExp.marqueePosition ?? src.marqueePosition ?? defExp.marqueePosition,
    marqueeTextColor: srcExp.marqueeTextColor ?? src.marqueeTextColor ?? defExp.marqueeTextColor,
    antiTheftBgStyle: srcExp.antiTheftBgStyle ?? src.antiTheftBgStyle ?? defExp.antiTheftBgStyle,
    antiTheftBlur: resolveBoundedNumber([srcExp.antiTheftBlur, src.antiTheftBlur], 0, 100, defExp.antiTheftBlur),
    antiTheftHeight: srcExp.antiTheftHeight ?? src.antiTheftHeight ?? defExp.antiTheftHeight,
    enableCornerMask: Boolean(srcExp.enableCornerMask ?? src.enableCornerMask ?? defExp.enableCornerMask),
    cornerMaskText: srcExp.cornerMaskText ?? src.cornerMaskText ?? defExp.cornerMaskText,
    cornerMaskStyle: srcExp.cornerMaskStyle ?? src.cornerMaskStyle ?? defExp.cornerMaskStyle,
    cornerMaskPosition: srcExp.cornerMaskPosition ?? src.cornerMaskPosition ?? defExp.cornerMaskPosition,
    cornerMaskWidth: resolveBoundedNumber([srcExp.cornerMaskWidth, src.cornerMaskWidth], 20, 2000, defExp.cornerMaskWidth),
    cornerMaskHeight: resolveBoundedNumber([srcExp.cornerMaskHeight, src.cornerMaskHeight], 16, 1000, defExp.cornerMaskHeight),
    cornerMaskOpacity: resolveBoundedNumber([srcExp.cornerMaskOpacity, src.cornerMaskOpacity], 0, 1, defExp.cornerMaskOpacity),
    cornerMaskBlur: resolveBoundedNumber([srcExp.cornerMaskBlur, src.cornerMaskBlur], 0, 100, defExp.cornerMaskBlur),
    cornerMaskOffsetX: resolveBoundedNumber([srcExp.cornerMaskOffsetX, src.cornerMaskOffsetX], 0, 500, defExp.cornerMaskOffsetX),
    cornerMaskOffsetY: resolveBoundedNumber([srcExp.cornerMaskOffsetY, src.cornerMaskOffsetY], 0, 500, defExp.cornerMaskOffsetY),
    cornerMaskXPercent: srcExp.cornerMaskXPercent ?? src.cornerMaskXPercent ?? defExp.cornerMaskXPercent,
    cornerMaskYPercent: srcExp.cornerMaskYPercent ?? src.cornerMaskYPercent ?? defExp.cornerMaskYPercent,
  };

  const cleanBgmEnabledRaw = srcClean.enabled ?? src.enableDemucs ?? src.useDemucs;
  const cleanBgm = {
    enabled: cleanBgmEnabledRaw !== undefined ? Boolean(cleanBgmEnabledRaw) : defBgm.enabled,
    preset: String(srcClean.preset || src.separationPreset || defBgm.preset),
  };

  if (!preserveFlatLegacy) {
    return { audioMix, ttsDefaults, exportVideo, cleanBgm };
  }

  return {
    ...src,
    audioMix,
    ttsDefaults,
    exportVideo,
    cleanBgm,
    bgVolume: audioMix.bgVolume,
    duckingVolume: audioMix.bgVolume,
    khmerVolume: audioMix.khmerVolume,
    enableCustomBgm: audioMix.enableCustomBgm,
    customBgmUrl: audioMix.customBgmUrl,
    customBgmPath: audioMix.customBgmPath,
    customBgmName: audioMix.customBgmName,
    customBgmDuration: audioMix.customBgmDuration,
    voiceId: ttsDefaults.voiceId,
    speed: src.speed !== undefined ? src.speed : ttsDefaults.speed,
    previewText: ttsDefaults.previewText,
    enableDemucs: cleanBgm.enabled,
    separationPreset: cleanBgm.preset,
    ...exportVideo,
  };
}

/**
 * Strict 4-group canonical VoiceSettings projection.
 * @param {Object|null|undefined} raw
 * @returns {CanonicalVoiceSettings}
 */
export function toCanonicalVoiceSettings(raw = {}) {
  return normalizeVoiceSettings(raw, { preserveFlatLegacy: false });
}

/**
 * Extracts raw segment array from an episode.
 * @param {Object|null|undefined} ep
 * @returns {Array<Object>}
 */
export function getEpisodeSegments(ep) {
  if (!ep || typeof ep !== 'object') return [];
  if (Array.isArray(ep.scriptData?.segments)) return ep.scriptData.segments;
  if (Array.isArray(ep.segments)) return ep.segments;
  if (Array.isArray(ep.scriptSegments)) return ep.scriptSegments;
  return [];
}

/**
 * Normalizes an episode object at frontend read/write boundaries.
 * @param {Object} raw
 * @param {{ preserveLegacyAliases?: boolean }} [options]
 * @returns {Object}
 */
export function normalizeEpisode(raw = {}, options = {}) {
  if (!raw || typeof raw !== 'object') return raw;
  const preserveLegacyAliases = options.preserveLegacyAliases !== false;

  const id = String(raw.id || `ep_${raw.episodeNumber || 1}`);
  const title = String(raw.title || raw.displayTitle || `ភាគទី ${raw.episodeNumber || 1} (EP${raw.episodeNumber || 1})`);
  const videoUrl = raw.videoUrl || raw.video?.videoUrl || raw.video?.url || null;
  const videoPath = raw.videoPath || raw.sourceVideoPath || raw.video?.videoPath || raw.video?.path || null;
  const fullAudioUrl = raw.fullAudioUrl || raw.masterAudioUrl || null;
  const bgmAudioUrl = raw.bgmAudioUrl || raw.cleanBgAudioUrl || raw.separatedBgAudioUrl || raw.noVocalsUrl || null;
  const cleanBgmPath = raw.cleanBgmPath || raw.noVocalsPath || raw.separatedBgAudioPath || null;
  const separationPreset = String(raw.separationPreset || raw.voiceSettings?.cleanBgm?.preset || 'turbo');
  const audioOutdated = Boolean(raw.audioOutdated);
  const audioGenerated = Boolean(raw.audioGenerated || (!audioOutdated && fullAudioUrl));
  const isDemucsDone = Boolean(raw.isDemucsDone || raw.hasDemucs || raw.demucsDone || cleanBgmPath || bgmAudioUrl);

  const rawSegments = getEpisodeSegments(raw);
  const normalizedSegments = rawSegments
    .filter((seg) => seg && typeof seg === 'object')
    .map((seg, idx) => normalizeSegment(seg, idx, { preserveLegacyAliases }));

  if (!preserveLegacyAliases) {
    return {
      id,
      title,
      videoUrl,
      videoPath,
      fullAudioUrl,
      bgmAudioUrl,
      cleanBgmPath,
      separationPreset,
      audioGenerated,
      audioOutdated,
      isDemucsDone,
      segments: normalizedSegments.map((seg, idx) => toCanonicalSegment(seg, idx)),
      ...(raw.voiceSettings ? { voiceSettings: toCanonicalVoiceSettings(raw.voiceSettings) } : {}),
    };
  }

  const next = {
    ...raw,
    id,
    title,
    ...(videoUrl !== null ? { videoUrl } : {}),
    ...(videoPath !== null ? { videoPath } : {}),
    ...(fullAudioUrl !== null || raw.fullAudioUrl !== undefined ? { fullAudioUrl } : {}),
    ...(bgmAudioUrl !== null ? { bgmAudioUrl } : {}),
    ...(cleanBgmPath !== null ? { cleanBgmPath } : {}),
    ...(raw.separationPreset !== undefined || isDemucsDone ? { separationPreset } : {}),
    audioGenerated,
    audioOutdated,
    ...(raw.isDemucsDone !== undefined || isDemucsDone ? { isDemucsDone } : {}),
  };

  if (raw.voiceSettings && typeof raw.voiceSettings === 'object' && !Array.isArray(raw.voiceSettings)) {
    next.voiceSettings = normalizeVoiceSettings(raw.voiceSettings, { preserveFlatLegacy: true });
  }

  if (raw.scriptData && Array.isArray(raw.scriptData.segments)) {
    next.scriptData = { ...raw.scriptData, segments: normalizedSegments };
  } else if (Array.isArray(raw.segments) || Array.isArray(raw.scriptSegments)) {
    next.scriptData = { ...(raw.scriptData || {}), segments: normalizedSegments };
    delete next.segments;
    delete next.scriptSegments;
  }

  return next;
}

/**
 * Strict canonical Episode projection.
 * @param {Object} raw
 * @returns {CanonicalEpisode}
 */
export function toCanonicalEpisode(raw = {}) {
  return normalizeEpisode(raw, { preserveLegacyAliases: false });
}
