const fs = require("fs");
const VOICE_BY_GENDER = {
  male: "km-KH-PisethNeural",
  female: "km-KH-SreymomNeural",
};
const { parseTimeToSec } = require("./ffmpegService");

const ACOUSTIC_FIELDS = [
  "acousticGender", "audioGender", "acousticConfidence", "acousticF0", "pitchHz",
  "pitchP25", "pitchP75", "pitchIqr", "voicedRatio", "acousticAmbiguous", "bgmSuspected",
  "genderDetectionSource", "geminiGenderConfidence",
];

function clearPreviousAcousticResult(segment) {
  const updated = { ...segment };
  for (const key of ACOUSTIC_FIELDS) delete updated[key];
  return updated;
}

function isConfidentGender(gender, confidence) {
  return Boolean(VOICE_BY_GENDER[gender] && Number.isFinite(confidence) && confidence >= 0.58);
}

function isConfidentAcousticCue(cue) {
  return !cue.acousticAmbiguous && !cue.bgmSuspected
    && isConfidentGender(String(cue.acousticGender || "").toLowerCase(), Number(cue.acousticConfidence));
}

function buildVoiceChangeMetadata(segment, voiceChanged, hasGeneratedAudio) {
  if (!voiceChanged) return {};
  return {
    audioOutdated: hasGeneratedAudio || Boolean(segment.audioOutdated),
    ttsStatus: hasGeneratedAudio || segment.ttsStatus === "ready"
      ? "outdated"
      : (segment.ttsStatus || "pending"),
    ...(hasGeneratedAudio ? { audioGenerated: false } : {}),
  };
}

function buildAcousticDetectionMetadata(cue, gender, confidence) {
  const detectionMetadata = {
    acousticGender: gender,
    audioGender: gender,
    acousticConfidence: confidence,
    acousticAmbiguous: false,
    bgmSuspected: Boolean(cue.bgmSuspected),
  };
  for (const key of ["acousticF0", "pitchHz", "pitchP25", "pitchP75", "pitchIqr", "voicedRatio"]) {
    if (cue[key] !== undefined) detectionMetadata[key] = cue[key];
  }
  return detectionMetadata;
}

function applyDetectedGender(segment, cue, gender, confidence) {
  const targetVoiceId = VOICE_BY_GENDER[gender];
  const currentVoiceId = segment.voiceId || segment.khmerVoiceId || segment.voice || "";
  const voiceChanged = currentVoiceId !== targetVoiceId;
  const hasGeneratedAudio = Boolean(segment.audioUrl || segment.audioPath || segment.audioFile || segment.audioGenerated);
  const updated = clearPreviousAcousticResult(segment);
  const detectionMetadata = buildAcousticDetectionMetadata(cue, gender, confidence);

  return {
    voiceChanged,
    segment: {
      ...updated,
      ...detectionMetadata,
      voiceGender: gender,
      gender,
      speakerGender: gender.toUpperCase(),
      voiceId: targetVoiceId,
      khmerVoiceId: targetVoiceId,
      voice: targetVoiceId,
      voiceAssignmentSource: "acoustic_pitch",
      genderDetectionSource: "acoustic_pitch",
      unverifiedSpeaker: false,
      userOverridden: false,
      ...(segment.voiceOverride ? { voiceOverride: null } : {}),
      ...buildVoiceChangeMetadata(segment, voiceChanged, hasGeneratedAudio),
    },
  };
}

function applyAcousticGenderToSegments(segments = [], acousticCues = segments) {
  if (!Array.isArray(segments) || !Array.isArray(acousticCues)) {
    throw new TypeError("segments and acousticCues must be arrays");
  }

  const counts = { maleCueCount: 0, femaleCueCount: 0, changedVoiceCount: 0 };
  const updatedSegments = segments.map((segment, index) => {
    const cue = acousticCues[index] || {};
    const gender = String(cue.acousticGender || "").toLowerCase();
    const confidence = Number(cue.acousticConfidence);
    if (!isConfidentAcousticCue(cue)) {
      const updated = clearPreviousAcousticResult(segment);
      return {
        ...updated,
        acousticGender: isConfidentGender(gender, confidence) ? gender : "unknown",
        audioGender: "unknown",
        acousticConfidence: Number.isFinite(confidence) ? confidence : 0,
        acousticAmbiguous: true,
        bgmSuspected: Boolean(cue.bgmSuspected),
        genderDetectionSource: "acoustic_pitch",
        unverifiedSpeaker: true,
      };
    }

    const result = applyDetectedGender(segment, cue, gender, confidence);
    counts[gender === "male" ? "maleCueCount" : "femaleCueCount"] += 1;
    if (result.voiceChanged) counts.changedVoiceCount += 1;
    return result.segment;
  });

  return {
    segments: updatedSegments,
    ...counts,
    unclassifiedCueCount: segments.length - counts.maleCueCount - counts.femaleCueCount,
  };
}

