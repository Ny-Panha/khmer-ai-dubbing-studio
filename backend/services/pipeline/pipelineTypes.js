/**
 * Canonical Types, Constants, and Schema Definitions for Khmer AI Dubbing Pipeline
 */
const {
  validateKhmerTranslationQuality,
} = require('../../utils/translationQuality');
const {
  classifyTextEvent,
  isNonSpokenMetadataCategory,
} = require('../../utils/textEventClassifier');

const PIPELINE_STAGES = Object.freeze([
  'ingestEpisode',
  'analyzeSourceMedia',
  'extractChineseSubtitles',
  'analyzeDialogueAudio',
  'reconcileTimelineEvidence',
  'generateModeSpecificScript',
  'translateAndValidateKhmer',
  'validateSubtitleTiming',
  'generateSegmentTTS',
  'previewAndExport',
]);

const PIPELINE_STATUS = Object.freeze({
  QUEUED: 'queued',
  ANALYZING: 'analyzing',
  EXTRACTING_SUBTITLES: 'extracting_subtitles',
  TRANSCRIBING_AUDIO: 'transcribing_audio',
  RECONCILING: 'reconciling',
  TRANSLATING: 'translating',
  VALIDATING: 'validating',
  GENERATING_TTS: 'generating_tts',
  READY_FOR_REVIEW: 'ready_for_review',
  EXPORTING: 'exporting',
  COMPLETED: 'completed',
  FAILED: 'failed',
});

const GENERATION_MODES = Object.freeze({
  MODE_A_DIALOGUE: 'dialogue',
  MODE_B_RECAP: 'recap',
  MODE_C_SUBTITLES: 'subtitles',
  FAST_OCR: 'fast_ocr',
});

const OCR_ENGINE_MODES = Object.freeze({
  HYBRID: 'hybrid',
  GEMINI_ONLY: 'gemini_only',
});

const RELATIONSHIP_TYPES = Object.freeze([
  'couple',
  'parent_child',
  'grandparent_grandchild',
  'sibling',
  'boss_staff',
  'friend',
  'enemy',
  'stranger',
  'self_monologue',
]);

const SCENE_RELATION_HINTS = Object.freeze([
  'couple',
  'family_elder',
  'workplace',
  'hostile',
  'casual',
  'alone',
]);

const RELATIONSHIP_TYPE_ALIASES = Object.freeze({
  couple: 'couple',
  lovers: 'couple',
  lover: 'couple',
  romantic: 'couple',
  romance: 'couple',
  spouse: 'couple',
  married: 'couple',
  husband_wife: 'couple',
  parent_child: 'parent_child',
  parent: 'parent_child',
  child: 'parent_child',
  family: 'parent_child',
  grandparent_grandchild: 'grandparent_grandchild',
  grandparent: 'grandparent_grandchild',
  grandchild: 'grandparent_grandchild',
  elder_grandchild: 'grandparent_grandchild',
  sibling: 'sibling',
  siblings: 'sibling',
  brother_sister: 'sibling',
  senior_junior: 'sibling',
  boss_staff: 'boss_staff',
  workplace: 'boss_staff',
  boss: 'boss_staff',
  colleague: 'boss_staff',
  superior_subordinate: 'boss_staff',
  respect: 'boss_staff',
  friend: 'friend',
  friends: 'friend',
  peer: 'friend',
  casual: 'friend',
  enemy: 'enemy',
  hostile: 'enemy',
  rival: 'enemy',
  fight: 'enemy',
  rude: 'enemy',
  stranger: 'stranger',
  public: 'stranger',
  unknown: 'stranger',
  self_monologue: 'self_monologue',
  monologue: 'self_monologue',
  inner_thought: 'self_monologue',
  alone: 'self_monologue',
});

function normalizeRelationshipType(rawValue) {
  if (!rawValue) return null;
  const key = String(rawValue).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  return RELATIONSHIP_TYPE_ALIASES[key] || (RELATIONSHIP_TYPES.includes(key) ? key : null);
}

