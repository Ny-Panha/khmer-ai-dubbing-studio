const { resolveLegacyNoOverlapPlacement } = require("./autoFitLegacyPlacement");
const {
  MAX_NATURAL_SPEED,
  SOFT_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  MIN_MICRO_SLOT_GAP_SEC,
  MAX_RIGHT_ELASTIC_SLACK_SEC,
  r3,
  roundTo2Decimals,
  clampAudioFileSpeed,
  firstPositiveNumber,
  resolveEffectiveBreathingGap,
  computeStage1Speed,
  resolveRightElasticSlack,
  computeContextAwareFitWindow,
} = require("./autoFitWindow");
const {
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
} = require("./autoFitSegmentHelpers");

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

function resolveUntargetedStart(seg, cur) {
  return Number.isFinite(Number(seg.audioStartSec)) ? Number(seg.audioStartSec) : cur.slotStart;
}

function resolveActiveSegmentSpeed(seg) {
  const rawSpeed = Number(seg.speed);
  const appliedSpeed = Number(seg.appliedSpeed);
  const hasRaw = Number.isFinite(rawSpeed) && rawSpeed > 0;
  const hasApplied = Number.isFinite(appliedSpeed) && appliedSpeed > 0;
  if (!seg.userCustomSpeed && hasApplied && (!hasRaw || Math.abs(rawSpeed - 1.0) < 0.005)) {
    return appliedSpeed;
  }
  if (hasRaw) return rawSpeed;
  return hasApplied ? appliedSpeed : 1.0;
}

function resolveUntargetedEnd(seg, cur) {
  const existingStart = resolveUntargetedStart(seg, cur);
  const rawAudioEnd = Number(seg.audioEndSec);
  if (Boolean(seg.userTrimmed) && Number.isFinite(rawAudioEnd) && rawAudioEnd > existingStart) {
    return rawAudioEnd;
  }
  const effectiveDur = getEffectiveAudioDuration(seg, cur.slotDur);
  const activeSpeed = resolveActiveSegmentSpeed(seg);
  const baseDur = firstPositiveNumber([seg.baseAudioDurationSec, seg.rawAudioDurationSec, seg.naturalAudioDuration]);
  const staleUnscaledDur = Boolean(
    Math.abs(activeSpeed - 1.0) > 0.01 &&
    baseDur !== null &&
    Math.abs(effectiveDur - baseDur) <= 0.02 &&
    Math.abs(effectiveDur - (baseDur / activeSpeed)) > 0.04
  );
  const resolvedDur = staleUnscaledDur ? r3(baseDur / activeSpeed) : effectiveDur;
  if (Number.isFinite(resolvedDur) && resolvedDur > 0.05) {
    return r3(existingStart + resolvedDur);
  }
  return Number.isFinite(rawAudioEnd) ? rawAudioEnd : r3(existingStart + cur.slotDur);
}

function resolveOccupiedTrack1Intervals(out, spoken) {
  const intervals = [];
  for (const entry of spoken) {
    const seg = out[entry.origIdx];
    const row = typeof seg.trackRow === "number" ? seg.trackRow : 0;
    if (row !== 0) continue;
    intervals.push({
      origIdx: entry.origIdx,
      start: resolveUntargetedStart(seg, entry),
      end: resolveUntargetedEnd(seg, entry),
    });
  }
  return intervals;
}

function intervalsOverlap(startA, endA, startB, endB, gapTolerance = 0.01) {
  return startA < (endB - gapTolerance) && endA > (startB + gapTolerance);
}

/**
 * Automatically promote any non-userShifted clips stranded on secondary tracks (trackRow > 0)
 * back onto Track 1 (VOICE 1, trackRow = 0) whenever their Track 1 interval is free.
 */