function isManualVoiceOverride(segment) {
  return Boolean(
    segment && (
      segment.manualCharacterOverridden === true ||
      segment.genderSource === "manual" ||
      segment.userOverridden === true ||
      segment.voiceAssignmentSource === "manual" ||
      Boolean(segment.voiceOverride)
    )
  );
}

function getManualVoiceGender(segment = {}) {
  const voiceId = [segment.voiceOverride, segment.voiceId, segment.khmerVoiceId, segment.voice].find(Boolean) || "";
  if (voiceId === VOICE_BY_GENDER.female) return "female";
  if (voiceId === VOICE_BY_GENDER.male) return "male";
  const g = String(segment.voiceGender || segment.gender || "").toLowerCase();
  return VOICE_BY_GENDER[g] ? g : "unknown";
}

function restorePreservedManualSegments(originalSegments, result, preserveManualOverrides) {
  if (!preserveManualOverrides) return { ...result, preservedManualCount: 0 };
  let preservedManualCount = 0;
  let maleCueCount = 0;
  let femaleCueCount = 0;
  let changedVoiceCount = 0;

  const segments = result.segments.map((seg, idx) => {
    const orig = originalSegments[idx];
    if (isManualVoiceOverride(orig)) {
      preservedManualCount += 1;
      const g = getManualVoiceGender(orig);
      if (g === "male") maleCueCount += 1;
      else if (g === "female") femaleCueCount += 1;
      return { ...orig };
    }
    const g = String(seg.audioGender || seg.acousticGender || "").toLowerCase();
    if (g === "male") maleCueCount += 1;
    else if (g === "female") femaleCueCount += 1;
    const origVoice = orig.voiceId || orig.khmerVoiceId || orig.voice || "";
    const nextVoice = seg.voiceId || seg.khmerVoiceId || seg.voice || "";
    if (origVoice !== nextVoice) changedVoiceCount += 1;
    return seg;
  });

  return {
    ...result,
    segments,
    maleCueCount,
    femaleCueCount,
    changedVoiceCount,
    preservedManualCount,
    unclassifiedCueCount: Math.max(0, segments.length - maleCueCount - femaleCueCount),
  };
}

function parseValidatedCues(segments) {
  const parseBound = (seconds, time) => {
    if (seconds !== undefined && seconds !== null && Number.isFinite(Number(seconds))) {
      return Number(seconds);
    }
    return parseTimeToSec(time, NaN);
  };
  return segments.map((segment, index) => {
    const startSec = parseBound(segment.startSec, segment.start);
    const endSec = parseBound(segment.endSec, segment.end);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      throw new Error(`Segment ${segment.id || index + 1} has invalid audio timestamps`);
    }
    const cue = { ...segment, startSec, endSec };
    for (const key of ACOUSTIC_FIELDS) delete cue[key];
    return cue;
  });
}

async function scanEpisodeGender(audioFilePath, segments, {
  vocalsPath = null,
  preserveManualOverrides = true,
} = {}) {
  const validatedCues = parseValidatedCues(segments);
  const analysisPath = vocalsPath && fs.existsSync(vocalsPath) ? vocalsPath : audioFilePath;
  const { enrichCuesWithAcousticPitch } = require("./pipeline/stages/stage4_analyzeDialogueAudio");
  await enrichCuesWithAcousticPitch(analysisPath, validatedCues, { strict: true });
  const acousticResult = applyAcousticGenderToSegments(segments, validatedCues);
  return restorePreservedManualSegments(segments, acousticResult, preserveManualOverrides);
}

module.exports = {
  applyAcousticGenderToSegments,
  scanEpisodeGender,
};
