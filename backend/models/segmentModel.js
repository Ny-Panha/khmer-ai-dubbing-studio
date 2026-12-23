const {
  SCHEMA_VERSION,
  parseTimestampToSeconds,
  parseTimeToSec,
  formatTime,
  toSrtTime,
  formatTimecode,
  migrateSegmentTimestamps,
  migrateProjectData,
} = require('./timestampUtils');

const {
  detectSpeakerGender,
  normalizeSpeakerName,
  getSpeakerId,
  getDefaultVoiceForGender,
} = require('./speakerRegistry');
const { hasChineseCharacters } = require('../utils/pinyinSpeakerUtils');
const { isShortEnglishDialogueCue } = require('../utils/translationQuality');

/**
 * Canonical Segment Data Schema (Single Source of Truth — Phase 2B)
 *
 * @typedef {Object} CanonicalSegment
 * @property {string} id - Stable segment identifier
 * @property {number} startSec - Segment start timestamp in seconds
 * @property {number} endSec - Segment end timestamp in seconds
 * @property {string} textZh - Source Chinese dialogue / subtitle text
 * @property {string} textKh - Translated Khmer dialogue text
 * @property {string} speaker - Speaker display name
 * @property {string} voiceId - Canonical TTS voice ID (e.g. 'km-KH-PisethNeural')
 * @property {'male'|'female'|'unknown'} gender - Canonical lowercase gender
 * @property {number} speed - Canonical numeric playback speed (0.5–2.5)
 * @property {number} baseAudioDurationSec - Unstretched 1.0x TTS audio duration in seconds
 * @property {number} finalAudioDuration - Effective playback audio duration in seconds
 * @property {string|null} audioUrl - Web-served `/uploads/...` URL for segment audio
 * @property {string|null} audioPath - Local/relative storage path for segment audio
 * @property {boolean} muted - Whether segment voice audio is muted
 * @property {boolean} skipTts - Whether segment should skip TTS
 * @property {boolean} keepOriginal - Whether original source audio must be retained for this cue
 * @property {boolean} audioOutdated - Whether segment audio needs regeneration
 * @property {number} trackRow - Timeline voice lane row index (0-based)
 */

/**
 * Single helper to check if a segment is muted across canonical (`muted`) and legacy (`isMuted`) fields.
 * @param {Object|null|undefined} seg
 * @returns {boolean}
 */
function isSegmentMuted(seg) {
  return Boolean(seg && (seg.muted === true || seg.isMuted === true));
}

/**
 * Single helper to check if a segment skips TTS across canonical (`skipTts`) and legacy (`skipTTS`) fields.
 * @param {Object|null|undefined} seg
 * @returns {boolean}
 */
