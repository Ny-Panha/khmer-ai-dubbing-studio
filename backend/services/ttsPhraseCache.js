"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_VOICE_BANK_DIR = path.resolve(__dirname, "..", "..", "khmer_tts_voice_bank");
const LEGACY_VOICE_BANK_DIR = "E:\\khmer_tts_voice_bank";
const FALLBACK_VOICE_BANK_DIR = path.resolve(__dirname, "../uploads/_tts_phrase_cache");
const CANONICAL_VOICE_BANK_RATE = "+0%";
const CANONICAL_VOICE_BANK_PITCH = "+0Hz";
const pendingWrites = new Map();
let fallbackDirectoryInUse = false;

function normalizePhraseText(text) {
  return String(text || "")
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]+/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

function getLookupCandidateTexts(text) {
  const normalized = normalizePhraseText(text);
  if (!normalized) return [];
  const candidates = [normalized];
  if (/[?!？！…]$|\.\.\.$/.test(normalized)) return candidates;
  if (normalized.endsWith("។")) {
    const withoutPeriod = normalized.slice(0, -1).trim();
    if (withoutPeriod) candidates.push(withoutPeriod);
  } else if (!/[.,;:]$/.test(normalized)) {
    candidates.push(`${normalized}។`);
  }
  return candidates;
}

function normalizeVoiceBankRate(rate) {
  const raw = String(rate || "").trim();
  if (!raw || raw === "default" || raw === "0%" || raw === "+0%" || raw === "-0%") {
    return CANONICAL_VOICE_BANK_RATE;
  }
  return raw;
}

function normalizeVoiceBankPitch(pitch) {
  const raw = String(pitch || "").trim();
  if (!raw || raw === "default" || raw === "0Hz" || raw === "+0Hz" || raw === "-0Hz") {
    return CANONICAL_VOICE_BANK_PITCH;
  }
  return raw;
}

function computePhraseKey(text, voiceId, rate, pitch) {
  const normalizedText = normalizePhraseText(text);
  const normalizedRate = normalizeVoiceBankRate(rate);
  const normalizedPitch = normalizeVoiceBankPitch(pitch);
  return crypto.createHash("sha256")
    .update(`${normalizedText}|${voiceId}|rate=${normalizedRate}|pitch=${normalizedPitch}`)
    .digest("hex");
}

function resolveConfiguredDirectory(options = {}) {
  if (typeof options.bankDir === "string" && options.bankDir.trim()) {
    return path.resolve(options.bankDir);
  }
  if (process.env.TTS_VOICE_BANK_DIR) {
    return path.resolve(process.env.TTS_VOICE_BANK_DIR);
  }
  if (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT) {
    return FALLBACK_VOICE_BANK_DIR;
  }
  return DEFAULT_VOICE_BANK_DIR;
}

function getPhrasePaths(text, voiceId, rate, pitch, bankDir) {
  const safeVoiceId = String(voiceId || "");
  if (!/^[A-Za-z0-9._-]+$/.test(safeVoiceId)) {
    throw new Error(`Invalid TTS voice ID for phrase cache: ${safeVoiceId}`);
  }
  const key = computePhraseKey(text, safeVoiceId, rate, pitch);
  const voiceDir = path.join(bankDir, safeVoiceId);
  return {
    key,
    audioPath: path.join(voiceDir, `${key}.mp3`),
    metadataPath: path.join(voiceDir, `${key}.json`),
  };
}

async function useFallbackDirectory(configuredDir, options = {}) {
  if (options.bankDir || process.env.TTS_VOICE_BANK_DIR ||
      configuredDir === FALLBACK_VOICE_BANK_DIR) {
    return configuredDir;
  }
  if (fallbackDirectoryInUse) return FALLBACK_VOICE_BANK_DIR;
  if (process.platform !== "win32") {
    fallbackDirectoryInUse = true;
    return FALLBACK_VOICE_BANK_DIR;
  }
  try {
    await fs.promises.access(path.parse(configuredDir).root);
    return configuredDir;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    fallbackDirectoryInUse = true;
    return FALLBACK_VOICE_BANK_DIR;
  }
}

