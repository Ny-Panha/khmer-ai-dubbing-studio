import { resolveVoiceMeta, resolveSegmentGender } from './voiceCatalog.js';
import { buildAlignedAcknowledgmentTextPatch } from './translationQuality.js';

export const VOICE_ID_BY_GENDER = Object.freeze({
  male: 'km-KH-PisethNeural',
  female: 'km-KH-SreymomNeural',
});

/**
 * Returns true when a segment's gender has been manually locked by the user.
 */
export function isSegmentGenderManual(seg) {
  if (!seg || typeof seg !== 'object') return false;
  return Boolean(
    seg.manualCharacterOverridden === true ||
    seg.genderSource === 'manual' ||
    seg.userOverridden === true ||
    seg.voiceAssignmentSource === 'manual' ||
    Boolean(seg.voiceOverride)
  );
}

/**
 * Returns true when a segment is classified as uncertain (160-175 Hz or low voiced frames)
 * and has not been manually locked by the user.
 */
export function isSegmentGenderUncertain(seg) {
  if (!seg || typeof seg !== 'object') return false;
  if (isSegmentGenderManual(seg)) return false;
  const g = String(seg.gender || seg.voiceGender || '').trim().toLowerCase();
  if (g === 'uncertain' || seg.speakerReviewNeeded === true) return true;
  if (seg.genderSource === 'auto' && seg.acousticAmbiguous === true && g !== 'male' && g !== 'female') {
    return true;
  }
  if (
    seg.genderSource === 'auto' &&
    typeof seg.medianHz === 'number' &&
    Number.isFinite(seg.medianHz) &&
    seg.medianHz >= 160 &&
    seg.medianHz <= 175
  ) {
    return true;
  }
  return false;
}

/**
 * Resolve display state for a segment's boy/girl pitch badge.
 */
export function resolveSegmentGenderBadgeState(seg) {
  const isManual = isSegmentGenderManual(seg);
  const isUncertain = isSegmentGenderUncertain(seg);
  const voiceMeta = resolveVoiceMeta(seg);
  const resolvedUpper = resolveSegmentGender(seg);

  const rawMedian = seg?.medianHz ?? seg?.acousticF0 ?? seg?.pitchHz;
  const medianHz = (rawMedian !== undefined && rawMedian !== null && Number.isFinite(Number(rawMedian)) && Number(rawMedian) > 0)
    ? Math.round(Number(rawMedian))
    : null;

  const rawConf = seg?.confidence !== undefined ? seg.confidence : seg?.acousticConfidence;
  const hasConfidence = rawConf !== undefined && rawConf !== null && Number.isFinite(Number(rawConf));
  const confidencePct = hasConfidence
    ? Math.max(0, Math.min(100, Math.round(Number(rawConf) * 100)))
    : null;

  const hasScanData = Boolean(
    seg?.genderSource === 'auto' ||
    seg?.genderSource === 'manual' ||
    medianHz !== null
  );

  let gender = 'unknown';
  if (isUncertain) {
    gender = 'uncertain';
  } else if (resolvedUpper === 'FEMALE') {
    gender = 'female';
  } else if (resolvedUpper === 'MALE') {
    gender = 'male';
  } else if (voiceMeta.gender === 'FEMALE') {
    gender = 'female';
  } else if (voiceMeta.gender === 'MALE' && !isUncertain) {
    gender = 'male';
  }

  let label = voiceMeta.label;
  let shortLabel = voiceMeta.label;
  if (gender === 'uncertain') {
    const possibleJoint = seg?.pitchContext === 'possible_joint_reply';
    label = possibleJoint ? 'អាចនិយាយរួមគ្នា' : 'សង្ស័យ ?';
    shortLabel = possibleJoint ? 'រួមគ្នា?' : 'សង្ស័យ';
  } else if (gender === 'female') {
    label = 'ស្រី · ស្រីមុំ';
    shortLabel = 'ស្រី';
  } else if (gender === 'male') {
    label = 'ប្រុស · ពិសិដ្ឋ';
    shortLabel = 'ប្រុស';
  }

  return {
    gender,
    label,
    shortLabel,
    voiceId: gender === 'female' ? VOICE_ID_BY_GENDER.female : (gender === 'male' ? VOICE_ID_BY_GENDER.male : null),
    medianHz,
    confidencePct,
    isManual,
    isUncertain,
    hasScanData,
    genderSource: isManual ? 'manual' : (seg?.genderSource || null),
  };
}

