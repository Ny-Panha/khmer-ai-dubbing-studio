"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_VOICE_BANK_DIR,
  getCachedPhrase,
} = require("../services/ttsPhraseCache");
const { queueVoiceBankMirror } = require("../services/ttsService");

const VOICE_PAIRS = {
  "km-KH-PisethNeural": "km-KH-SreymomNeural",
  "km-KH-SreymomNeural": "km-KH-PisethNeural",
};
async function findPhraseMetadata(dir) {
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
    if (entry.isDirectory()) found.push(...await findPhraseMetadata(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".json")) found.push(fullPath);
  }
  return found;
}

async function mirrorVoiceBank({ bankDir = process.env.TTS_VOICE_BANK_DIR || DEFAULT_VOICE_BANK_DIR } = {}) {
  const metadataFiles = await findPhraseMetadata(bankDir);
  let generated = 0;
  let skipped = 0;

  const pendingPromises = [];
  for (const metadataPath of metadataFiles) {
    const sourceVoiceId = path.basename(path.dirname(metadataPath));
    const oppositeVoiceId = VOICE_PAIRS[sourceVoiceId];
    if (!oppositeVoiceId) continue;

    let metadata;
    try {
      metadata = JSON.parse(await fs.promises.readFile(metadataPath, "utf8"));
    } catch (error) {
      console.warn(`[VoiceBank mirror] Skipping invalid metadata ${metadataPath}: ${error.message}`);
      continue;
    }
    if (!metadata.text) continue;
    if (metadata.skipAutoMirror === true) {
      skipped++;
      continue;
    }
    const rate = "+0%";
    const pitch = !metadata.pitch || metadata.pitch === "default" ? "+0Hz" : metadata.pitch;
    if (await getCachedPhrase(metadata.text, oppositeVoiceId, rate, pitch, { bankDir })) {
      skipped++;
      continue;
    }

    const jobPromise = queueVoiceBankMirror(metadata.text, sourceVoiceId, pitch, { rate, voiceBankDir: bankDir })
      .then((saved) => {
        if (saved) {
          generated++;
        } else {
          skipped++;
        }
      })
      .catch((error) => {
        console.warn(`[VoiceBank mirror] Failed for ${metadata.text} (${oppositeVoiceId}): ${error.message}`);
      });
    pendingPromises.push(jobPromise);

    // Flush in bounded windows so memory stays low while keeping all 4 parallel mirror workers saturated
    if (pendingPromises.length >= 16) {
      await Promise.allSettled(pendingPromises.splice(0, pendingPromises.length));
    }
  }
  if (pendingPromises.length > 0) {
    await Promise.allSettled(pendingPromises);
  }

  console.log(`[VoiceBank mirror] Generated=${generated}, already present=${skipped}`);
  return { generated, skipped };
}

if (require.main === module) {
  mirrorVoiceBank().catch((error) => {
    console.error(`[VoiceBank mirror] Failed: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { findPhraseMetadata, mirrorVoiceBank };
