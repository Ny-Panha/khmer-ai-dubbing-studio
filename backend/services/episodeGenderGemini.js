const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
const { registerProcess } = require("../utils/processRegistry");

const MAX_CUES_PER_GEMINI_CHUNK = 120;
const MAX_CHUNK_SPAN_SEC = 600;
const MAX_INLINE_AUDIO_BYTES = 18 * 1024 * 1024;
const PLACEHOLDER_SPEAKER_RE = /^(?:$|unknown|speaker(?:\s*\d+)?|character(?:\s*\d+)?|តួអង្គ(?:\s*[០-៩\d]+)?|អ្នកនិយាយ(?:\s*[០-៩\d]+)?)$/i;

const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function isPlaceholderSpeakerLabel(label) {
  return PLACEHOLDER_SPEAKER_RE.test(String(label || "").trim());
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegInstaller.path, args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    registerProcess(proc, { type: "ffmpeg", label: "episode-gender-rescan" });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      if (stderr.length < 16000) stderr += chunk.toString("utf8");
    });
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code === 0) return resolve();
      reject(new Error(`FFmpeg failed to prepare Gemini gender audio (exit ${code}): ${stderr.trim()}`));
    });
  });
}

function splitCuesIntoAudioChunks(cues = [], {
  maxCuesPerChunk = MAX_CUES_PER_GEMINI_CHUNK,
  maxChunkSpanSec = MAX_CHUNK_SPAN_SEC,
} = {}) {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const sorted = cues.slice().sort((a, b) => a.startSec - b.startSec);
  const chunks = [];
  let current = [];
  let windowStart = sorted[0].startSec;

  for (const cue of sorted) {
    const spanExceeds = current.length > 0 && (cue.endSec - windowStart) > maxChunkSpanSec;
    const countExceeds = current.length >= maxCuesPerChunk;
    if (spanExceeds || countExceeds) {
      chunks.push(current);
      current = [cue];
      windowStart = cue.startSec;
    } else {
      current.push(cue);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function buildGeminiGenderPrompt(relativeCues, { audioFirst = false } = {}) {
  if (!audioFirst) {
    return [
      "Classify the perceived gender of the speaking voice for each unresolved dialogue cue in the attached episode audio.",
      "Listen carefully to the real speaker's vocal timbre and resonance (young male or shouting male voices may have higher pitch ~170-220Hz but still sound male).",
      'Return JSON only: {"cues":[{"id":"...","speaker":"Male_1|Female_1|...","gender":"male|female|unknown","confidence":0.0}]}',
      JSON.stringify(relativeCues),
    ].join("\n");
  }

  return [
    "You are an expert dubbing audio director listening to Chinese drama/donghua dialogue audio with Khmer SRT subtitle timestamps.",
    "For EACH cue below, listen to the actual speaking voice inside its [startSec, endSec] window in the attached audio clip.",
    "1. Identify WHO is speaking using a consistent speaker label across the clip (e.g., Male_1, Female_1, Male_2, Female_2, Narrator — reuse the EXACT same label whenever the same voice speaks again).",
    "2. Classify the speaker's vocal gender strictly as 'male', 'female', or 'unknown' with confidence 0.0-1.0.",
    "3. Acoustic priority: Listen to real vocal timbre/resonance first. Young male leads and shouting males often reach 170-220Hz pitch — classify them as 'male', NOT female. Calm/deep female voices are 'female'.",
    "4. Use dialogue turns and Khmer pronouns (e.g., បាទ/ចាស, បង/អូន) ONLY as secondary confirmation when the voice is soft or overlapped by SFX.",
    "5. Keep speaker gender consistent: every cue spoken by the same speaker label must share the same gender.",
    'Return valid JSON only: {"cues":[{"id":"...","speaker":"Male_1","gender":"male","confidence":0.95}]}',
    JSON.stringify(relativeCues),
  ].join("\n");
}

function parseGeminiGenderResponse(rawText) {
  const text = String(rawText || "");
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd < jsonStart) {
    throw new Error("Gemini gender classifier returned no JSON cue classifications");
  }
  const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1));
  if (!Array.isArray(parsed.cues)) {
    throw new Error("Gemini gender classifier response is missing its cues array");
  }
  const result = new Map();
  for (const cue of parsed.cues) {
    const id = String(cue.id);
    const speaker = typeof cue.speaker === "string" ? cue.speaker.trim() : "";
    result.set(id, {
      gender: String(cue.gender || "").toLowerCase(),
      confidence: Number(cue.confidence),
      ...(speaker && !isPlaceholderSpeakerLabel(speaker) ? { speaker } : {}),
    });
  }
  return result;
}

function groupBySpeaker(resultsMap) {
  const groups = new Map();
  for (const [id, entry] of resultsMap.entries()) {
    const spk = String(entry?.speaker || "").trim();
    if (!spk || isPlaceholderSpeakerLabel(spk)) continue;
    if (!groups.has(spk)) groups.set(spk, []);
    groups.get(spk).push({ id, entry });
  }
  return groups;
}

