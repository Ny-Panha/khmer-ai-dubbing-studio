const fs = require("fs");
const VOICE_BY_GENDER = {
  male: "km-KH-PisethNeural",
  female: "km-KH-SreymomNeural",
};
const { parseTimeToSec } = require("./ffmpegService");
const {
  isPlaceholderSpeakerLabel,
  classifyCuesWithGemini,
} = require("./episodeGenderGemini");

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

function buildDetectionMetadata(segment, cue, gender, confidence, source) {
  if (source !== "acoustic_rescan") {
    return {
      acousticGender: segment.acousticGender || "unknown",
      audioGender: gender,
      acousticConfidence: Number(segment.acousticConfidence) || 0,
      acousticAmbiguous: source === "gemini_audio_rescan",
      bgmSuspected: Boolean(segment.bgmSuspected),
      geminiGenderConfidence: confidence,
    };
  }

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

function resolveUpdatedSpeakerField(segment, detectedSpeaker) {
  if (!detectedSpeaker || isPlaceholderSpeakerLabel(detectedSpeaker)) return {};
  const existing = String(segment.speaker || "").trim();
  if (!existing || isPlaceholderSpeakerLabel(existing)) {
    return { speaker: detectedSpeaker };
  }
  return {};
}

function applyDetectedGender(segment, cue, gender, confidence, source = "acoustic_rescan", detectedSpeaker = null) {
  const targetVoiceId = VOICE_BY_GENDER[gender];
  const currentVoiceId = segment.voiceId || segment.khmerVoiceId || segment.voice || "";
  const voiceChanged = currentVoiceId !== targetVoiceId;
  const hasGeneratedAudio = Boolean(segment.audioUrl || segment.audioPath || segment.audioFile || segment.audioGenerated);
  const updated = source === "acoustic_rescan"
    ? clearPreviousAcousticResult(segment)
    : { ...segment };
  const detectionMetadata = buildDetectionMetadata(segment, cue, gender, confidence, source);
  const speakerPatch = resolveUpdatedSpeakerField(segment, detectedSpeaker);

  return {
    voiceChanged,
    segment: {
      ...updated,
      ...detectionMetadata,
      ...speakerPatch,
      voiceGender: gender,
      gender,
      speakerGender: gender.toUpperCase(),
      voiceId: targetVoiceId,
      khmerVoiceId: targetVoiceId,
      voice: targetVoiceId,
      voiceAssignmentSource: source,
      genderDetectionSource: source,
      userOverridden: false,
      ...(segment.voiceOverride ? { voiceOverride: null } : {}),
      ...buildVoiceChangeMetadata(segment, voiceChanged, hasGeneratedAudio),
    },
  };
}

function getUnresolvedCueIndexes(segments) {
  return segments
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => !isConfidentAcousticCue(segment));
}

