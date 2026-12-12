"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  getCachedPhrase,
  copyCachedPhraseToTarget,
} = require("./ttsPhraseCache");
const { cleanTextForTts, writeAudioProvenance } = require("./ttsService");

const SUPPORTED_BANK_VOICES = new Set(["km-KH-PisethNeural", "km-KH-SreymomNeural"]);

function readSegmentText(segment) {
  return String(
    segment?.khmer || segment?.khmerText || segment?.khmerTranslatedText || segment?.text || ""
  ).trim();
}

function shouldHydrateSegment(segment) {
  if (!segment || segment.muted) return false;
  if ((segment.deliveryType || "out_loud") === "inner_thought") return false;
  const voiceId = segment.voiceId || segment.khmerVoiceId || segment.voice || "";
  if (!SUPPORTED_BANK_VOICES.has(voiceId)) return false;
  const needsAudio = segment.ttsStatus === "outdated" || Boolean(segment.audioOutdated) || !segment.audioUrl;
  return needsAudio && Boolean(readSegmentText(segment));
}

async function readBankDurationSec(bankAudioPath) {
  try {
    const metaPath = bankAudioPath.replace(/\.mp3$/i, ".json");
    const meta = JSON.parse(await fs.promises.readFile(metaPath, "utf8"));
    const dur = Number(meta?.baseDurationSec);
    if (Number.isFinite(dur) && dur > 0.05) return Number(dur.toFixed(3));
  } catch (_) {
    // Metadata sidecar is optional
  }
  return null;
}

function buildUploadAudioUrl(targetPath, uploadsRoot) {
  const rel = path.relative(uploadsRoot, targetPath).replace(/\\/g, "/");
  return `/uploads/${rel.replace(/^\/+/, "")}?t=${Date.now()}`;
}

function buildHydratedSegment({
  segment,
  voiceId,
  pitchStr,
  targetPath,
  fileName,
  audioUrl,
  durationSec,
}) {
  const startSec = Number.isFinite(Number(segment.audioStartSec))
    ? Number(segment.audioStartSec)
    : (Number.isFinite(Number(segment.startSec)) ? Number(segment.startSec) : 0);
  const effectiveDur = durationSec || Number(segment.audioDurationSec || segment.duration || 1.5);
  const audioEndSec = Number((startSec + effectiveDur).toFixed(3));

  return {
    ...segment,
    audioUrl,
    audioFile: fileName,
    audioPath: targetPath,
    rawAudioPath: targetPath,
    rawAudioFile: fileName,
    rawVoiceId: voiceId,
    actualVoiceId: voiceId,
    pitch: pitchStr,
    audioDurationSec: effectiveDur,
    audioDuration: effectiveDur,
    finalAudioDuration: effectiveDur,
    baseAudioDurationSec: effectiveDur,
    rawAudioDurationSec: effectiveDur,
    naturalAudioDuration: effectiveDur,
    audioStartSec: startSec,
    audioEndSec,
    speed: segment.userCustomSpeed ? segment.speed : "normal",
    appliedSpeed: 1,
    audioFileSpeed: 1,
    autoFitted: false,
    autoStretched: false,
    ttsStatus: "ready",
    textStatus: "ready",
    audioOutdated: false,
    audioGenerated: true,
    voiceBankHydrated: true,
  };
}

async function hydrateSingleSegment({ segment, index, audioDir, uploadsRoot, epPrefix, bankOpts }) {
  if (!shouldHydrateSegment(segment)) return { segment, hydrated: false };
  const voiceId = segment.voiceId || segment.khmerVoiceId || segment.voice;
  const pitchStr = String(segment.pitch || "+0Hz");
  const textToSpeak = cleanTextForTts(readSegmentText(segment));
  if (!textToSpeak) return { segment, hydrated: false };

  const bankAudioPath = await getCachedPhrase(textToSpeak, voiceId, "+0%", pitchStr, bankOpts);
  if (!bankAudioPath) return { segment, hydrated: false };

  const cleanId = String(segment.id ?? index + 1).replace(/[^a-zA-Z0-9_-]/g, "_");
  const cacheHash = crypto
    .createHash("md5")
    .update(`${textToSpeak}__${voiceId}__out_loud__clean__+0%__raw__lt1${pitchStr !== "+0Hz" ? `__${pitchStr}` : ""}`)
    .digest("hex")
    .slice(0, 8);
  const fileName = `${epPrefix}seg_${cleanId}_${voiceId}_voice_${cacheHash}.mp3`;
  const targetPath = path.join(audioDir, fileName);

  await copyCachedPhraseToTarget(bankAudioPath, targetPath);
  const durationSec = await readBankDurationSec(bankAudioPath);
  const textHash = crypto.createHash("md5").update(textToSpeak).digest("hex");

  try {
    writeAudioProvenance(targetPath, {
      voiceId,
      actualVoiceId: voiceId,
      rawVoiceId: voiceId,
      text: textToSpeak,
      textHash,
      pitch: pitchStr,
      rate: "+0%",
      originalSpeed: "normal",
      appliedSpeed: 1,
      speedCacheMode: "raw",
      deliveryType: "out_loud",
      audioEffect: "none",
      effectConfigKey: "clean",
      audioDurationSec: durationSec || undefined,
      naturalAudioDuration: durationSec || undefined,
    });
  } catch (_) {
    // Non-fatal provenance write guard
  }

  return {
    hydrated: true,
    segment: buildHydratedSegment({
      segment,
      voiceId,
      pitchStr,
      targetPath,
      fileName,
      audioUrl: buildUploadAudioUrl(targetPath, uploadsRoot),
      durationSec,
    }),
  };
}

function isSegmentStillOutdated(segment) {
  return Boolean(segment && (segment.ttsStatus === "outdated" || segment.audioOutdated));
}

async function safeHydrateOne(params) {
  try {
    return await hydrateSingleSegment(params);
  } catch (_) {
    return { segment: params.segment, hydrated: false };
  }
}

function resolveHydrationContext({ audioDir, uploadsRoot, episodeId = "", bankDir = null }) {
  const epClean = String(episodeId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
  return {
    audioDir,
    uploadsRoot,
    epPrefix: epClean ? `ep_${epClean}_` : "",
    bankOpts: bankDir ? { bankDir } : {},
  };
}

async function hydrateRescannedSegmentsFromVoiceBank(segments = [], options = {}) {
  const safeSegments = Array.isArray(segments) ? segments : [];
  if (safeSegments.length === 0 || !options.audioDir || !options.uploadsRoot) {
    return { segments: safeSegments, hydratedFromVoiceBankCount: 0, remainingOutdatedCount: 0 };
  }
  await fs.promises.mkdir(options.audioDir, { recursive: true });
  const ctx = resolveHydrationContext(options);

  let hydratedFromVoiceBankCount = 0;
  let remainingOutdatedCount = 0;
  const output = new Array(safeSegments.length);

  for (let i = 0; i < safeSegments.length; i += 1) {
    const res = await safeHydrateOne({ ...ctx, segment: safeSegments[i], index: i });
    output[i] = res.segment;
    if (res.hydrated) hydratedFromVoiceBankCount += 1;
    else if (isSegmentStillOutdated(res.segment)) remainingOutdatedCount += 1;
  }

  return { segments: output, hydratedFromVoiceBankCount, remainingOutdatedCount };
}

module.exports = {
  hydrateRescannedSegmentsFromVoiceBank,
};