/**
 * Build an immutable segment patch for manually toggling or choosing boy/girl gender.
 * Always locks `genderSource: 'manual'` so re-running Scan boy/girl never overwrites it.
 */
export function buildManualGenderTogglePatch(seg, explicitGender = null) {
  const badge = resolveSegmentGenderBadgeState(seg);
  let nextGender;
  if (explicitGender === 'male' || explicitGender === 'female') {
    nextGender = explicitGender;
  } else if (badge.gender === 'male') {
    nextGender = 'female';
  } else {
    nextGender = 'male';
  }

  const nextVoiceId = VOICE_ID_BY_GENDER[nextGender];
  const prevVoice = seg?.voiceOverride || seg?.voiceId || seg?.khmerVoiceId || seg?.voice || '';
  const hasExistingAudio = Boolean(seg?.audioUrl || seg?.audioPath || seg?.audioFile || seg?.audioGenerated);
  const voiceChanged = prevVoice !== nextVoiceId;
  const alignedAckPatch = buildAlignedAcknowledgmentTextPatch(seg, nextGender);

  return {
    gender: nextGender,
    voiceGender: nextGender,
    speakerGender: nextGender === 'female' ? 'FEMALE' : 'MALE',
    voiceId: nextVoiceId,
    khmerVoiceId: nextVoiceId,
    voice: nextVoiceId,
    voiceOverride: nextVoiceId,
    genderSource: 'manual',
    voiceAssignmentSource: 'manual',
    userOverridden: true,
    unverifiedSpeaker: false,
    speakerReviewNeeded: false,
    acousticAmbiguous: false,
    speakerStatus: 'verified',
    isFallback: false,
    voiceLabel: nextGender === 'female' ? 'ស្រីមុំ (Sreymom)' : 'ពិសិដ្ឋ (Piseth)',
    avatar: nextGender === 'female' ? '👩' : '👨',
    badgeColor: nextGender === 'female' ? '#ec4899' : '#38bdf8',
    ...(alignedAckPatch || {}),
    ...(seg?.medianHz !== undefined ? { medianHz: seg.medianHz } : {}),
    ...(seg?.confidence !== undefined ? { confidence: seg.confidence } : {}),
    ...(voiceChanged && hasExistingAudio
      ? { audioOutdated: true, ttsStatus: 'outdated' }
      : {}),
  };
}

/**
 * Summarize boy / girl / uncertain / manual counts across an episode's segments.
 */
export function summarizeEpisodeGenderScan(segments = []) {
  let male = 0;
  let female = 0;
  let uncertain = 0;
  let manual = 0;
  let scanned = 0;

  for (const seg of Array.isArray(segments) ? segments : []) {
    if (!seg) continue;
    const isManual = isSegmentGenderManual(seg);
    if (isManual) manual += 1;
    if (seg.genderSource === 'auto' || isManual || (typeof seg.medianHz === 'number' && seg.medianHz > 0)) {
      scanned += 1;
    }
    if (isSegmentGenderUncertain(seg)) {
      uncertain += 1;
      continue;
    }
    const g = resolveSegmentGender(seg);
    if (g === 'FEMALE') female += 1;
    else if (g === 'MALE') male += 1;
  }

  return {
    total: Array.isArray(segments) ? segments.length : 0,
    scanned,
    male,
    female,
    uncertain,
    manual,
  };
}