function applyGeminiGenderResults(acousticResult, unresolvedIndexes, fallbackResults, source = "gemini_audio_rescan") {
  let maleCueCount = acousticResult.maleCueCount;
  let femaleCueCount = acousticResult.femaleCueCount;
  let changedVoiceCount = acousticResult.changedVoiceCount;
  let unclassifiedCueCount = acousticResult.unclassifiedCueCount;
  const updatedSegments = acousticResult.segments.slice();

  for (const { segment, index } of unresolvedIndexes) {
    const result = fallbackResults.get(String(segment.id ?? index));
    if (!result || !isConfidentGender(result.gender, result.confidence)) continue;
    const applied = applyDetectedGender(segment, segment, result.gender, result.confidence, source, result.speaker || null);
    updatedSegments[index] = applied.segment;
    if (result.gender === "male") maleCueCount += 1;
    else femaleCueCount += 1;
    if (applied.voiceChanged) changedVoiceCount += 1;
    unclassifiedCueCount -= 1;
  }

  return {
    ...acousticResult,
    segments: updatedSegments,
    maleCueCount,
    femaleCueCount,
    changedVoiceCount,
    unclassifiedCueCount,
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
        genderDetectionSource: "acoustic_rescan",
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

function buildGeminiCueInputs(entries, validatedCues) {
  return entries.map(({ segment, index }) => ({
    id: segment.id ?? index,
    startSec: validatedCues[index].startSec,
    endSec: validatedCues[index].endSec,
    transcript: segment.originalText || segment.chineseText || segment.sourceText || segment.khmerText || segment.text || "",
  }));
}

async function runGeminiAudioFirstScan(analysisPath, segments, validatedCues, {
  geminiClient,
  model,
  preserveManualOverrides = true,
}) {
  const allEntries = segments
    .map((segment, index) => ({ segment, index }))
    .filter(({ segment }) => !preserveManualOverrides || !isManualVoiceOverride(segment));
  if (allEntries.length === 0) {
    return restorePreservedManualSegments(segments, {
      segments: segments.map((s) => ({ ...s })),
      maleCueCount: 0,
      femaleCueCount: 0,
      changedVoiceCount: 0,
      unclassifiedCueCount: 0,
      modeUsed: "gemini_audio_first",
    }, true);
  }
  const geminiResults = await classifyCuesWithGemini({
    audioPath: analysisPath,
    cues: buildGeminiCueInputs(allEntries, validatedCues),
    geminiClient,
    model,
    audioFirst: true,
  });

  const baseResult = {
    segments: segments.map((seg) => ({ ...seg })),
    maleCueCount: 0,
    femaleCueCount: 0,
    changedVoiceCount: 0,
    unclassifiedCueCount: segments.length,
  };
  const primaryResult = applyGeminiGenderResults(baseResult, allEntries, geminiResults, "gemini_audio_first");

  const unresolvedAfterGemini = [];
  for (let i = 0; i < primaryResult.segments.length; i++) {
    if (preserveManualOverrides && isManualVoiceOverride(segments[i])) continue;
    if (primaryResult.segments[i].genderDetectionSource !== "gemini_audio_first") {
      unresolvedAfterGemini.push({ segment: segments[i], index: i, cue: validatedCues[i] });
    }
  }
  if (unresolvedAfterGemini.length === 0) {
    return { ...primaryResult, modeUsed: "gemini_audio_first" };
  }

  const { enrichCuesWithAcousticPitch } = require("./pipeline/stages/stage4_analyzeDialogueAudio");
  const fallbackCues = unresolvedAfterGemini.map((item) => ({ ...item.cue }));
  await enrichCuesWithAcousticPitch(analysisPath, fallbackCues, { strict: true });

  const updatedSegments = primaryResult.segments.slice();
  let { maleCueCount, femaleCueCount, changedVoiceCount, unclassifiedCueCount } = primaryResult;
  for (let j = 0; j < unresolvedAfterGemini.length; j++) {
    const { segment, index } = unresolvedAfterGemini[j];
    const cue = fallbackCues[j];
    const gender = String(cue.acousticGender || "").toLowerCase();
    const confidence = Number(cue.acousticConfidence);
    if (!isConfidentAcousticCue(cue)) continue;
    const applied = applyDetectedGender(segment, cue, gender, confidence, "acoustic_rescan");
    updatedSegments[index] = applied.segment;
    if (gender === "male") maleCueCount += 1;
    else femaleCueCount += 1;
    if (applied.voiceChanged) changedVoiceCount += 1;
    unclassifiedCueCount -= 1;
  }

  return {
    segments: updatedSegments,
    maleCueCount,
    femaleCueCount,
    changedVoiceCount,
    unclassifiedCueCount,
    modeUsed: "gemini_audio_first",
  };
}

async function runAcousticThenGeminiFallback(analysisPath, segments, validatedCues, {
  geminiClient = null,
  model = null,
  priorError = null,
} = {}) {
  const { enrichCuesWithAcousticPitch } = require("./pipeline/stages/stage4_analyzeDialogueAudio");
  await enrichCuesWithAcousticPitch(analysisPath, validatedCues, { strict: true });
  const acousticResult = applyAcousticGenderToSegments(segments, validatedCues);
  if (!geminiClient || priorError) {
    return priorError ? { ...acousticResult, geminiFallbackError: priorError } : acousticResult;
  }

  const unresolvedIndexes = getUnresolvedCueIndexes(acousticResult.segments);
  if (unresolvedIndexes.length === 0) return acousticResult;

  try {
    const fallbackResults = await classifyCuesWithGemini({
      audioPath: analysisPath,
      cues: buildGeminiCueInputs(unresolvedIndexes, validatedCues),
      geminiClient,
      model,
      audioFirst: false,
    });
    return applyGeminiGenderResults(acousticResult, unresolvedIndexes, fallbackResults, "gemini_audio_rescan");
  } catch (error) {
    console.warn(`[EpisodeGenderRescan] Gemini fallback failed; retaining acoustic results: ${error.message}`);
    return { ...acousticResult, geminiFallbackError: error.message };
  }
}

async function scanEpisodeGender(audioFilePath, segments, {
  vocalsPath = null,
  geminiClient = null,
  model = null,
  preferGeminiAudio = false,
  preserveManualOverrides = true,
} = {}) {
  const validatedCues = parseValidatedCues(segments);
  const analysisPath = vocalsPath && fs.existsSync(vocalsPath) ? vocalsPath : audioFilePath;
  let geminiFallbackError = null;

  if (preferGeminiAudio && geminiClient) {
    try {
      const geminiFirstResult = await runGeminiAudioFirstScan(analysisPath, segments, validatedCues, {
        geminiClient,
        model,
        preserveManualOverrides,
      });
      const protectedResult = restorePreservedManualSegments(segments, geminiFirstResult, preserveManualOverrides);
      if (protectedResult.maleCueCount + protectedResult.femaleCueCount > 0 || protectedResult.preservedManualCount > 0) {
        return protectedResult;
      }
    } catch (error) {
      geminiFallbackError = error.message;
      console.warn(`[EpisodeGenderRescan] Gemini audio-first failed; falling back to acoustic pitch: ${error.message}`);
    }
  }

  const fallbackResult = await runAcousticThenGeminiFallback(analysisPath, segments, validatedCues, {
    geminiClient,
    model,
    priorError: geminiFallbackError,
  });
  return restorePreservedManualSegments(segments, fallbackResult, preserveManualOverrides);
}

async function classifyUnresolvedWithGemini({ audioPath, unresolved, geminiClient, model }) {
  return classifyCuesWithGemini({
    audioPath,
    cues: unresolved,
    geminiClient,
    model,
    audioFirst: false,
  });
}

module.exports = {
  applyAcousticGenderToSegments,
  scanEpisodeGender,
  classifyUnresolvedWithGemini,
};
