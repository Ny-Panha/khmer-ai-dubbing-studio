const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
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

function buildDetectionMetadata(segment, cue, gender, confidence, source) {
  if (source !== "acoustic_rescan") {
    return {
      acousticGender: segment.acousticGender || "unknown",
      audioGender: gender,
      acousticConfidence: Number(segment.acousticConfidence) || 0,
      acousticAmbiguous: true,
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

function applyDetectedGender(segment, cue, gender, confidence, source = "acoustic_rescan") {
  const targetVoiceId = VOICE_BY_GENDER[gender];
  const currentVoiceId = segment.voiceId || segment.khmerVoiceId || segment.voice || "";
  const voiceChanged = currentVoiceId !== targetVoiceId;
  const hasGeneratedAudio = Boolean(segment.audioUrl || segment.audioPath || segment.audioFile || segment.audioGenerated);
  const updated = source === "acoustic_rescan"
    ? clearPreviousAcousticResult(segment)
    : { ...segment };
  const detectionMetadata = buildDetectionMetadata(segment, cue, gender, confidence, source);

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

function applyGeminiGenderResults(acousticResult, unresolvedIndexes, fallbackResults) {
  let maleCueCount = acousticResult.maleCueCount;
  let femaleCueCount = acousticResult.femaleCueCount;
  let changedVoiceCount = acousticResult.changedVoiceCount;
  let unclassifiedCueCount = acousticResult.unclassifiedCueCount;
  const updatedSegments = acousticResult.segments.slice();

  for (const { segment, index } of unresolvedIndexes) {
    const result = fallbackResults.get(String(segment.id ?? index));
    if (!result || !isConfidentGender(result.gender, result.confidence)) continue;
    const applied = applyDetectedGender(segment, segment, result.gender, result.confidence, "gemini_audio_rescan");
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

async function scanEpisodeGender(audioFilePath, segments, {
  vocalsPath = null,
  geminiClient = null,
  model = null,
} = {}) {
  const parseBound = (seconds, time) => {
    if (seconds !== undefined && seconds !== null && Number.isFinite(Number(seconds))) {
      return Number(seconds);
    }
    return parseTimeToSec(time, NaN);
  };
  const acousticCues = segments.map((segment, index) => {
    const startSec = parseBound(segment.startSec, segment.start);
    const endSec = parseBound(segment.endSec, segment.end);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) {
      throw new Error(`Segment ${segment.id || index + 1} has invalid audio timestamps`);
    }

    const cue = { ...segment, startSec, endSec };
    for (const key of ACOUSTIC_FIELDS) delete cue[key];
    return cue;
  });

  const { enrichCuesWithAcousticPitch } = require("./pipeline/stages/stage4_analyzeDialogueAudio");
  const analysisPath = vocalsPath && fs.existsSync(vocalsPath) ? vocalsPath : audioFilePath;
  await enrichCuesWithAcousticPitch(analysisPath, acousticCues, { strict: true });
  const acousticResult = applyAcousticGenderToSegments(segments, acousticCues);
  if (!geminiClient) return acousticResult;

  const unresolvedIndexes = getUnresolvedCueIndexes(acousticResult.segments);
  if (unresolvedIndexes.length === 0) return acousticResult;

  let fallbackResults;
  try {
    fallbackResults = await classifyUnresolvedWithGemini({
      audioPath: analysisPath,
      unresolved: unresolvedIndexes.map(({ segment, index }) => ({
        id: segment.id ?? index,
        startSec: acousticCues[index].startSec,
        endSec: acousticCues[index].endSec,
        transcript: segment.originalText || segment.chineseText || segment.sourceText || segment.khmerText || segment.text || "",
      })),
      geminiClient,
      model,
    });
  } catch (error) {
    console.warn(`[EpisodeGenderRescan] Gemini fallback failed; retaining acoustic results: ${error.message}`);
    return { ...acousticResult, geminiFallbackError: error.message };
  }

  return applyGeminiGenderResults(acousticResult, unresolvedIndexes, fallbackResults);
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const process = spawn(ffmpegInstaller.path, args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    process.stderr.on("data", (chunk) => {
      if (stderr.length < 16000) stderr += chunk.toString("utf8");
    });
    process.once("error", reject);
    process.once("close", (code) => {
      if (code === 0) return resolve();
      reject(new Error(`FFmpeg failed to prepare Gemini gender audio (exit ${code}): ${stderr.trim()}`));
    });
  });
}

async function classifyUnresolvedWithGemini({ audioPath, unresolved, geminiClient, model }) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "episode-gender-rescan-"));
  const compressedPath = path.join(tempDir, "vocals.mp3");
  try {
    await runFfmpeg([
      "-y", "-threads", "2", "-i", audioPath, "-vn",
      "-ac", "1", "-ar", "16000", "-b:a", "24k", "-codec:a", "libmp3lame",
      compressedPath,
    ]);
    const audio = await fs.promises.readFile(compressedPath);
    if (audio.length > 18 * 1024 * 1024) {
      throw new Error("Compressed episode vocals exceed Gemini's 18 MB inline-audio limit");
    }

    const prompt = [
      "Classify the perceived gender of the speaking voice for each unresolved dialogue cue in the attached episode audio.",
      "Use the timestamp window and transcript only to locate the line; do not infer gender from character names, story role, or wording.",
      'Return JSON only: {"cues":[{"id":"...","gender":"male|female|unknown","confidence":0.0}]}',
      JSON.stringify(unresolved),
    ].join("\n");
    const response = await geminiClient.models.generateContent({
      model: model || "gemini-2.5-flash",
      contents: [
        { inlineData: { mimeType: "audio/mpeg", data: audio.toString("base64") } },
        { text: prompt },
      ],
      config: { responseMimeType: "application/json" },
    });
    const rawText = typeof response?.text === "function" ? await response.text() : response?.text;
    const text = String(rawText || "");
    const jsonStart = text.indexOf("{");
    const jsonEnd = text.lastIndexOf("}");
    if (jsonStart < 0 || jsonEnd < jsonStart) {
      throw new Error("Gemini gender fallback returned no JSON cue classifications");
    }
    const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
    if (!Array.isArray(parsed.cues)) {
      throw new Error("Gemini gender fallback response is missing its cues array");
    }

    return new Map(parsed.cues.map((cue) => [
      String(cue.id),
      {
        gender: String(cue.gender || "").toLowerCase(),
        confidence: Number(cue.confidence),
      },
    ]));
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = {
  applyAcousticGenderToSegments,
  scanEpisodeGender,
  classifyUnresolvedWithGemini,
};