function promoteNonCollidingClipsToMainTrack(segments = [], { gapTolerance = 0.01, spokenEntries = null } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return { promotedCount: 0, promotedIndices: [], stepLogs: [] };
  }
  const spoken = Array.isArray(spokenEntries) ? spokenEntries : collectSpokenTimelineEntries(segments);
  const track1Intervals = resolveOccupiedTrack1Intervals(segments, spoken);
  const promotedIndices = [];
  const stepLogs = [];

  for (const entry of spoken) {
    const seg = segments[entry.origIdx];
    const row = typeof seg.trackRow === "number" ? seg.trackRow : 0;
    if (row <= 0 || seg.userShifted) continue;

    const start = resolveUntargetedStart(seg, entry);
    const end = resolveUntargetedEnd(seg, entry);
    const collides = track1Intervals.some(
      (occ) => occ.origIdx !== entry.origIdx && intervalsOverlap(start, end, occ.start, occ.end, gapTolerance)
    );
    if (collides) continue;

    seg.trackRow = 0;
    seg.trackId = "voice-1";
    seg.audioOverrun = false;
    delete seg.overrunRatio;
    delete seg.overflowSec;
    track1Intervals.push({ origIdx: entry.origIdx, start, end });
    promotedIndices.push(entry.origIdx);

    const segLabel = seg.id ?? (entry.origIdx + 1);
    stepLogs.push(`🎯 Seg #${segLabel}: លើកមក VOICE 1 (${start.toFixed(2)}s – ${end.toFixed(2)}s)`);
  }

  return { promotedCount: promotedIndices.length, promotedIndices, stepLogs };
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

function resolveNextFitContext(out, spoken, k, ctx) {
  if (k + 1 >= spoken.length) {
    return { nextBoundaryStart: null, nextTrailingSlack: 0 };
  }
  const nextEntry = spoken[k + 1];
  const nextSeg = out[nextEntry.origIdx];
  const nextIsTargeted = !ctx.targetSet || ctx.targetSet.has(String(nextSeg.id ?? nextEntry.origIdx));
  if (!nextIsTargeted) {
    return { nextBoundaryStart: resolveUntargetedStart(nextSeg, nextEntry), nextTrailingSlack: 0 };
  }

  let nextTrailingSlack = 0;
  if (!ctx.targetSet && !nextSeg.userShifted) {
    const nextTiming = resolveFitAudioTiming(nextSeg, nextEntry.slotDur, ctx.probedMap?.get(nextEntry.origIdx));
    const nextEndAt1x = nextEntry.slotStart + nextTiming.baseDur;
    let nextLimit = null;
    if (k + 2 < spoken.length) {
      const nextNextStart = spoken[k + 2].slotStart;
      const gapAfterNext = resolveEffectiveBreathingGap(nextNextStart - nextEntry.slotStart, ctx.gapSec);
      nextLimit = nextNextStart - gapAfterNext;
    } else if (ctx.totalDuration > nextEntry.slotStart + 0.35) {
      nextLimit = ctx.totalDuration;
    }
    if (nextLimit !== null && nextLimit > nextEndAt1x + 0.05) {
      nextTrailingSlack = r3(nextLimit - nextEndAt1x);
    }
  }
  return { nextBoundaryStart: nextEntry.slotStart, nextTrailingSlack };
}

function fitSingleTwoStageSegment(seg, cur, nextCtx, prevPlacedEnd, ctx) {
  const prevSnap = capturePreviousSegmentSnap(seg, cur);
  const timing = resolveFitAudioTiming(seg, cur.slotDur, ctx.probedMap?.get(cur.origIdx));
  const fittedWindow = computeContextAwareFitWindow({
    slotStart: cur.slotStart,
    baseDur: timing.baseDur,
    prevPlacedEnd,
    nextBoundaryStart: nextCtx.nextBoundaryStart,
    nextTrailingSlack: nextCtx.nextTrailingSlack,
    totalDuration: ctx.totalDuration,
    gapSec: ctx.gapSec,
    effectiveMaxSpeed: ctx.effectiveMaxSpeed,
    isTargetedMode: Boolean(ctx.targetSet),
    maxLeftShiftSec: ctx.maxLeftShiftSec,
  });
  const nextFit = {
    ...timing,
    speed: fittedWindow.speed,
    finalAudioDuration: fittedWindow.finalAudioDuration,
    placedStart: fittedWindow.placedStart,
    placedEnd: fittedWindow.placedEnd,
    fitTs: ctx.fitTs,
  };
  applyFittedSegmentMetadata(seg, nextFit);
  return {
    placedEnd: fittedWindow.placedEnd,
    leftShifted: fittedWindow.leftShifted,
    delta: buildTwoStageStatsDelta(seg, prevSnap, nextFit, cur.slotStart),
  };
}