async function getCachedPhrase(text, voiceId, rate, pitch, options = {}) {
  let bankDir = resolveConfiguredDirectory(options);
  bankDir = await useFallbackDirectory(bankDir, options);
  const candidates = getLookupCandidateTexts(text);
  for (const candidateText of candidates) {
    const paths = getPhrasePaths(candidateText, voiceId, rate, pitch, bankDir);
    try {
      const stat = await fs.promises.stat(paths.audioPath);
      if (stat.isFile() && stat.size >= 1024) return paths.audioPath;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
  }
  return null;
}

async function copyCachedPhraseToTarget(cachedMp3Path, targetMp3Path) {
  const sourcePath = path.resolve(cachedMp3Path);
  const targetPath = path.resolve(targetMp3Path);
  if (sourcePath === targetPath) {
    throw new Error("Voice Bank audio must be copied to a separate episode file");
  }
  const stat = await fs.promises.stat(sourcePath);
  if (!stat.isFile() || stat.size < 1024) {
    throw new Error(`Voice Bank audio is too small to copy (${stat.size} bytes): ${sourcePath}`);
  }
  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.promises.copyFile(sourcePath, targetPath);
  return targetPath;
}

async function prepareWritableDirectory(configuredDir, options = {}) {
  let bankDir = await useFallbackDirectory(configuredDir, options);
  try {
    await fs.promises.mkdir(bankDir, { recursive: true });
  } catch (error) {
    if (options.bankDir || process.env.TTS_VOICE_BANK_DIR ||
        bankDir === FALLBACK_VOICE_BANK_DIR) {
      throw error;
    }
    fallbackDirectoryInUse = true;
    bankDir = FALLBACK_VOICE_BANK_DIR;
    console.warn(`[VoiceBank] configured directory unavailable; using backend fallback (${error.code || error.message})`);
    await fs.promises.mkdir(bankDir, { recursive: true });
  }
  return bankDir;
}

async function saveCachedPhrase({
  sourcePath,
  text,
  voiceId,
  rate,
  pitch,
  baseDurationSec,
  skipAutoMirror = false,
  overwrite = false,
  bankDir: requestedBankDir,
} = {}) {
  if (!sourcePath) throw new Error("Voice Bank source audio path is required");
  const sourceStat = await fs.promises.stat(sourcePath);
  if (!sourceStat.isFile() || sourceStat.size < 1024) return null;

  const options = requestedBankDir ? { bankDir: requestedBankDir } : {};
  const configuredDir = resolveConfiguredDirectory(options);
  const resolvedDir = await prepareWritableDirectory(configuredDir, options);
  const paths = getPhrasePaths(text, voiceId, rate, pitch, resolvedDir);
  const inFlight = pendingWrites.get(paths.audioPath);
  if (inFlight) await inFlight;

  const writePromise = (async () => {
    if (!overwrite) {
      try {
        const current = await fs.promises.stat(paths.audioPath);
        if (current.isFile() && current.size >= 1024) return paths.audioPath;
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      }
    }

    await fs.promises.mkdir(path.dirname(paths.audioPath), { recursive: true });
    const token = `${process.pid}_${crypto.randomBytes(6).toString("hex")}`;
    const temporaryAudioPath = `${paths.audioPath}.${token}.tmp`;
    const temporaryMetadataPath = `${paths.metadataPath}.${token}.tmp`;
    try {
      const metadata = {
        text: normalizePhraseText(text),
        voiceId,
        rate: rate || "default",
        pitch: pitch || "default",
        baseDurationSec: Number.isFinite(Number(baseDurationSec)) ? Number(baseDurationSec) : null,
        bytes: sourceStat.size,
        ...(skipAutoMirror ? { skipAutoMirror: true } : {}),
        createdAt: new Date().toISOString(),
      };
      await fs.promises.copyFile(sourcePath, temporaryAudioPath);
      await fs.promises.writeFile(temporaryMetadataPath, JSON.stringify(metadata, null, 2), "utf8");
      await fs.promises.rename(temporaryMetadataPath, paths.metadataPath);
      await fs.promises.rename(temporaryAudioPath, paths.audioPath);
      return paths.audioPath;
    } finally {
      await Promise.all([
        fs.promises.unlink(temporaryAudioPath).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        }),
        fs.promises.unlink(temporaryMetadataPath).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        }),
      ]);
    }
  })();

  pendingWrites.set(paths.audioPath, writePromise);
  try {
    return await writePromise;
  } finally {
    if (pendingWrites.get(paths.audioPath) === writePromise) {
      pendingWrites.delete(paths.audioPath);
    }
  }
}

function hasCachedPhraseSync(text, voiceId, rate, pitch, options = {}) {
  try {
    let bankDir = resolveConfiguredDirectory(options);
    if (!options.bankDir && !process.env.TTS_VOICE_BANK_DIR && (fallbackDirectoryInUse || process.platform !== "win32")) {
      bankDir = FALLBACK_VOICE_BANK_DIR;
    }
    for (const candidateText of getLookupCandidateTexts(text)) {
      const paths = getPhrasePaths(candidateText, voiceId, rate, pitch, bankDir);
      try {
        const stat = fs.statSync(paths.audioPath);
        if (stat.isFile() && stat.size >= 1024) return true;
      } catch (_) {}
    }
    return false;
  } catch (_) {
    return false;
  }
}

module.exports = {
  DEFAULT_VOICE_BANK_DIR,
  LEGACY_VOICE_BANK_DIR,
  FALLBACK_VOICE_BANK_DIR,
  CANONICAL_VOICE_BANK_RATE,
  CANONICAL_VOICE_BANK_PITCH,
  normalizePhraseText,
  normalizeVoiceBankRate,
  normalizeVoiceBankPitch,
  computePhraseKey,
  resolveConfiguredDirectory,
  getPhrasePaths,
  getCachedPhrase,
  hasCachedPhraseSync,
  copyCachedPhraseToTarget,
  saveCachedPhrase,
};