function isSegmentSkipTts(seg) {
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
 * Unified segment start time getter (seconds), reading canonical `startSec` first then legacy aliases.
 * @param {Object|null|undefined} seg
 * @param {number} [fallback=0]
 * @returns {number}
 */
function getSegmentStartSec(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const raw = seg.startSec ?? seg.startSeconds ?? seg.audioStartSec ?? seg.startTime ?? seg.start;
  return parseTimeToSec(raw, fallback);
}

/**
 * Unified segment end time getter (seconds), reading canonical `endSec` first then legacy aliases.
 * @param {Object|null|undefined} seg
 * @param {number} [fallback=0]
 * @returns {number}
 */
function getSegmentEndSec(seg, fallback = 0) {
  if (!seg || typeof seg !== 'object') return fallback;
  const raw = seg.endSec ?? seg.endSeconds ?? seg.audioEndSec ?? seg.endTime ?? seg.end;
  return parseTimeToSec(raw, fallback);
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
 * Unified source Chinese text getter across canonical (`textZh`) and legacy aliases.
 * @param {Object|null|undefined} seg
 * @returns {string}
 */
function getSegmentChineseText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return firstNonEmptyText(
    seg.originalChineseText,
    seg.chineseText,
    seg.originalText,
    seg.original,
    seg.textZh,
    seg.sourceText
  );
}

/**
 * Unified translated Khmer text getter across live edited aliases and canonical `textKh`.
 * Prefers `khmerText`/`khmerTranslatedText`/`khmer` over `textKh` so legacy writers or
 * already-diverged disk records with stale `textKh` never revert user edits.
 * @param {Object|null|undefined} seg
 * @returns {string}
 */
// Audio provenance belongs to the spoken version only while its source script is unchanged.
function getSegmentSpokenText(seg) {
  const script = getSegmentKhmerText(seg) || String(seg?.text || '').trim();
  return seg?.autoFitSpokenText && seg.autoShortenedFrom === script ? seg.autoFitSpokenText : script;
}

function getSegmentKhmerText(seg) {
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
 * Normalizes segment gender to canonical lowercase `'male' | 'female' | 'unknown'`.
 * @param {string|null|undefined} rawGender
 * @returns {'male'|'female'|'unknown'}
 */
function normalizeSegmentGender(rawGender) {
  const token = String(rawGender || '').trim().toLowerCase();
  if (token === 'female' || token === 'f') return 'female';
  if (token === 'male' || token === 'm') return 'male';
  return 'unknown';
}

/**
 * Normalizes segment playback speed to a canonical numeric multiplier (0.5–2.5).
 * Preserves baked auto-fit speed (`audioFileSpeed` / `appliedSpeed`) when `speed` is `'normal'` or unset.
 * @param {number|string|null|undefined} rawSpeed
 * @param {Object} [seg]
 * @returns {number}
 */
function normalizeSegmentSpeed(rawSpeed, seg = null) {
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

function resolveOptionalPositiveNumber(...candidates) {
  for (const val of candidates) {
    if (val === undefined || val === null || val === '') continue;
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) return parseFloat(num.toFixed(3));
  }
  return 0;
}

/**
 * Normalizes a raw/legacy segment object at the read/write boundary.
 * Populates all 17 canonical fields while preserving existing metadata & legacy read compatibility.
 * @param {Object} raw
 * @param {number} [index=0]
 * @param {{ preserveLegacyAliases?: boolean }} [options]
 * @returns {Object}
 */
function normalizeSegment(raw = {}, index = 0, options = {}) {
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
  const voiceId = String(raw.voiceId || raw.khmerVoiceId || raw.voiceOverride || raw.voice || '').trim() ||
    (gender !== 'unknown' ? getDefaultVoiceForGender(gender.toUpperCase()) : '');

  const speed = normalizeSegmentSpeed(raw.speed, raw);
  const finalAudioDuration = resolveOptionalPositiveNumber(
    raw.finalAudioDuration,
    raw.audioDurationSec,
    raw.audioDuration
  );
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
    // Keep legacy mirrors aligned during migration so zero existing consumers break
    khmerText: textKh,
    khmerTranslatedText: textKh,
    khmer: textKh,
    originalChineseText: textZh,
    chineseText: textZh,
    ...(raw.audioDurationSec !== undefined || finalAudioDuration > 0 ? { audioDurationSec: finalAudioDuration } : {}),
  };

  // Remove drifted duplicate mute/skip keys in favor of canonical `muted` & `skipTts`
  delete normalized.isMuted;
  delete normalized.skipTTS;
  return normalized;
}

/**
 * Lightweight, zero-bloat storage-boundary normalizer for segments.
 * Only upgrades drifted legacy keys that are actually present without inflating sparse objects.
 * @param {Object} raw
 * @returns {Object}
 */
function normalizeSegmentForStorage(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  let next = null;
  const ensureCopy = () => {
    if (!next) next = { ...raw };
    return next;
  };

  if (raw.startSec === undefined && (raw.startSeconds !== undefined || raw.startTime !== undefined)) {
    ensureCopy().startSec = parseFloat(getSegmentStartSec(raw, 0).toFixed(3));
  }
  if (raw.endSec === undefined && (raw.endSeconds !== undefined || raw.endTime !== undefined)) {
    ensureCopy().endSec = parseFloat(getSegmentEndSec(raw, 0).toFixed(3));
  }
  const hasChineseSourceAlias =
    raw.originalChineseText !== undefined || raw.chineseText !== undefined ||
    raw.originalText !== undefined || raw.original !== undefined || raw.sourceText !== undefined;
  if (hasChineseSourceAlias) {
    const resolvedZh = getSegmentChineseText(raw);
    if (raw.textZh === undefined || (resolvedZh && raw.textZh !== resolvedZh)) {
      ensureCopy().textZh = resolvedZh;
    }
  }
  const hasKhmerSourceAlias =
    raw.khmerTranslatedText !== undefined || raw.khmerText !== undefined ||
    raw.khmer_dialogue !== undefined || (raw.khmer !== undefined && (raw.original !== undefined || raw.originalChineseText !== undefined || raw.chineseText !== undefined || raw.startSec !== undefined || raw.startTime !== undefined || raw.startSeconds !== undefined));
  if (hasKhmerSourceAlias) {
    const resolvedKh = getSegmentKhmerText(raw);
    if (raw.textKh === undefined || (resolvedKh && raw.textKh !== resolvedKh)) {
      ensureCopy().textKh = resolvedKh;
    }
  }
  if (raw.isMuted !== undefined) {
    const c = ensureCopy();
    c.muted = isSegmentMuted(raw);
    delete c.isMuted;
  }
  if (raw.skipTTS !== undefined) {
    const c = ensureCopy();
    c.skipTts = isSegmentSkipTts(raw);
    delete c.skipTTS;
  }
  if (raw.audioFile !== undefined && !raw.audioPath) {
    ensureCopy().audioPath = raw.audioFile;
  }
  if (raw.rawAudioDurationSec !== undefined && raw.baseAudioDurationSec === undefined) {
    const base = resolveOptionalPositiveNumber(raw.rawAudioDurationSec);
    if (base > 0) ensureCopy().baseAudioDurationSec = base;
  }
  if (raw.audioDurationSec !== undefined && raw.finalAudioDuration === undefined) {
    const fin = resolveOptionalPositiveNumber(raw.audioDurationSec);
    if (fin > 0) ensureCopy().finalAudioDuration = fin;
  }

  return next || raw;
}

/**
 * Returns a strict canonical Segment projection.
 * @param {Object} raw
 * @param {number} [index=0]
 * @returns {CanonicalSegment}
 */
function toCanonicalSegment(raw = {}, index = 0) {
  return normalizeSegment(raw, index, { preserveLegacyAliases: false });
}

/**
 * Create and normalize a single segment adhering to the schema
 * @param {Object} raw 
 * @param {number} index 
 * @param {string} [defaultMode='dialogue'] 
 * @returns {Object}
 */
function createSegment(raw = {}, index = 0, defaultMode = 'dialogue') {
  const mode = raw.mode || defaultMode;
  const rawStartSec = getSegmentStartSec(raw, index * 4);
  let rawEndSec = getSegmentEndSec(raw, rawStartSec + 3.5);
  const rawDuration = rawEndSec - rawStartSec;
  const isMicroDuration = isNaN(rawEndSec) || rawDuration < 0.6; // Strictly blocks 0.01s or zero duration
  
  if (rawEndSec <= rawStartSec || isMicroDuration) {
    const textLen = (getSegmentKhmerText(raw) || getSegmentChineseText(raw)).length || 8;
    const safeDuration = Math.max(1.8, Math.min(8.0, parseFloat((textLen * 0.16).toFixed(2))));
    rawEndSec = parseFloat((rawStartSec + safeDuration).toFixed(2));
  }

  const id = raw.segmentId ? String(raw.segmentId) : (raw.id ? String(raw.id) : `seg_${Date.now()}_${index + 1}`);
  const segmentId = id;
  const originalChineseText = getSegmentChineseText(raw);
  const original = originalChineseText;
  const khmerTranslatedText = getSegmentKhmerText(raw);
  const khmer = khmerTranslatedText;
  const rawSpeaker = (raw.speakerName || raw.speaker || '').trim() || (
    mode === 'dialogue' ? 'តួអង្គ' : (
      mode === 'subtitles' || mode === 'title_translation' ? 'ចំណងជើង/Subtitle' : 'អ្នកសម្រាយរឿង'
    )
  );
  const explicitRawGender = String(raw.speakerGender || raw.gender || raw.voiceGender || '').trim().toLowerCase();
  const hasExplicitGender = explicitRawGender === 'female' || explicitRawGender === 'male' || explicitRawGender === 'f' || explicitRawGender === 'm';
  const explicitGenderUpper = (explicitRawGender === 'female' || explicitRawGender === 'f') ? 'FEMALE' : ((explicitRawGender === 'male' || explicitRawGender === 'm') ? 'MALE' : 'UNKNOWN');
  const isManual = Boolean(raw.userOverridden || raw.voiceAssignmentSource === 'manual' || raw.voiceOverride);
  const isStep1Verified = Boolean(
    raw.speakerStatus === 'verified' ||
    raw.speakerVerified === true ||
    raw.voiceAssignmentSource === 'multimodal_verified' ||
    raw.voiceAssignmentSource === 'series_glossary'
  );
  // Never infer speaker gender from translated Khmer text when Step 1 verified/evaluated speaker exists or over explicit verified gender
  const titleGender = isStep1Verified && hasExplicitGender
    ? explicitGenderUpper
    : detectSpeakerGender(rawSpeaker, '', '');
  const speakerGender = (isManual || isStep1Verified) && hasExplicitGender
    ? explicitGenderUpper
    : ((!isManual && titleGender !== 'UNKNOWN')
        ? titleGender
        : (hasExplicitGender ? explicitGenderUpper : detectSpeakerGender(rawSpeaker, '', '')));
  const speaker = hasChineseCharacters(rawSpeaker)
    ? normalizeSpeakerName(rawSpeaker, speakerGender === 'FEMALE' ? 'female' : 'male')
    : rawSpeaker;
  const speakerName = speaker;
  const speakerId = raw.speakerId || getSpeakerId(speaker);
  const derivedVoice = (speakerGender === 'FEMALE' || speakerGender === 'MALE')
    ? getDefaultVoiceForGender(speakerGender)
    : null;
  const voiceId = isManual
    ? (raw.voiceOverride || raw.khmerVoiceId || raw.voiceId || raw.voice || derivedVoice || getDefaultVoiceForGender(speakerGender))
    : (derivedVoice || raw.khmerVoiceId || raw.voiceId || getDefaultVoiceForGender(speakerGender));
  const voiceProvider = raw.voiceProvider || (voiceId === 'km' ? 'google-translate-tts' : 'edge-tts');

  const audioStartSec = raw.audioStartSec !== undefined 
    ? parseTimeToSec(raw.audioStartSec, rawStartSec)
    : (raw.audioStart ? parseTimeToSec(raw.audioStart, rawStartSec) : rawStartSec);

  const audioDurationSec = raw.audioDurationSec ? parseFloat(raw.audioDurationSec) : 0;
  const audioEndSec = audioDurationSec > 0 
    ? parseFloat((audioStartSec + audioDurationSec).toFixed(2))
    : (raw.audioEndSec !== undefined ? parseTimeToSec(raw.audioEndSec, rawEndSec) : rawEndSec);

  const audioFile = raw.audioFile || null;
  const audioUrl = raw.audioUrl || (audioFile ? `/uploads/${audioFile}` : null);
  const audioPath = raw.audioPath || audioFile || null;
  const muted = isSegmentMuted(raw);
  const skipTts = isSegmentSkipTts(raw);
  const speed = normalizeSegmentSpeed(raw.speed, raw);
  const finalAudioDuration = resolveOptionalPositiveNumber(raw.finalAudioDuration, audioDurationSec, raw.audioDuration);
  const baseAudioDurationSec = resolveOptionalPositiveNumber(raw.baseAudioDurationSec, raw.rawAudioDurationSec, raw.rawAudioDur, finalAudioDuration);
  const trackRow = (typeof raw.trackRow === 'number' && Number.isFinite(raw.trackRow) && raw.trackRow >= 0) ? Math.floor(raw.trackRow) : 0;

  // Translation status detection
  let translationStatus = raw.translationStatus || (khmer ? 'translated' : (originalChineseText ? 'review_needed' : 'pending'));
  if (raw.textStatus === 'text_updated') {
    translationStatus = 'edited';
  }

  // TTS status detection
  let ttsStatus = raw.ttsStatus || 'pending';
  if (audioFile && audioDurationSec > 0) {
    ttsStatus = (raw.audioOutdated || translationStatus === 'edited') ? 'outdated' : 'ready';
  } else if (raw.textStatus === 'generating' || raw.isGenerating) {
    ttsStatus = 'generating';
  } else if (raw.textStatus === 'error' || raw.regenError) {
    ttsStatus = 'error';
  }

  let status = raw.status || (ttsStatus === 'ready' ? 'audio_ready' : (khmer ? 'translated' : 'pending'));

  const voiceGender = isManual
    ? (String(raw.voiceGender || (speakerGender === 'FEMALE' ? 'female' : (speakerGender === 'MALE' ? 'male' : 'unknown'))).toLowerCase())
    : (speakerGender === 'FEMALE' ? 'female' : (speakerGender === 'MALE' ? 'male' : (raw.voiceGender || 'unknown')));
  const genderConfidence = typeof raw.genderConfidence === 'number' && raw.genderConfidence !== 0.5
    ? raw.genderConfidence
    : (voiceGender === 'unknown' ? null : 0.85);
  const khmerVoiceId = voiceId;
  const voiceAssignmentSource = raw.voiceAssignmentSource || (isManual ? 'manual' : (voiceGender === 'unknown' ? 'fallback' : 'automatic'));

  // Inner-Thought & Delivery Classification metadata
  const deliveryType = raw.deliveryType && ['out_loud', 'inner_thought', 'narration', 'unknown'].includes(raw.deliveryType)
    ? raw.deliveryType
    : (mode === 'recap' ? 'narration' : 'out_loud');
  const deliveryOverride = Boolean(raw.deliveryOverride);
  const deliveryConfidence = typeof raw.deliveryConfidence === 'number'
    ? raw.deliveryConfidence
    : (deliveryType === 'unknown' ? null : (deliveryOverride ? 1.0 : 0.9));
  const deliveryReviewNeeded = Boolean(raw.deliveryReviewNeeded || deliveryType === 'unknown');
  const audioEffect = raw.audioEffect || (deliveryType === 'inner_thought' ? 'inner_thought_reverb' : 'none');
  const effectConfig = deliveryType === 'inner_thought'
    ? resolveInnerThoughtEffectConfig(raw.effectConfig)
    : null;
  const rawAudioPath = raw.rawAudioPath || null;
  const rawAudioFile = raw.rawAudioFile || null;

  const segment = {
    id,
    segmentId,
    ...(raw.sourceCueId ? { sourceCueId: raw.sourceCueId } : {}),
    mode,
    startSec: parseFloat(rawStartSec.toFixed(2)),
    endSec: parseFloat(rawEndSec.toFixed(2)),
    sourceStartSec: typeof raw.sourceStartSec === 'number' ? parseFloat(raw.sourceStartSec.toFixed(2)) : parseFloat(rawStartSec.toFixed(2)),
    sourceEndSec: typeof raw.sourceEndSec === 'number' ? parseFloat(raw.sourceEndSec.toFixed(2)) : parseFloat(rawEndSec.toFixed(2)),
    start: formatTime(rawStartSec),
    end: formatTime(rawEndSec),
    original,
    originalText: originalChineseText,
    originalChineseText,
    chineseText: originalChineseText,
    textZh: originalChineseText,
    khmer,
    khmerText: khmerTranslatedText,
    khmerTranslatedText,
    textKh: khmerTranslatedText,
    speaker,
    speakerName,
    speakerId,
    speakerGender,
    gender: voiceGender === 'female' ? 'female' : (voiceGender === 'male' ? 'male' : 'unknown'),
    voiceGender,
    speakerConfidence: typeof raw.speakerConfidence === 'number' ? raw.speakerConfidence : (genderConfidence ?? (voiceGender === 'unknown' ? 0.45 : 0.85)),
    genderConfidence,
    speakerStatus: raw.speakerStatus || (voiceGender === 'unknown' ? 'review_needed' : 'verified'),
    speakerReviewNeeded: Boolean(raw.speakerReviewNeeded || (voiceGender === 'unknown' && !isManual)),
    unverifiedSpeaker: Boolean(raw.unverifiedSpeaker || (voiceGender === 'unknown' && !isManual)),
    ...(raw.speakerEvidence ? { speakerEvidence: raw.speakerEvidence } : {}),
    ...(Array.isArray(raw.internalSpeakerTurns) && raw.internalSpeakerTurns.length > 0 ? { internalSpeakerTurns: raw.internalSpeakerTurns } : {}),
    khmerVoiceId,
    voiceId: khmerVoiceId,
    voice: khmerVoiceId,
    voiceAssignmentSource,
    userOverridden: isManual,
    voiceProvider,
    deliveryType,
    deliveryOverride,
    deliveryConfidence,
    deliveryReviewNeeded,
    audioEffect,
    effectConfig,
    rawAudioPath,
    rawAudioFile,
    audioFile,
    audioUrl,
    audioPath,
    audioDurationSec: parseFloat(audioDurationSec.toFixed(2)),
    baseAudioDurationSec,
    finalAudioDuration,
    speed,
    muted,
    skipTts,
    trackRow,
    audioStartSec: parseFloat(audioStartSec.toFixed(2)),
    audioEndSec: parseFloat(audioEndSec.toFixed(2)),
    audioStart: formatTime(audioStartSec),
    audioEnd: formatTime(audioEndSec),
    schemaVersion: SCHEMA_VERSION,
    status,
    translationStatus,
    ttsStatus,
    audioOutdated: Boolean(raw.audioOutdated || ttsStatus === 'outdated'),
    reviewNeeded: Boolean(isMicroDuration || raw.reviewNeeded || translationStatus === 'review_needed' || voiceGender === 'unknown'),
    isFallback: Boolean(raw.isFallback || (voiceGender === 'unknown' && !isManual)),
    uncertainTiming: Boolean(isMicroDuration || raw.uncertainTiming),
    duration: parseFloat((rawEndSec - rawStartSec).toFixed(2)),
    timingType: raw.timingType || (isMicroDuration ? 'uncertain_micro_adjusted' : 'approximate'), // 'approximate' | 'exact' | 'user_adjusted'
    validationErrors: [],
  };

  validateSegment(segment);
  return segment;
}

/**
 * Validate a segment and populate validationErrors array
 * @param {Object} seg 
 * @returns {Array<string>}
 */
function validateSegment(seg) {
  const errors = [];

  if (seg.endSec <= seg.startSec) {
    errors.push('ពេលវេលាបញ្ចប់ (End) ត្រូវតែធំជាងពេលវេលាចាប់ផ្តើម (Start)');
  }

  if (!seg.khmerTranslatedText && !seg.khmer) {
    if (seg.originalChineseText || seg.original) {
      errors.push('មិនទាន់មានអត្ថបទបកប្រែជាភាសាខ្មែរឡើយ (ត្រូវការ Review)');
    } else {
      errors.push('មិនទាន់មានអត្ថបទដើម ឬអត្ថបទបកប្រែជាភាសាខ្មែរឡើយ');
    }
  }

  // Audio duration overflow check
  if (seg.audioDurationSec > 0) {
    const targetInterval = seg.endSec - seg.startSec;
    const diff = seg.audioDurationSec - targetInterval;
    if (diff > 0.4) {
      errors.push(`សំឡេង AI វែងជាងឈុតឆាក +${diff.toFixed(1)}s (សូមកាត់បន្ថយពាក្យ ឬពន្លឿន Speed)`);
    }
  }

  seg.validationErrors = errors;
  return errors;
}

/**
 * Normalize an array of segments
 * @param {Array} segments 
 * @param {string} [defaultMode='dialogue'] 
 * @returns {Array}
 */
function normalizeSegmentList(segments, defaultMode = 'dialogue') {
  if (!segments || !Array.isArray(segments)) return [];
  let prevEndSec = 0;
  return segments.map((s, idx) => {
    const seg = createSegment(s, idx, defaultMode);
    if (idx > 0 && seg.startSec < prevEndSec) {
      const dur = Math.max(1.8, parseFloat((seg.endSec - seg.startSec).toFixed(2)));
      seg.startSec = parseFloat((prevEndSec + 0.15).toFixed(2));
      seg.endSec = parseFloat((seg.startSec + dur).toFixed(2));
      seg.start = formatTime(seg.startSec);
      seg.end = formatTime(seg.endSec);
      seg.audioStartSec = seg.startSec;
      seg.audioEndSec = seg.endSec;
      seg.audioStart = seg.start;
      seg.audioEnd = seg.end;
    }
    prevEndSec = Math.max(prevEndSec, seg.endSec);
    return seg;
  });
}

const LEGACY_INNER_THOUGHT_EFFECT_CONFIGS = Object.freeze([
  Object.freeze({
    inGain: 0.85,
    outGain: 0.75,
    delays: '40|90',
    decays: '0.3|0.15',
  }),
  Object.freeze({
    inGain: 0.78,
    outGain: 0.85,
    delays: '70|150|240',
    decays: '0.42|0.28|0.15',
  }),
  Object.freeze({
    inGain: 0.9,
    outGain: 0.55,
    delays: '28|60',
    decays: '0.18|0.08',
  }),
]);

const LEGACY_INNER_THOUGHT_EFFECT_CONFIG = LEGACY_INNER_THOUGHT_EFFECT_CONFIGS[0];

const DEFAULT_INNER_THOUGHT_EFFECT_CONFIG = Object.freeze({
  inGain: 0.88,
  outGain: 0.65,
  delays: '35|75',
  decays: '0.24|0.12',
});

function isLegacyInnerThoughtDefaults(cfg) {
  if (!cfg || typeof cfg !== 'object') return false;
  return LEGACY_INNER_THOUGHT_EFFECT_CONFIGS.some(
    (legacy) =>
      Number(cfg.inGain) === legacy.inGain &&
      Number(cfg.outGain) === legacy.outGain &&
      String(cfg.delays || '') === legacy.delays &&
      String(cfg.decays || '') === legacy.decays
  );
}

const SAFE_ECHO_LIST_RE = /^\d+(?:\.\d+)?(?:\|\d+(?:\.\d+)?){0,7}$/;

function resolveInnerThoughtEffectConfig(rawConfig = null) {
  if (!rawConfig || typeof rawConfig !== 'object' || isLegacyInnerThoughtDefaults(rawConfig)) {
    return { ...DEFAULT_INNER_THOUGHT_EFFECT_CONFIG };
  }
  const parsedInGain = Number(rawConfig.inGain);
  const parsedOutGain = Number(rawConfig.outGain);
  const rawDelays = String(rawConfig.delays ?? '').trim();
  const rawDecays = String(rawConfig.decays ?? '').trim();
  return {
    inGain: Number.isFinite(parsedInGain)
      ? Math.max(0.05, Math.min(1.0, parsedInGain))
      : DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.inGain,
    outGain: Number.isFinite(parsedOutGain)
      ? Math.max(0.05, Math.min(1.0, parsedOutGain))
      : DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.outGain,
    delays: SAFE_ECHO_LIST_RE.test(rawDelays)
      ? rawDelays
      : DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.delays,
    decays: SAFE_ECHO_LIST_RE.test(rawDecays)
      ? rawDecays
      : DEFAULT_INNER_THOUGHT_EFFECT_CONFIG.decays,
  };
}

const KHMER_TEXT_ALIAS_KEYS = ['khmerText', 'khmerTranslatedText', 'khmer', 'textKh'];
const CHINESE_TEXT_ALIAS_KEYS = ['originalChineseText', 'chineseText', 'originalText', 'original', 'textZh'];

function resolveEditedAliasValue(source, prevSeg, keys) {
  const presentKeys = keys.filter((k) => Object.prototype.hasOwnProperty.call(source, k) && source[k] !== undefined);
  if (presentKeys.length === 0) return { hasValue: false, value: undefined };

  if (prevSeg && typeof prevSeg === 'object') {
    for (const k of presentKeys) {
      if (String(source[k] ?? '') !== String(prevSeg[k] ?? '')) {
        return { hasValue: true, value: source[k] };
      }
    }
  }
  return { hasValue: true, value: source[presentKeys[0]] };
}

/**
 * Aligns Khmer and Chinese text alias fields when applying a partial patch onto a segment,
 * preventing stale `textKh`/`textZh` from shadowing edited `khmerText`/`chineseText` (or vice versa).
 */
function syncSegmentTextAliasesOnPatch(prevSeg, patch, nextSeg) {
  if (!patch || typeof patch !== 'object' || !nextSeg || typeof nextSeg !== 'object') return nextSeg;

  const kh = resolveEditedAliasValue(patch, prevSeg, KHMER_TEXT_ALIAS_KEYS);
  if (kh.hasValue) {
    nextSeg.textKh = kh.value;
    nextSeg.khmerText = kh.value;
    nextSeg.khmerTranslatedText = kh.value;
    nextSeg.khmer = kh.value;
  }

  const zh = resolveEditedAliasValue(patch, prevSeg, CHINESE_TEXT_ALIAS_KEYS);
  if (zh.hasValue) {
    nextSeg.textZh = zh.value;
    nextSeg.originalChineseText = zh.value;
    nextSeg.chineseText = zh.value;
    nextSeg.originalText = zh.value;
    nextSeg.original = zh.value;
  }

  return nextSeg;
}

/**
 * Reconciles Khmer/Chinese text aliases on a full incoming segment against its prior disk copy.
 * If an editor updated `khmer`/`khmerText`/`khmerTranslatedText` while leaving `textKh` equal to
 * the prior disk value (or vice versa), all alias keys are aligned to the newly edited value.
 */
function reconcileSegmentTextAliasesFromPrev(nextSeg, prevSeg = null) {
  if (!nextSeg || typeof nextSeg !== 'object') return nextSeg;
  let copy = null;
  const ensureCopy = () => {
    if (!copy) copy = { ...nextSeg };
    return copy;
  };

  const alignKeyGroup = (keys, canonicalKey) => {
    const presentKeys = keys.filter((k) => Object.prototype.hasOwnProperty.call(nextSeg, k) && nextSeg[k] !== undefined);
    if (presentKeys.length < 2) return;
    const firstVal = nextSeg[presentKeys[0]];
    const hasDisagreement = presentKeys.some((k) => nextSeg[k] !== firstVal);
    if (!hasDisagreement) return;
    const resolved = resolveEditedAliasValue(nextSeg, prevSeg, keys);
    if (!resolved.hasValue) return;
    const c = ensureCopy();
    for (const k of presentKeys) {
      c[k] = resolved.value;
    }
    if (Object.prototype.hasOwnProperty.call(nextSeg, canonicalKey)) {
      c[canonicalKey] = resolved.value;
    }
  };

  if (prevSeg && typeof prevSeg === 'object') {
    alignKeyGroup(KHMER_TEXT_ALIAS_KEYS, 'textKh');
    alignKeyGroup(CHINESE_TEXT_ALIAS_KEYS, 'textZh');
  }

  return copy || nextSeg;
}

module.exports = {
  SCHEMA_VERSION,
  LEGACY_INNER_THOUGHT_EFFECT_CONFIG,
  DEFAULT_INNER_THOUGHT_EFFECT_CONFIG,
  resolveInnerThoughtEffectConfig,
  parseTimestampToSeconds,
  parseTimeToSec,
  formatTime,
  toSrtTime,
  formatTimecode,
  isSegmentMuted,
  isSegmentSkipTts,
  getSegmentStartSec,
  getSegmentEndSec,
  getSegmentChineseText,
  getSegmentKhmerText,
  getSegmentSpokenText,
  syncSegmentTextAliasesOnPatch,
  reconcileSegmentTextAliasesFromPrev,
  normalizeSegmentGender,
  normalizeSegmentSpeed,
  normalizeSegment,
  normalizeSegmentForStorage,
  toCanonicalSegment,
  createSegment,
  validateSegment,
  normalizeSegmentList,
  migrateSegmentTimestamps,
  migrateProjectData,
};