function normalizeTwoStageOptions(options = {}) {
  const rawMax = Number(options.maxSpeed);
  const rawGap = Number(options.minGapSec);
  const rawTotalDur = Number(options.totalDuration);
  const rawMaxLeft = Number(options.maxLeftShiftSec);
  return {
    effectiveMaxSpeed: Math.min(MAX_NATURAL_SPEED, Math.max(1.0, rawMax || MAX_NATURAL_SPEED)),
    gapSec: Number.isFinite(rawGap) && rawGap >= 0 ? rawGap : DEFAULT_BREATHING_GAP_SEC,
    totalDuration: Number.isFinite(rawTotalDur) && rawTotalDur > 0 ? rawTotalDur : 0,
    maxLeftShiftSec: Number.isFinite(rawMaxLeft) && rawMaxLeft >= 0 ? rawMaxLeft : null,
    probedMap: options.probedDurationsByIndex || null,
    targetSet: options.targetSet || null,
    fitTs: options.fitTs || null,
  };
}

/**
 * Exact 2-Stage Sequential Left-to-Right Auto-Fit Placement (Per Episode):
 * - Anchor to cue 1, 2, 3 at 1.00x whenever no overlap occurs.
 * - Stage 1 (Adaptive Speed + Bidirectional Slack): gentle speed <= 1.25x, borrowing empty left void
 *   or verified trailing slack behind the next clip before pushing up to MAX_NATURAL_SPEED (1.50x).
 * - Stage 2 (Smart Ripple Push): zero word trimming, let seg finish cleanly on VOICE 1 (trackRow = 0)
 *   with >= 120ms breathing gap and automatic Track 1 promotion.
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
    promotedToTrack1Count: 0,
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
  const stats = {
    fittedCount: 0,
    speedAdjustedCount: 0,
    rippledCount: 0,
    realignedCount: 0,
    leftShiftedCount: 0,
    promotedToTrack1Count: 0,
    clearedFlagCount: 0,
    changedCount: 0,
  };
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
    const nextCtx = resolveNextFitContext(out, spoken, k, ctx);
    const fitted = fitSingleTwoStageSegment(seg, cur, nextCtx, prevPlacedEnd, ctx);
    prevPlacedEnd = fitted.placedEnd;
    if (fitted.leftShifted) stats.leftShiftedCount++;
    accumulateTwoStageStats(stats, stepLogs, fitted.delta);
  }

  const promoted = promoteNonCollidingClipsToMainTrack(out, { spokenEntries: spoken });
  if (promoted.promotedCount > 0) {
    stats.promotedToTrack1Count += promoted.promotedCount;
    stats.realignedCount += promoted.promotedCount;
    stats.changedCount += promoted.promotedCount;
    stepLogs.push(...promoted.stepLogs);
  }

  return {
    segments: out,
    ...stats,
    promotedIndices: promoted.promotedIndices,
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
  SOFT_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  MIN_MICRO_SLOT_GAP_SEC,
  MAX_RIGHT_ELASTIC_SLACK_SEC,
  roundTo2Decimals,
  resolveEffectiveBreathingGap,
  resolveSegmentBaseAudioDuration,
  computeStage1Speed,
  resolveRightElasticSlack,
  computeContextAwareFitWindow,
  promoteNonCollidingClipsToMainTrack,
  computeTwoStageAutoFitPlacement,
  stripUrlQuery,
  extractCleanAudioCandidate,
  appendCacheBustParam,
  computeNextClipBudgets,
  resolveAutoFitNoOverlapPlacement,
};
