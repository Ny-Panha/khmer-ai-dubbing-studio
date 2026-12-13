"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_VOICE_BANK_DIR,
  LEGACY_VOICE_BANK_DIR,
  getCachedPhrase,
  saveCachedPhrase,
} = require("./ttsPhraseCache");

const MIGRATION_MARKER = ".legacy-e-voice-bank-migrated.json";
const VOICE_IDS = new Set(["km-KH-PisethNeural", "km-KH-SreymomNeural"]);
let startupSyncPromise = null;

async function pathExists(filePath) {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

async function mergeLegacyEntry(metadataPath, bankDir) {
  const voiceId = path.basename(path.dirname(metadataPath));
  if (!VOICE_IDS.has(voiceId)) return false;
  const metadata = JSON.parse(await fs.promises.readFile(metadataPath, "utf8"));
  if (typeof metadata.text !== "string" || !metadata.text.trim()) return false;

  const audioPath = metadataPath.replace(/\.json$/i, ".mp3");
  const audioStat = await fs.promises.stat(audioPath);
  if (!audioStat.isFile() || audioStat.size < 1024) return false;

  const rate = !metadata.rate || metadata.rate === "default" ? "+0%" : metadata.rate;
  const pitch = !metadata.pitch || metadata.pitch === "default" ? "+0Hz" : metadata.pitch;
  if (await getCachedPhrase(metadata.text, voiceId, rate, pitch, { bankDir })) return false;
  return saveCachedPhrase({
    sourcePath: audioPath,
    text: metadata.text,
    voiceId,
    rate,
    pitch,
    baseDurationSec: metadata.baseDurationSec,
    bankDir,
  });
}

async function mergeLegacyEntries(metadataFiles, bankDir) {
  const counts = { migrated: 0, skipped: 0, failed: 0 };
  for (const metadataPath of metadataFiles) {
    try {
      if (await mergeLegacyEntry(metadataPath, bankDir)) counts.migrated++;
      else counts.skipped++;
    } catch (error) {
      counts.failed++;
      console.warn(`[VoiceBank] Could not merge legacy entry ${metadataPath}: ${error.message}`);
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return counts;
}

async function writeMigrationMarker(markerPath, legacyDir, migrated) {
  const tempMarker = `${markerPath}.${process.pid}.tmp`;
  await fs.promises.writeFile(tempMarker, JSON.stringify({
    source: legacyDir,
    migrated,
    completedAt: new Date().toISOString(),
  }, null, 2), "utf8");
  await fs.promises.rename(tempMarker, markerPath);
}

async function mergeLegacyVoiceBank({
  legacyDir = LEGACY_VOICE_BANK_DIR,
  bankDir = process.env.TTS_VOICE_BANK_DIR || DEFAULT_VOICE_BANK_DIR,
  findMetadataFiles,
} = {}) {
  const normalizePath = value => process.platform === "win32"
    ? path.resolve(value).toLowerCase()
    : path.resolve(value);
  if (normalizePath(legacyDir) === normalizePath(bankDir)) {
    return { migrated: 0, skipped: 0, alreadyComplete: true };
  }
  if (!await pathExists(legacyDir)) return { migrated: 0, skipped: 0, sourceMissing: true };

  await fs.promises.mkdir(bankDir, { recursive: true });
  const markerPath = path.join(bankDir, MIGRATION_MARKER);
  if (await pathExists(markerPath)) {
    return { migrated: 0, skipped: 0, alreadyComplete: true };
  }

  const { findPhraseMetadata } = findMetadataFiles
    ? { findPhraseMetadata: findMetadataFiles }
    : require("../scripts/mirrorVoiceBank");
  const metadataFiles = await findPhraseMetadata(legacyDir);
  const counts = await mergeLegacyEntries(metadataFiles, bankDir);
  if (counts.failed === 0) await writeMigrationMarker(markerPath, legacyDir, counts.migrated);
  console.log(`[VoiceBank] Legacy merge: copied=${counts.migrated}, skipped=${counts.skipped}, failed=${counts.failed}`);
  return counts;
}

async function executeStartupVoiceBankSync(options) {
  const bankDir = options.bankDir || process.env.TTS_VOICE_BANK_DIR || DEFAULT_VOICE_BANK_DIR;
  const projectsDir = options.projectsDir;
  const merge = options.mergeLegacyVoiceBank || mergeLegacyVoiceBank;
  const seed = options.seedTtsPhraseCache || require("../scripts/seedTtsPhraseCache").seedTtsPhraseCache;
  const mirror = options.mirrorVoiceBank || require("../scripts/mirrorVoiceBank").mirrorVoiceBank;

  let resumedMirrors;
  try {
    const resumeFn = options.resumePersistedVoiceBankMirrors || require("./ttsService").resumePersistedVoiceBankMirrors;
    if (typeof resumeFn === "function") {
      resumedMirrors = await resumeFn({ bankDir });
    }
  } catch (error) {
    console.warn(`[VoiceBank] Startup mirror resume failed; continuing startup sync: ${error.message}`);
    resumedMirrors = { error: error.message };
  }

  let legacyMerge;
  try {
    legacyMerge = await merge({
      legacyDir: options.legacyDir || LEGACY_VOICE_BANK_DIR,
      bankDir,
      findMetadataFiles: options.findMetadataFiles,
    });
  } catch (error) {
    console.warn(`[VoiceBank] Legacy merge failed; continuing startup sync: ${error.message}`);
    legacyMerge = { error: error.message };
  }

  let seeding;
  try {
    seeding = await seed({
      ...(projectsDir ? { projectsDir } : {}),
      bankDir,
      yieldBetweenEpisodes: true,
    });
  } catch (error) {
    console.error(`[VoiceBank] Startup seed failed: ${error.stack || error.message}`);
    seeding = { error: error.message };
  }

  let mirroring;
  try {
    mirroring = await mirror({ bankDir });
  } catch (error) {
    console.error(`[VoiceBank] Startup mirror failed: ${error.stack || error.message}`);
    mirroring = { error: error.message };
  }
  return { resumedMirrors, legacyMerge, seeding, mirroring };
}

function runStartupVoiceBankSync(options = {}) {
  if (!options.force && (process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT)) {
    return Promise.resolve({ skipped: "test environment" });
  }
  if (!startupSyncPromise) {
    startupSyncPromise = executeStartupVoiceBankSync(options);
  }
  return startupSyncPromise;
}

module.exports = {
  MIGRATION_MARKER,
  mergeLegacyVoiceBank,
  runStartupVoiceBankSync,
};