function resolveGroupDominantGender(members) {
  let maleWeight = 0;
  let femaleWeight = 0;
  for (const { entry } of members) {
    const conf = Number.isFinite(entry.confidence) ? Math.max(0, Math.min(1, entry.confidence)) : 0;
    if (entry.gender === "male") maleWeight += conf;
    else if (entry.gender === "female") femaleWeight += conf;
  }
  const totalWeight = maleWeight + femaleWeight;
  if (totalWeight < 0.85) return null;
  const dominant = maleWeight >= femaleWeight ? "male" : "female";
  const dominantWeight = Math.max(maleWeight, femaleWeight);
  const dominantRatio = dominantWeight / totalWeight;
  if (dominantRatio < 0.72) return null;
  return { dominant, dominantWeight, totalWeight };
}

function applySpeakerConsistencyVoting(resultsMap) {
  if (!(resultsMap instanceof Map) || resultsMap.size < 2) return resultsMap;
  const groups = groupBySpeaker(resultsMap);

  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const consensus = resolveGroupDominantGender(members);
    if (!consensus) continue;

    for (const { id, entry } of members) {
      const conf = Number.isFinite(entry.confidence) ? entry.confidence : 0;
      const isUnknown = entry.gender !== "male" && entry.gender !== "female";
      const shouldResolveUnknown = isUnknown && consensus.dominantWeight >= 0.85;
      const shouldOverrideOutlier = !isUnknown && entry.gender !== consensus.dominant && conf < 0.72 && consensus.totalWeight >= 1.2;
      if (shouldResolveUnknown || shouldOverrideOutlier) {
        resultsMap.set(id, {
          ...entry,
          gender: consensus.dominant,
          confidence: Math.max(conf, 0.78),
        });
      }
    }
  }
  return resultsMap;
}

async function classifyChunkWithGemini({
  audioPath,
  chunkCues,
  chunkIdx,
  useSlice,
  tempDir,
  geminiClient,
  model,
  audioFirst,
}) {
  const chunkStart = useSlice ? Math.max(0, r2(chunkCues[0].startSec - 0.5)) : 0;
  const chunkEnd = r2(chunkCues[chunkCues.length - 1].endSec + 0.5);
  const chunkDur = Math.max(1, r2(chunkEnd - chunkStart));
  const compressedPath = path.join(tempDir, `vocals_chunk_${chunkIdx}.mp3`);

  const ffmpegArgs = ["-y", "-threads", "2"];
  if (useSlice) {
    ffmpegArgs.push("-ss", String(chunkStart), "-t", String(chunkDur));
  }
  ffmpegArgs.push(
    "-i", audioPath, "-vn",
    "-ac", "1", "-ar", "16000", "-b:a", "24k", "-codec:a", "libmp3lame",
    compressedPath
  );
  await runFfmpeg(ffmpegArgs);

  const audio = await fs.promises.readFile(compressedPath);
  if (audio.length > MAX_INLINE_AUDIO_BYTES) {
    throw new Error("Compressed episode vocals exceed Gemini's 18 MB inline-audio limit");
  }

  const relativeCues = chunkCues.map((cue) => ({
    id: cue.id,
    startSec: Math.max(0, r2(cue.startSec - chunkStart)),
    endSec: Math.max(0.05, r2(cue.endSec - chunkStart)),
    transcript: cue.transcript,
  }));

  const prompt = buildGeminiGenderPrompt(relativeCues, { audioFirst });
  const response = await geminiClient.models.generateContent({
    model: model || "gemini-2.5-flash",
    contents: [
      { inlineData: { mimeType: "audio/mpeg", data: audio.toString("base64") } },
      { text: prompt },
    ],
    config: { responseMimeType: "application/json" },
  });
  const rawText = typeof response?.text === "function" ? await response.text() : response?.text;
  return parseGeminiGenderResponse(rawText);
}

async function classifyCuesWithGemini({
  audioPath,
  cues,
  geminiClient,
  model,
  audioFirst = false,
  maxCuesPerChunk = MAX_CUES_PER_GEMINI_CHUNK,
  maxChunkSpanSec = MAX_CHUNK_SPAN_SEC,
}) {
  const chunks = splitCuesIntoAudioChunks(cues, { maxCuesPerChunk, maxChunkSpanSec });
  if (chunks.length === 0) return new Map();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "episode-gender-rescan-"));
  const merged = new Map();
  const useSlice = chunks.length > 1;
  let lastError = null;

  try {
    for (let i = 0; i < chunks.length; i++) {
      try {
        const chunkMap = await classifyChunkWithGemini({
          audioPath,
          chunkCues: chunks[i],
          chunkIdx: i,
          useSlice,
          tempDir,
          geminiClient,
          model,
          audioFirst,
        });
        for (const [id, val] of chunkMap.entries()) {
          merged.set(id, val);
        }
      } catch (chunkErr) {
        lastError = chunkErr;
        if (chunks.length === 1) throw chunkErr;
        console.warn(`[EpisodeGenderRescan] Gemini chunk ${i + 1}/${chunks.length} failed: ${chunkErr.message}`);
      }
    }
    if (merged.size === 0 && lastError) throw lastError;
    return applySpeakerConsistencyVoting(merged);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

module.exports = {
  isPlaceholderSpeakerLabel,
  splitCuesIntoAudioChunks,
  applySpeakerConsistencyVoting,
  classifyCuesWithGemini,
};