function normalizePronounPair(rawPair) {
  if (!rawPair) return null;
  if (typeof rawPair === 'string') {
    const clean = rawPair.trim();
    if (!clean) return null;
    const parts = clean.split(/\s*[/|→➜-]\s*/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      return { self: parts[0], other: parts[1] };
    }
    if (parts.length === 1) {
      return { self: parts[0], other: '' };
    }
    return null;
  }
  if (typeof rawPair === 'object') {
    const self = String(rawPair.self ?? rawPair.selfKh ?? rawPair.selfPronoun ?? '').trim();
    const other = String(rawPair.other ?? rawPair.otherKh ?? rawPair.addressPronoun ?? '').trim();
    if (!self && !other) return null;
    return { self, other };
  }
  return null;
}

function normalizeSceneRelationHint(rawHint) {
  if (!rawHint) return null;
  const key = String(rawHint).trim().toLowerCase().replace(/[\s/-]+/g, '_');
  if (!key) return null;
  if (SCENE_RELATION_HINTS.includes(key)) return key;
  if (key.includes('couple') || key.includes('intimate') || key.includes('romantic')) return 'couple';
  if (key.includes('elder') || key.includes('family') || key.includes('grandpa') || key.includes('parent')) return 'family_elder';
  if (key.includes('work') || key.includes('office') || key.includes('boss') || key.includes('formal')) return 'workplace';
  if (key.includes('hostile') || key.includes('argu') || key.includes('fight') || key.includes('enemy')) return 'hostile';
  if (key.includes('alone') || key.includes('monologue') || key.includes('thought')) return 'alone';
  if (key.includes('casual') || key.includes('friend')) return 'casual';
  return null;
}

function resolveOcrEngineMode({ ocrMode, ocrEngineMode, enableLocalOcr, env = process.env } = {}) {
  const raw = String(ocrMode || ocrEngineMode || env?.OCR_ENGINE_MODE || '').trim().toLowerCase();
  if (
    raw === 'gemini_only' ||
    raw === 'gemini' ||
    enableLocalOcr === false ||
    env?.SKIP_LOCAL_OCR === 'true' ||
    env?.ENABLE_LOCAL_CHINESE_OCR === 'false'
  ) {
    return OCR_ENGINE_MODES.GEMINI_ONLY;
  }
  return OCR_ENGINE_MODES.HYBRID;
}

/**
 * Format float seconds into MM:SS.ms format (e.g. 00:03.50)
 */
