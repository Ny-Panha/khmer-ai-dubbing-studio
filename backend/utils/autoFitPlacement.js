const path = require("path");
const { parseTimeToSec } = require("../models/timestampUtils");
const { isSegmentMuted } = require("../models/segmentModel");
const { shouldSkipNonSpeechTts } = require("./translationQuality");

const MAX_NATURAL_SPEED = 1.50;
const DEFAULT_BREATHING_GAP_SEC = 0.04;

const r3 = (n) => parseFloat(Number(n || 0).toFixed(3));

function roundTo2Decimals(val) {
  if (!Number.isFinite(val)) return 1.0;
  return Math.ceil(val * 100 - 1e-9) / 100;
}

function clampAudioFileSpeed(rawSpeed) {
  const num = Number(rawSpeed);
  return Number.isFinite(num) && num > 0 ? Math.min(4.0, Math.max(0.25, num)) : 1.0;
}

function firstPositiveNumber(values) {
  for (const val of values) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0.05) return num;
  }
  return null;
}

/**
 * Strip query string / hash from a URL or file path before basename/fs lookups.
 */
function stripUrlQuery(rawPathOrUrl) {
  if (!rawPathOrUrl || typeof rawPathOrUrl !== "string") return "";
  return rawPathOrUrl.split(/[?#]/)[0];
}

/**
 * Safely extract clean filename from an audioPath/audioFile/audioUrl without ?t= query debris.
 */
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

/**
 * Append or replace ?t=<ts> cache-buster on an audio URL so browser & WebAudioScheduler
 * immediately load the freshly fitted MP3 instead of playing a stale cached buffer.
 */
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
  const candidates = [
    seg.audioDurationSec,
    seg.finalAudioDuration,
    seg.audioDuration,
    seg.rawAudioDur,
    seg.originalAudioDuration,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0.05) {
      return val;
    }
  }
  if (
    typeof seg.audioStartSec === "number" &&
    typeof seg.audioEndSec === "number" &&
    Number.isFinite(seg.audioStartSec) &&
    Number.isFinite(seg.audioEndSec) &&
    seg.audioEndSec > seg.audioStartSec + 0.05
  ) {
    return seg.audioEndSec - seg.audioStartSec;
  }
  return Math.max(0.2, fallbackDur);
}

