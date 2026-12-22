const path = require("path");
const { parseTimeToSec } = require("../models/timestampUtils");
const { isSegmentMuted } = require("../models/segmentModel");
const { shouldSkipNonSpeechTts } = require("./translationQuality");
const {
  r3,
  clampAudioFileSpeed,
  firstPositiveNumber,
} = require("./autoFitWindow");

function stripUrlQuery(rawPathOrUrl) {
  if (!rawPathOrUrl || typeof rawPathOrUrl !== "string") return "";
  return rawPathOrUrl.split(/[?#]/)[0];
}

function extractCleanAudioCandidate(seg) {
  if (!seg || typeof seg !== "object") return null;
  if (seg.audioFile && typeof seg.audioFile === "string") {
    return stripUrlQuery(seg.audioFile);
  }
  if (seg.audioPath && typeof seg.audioPath === "string") {
    return stripUrlQuery(seg.audioPath);
  }
  if (seg.audioUrl && typeof seg.audioUrl === "string") {
    const cleanUrl = stripUrlQuery(seg.audioUrl);
    return cleanUrl ? path.basename(cleanUrl) : null;
  }
  return null;
}

function appendCacheBustParam(url, ts = Date.now()) {
  if (!url || typeof url !== "string") return url;
  const cleanBase = url.replace(/([?&])t=\d+/g, "$1").replace(/[?&]$/, "");
  const sep = cleanBase.includes("?") ? "&" : "?";
  return `${cleanBase}${sep}t=${ts}`;
}

function getSlotStart(seg, fallbackIdx = 0) {
  if (typeof seg.startSec === "number" && Number.isFinite(seg.startSec) && seg.startSec >= 0) {
    return seg.startSec;
  }
  return parseTimeToSec(seg.start ?? seg.startTime, fallbackIdx * 4);
}

function getSlotEnd(seg, slotStart) {
  if (typeof seg.endSec === "number" && Number.isFinite(seg.endSec) && seg.endSec > slotStart) {
    return seg.endSec;
  }
  const parsed = parseTimeToSec(seg.end ?? seg.endTime, slotStart + 2.5);
  return parsed > slotStart ? parsed : slotStart + 2.5;
}

function getEffectiveAudioDuration(seg, fallbackDur = 1.5) {
  const positive = firstPositiveNumber([
    seg.audioDurationSec,
    seg.finalAudioDuration,
    seg.audioDuration,
    seg.rawAudioDur,
    seg.originalAudioDuration,
  ]);
  if (positive !== null) return positive;

  const startNum = Number(seg.audioStartSec);
  const endNum = Number(seg.audioEndSec);
  if (Number.isFinite(startNum) && Number.isFinite(endNum) && endNum > startNum + 0.05) {
    return endNum - startNum;
  }
  return Math.max(0.2, fallbackDur);
}

function isActiveSpokenSegment(seg) {
  if (!seg || typeof seg !== "object") return false;
  if (isSegmentMuted(seg) || shouldSkipNonSpeechTts(seg)) return false;
  return Boolean(
    seg.audioUrl ||
    seg.audioPath ||
    seg.audioFile ||
    Number(seg.baseAudioDurationSec || seg.finalAudioDuration || seg.audioDurationSec || seg.audioDuration || 0) > 0
  );
}

function resolveSegmentBaseAudioDuration(seg, fallbackDur = 1.5) {
  if (!seg || typeof seg !== "object") return r3(Math.max(0.2, fallbackDur));
  const explicitBase = firstPositiveNumber([
    seg.baseAudioDurationSec,
    seg.rawAudioDurationSec,
    seg.naturalAudioDuration,
  ]);
  if (explicitBase !== null) return r3(explicitBase);

  const fileSpeed = clampAudioFileSpeed(seg.audioFileSpeed ?? 1.0);
  const fileDur = firstPositiveNumber([seg.audioFileDurationSec]);
  if (fileDur !== null) return r3(fileDur * fileSpeed);

  const effectiveDur = getEffectiveAudioDuration(seg, fallbackDur);
  const priorSpeed = clampAudioFileSpeed(seg.speed ?? seg.appliedSpeed ?? seg.audioFileSpeed ?? 1.0);
  return r3(effectiveDur * priorSpeed);
}

function resolveFitAudioTiming(seg, slotDur, probedEntry) {
  if (probedEntry && Number(probedEntry.baseDur) > 0) {
    const fileSpeed = clampAudioFileSpeed(probedEntry.fileSpeed ?? 1.0);
    const baseDur = r3(Number(probedEntry.baseDur));
    const fileDur = Number(probedEntry.fileDur) > 0 ? r3(Number(probedEntry.fileDur)) : r3(baseDur / fileSpeed);
    return { baseDur, fileSpeed, fileDur, restoredRawAudio: Boolean(probedEntry.restoredRawAudio) };
  }
  const baseDur = resolveSegmentBaseAudioDuration(seg, slotDur);
  const fileSpeed = clampAudioFileSpeed(seg.audioFileSpeed ?? 1.0);
  const fileDur = firstPositiveNumber([seg.audioFileDurationSec]) || r3(baseDur / fileSpeed);
  return { baseDur, fileSpeed, fileDur: r3(fileDur), restoredRawAudio: false };
}

function applyFittedSegmentMetadata(seg, fit) {
  seg.speed = fit.speed;
  seg.appliedSpeed = fit.speed;
  seg.audioFileSpeed = fit.fileSpeed;
  seg.audioFileDurationSec = fit.fileDur;
  seg.baseAudioDurationSec = fit.baseDur;
  seg.rawAudioDurationSec = fit.baseDur;
  seg.naturalAudioDuration = fit.baseDur;
  seg.finalAudioDuration = fit.finalAudioDuration;
  seg.audioDurationSec = fit.finalAudioDuration;
  seg.audioDuration = fit.finalAudioDuration;
  seg.rawAudioDur = fit.finalAudioDuration;
  seg.originalAudioDuration = fit.finalAudioDuration;
  seg.audioStartSec = fit.placedStart;
  seg.audioEndSec = fit.placedEnd;
  seg.trackRow = 0;
  seg.trackId = "voice-1";
  seg.userShifted = false;
  seg.audioTrimmed = false;
  seg.userTrimmed = false;
  seg.audioOverrun = Boolean(fit.tooLong);
  seg.autoFitStatus = fit.tooLong ? "too_long" : "fit";
  seg.userCustomSpeed = false;
  seg.speedPending = false;
  seg.audioOutdated = false;
  seg.ttsStatus = "ready";
  seg._wasAutoFitted = true;
  delete seg.overrunRatio;
  if (fit.tooLong) seg.overflowSec = fit.overflowSec;
  else delete seg.overflowSec;
  if (fit.restoredRawAudio && fit.fitTs && seg.audioUrl) {
    seg.audioUrl = appendCacheBustParam(seg.audioUrl, fit.fitTs);
  }
}

function buildAutoFitStepLog(seg, origIdx, { baseDur, finalAudioDuration, speed, placedStart, slotStart, wasRippled, rowChanged }) {
  const segLabel = seg.id ?? (origIdx + 1);
  if (wasRippled) {
    return `➡️ Seg #${segLabel}: Ripple ${slotStart.toFixed(2)}s ➔ ${placedStart.toFixed(2)}s (${baseDur.toFixed(2)}s ➔ ${finalAudioDuration.toFixed(2)}s | ${speed.toFixed(2)}x) · VOICE 1`;
  }
  if (speed > 1.005) {
    return `⚡ Seg #${segLabel}: ${baseDur.toFixed(2)}s ➔ ${finalAudioDuration.toFixed(2)}s (Speed: ${speed.toFixed(2)}x) · VOICE 1`;
  }
  if (rowChanged) {
    return `🎯 Seg #${segLabel}: លើកមក VOICE 1 (${placedStart.toFixed(2)}s – ${(placedStart + finalAudioDuration).toFixed(2)}s)`;
  }
  return null;
}

module.exports = {
  stripUrlQuery,
  extractCleanAudioCandidate,
  appendCacheBustParam,
  getSlotStart,
  getSlotEnd,
  getEffectiveAudioDuration,
  isActiveSpokenSegment,
  resolveSegmentBaseAudioDuration,
  resolveFitAudioTiming,
  applyFittedSegmentMetadata,
  buildAutoFitStepLog,
};