function formatSecondsToTimecode(sec) {
  const safeSec = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(safeSec / 60);
  const secs = (safeSec % 60).toFixed(2);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(5, '0')}`;
}

/**
 * Parse time string ("00:01.50" or "01:05") or number to float seconds
 */
function parseTimeToSeconds(val, fallback = 0) {
  if (typeof val === 'number') return isNaN(val) ? fallback : val;
  if (!val) return fallback;
  const str = String(val).trim();
  const parts = str.split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  const num = parseFloat(str);
  return isNaN(num) ? fallback : num;
}

/**
 * Canonical Segment Factory
 * Guarantees every segment has consistent properties across all 10 stages
 */
function createCanonicalSegment(raw = {}, index = 0, defaultMode = GENERATION_MODES.MODE_A_DIALOGUE) {
  const mode = raw.mode || defaultMode;
  const id = raw.segmentId !== undefined && raw.segmentId !== null
    ? raw.segmentId
    : (raw.id !== undefined && raw.id !== null ? raw.id : index + 1);

  const startSec = parseTimeToSeconds(raw.startSec ?? raw.startTime ?? raw.start, index * 3.5);
  let endSec = parseTimeToSeconds(raw.endSec ?? raw.endTime ?? raw.end, startSec + 2.5);

  const originalChineseText = String(
    raw.originalChineseText ?? raw.originalText ?? raw.original ?? raw.chineseText ?? ''
  ).trim();

  const khmerTranslatedText = String(
    raw.khmerTranslatedText ?? raw.khmerText ?? raw.khmer ?? ''
  ).trim();

  const rawSpeaker = String(raw.speakerName ?? raw.speaker ?? '').trim() || (
    mode === GENERATION_MODES.MODE_A_DIALOGUE ? 'តួអង្គ' : (
      mode === GENERATION_MODES.MODE_C_SUBTITLES ? 'ចំណងជើង/Subtitle' : 'អ្នកសម្រាយរឿង'
    )
  );

  const speakerId = raw.speakerId || (
    mode === GENERATION_MODES.MODE_B_RECAP ? 'spk_narrator' : `spk_${index + 1}`
  );

  const rawGender = String(raw.voiceGender ?? raw.gender ?? raw.speakerGender ?? 'unknown').toLowerCase();
  const voiceGender = rawGender === 'female' ? 'female' : (rawGender === 'male' ? 'male' : 'unknown');

  const defaultVoice = voiceGender === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
  const khmerVoiceId = raw.khmerVoiceId || raw.voiceId || defaultVoice;

  const duration = parseFloat(Math.max(0, endSec - startSec).toFixed(2));
  const isMicroDuration = duration < 0.6;

  return {
    id,
    segmentId: id,
    mode,
    startSec: parseFloat(startSec.toFixed(2)),
    endSec: parseFloat(endSec.toFixed(2)),
    sourceStartSec: typeof raw.sourceStartSec === 'number' ? parseFloat(raw.sourceStartSec.toFixed(2)) : parseFloat(startSec.toFixed(2)),
    sourceEndSec: typeof raw.sourceEndSec === 'number' ? parseFloat(raw.sourceEndSec.toFixed(2)) : parseFloat(endSec.toFixed(2)),
    start: formatSecondsToTimecode(startSec),
    end: formatSecondsToTimecode(endSec),
    startTime: formatSecondsToTimecode(startSec),
    endTime: formatSecondsToTimecode(endSec),
    duration,
    ...(raw.source ? { source: raw.source } : {}),
    originalChineseText,
    originalText: originalChineseText,
    original: originalChineseText,
    chineseText: originalChineseText,
    khmerTranslatedText,
    khmerText: khmerTranslatedText,
    khmer: khmerTranslatedText,
    textKh: khmerTranslatedText,
    speaker: rawSpeaker,
    speakerName: rawSpeaker,
    speakerId,
    voiceGender,
    gender: voiceGender,
    speakerGender: voiceGender.toUpperCase(),
    genderConfidence: typeof raw.genderConfidence === 'number' ? raw.genderConfidence : (voiceGender === 'unknown' ? 0.5 : 0.85),
    khmerVoiceId,
    voiceId: khmerVoiceId,
    voice: khmerVoiceId,
    voiceAssignmentSource: raw.voiceAssignmentSource || 'automatic',
    ...(raw.speakerSource ? { speakerSource: raw.speakerSource } : {}),
    ...(raw.speakerStatus ? { speakerStatus: raw.speakerStatus } : {}),
    ...(raw.speakerVerified !== undefined ? { speakerVerified: Boolean(raw.speakerVerified) } : {}),
    ...(raw.unverifiedSpeaker !== undefined ? { unverifiedSpeaker: Boolean(raw.unverifiedSpeaker) } : {}),
    ...(raw.hasMultipleSpeakers !== undefined ? { hasMultipleSpeakers: Boolean(raw.hasMultipleSpeakers) } : {}),
    ...(raw.csvConfidenceLevel ? { csvConfidenceLevel: raw.csvConfidenceLevel } : {}),
    ...(typeof raw.medianF0Hz === 'number' ? { medianF0Hz: raw.medianF0Hz } : {}),
    addresseeId: raw.addresseeId ? String(raw.addresseeId).trim() : null,
    addressee: raw.addressee ? String(raw.addressee).trim() : null,
    relationshipType: normalizeRelationshipType(raw.relationshipType ?? raw.relationship ?? null),
    pronounPair: normalizePronounPair(raw.pronounPair ?? null),
    listenerVisualHint: raw.listenerVisualHint ? String(raw.listenerVisualHint).trim() : null,
    sceneRelationHint: normalizeSceneRelationHint(raw.sceneRelationHint ?? null),
    voiceProvider: raw.voiceProvider || 'edge-tts',
    audioFile: raw.audioFile || null,
    audioUrl: raw.audioUrl || null,
    audioPath: raw.audioPath || null,
    audioDurationSec: Number(raw.audioDurationSec || 0),
    audioStartSec: raw.audioStartSec !== undefined ? Number(raw.audioStartSec) : parseFloat(startSec.toFixed(2)),
    audioEndSec: raw.audioEndSec !== undefined ? Number(raw.audioEndSec) : parseFloat(endSec.toFixed(2)),
    audioOutdated: Boolean(raw.audioOutdated),
    skipTts: Boolean(raw.skipTts || raw.skipTTS),
    keepOriginal: raw.keepOriginal === true,
    translationStatus: raw.translationStatus || (khmerTranslatedText ? 'translated' : (originalChineseText ? 'review_needed' : 'pending')),
    ttsStatus: raw.ttsStatus || (raw.audioFile ? 'ready' : 'pending'),
    reviewNeeded: Boolean(isMicroDuration || raw.reviewNeeded || raw.uncertainOcr || raw.uncertainTiming),
    uncertainOcr: Boolean(raw.uncertainOcr || raw.isUncertain),
    uncertainTiming: Boolean(isMicroDuration || raw.uncertainTiming),
    timingType: raw.timingType || (isMicroDuration ? 'uncertain_micro_adjusted' : 'verified_evidence'),
    ocrTimestamp: raw.ocrTimestamp || null,
    isRecovered: Boolean(raw.isRecovered),
    recoveryGap: raw.recoveryGap || null,
    validationErrors: Array.isArray(raw.validationErrors) ? [...raw.validationErrors] : [],
  };
}

function isKeptNonSpeech(seg) {
  return seg?.translationStatus === 'skipped_non_speech' && seg.keepOriginal === true && seg.skipTts === true;
}

function validateStrictSourceCueMapping(sourceCues = [], outputSegments = []) {
  const srcList = Array.isArray(sourceCues) ? sourceCues : [];
  const outList = Array.isArray(outputSegments) ? outputSegments : [];

  const srcIds = srcList.map((c, idx) => String(c?.sourceCueId || '').trim() || `__missing_src_${idx + 1}`);
  const srcIdSet = new Set(srcList.map((c) => String(c?.sourceCueId || '').trim()).filter(Boolean));
  const outIds = outList.map((s) => String(s?.sourceCueId || '').trim());

  const seenOut = new Map();
  const duplicateSourceCueIds = [];
  const unexpectedSourceCueIds = [];
  const invalidTranslationCueIds = [];
  const missingChineseCueIds = [];
  const invalidTimingCueIds = [];

  for (let i = 0; i < outList.length; i++) {
    const seg = outList[i] || {};
    const cid = outIds[i];
    if (!cid) {
      unexpectedSourceCueIds.push(`__missing_out_id_${i + 1}`);
    } else {
      const prevCount = seenOut.get(cid) || 0;
      seenOut.set(cid, prevCount + 1);
      if (prevCount === 1) duplicateSourceCueIds.push(cid);
      if (srcIdSet.size > 0 && !srcIdSet.has(cid)) {
        unexpectedSourceCueIds.push(cid);
      }
    }

    const cn = String(seg.originalChineseText || seg.chineseText || seg.textZh || '').trim();
    const kh = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    const refId = cid || `seg_${i + 1}`;
    if (!cn && srcList[i] && String(srcList[i].originalChineseText || srcList[i].chineseText || srcList[i].textZh || '').trim()) {
      missingChineseCueIds.push(refId);
    }
    const isKhmerInvalid = Boolean(
      cn && !isKeptNonSpeech(seg) && (
        seg.translationStatus === 'review_needed' ||
        !validateKhmerTranslationQuality(kh, cn).valid
      )
    );
    if (isKhmerInvalid) {
      invalidTranslationCueIds.push(refId);
    }
    const hasTimingFields = seg.startSec !== undefined || seg.endSec !== undefined;
    if (hasTimingFields) {
      const sVal = Number(seg.startSec);
      const eVal = Number(seg.endSec);
      if (!Number.isFinite(sVal) || sVal < 0 || !Number.isFinite(eVal) || eVal <= sVal) {
        invalidTimingCueIds.push(refId);
      }
    }
  }

  const outIdSet = new Set(outIds.filter(Boolean));
  const missingSourceCueIds = [];
  for (let i = 0; i < srcList.length; i++) {
    const scId = String(srcList[i]?.sourceCueId || '').trim();
    if (!scId) {
      missingSourceCueIds.push(srcIds[i]);
    } else if (!outIdSet.has(scId)) {
      missingSourceCueIds.push(scId);
    }
  }

  const mismatchedOrderCueIds = [];
  const minLen = Math.min(srcList.length, outList.length);
  for (let i = 0; i < minLen; i++) {
    const scId = String(srcList[i]?.sourceCueId || '').trim();
    const ocId = outIds[i];
    if (scId && ocId && scId !== ocId) {
      mismatchedOrderCueIds.push(`${scId}!=${ocId}`);
    }
  }

  const exactCueIdSetMatch =
    srcList.length > 0 &&
    outList.length === srcList.length &&
    missingSourceCueIds.length === 0 &&
    duplicateSourceCueIds.length === 0 &&
    unexpectedSourceCueIds.length === 0 &&
    srcIdSet.size === srcList.length;

  const valid =
    exactCueIdSetMatch &&
    mismatchedOrderCueIds.length === 0 &&
    invalidTranslationCueIds.length === 0 &&
    missingChineseCueIds.length === 0 &&
    invalidTimingCueIds.length === 0;

  return {
    valid,
    exactCueIdSetMatch,
    sourceCount: srcList.length,
    outputCount: outList.length,
    missingSourceCueIds,
    duplicateSourceCueIds,
    unexpectedSourceCueIds,
    mismatchedOrderCueIds,
    invalidTranslationCueIds,
    missingChineseCueIds,
    invalidTimingCueIds,
  };
}

function computePipelineCompletenessReport({
  durationSec = 0,
  verifiedSourceCuesCount = 0,
  ocrTotalFrames = 0,
  ocrVerifiedFrames = 0,
  ocrUnresolvedFrames = 0,
  finalizedSegments = [],
  sourceCues = null,
  ocrEngineMode = null,
  usage = null,
} = {}) {
  const segs = Array.isArray(finalizedSegments) ? finalizedSegments : [];
  const hasSourceCues = Array.isArray(sourceCues) && sourceCues.length > 0;
  const strictMapping = hasSourceCues ? validateStrictSourceCueMapping(sourceCues, segs) : null;

  const extractedChineseCuesCount = segs.filter((s) => Boolean(String(s?.originalChineseText || s?.chineseText || '').trim())).length;
  const keptCount = segs.filter(isKeptNonSpeech).length;
  const translatedKhmerCuesCount = segs.filter((s) => !isKeptNonSpeech(s) && Boolean(String(s?.khmerTranslatedText || s?.khmerText || '').trim()) && s?.translationStatus !== 'review_needed').length;
  const effectiveSourceCount = hasSourceCues
    ? sourceCues.length
    : (verifiedSourceCuesCount > 0 ? verifiedSourceCuesCount : segs.length);
  const missingSubtitlesCount = hasSourceCues
    ? Math.max(0, strictMapping.missingSourceCueIds.length, strictMapping.missingChineseCueIds.length, effectiveSourceCount - extractedChineseCuesCount)
    : Math.max(0, effectiveSourceCount - extractedChineseCuesCount);
  const requiredTranslations = Math.max(0, effectiveSourceCount - keptCount);
  const missingTranslationsCount = hasSourceCues
    ? Math.max(0, strictMapping.invalidTranslationCueIds.length, strictMapping.missingSourceCueIds.length, requiredTranslations - translatedKhmerCuesCount)
    : Math.max(0, requiredTranslations - translatedKhmerCuesCount);
  const translationCompletenessPct = requiredTranslations > 0
    ? parseFloat(((Math.min(translatedKhmerCuesCount, requiredTranslations) / requiredTranslations) * 100).toFixed(2))
    : effectiveSourceCount > 0 ? 100 : 0;
  const ocrFrameCompletenessPct = ocrTotalFrames > 0
    ? parseFloat(((ocrVerifiedFrames / ocrTotalFrames) * 100).toFixed(2))
    : (ocrUnresolvedFrames === 0 ? 100 : 0);
  const oneToOneMappingValid = hasSourceCues
    ? Boolean(strictMapping.valid && ocrUnresolvedFrames === 0 && missingSubtitlesCount === 0 && missingTranslationsCount === 0)
    : Boolean(effectiveSourceCount > 0 && missingSubtitlesCount === 0 && missingTranslationsCount === 0 && ocrUnresolvedFrames === 0);

  return {
    status: oneToOneMappingValid ? 'complete' : 'incomplete',
    totalDurationSec: durationSec,
    totalSegments: segs.length,
    verifiedSourceCuesCount: effectiveSourceCount,
    extractedChineseCuesCount,
    translatedKhmerCuesCount,
    missingSubtitlesCount,
    missingTranslationsCount,
    oneToOneMappingValid,
    exactCueIdSetMatch: strictMapping ? strictMapping.exactCueIdSetMatch : null,
    missingCueIds: strictMapping ? strictMapping.missingSourceCueIds : [],
    duplicateCueIds: strictMapping ? strictMapping.duplicateSourceCueIds : [],
    unexpectedCueIds: strictMapping ? strictMapping.unexpectedSourceCueIds : [],
    mismatchedCueIds: strictMapping ? strictMapping.mismatchedOrderCueIds : [],
    invalidTranslationCueIds: strictMapping ? strictMapping.invalidTranslationCueIds : [],
    invalidTimingCueIds: strictMapping ? strictMapping.invalidTimingCueIds : [],
    translationCompletenessPct,
    ocrFrameCompletenessPct,
    ocrUnresolvedFramesCount: ocrUnresolvedFrames,
    coveragePercentage: translationCompletenessPct,
    ...(ocrEngineMode ? { ocrEngineMode } : {}),
    ...(usage ? { usage } : {}),
  };
}

/**
 * Build Chinese-only `ocr_ready` segments for the 10-Step SRT mode (keeps Chinese + Speaker/Gender, skips Khmer translation).
 */
function buildOcrOnlySegments(segments = [], narratorGender = 'male') {
  const defGender = String(narratorGender || 'male').toLowerCase() === 'female' ? 'female' : 'male';
  const cleanSegments = (Array.isArray(segments) ? segments : []).filter((seg) => {
    const origZh = String(seg?.originalChineseText || seg?.chineseText || seg?.textZh || seg?.text || '').trim();
    if (!origZh) return false;
    const cat = classifyTextEvent({
      text: origZh,
      textCategory: seg?.textCategory,
      position: seg?.position || 'bottom_subtitle',
      orientation: seg?.orientation || 'horizontal',
      textRegion: seg?.textRegion || 'center_bottom',
      deliveryType: seg?.deliveryType || 'dialogue',
    });
    return !isNonSpokenMetadataCategory(cat);
  });
  return cleanSegments.map((seg, idx) => {
    const gender = (seg?.acousticGender === 'female' || seg?.voiceGender === 'female')
      ? 'female'
      : ((seg?.acousticGender === 'male' || seg?.voiceGender === 'male') ? 'male' : defGender);
    const defaultVoiceId = gender === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
    const rawVoiceId = String(seg?.voiceId || seg?.khmerVoiceId || seg?.voice || '').trim();
    const voiceId = rawVoiceId && ((gender === 'female' && /Sreymom/i.test(rawVoiceId)) || (gender === 'male' && /Piseth/i.test(rawVoiceId)))
      ? rawVoiceId
      : defaultVoiceId;
    const origZh = String(seg?.originalChineseText || seg?.chineseText || seg?.textZh || seg?.text || '').trim();
    const rawSpeaker = String(seg?.speakerName || seg?.speaker || '').trim();
    const hasNamedSpeaker = Boolean(rawSpeaker && !/^(?:unknown|តួអង្គ|អ្នកសម្រាយរឿង|ចំណងជើង\/Subtitle)$/i.test(rawSpeaker));
    const fallbackSpeaker = gender === 'female' ? 'តួស្រី 1' : 'តួប្រុស 1';
    const speakerLabel = hasNamedSpeaker ? rawSpeaker : fallbackSpeaker;
    return {
      ...seg,
      id: idx + 1,
      segmentId: idx + 1,
      originalChineseText: origZh,
      chineseText: origZh,
      textZh: origZh,
      khmerTranslatedText: '',
      khmerText: '',
      khmer: '',
      voiceGender: gender,
      gender,
      voiceId,
      khmerVoiceId: voiceId,
      voice: voiceId,
      speaker: speakerLabel,
      speakerName: speakerLabel,
      source: 'ocr_only_srt',
      translationStatus: 'needs_translation',
      status: 'ocr_ready',
      reviewNeeded: false,
    };
  });
}

module.exports = {
  PIPELINE_STAGES,
  PIPELINE_STATUS,
  GENERATION_MODES,
  OCR_ENGINE_MODES,
  RELATIONSHIP_TYPES,
  SCENE_RELATION_HINTS,
  normalizeRelationshipType,
  normalizePronounPair,
  normalizeSceneRelationHint,
  resolveOcrEngineMode,
  validateStrictSourceCueMapping,
  formatSecondsToTimecode,
  parseTimeToSeconds,
  createCanonicalSegment,
  computePipelineCompletenessReport,
  buildOcrOnlySegments,
};