function isActiveSpokenSegment(seg) {
  if (!seg || typeof seg !== "object") return false;
  if (isSegmentMuted(seg)) return false;
  if (shouldSkipNonSpeechTts(seg)) return false;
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

function computeStage1Speed(baseDur, placedStart, nextSubStart, minGapSec, maxNaturalSpeed) {
  if (nextSubStart === null || !Number.isFinite(nextSubStart)) return 1.0;
  const availableSlot = nextSubStart - placedStart - minGapSec;
  if (availableSlot <= 0) return maxNaturalSpeed;
  if (baseDur <= availableSlot + 1e-6) return 1.0;
  const neededSpeed = baseDur / availableSlot;
  return Math.min(maxNaturalSpeed, Math.max(1.0, roundTo2Decimals(neededSpeed)));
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
  seg.audioOverrun = false;
  seg.userCustomSpeed = false;
  seg.speedPending = false;
  seg.audioOutdated = false;
  seg.ttsStatus = "ready";
  seg._wasAutoFitted = true;
  delete seg.overrunRatio;
  delete seg.overflowSec;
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

function countRemainingSpokenOverlaps(out, spoken, gapTolerance = 0.01) {
  let overlaps = 0;
  for (let k = 0; k < spoken.length - 1; k++) {
    const curSeg = out[spoken[k].origIdx];
    const nextSeg = out[spoken[k + 1].origIdx];
    const curEnd = Number(curSeg.audioEndSec ?? (Number(curSeg.audioStartSec ?? spoken[k].slotStart) + getEffectiveAudioDuration(curSeg)));
    const nextStart = Number(nextSeg.audioStartSec ?? spoken[k + 1].slotStart);
    if (curEnd > nextStart + gapTolerance) overlaps++;
  }
  return overlaps;
}

const { resolveLegacyNoOverlapPlacement } = require("./autoFitLegacyPlacement");

function buildTwoStageStatsDelta(seg, prevSnap, nextFit, slotStart) {
  const wasRippled = nextFit.placedStart > slotStart + 0.005;
  const startChanged = Math.abs(nextFit.placedStart - prevSnap.start) > 0.009;
  const rowChanged = prevSnap.trackRow !== 0;
  const speedChanged = Math.abs(nextFit.speed - prevSnap.speed) > 0.005;
  const durChanged = Math.abs(nextFit.finalAudioDuration - prevSnap.dur) > 0.015;
  const changed = speedChanged || startChanged || rowChanged || durChanged || prevSnap.wasTrimmedOrOverrun || nextFit.restoredRawAudio;
  return {
    wasRippled,
    rowChanged,
    speedAdjusted: nextFit.speed > 1.005,
    fitted: nextFit.speed > 1.005 || prevSnap.wasTrimmedOrOverrun,
    realigned: startChanged || rowChanged,
    clearedFlag: prevSnap.wasTrimmedOrOverrun || durChanged,
    changed,
    logMsg: buildAutoFitStepLog(seg, prevSnap.origIdx, {
      baseDur: nextFit.baseDur,
      finalAudioDuration: nextFit.finalAudioDuration,
      speed: nextFit.speed,
      placedStart: nextFit.placedStart,
      slotStart,
      wasRippled,
      rowChanged,
    }),
  };
}

function resolveUntargetedEnd(seg, cur) {
  const existingStart = Number.isFinite(Number(seg.audioStartSec)) ? Number(seg.audioStartSec) : cur.slotStart;
  return Number.isFinite(Number(seg.audioEndSec))
    ? Number(seg.audioEndSec)
    : r3(existingStart + getEffectiveAudioDuration(seg, cur.slotDur));
}

function accumulateTwoStageStats(stats, stepLogs, delta) {
  if (delta.speedAdjusted) stats.speedAdjustedCount++;
  if (delta.fitted) stats.fittedCount++;
  if (delta.wasRippled) stats.rippledCount++;
  if (delta.realigned) stats.realignedCount++;
  if (delta.clearedFlag) stats.clearedFlagCount++;
  if (delta.changed) stats.changedCount++;
  if (delta.logMsg) stepLogs.push(delta.logMsg);
}

function collectSpokenTimelineEntries(out) {
  const spoken = [];
  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    if (!isActiveSpokenSegment(seg)) continue;
    const slotStart = getSlotStart(seg, i);
    const slotEnd = getSlotEnd(seg, slotStart);
    spoken.push({ origIdx: i, slotStart, slotEnd, slotDur: Math.max(0.2, slotEnd - slotStart) });
  }
  spoken.sort((a, b) => (a.slotStart !== b.slotStart ? a.slotStart - b.slotStart : a.origIdx - b.origIdx));
  return spoken;
}

function capturePreviousSegmentSnap(seg, cur) {
  const start = Number.isFinite(Number(seg.audioStartSec)) ? Number(seg.audioStartSec) : cur.slotStart;
  const trackRow = typeof seg.trackRow === "number" ? seg.trackRow : 0;
  const speed = clampAudioFileSpeed(seg.speed ?? seg.appliedSpeed ?? 1.0);
  const dur = firstPositiveNumber([seg.finalAudioDuration, seg.audioDurationSec, seg.audioDuration]) || 0;
  return {
    origIdx: cur.origIdx,
    start,
    trackRow,
    speed,
    dur,
    wasTrimmedOrOverrun: Boolean(seg.audioTrimmed || seg.userTrimmed || seg.audioOverrun),
  };
}

function fitSingleTwoStageSegment(seg, cur, nextSubStart, prevPlacedEnd, ctx) {
  const prevSnap = capturePreviousSegmentSnap(seg, cur);
  const timing = resolveFitAudioTiming(seg, cur.slotDur, ctx.probedMap?.get(cur.origIdx));
  const placedStart = prevPlacedEnd === null
    ? r3(Math.max(0, cur.slotStart))
    : r3(Math.max(cur.slotStart, prevPlacedEnd + ctx.gapSec));
  const speed = computeStage1Speed(timing.baseDur, placedStart, nextSubStart, ctx.gapSec, ctx.effectiveMaxSpeed);
  const finalAudioDuration = r3(timing.baseDur / speed);
  const placedEnd = r3(placedStart + finalAudioDuration);
  const nextFit = { ...timing, speed, finalAudioDuration, placedStart, placedEnd, fitTs: ctx.fitTs };
  applyFittedSegmentMetadata(seg, nextFit);
  return {
    placedEnd,
    delta: buildTwoStageStatsDelta(seg, prevSnap, nextFit, cur.slotStart),
  };
}

function normalizeTwoStageOptions(options = {}) {
  const rawMax = Number(options.maxSpeed);
  const rawGap = Number(options.minGapSec);
  return {
    effectiveMaxSpeed: Math.min(MAX_NATURAL_SPEED, Math.max(1.0, rawMax || MAX_NATURAL_SPEED)),
    gapSec: Number.isFinite(rawGap) && rawGap >= 0 ? rawGap : DEFAULT_BREATHING_GAP_SEC,
    probedMap: options.probedDurationsByIndex || null,
    targetSet: options.targetSet || null,
    fitTs: options.fitTs || null,
  };
}

/**
 * Exact 2-Stage Sequential Left-to-Right Auto-Fit Placement (Per Episode):
 * - Anchor Start: placedStart = Math.max(seg.startSec, prevPlacedEnd + 0.04)
 * - Stage 1 (Natural Speed Fit): scale up to MAX_NATURAL_SPEED (1.50x) to fit before nextSubStart - 0.04
 * - Stage 2 (Smart Ripple Push): zero word trimming, let seg finish cleanly at placedStart + finalAudioDuration
 *   so the next clip starts at placedEnd + 0.04, unified cleanly on VOICE 1 (trackRow = 0).
 */
function computeTwoStageAutoFitPlacement(segments = [], options = {}) {
  const empty = {
    segments: [],
    fittedCount: 0,
    speedAdjustedCount: 0,
    rippledCount: 0,
    realignedCount: 0,
    leftShiftedCount: 0,
    rightNudgedCount: 0,
    resolvedOverlapsCount: 0,
    remainingOverlapsCount: 0,
    clearedFlagCount: 0,
    changedCount: 0,
    stepLogs: [],
  };
  if (!Array.isArray(segments) || segments.length === 0) return empty;

  const ctx = normalizeTwoStageOptions(options);
  const out = segments.map((s) => ({ ...s }));
  const spoken = collectSpokenTimelineEntries(out);
  const stats = { fittedCount: 0, speedAdjustedCount: 0, rippledCount: 0, realignedCount: 0, clearedFlagCount: 0, changedCount: 0 };
  const stepLogs = [];
  let prevPlacedEnd = null;

  for (let k = 0; k < spoken.length; k++) {
    const cur = spoken[k];
    const seg = out[cur.origIdx];
    const isTargeted = !ctx.targetSet || ctx.targetSet.has(String(seg.id ?? cur.origIdx));
    if (!isTargeted) {
      const existingEnd = resolveUntargetedEnd(seg, cur);
      prevPlacedEnd = prevPlacedEnd === null ? existingEnd : Math.max(prevPlacedEnd, existingEnd);
      continue;
    }
    const nextSubStart = k + 1 < spoken.length ? spoken[k + 1].slotStart : null;
    const fitted = fitSingleTwoStageSegment(seg, cur, nextSubStart, prevPlacedEnd, ctx);
    prevPlacedEnd = fitted.placedEnd;
    accumulateTwoStageStats(stats, stepLogs, fitted.delta);
  }

  return {
    segments: out,
    ...stats,
    leftShiftedCount: 0,
    rightNudgedCount: stats.rippledCount,
    resolvedOverlapsCount: stats.speedAdjustedCount + stats.realignedCount,
    remainingOverlapsCount: countRemainingSpokenOverlaps(out, spoken),
    stepLogs,
  };
}

function resolveBudgetClipStart(seg, slotStart) {
  return typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec)
    ? seg.audioStartSec
    : slotStart;
}

