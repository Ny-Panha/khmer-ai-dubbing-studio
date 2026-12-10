"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  computePhraseKey,
  getCachedPhrase,
  saveCachedPhrase,
} = require("../services/ttsPhraseCache");
const {
  computeTextSha256,
  resolvePriorSegmentAudioPath,
  verifyAudioFileProvenance,
} = require("../services/ttsService");

const PROJECTS_DIR = path.resolve(__dirname, "../uploads/projects");
const VOICE_IDS = new Set(["km-KH-PisethNeural", "km-KH-SreymomNeural"]);

async function findEpisodeDataFiles(dir) {
  const found = [];
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return found;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await findEpisodeDataFiles(fullPath));
    else if (entry.isFile() && entry.name === "episode-data.json") found.push(fullPath);
  }
  return found;
}

function getEligibleSegmentPhrase(segment) {
  const voiceId = segment.actualVoiceId || segment.voiceId || segment.khmerVoiceId || segment.voice;
  if (!VOICE_IDS.has(voiceId)) return null;
  const appliedSpeed = Number(segment.appliedSpeed);
  const audioFileSpeed = Number(segment.audioFileSpeed);
  if (!Number.isFinite(appliedSpeed) || appliedSpeed > 1.001 ||
      !Number.isFinite(audioFileSpeed) || audioFileSpeed > 1.001) return null;
  return {
    voiceId,
    text: segment.khmer || segment.khmerText || segment.khmerTranslatedText || segment.text || "",
  };
}

function verifySegmentAudio(segment, audioDir, phrase) {
  const audioPath = resolvePriorSegmentAudioPath(segment, audioDir);
  if (!audioPath) return null;
  const provenance = verifyAudioFileProvenance(audioPath, {
    voiceId: phrase.voiceId,
    textHash: computeTextSha256(phrase.text),
    requireUnscaledBase: true,
  }, { uploadsDir: audioDir });
  if (!provenance.valid) return null;
  return { ...phrase, audioPath, provenance };
}

async function seedSegment(segment, audioDir, counts, savedKeys, bankOptions) {
  counts.scanned++;
  const phrase = getEligibleSegmentPhrase(segment);
  if (!phrase) return;
  const verified = verifySegmentAudio(segment, audioDir, phrase);
  if (!verified) return;
  counts.verified++;

  const { audioPath, voiceId, text, provenance } = verified;
  const rate = provenance.meta.rate || "+0%";
  const pitch = provenance.meta.pitch || "+0Hz";
  const key = `${voiceId}:${computePhraseKey(text, voiceId, rate, pitch)}`;
  if (savedKeys.has(key)) return;
  if (await getCachedPhrase(text, voiceId, rate, pitch, bankOptions)) {
    savedKeys.add(key);
    return;
  }

  const saved = await saveCachedPhrase({
    sourcePath: audioPath,
    text,
    voiceId,
    rate,
    pitch,
    baseDurationSec: provenance.meta.audioDurationSec,
    ...bankOptions,
  });
  if (!saved) return;
  savedKeys.add(key);
  counts.newlySaved++;
  if (voiceId === "km-KH-PisethNeural") counts.Piseth++;
  else counts.Sreymom++;
}

async function seedEpisodeDataFile(episodeFile, counts, savedKeys, bankOptions) {
  let episode;
  try {
    episode = JSON.parse(await fs.promises.readFile(episodeFile, "utf8"));
  } catch (error) {
    console.warn(`[VoiceBank seed] Skipping invalid episode data ${episodeFile}: ${error.message}`);
    return;
  }
  const segments = episode?.scriptData?.segments;
  if (!Array.isArray(segments)) return;
  const audioDir = path.join(path.dirname(episodeFile), "audio");
  for (const segment of segments) {
    await seedSegment(segment, audioDir, counts, savedKeys, bankOptions);
  }
}

async function seedTtsPhraseCache({
  projectsDir = PROJECTS_DIR,
  bankDir = process.env.TTS_VOICE_BANK_DIR,
  yieldBetweenEpisodes = false,
} = {}) {
  const counts = { scanned: 0, verified: 0, newlySaved: 0, Piseth: 0, Sreymom: 0 };
  const savedKeys = new Set();
  const episodeFiles = await findEpisodeDataFiles(projectsDir);
  const bankOptions = bankDir
    ? { bankDir }
    : {};
  for (let index = 0; index < episodeFiles.length; index++) {
    const episodeFile = episodeFiles[index];
    await seedEpisodeDataFile(episodeFile, counts, savedKeys, bankOptions);
    if (yieldBetweenEpisodes && index + 1 < episodeFiles.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  console.log(`[VoiceBank seed] Episodes=${episodeFiles.length}, segments=${counts.scanned}, verified 1x=${counts.verified}`);
  console.log(`[VoiceBank seed] Newly backed up unique phrases: Piseth=${counts.Piseth}, Sreymom=${counts.Sreymom}, total=${counts.newlySaved}`);
  return counts;
}

if (require.main === module) {
  seedTtsPhraseCache().catch((error) => {
    console.error(`[VoiceBank seed] Failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  findEpisodeDataFiles,
  getEligibleSegmentPhrase,
  seedEpisodeDataFile,
  seedSegment,
  seedTtsPhraseCache,
  verifySegmentAudio,
};