/**
 * Compute per-segment non-overlap duration deadline (distance to next spoken clip minus minGapSec).
 * Returns a Map<origIdx, { clipStart, slotStart, slotEnd, slotDur, nextStart, nonOverlapMaxDur }>.
 */
function computeNextClipBudgets(segments = [], { minGapSec = DEFAULT_BREATHING_GAP_SEC } = {}) {
  const map = new Map();
  if (!Array.isArray(segments) || segments.length === 0) return map;

  const spokenEntries = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const slotStart = getSlotStart(seg, i);
    const slotEnd = getSlotEnd(seg, slotStart);
    const slotDur = Math.max(0.2, slotEnd - slotStart);
    const clipStart = resolveBudgetClipStart(seg, slotStart);
    const entry = { origIdx: i, seg, slotStart, slotEnd, slotDur, clipStart, nextStart: null, nonOverlapMaxDur: null };
    map.set(i, entry);
    if (isActiveSpokenSegment(seg)) spokenEntries.push(entry);
  }

  spokenEntries.sort((a, b) => (a.clipStart !== b.clipStart ? a.clipStart - b.clipStart : a.origIdx - b.origIdx));
  for (let k = 0; k < spokenEntries.length - 1; k++) {
    const cur = spokenEntries[k];
    const next = spokenEntries[k + 1];
    if (next.clipStart > cur.clipStart + 0.15) {
      cur.nextStart = next.clipStart;
      cur.nonOverlapMaxDur = r3(Math.max(0.25, next.clipStart - cur.clipStart - minGapSec));
    }
  }
  return map;
}

function resolveAutoFitNoOverlapPlacement(segments = [], opts = {}) {
  return resolveLegacyNoOverlapPlacement(
    segments,
    { isActiveSpokenSegment, getSlotStart, getSlotEnd, getEffectiveAudioDuration },
    opts
  );
}

module.exports = {
  MAX_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  roundTo2Decimals,
  resolveSegmentBaseAudioDuration,
  computeStage1Speed,
  computeTwoStageAutoFitPlacement,
  stripUrlQuery,
  extractCleanAudioCandidate,
  appendCacheBustParam,
  computeNextClipBudgets,
  resolveAutoFitNoOverlapPlacement,
};
