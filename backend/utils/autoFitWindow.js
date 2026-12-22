const MAX_NATURAL_SPEED = 1.50;
const SOFT_NATURAL_SPEED = 1.25;
const AUTOFIT_MAX_SPEED = 1.25;
const SLOT_FIT_TOLERANCE_SEC = 0.02;
const DEFAULT_BREATHING_GAP_SEC = 0.12;
const MIN_MICRO_SLOT_GAP_SEC = 0.04;
const DEFAULT_MAX_LEFT_VOID_SHIFT_SEC = 0.85;
const TARGETED_MAX_LEFT_VOID_SHIFT_SEC = 1.50;
const MAX_RIGHT_ELASTIC_SLACK_SEC = 0.45;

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

function resolveEffectiveBreathingGap(rawSlotSpan, requestedGapSec) {
  const safeGap = Number.isFinite(Number(requestedGapSec)) && Number(requestedGapSec) >= 0
    ? Number(requestedGapSec)
    : DEFAULT_BREATHING_GAP_SEC;
  if (!Number.isFinite(rawSlotSpan) || rawSlotSpan <= 0) return safeGap;
  if (rawSlotSpan >= 0.50 || safeGap <= MIN_MICRO_SLOT_GAP_SEC) return safeGap;
  return Math.min(safeGap, Math.max(MIN_MICRO_SLOT_GAP_SEC, r3(rawSlotSpan * 0.24)));
}

function computeStage1Speed(baseDur, placedStart, nextSubStart, minGapSec, maxNaturalSpeed) {
  if (nextSubStart === null || !Number.isFinite(nextSubStart)) return 1.0;
  const effectiveGap = resolveEffectiveBreathingGap(nextSubStart - placedStart, minGapSec);
  const availableSlot = nextSubStart - placedStart - effectiveGap;
  if (availableSlot <= 0) return maxNaturalSpeed;
  if (baseDur <= availableSlot + 1e-6) return 1.0;
  const neededSpeed = baseDur / availableSlot;
  return Math.min(maxNaturalSpeed, Math.max(1.0, roundTo2Decimals(neededSpeed)));
}

function computeAnchorSpeed(baseDur, anchorStart, hasNextBoundary, nextBoundaryStart, windowEnd, gapSec, effectiveMaxSpeed) {
  if (hasNextBoundary) {
    return computeStage1Speed(baseDur, anchorStart, nextBoundaryStart, gapSec, effectiveMaxSpeed);
  }
  const availFromAnchor = windowEnd - anchorStart;
  if (availFromAnchor <= 0) return effectiveMaxSpeed;
  return Math.min(effectiveMaxSpeed, Math.max(1.0, roundTo2Decimals(baseDur / availFromAnchor)));
}

function computeDesiredLeftShift({
  anchorStart,
  windowEnd,
  baseDur,
  speedAtAnchor,
  isTargetedMode,
  freeLeftVoid,
}) {
  const availFromAnchor = Math.max(0, windowEnd - anchorStart);
  if (isTargetedMode) {
    return Math.max(0, r3(baseDur - availFromAnchor));
  }
  const durAtAnchorSpeed = baseDur / speedAtAnchor;
  if ((anchorStart + durAtAnchorSpeed) > (windowEnd + 1e-6)) {
    return r3((anchorStart + durAtAnchorSpeed) - windowEnd);
  }
  if (speedAtAnchor > SOFT_NATURAL_SPEED && freeLeftVoid > 0.05) {
    const targetDurAtGentleSpeed = baseDur / SOFT_NATURAL_SPEED;
    return Math.max(0, r3(targetDurAtGentleSpeed - availFromAnchor));
  }
  return 0;
}

function resolveLeftVoidBorrow({
  anchorStart,
  minSafeStart,
  windowEnd,
  baseDur,
  prevPlacedEnd,
  hasNextBoundary,
  nextBoundaryStart,
  gapSec,
  effectiveMaxSpeed,
  isTargetedMode,
  maxLeftShiftSec,
}) {
  if (windowEnd === null || (anchorStart + baseDur) <= (windowEnd + 1e-6)) {
    return { placedStart: anchorStart, leftShifted: false };
  }
  const freeLeftVoid = prevPlacedEnd !== null ? Math.max(0, r3(anchorStart - minSafeStart)) : 0;
  const shiftCap = Number.isFinite(maxLeftShiftSec)
    ? Math.max(0, maxLeftShiftSec)
    : (isTargetedMode ? TARGETED_MAX_LEFT_VOID_SHIFT_SEC : DEFAULT_MAX_LEFT_VOID_SHIFT_SEC);
  if (freeLeftVoid <= 0.01 || shiftCap <= 0) {
    return { placedStart: anchorStart, leftShifted: false };
  }

  const speedAtAnchor = computeAnchorSpeed(
    baseDur,
    anchorStart,
    hasNextBoundary,
    nextBoundaryStart,
    windowEnd,
    gapSec,
    effectiveMaxSpeed
  );
  const desiredShift = computeDesiredLeftShift({
    anchorStart,
    windowEnd,
    baseDur,
    speedAtAnchor,
    isTargetedMode,
    freeLeftVoid,
  });
  const shift = r3(Math.min(freeLeftVoid, shiftCap, desiredShift));
  if (shift <= 0.01) {
    return { placedStart: anchorStart, leftShifted: false };
  }
  return {
    placedStart: r3(Math.max(minSafeStart, anchorStart - shift)),
    leftShifted: true,
  };
}

/**
 * Adaptive right-slack lookahead:
 * When an anchored (non-rippled) clip would otherwise be pushed above SOFT_NATURAL_SPEED (1.25x)
 * and the immediately following clip has genuine trailing slack before its own deadline,
 * borrow up to MAX_RIGHT_ELASTIC_SLACK_SEC (0.45s) of that slack so both clips sit tightly
 * side-by-side on VOICE 1 at gentler natural speaking speeds instead of rushing one clip.
 */
function resolveRightElasticSlack({
  slotStart,
  placedStart,
  baseDur,
  nextBoundaryStart,
  nextTrailingSlack,
  gapSec,
  effectiveMaxSpeed,
  isTargetedMode,
  maxRightSlackSec = MAX_RIGHT_ELASTIC_SLACK_SEC,
}) {
  const isRippled = placedStart > slotStart + 0.01;
  const slackBudget = Number.isFinite(Number(nextTrailingSlack)) ? Number(nextTrailingSlack) : 0;
  const slackCap = Number.isFinite(Number(maxRightSlackSec)) ? Math.max(0, Number(maxRightSlackSec)) : MAX_RIGHT_ELASTIC_SLACK_SEC;
  if (isTargetedMode || isRippled || slackBudget <= 0.05 || slackCap <= 0.01) return 0;
  if (nextBoundaryStart === null || !Number.isFinite(nextBoundaryStart)) return 0;
  if (nextBoundaryStart <= placedStart + 0.25 || effectiveMaxSpeed <= SOFT_NATURAL_SPEED) return 0;

  const rawSpeed = computeStage1Speed(baseDur, placedStart, nextBoundaryStart, gapSec, effectiveMaxSpeed);
  if (rawSpeed <= SOFT_NATURAL_SPEED) return 0;

  const effectiveGap = resolveEffectiveBreathingGap(nextBoundaryStart - placedStart, gapSec);
  const neededEndForSoft = placedStart + (baseDur / SOFT_NATURAL_SPEED) + effectiveGap;
  const neededSlack = Math.max(0, r3(neededEndForSoft - nextBoundaryStart));
  const borrow = r3(Math.min(slackCap, slackBudget, neededSlack));
  return borrow > 0.01 ? borrow : 0;
}

function resolveWindowBounds({ slotStart, prevPlacedEnd, nextBoundaryStart, totalDuration, gapSec }) {
  const safeSlotStart = r3(Math.max(0, slotStart));
  const minSafeStart = prevPlacedEnd === null ? safeSlotStart : r3(Math.max(0, prevPlacedEnd + gapSec));
  const anchorStart = prevPlacedEnd === null ? safeSlotStart : r3(Math.max(safeSlotStart, minSafeStart));
  const hasNextBoundary = nextBoundaryStart !== null && Number.isFinite(nextBoundaryStart);
  const hasEpisodeEndBound = !hasNextBoundary && Number.isFinite(totalDuration) && totalDuration > anchorStart + 0.35;
  const hardRightLimit = hasNextBoundary ? nextBoundaryStart : (hasEpisodeEndBound ? totalDuration : null);
  const trailingGap = hasNextBoundary ? resolveEffectiveBreathingGap(hardRightLimit - anchorStart, gapSec) : 0;
  const windowEnd = hardRightLimit !== null ? r3(hardRightLimit - trailingGap) : null;
  return { safeSlotStart, minSafeStart, anchorStart, hasNextBoundary, hasEpisodeEndBound, windowEnd };
}

function resolveFinalWindowSpeed({
  baseDur,
  placedStart,
  hasNextBoundary,
  hasEpisodeEndBound,
  nextBoundaryStart,
  rightElasticSlack,
  totalDuration,
  gapSec,
  effectiveMaxSpeed,
}) {
  if (hasNextBoundary) {
    const effectiveNextStart = rightElasticSlack > 0 ? r3(nextBoundaryStart + rightElasticSlack) : nextBoundaryStart;
    return computeStage1Speed(baseDur, placedStart, effectiveNextStart, gapSec, effectiveMaxSpeed);
  }
  if (hasEpisodeEndBound) {
    const availToEnd = totalDuration - placedStart;
    if (availToEnd > 0 && baseDur > availToEnd + 1e-6) {
      return Math.min(effectiveMaxSpeed, Math.max(1.0, roundTo2Decimals(baseDur / availToEnd)));
    }
  }
  return 1.0;
}

/**
 * Context-aware fit window calculation:
 * Measures true available window [prevPlacedEnd + gapSec, nextBoundaryStart - gapSec],
 * borrows empty left void or verified right elastic slack before rushing past 1.25x.
 */
function computeContextAwareFitWindow({
  slotStart,
  baseDur,
  prevPlacedEnd,
  nextBoundaryStart,
  nextTrailingSlack = 0,
  totalDuration = 0,
  gapSec = DEFAULT_BREATHING_GAP_SEC,
  effectiveMaxSpeed = MAX_NATURAL_SPEED,
  isTargetedMode = false,
  maxLeftShiftSec = null,
  maxRightSlackSec = MAX_RIGHT_ELASTIC_SLACK_SEC,
}) {
  const bounds = resolveWindowBounds({ slotStart, prevPlacedEnd, nextBoundaryStart, totalDuration, gapSec });
  const { placedStart, leftShifted } = resolveLeftVoidBorrow({
    anchorStart: bounds.anchorStart,
    minSafeStart: bounds.minSafeStart,
    windowEnd: bounds.windowEnd,
    baseDur,
    prevPlacedEnd,
    hasNextBoundary: bounds.hasNextBoundary,
    nextBoundaryStart,
    gapSec,
    effectiveMaxSpeed,
    isTargetedMode,
    maxLeftShiftSec,
  });

  const rightElasticSlack = bounds.hasNextBoundary
    ? resolveRightElasticSlack({
        slotStart: bounds.safeSlotStart,
        placedStart,
        baseDur,
        nextBoundaryStart,
        nextTrailingSlack,
        gapSec,
        effectiveMaxSpeed,
        isTargetedMode,
        maxRightSlackSec,
      })
    : 0;

  const speed = resolveFinalWindowSpeed({
    baseDur,
    placedStart,
    hasNextBoundary: bounds.hasNextBoundary,
    hasEpisodeEndBound: bounds.hasEpisodeEndBound,
    nextBoundaryStart,
    rightElasticSlack,
    totalDuration,
    gapSec,
    effectiveMaxSpeed,
  });
  const finalAudioDuration = r3(baseDur / speed);
  const placedEnd = r3(placedStart + finalAudioDuration);
  return { placedStart, speed, finalAudioDuration, placedEnd, leftShifted, rightElasticSlack };
}

/**
 * Slot-locked fit (script start/end = truth):
 * clip start is ALWAYS slotStart, speed = baseDur / slotDur (ceil 2dp) clamped to [1, maxSpeed].
 * If still longer than the slot at maxSpeed, tooLong=true (caller shortens Khmer text + flags yellow).
 */
function computeSlotLockedFit({ slotStart, slotEnd, baseDur, maxSpeed = AUTOFIT_MAX_SPEED }) {
  const start = Math.max(0, Number(slotStart) || 0);
  const slotDur = Math.max(0.2, r3(slotEnd - start));
  const cap = Math.min(AUTOFIT_MAX_SPEED, Math.max(1.0, Number(maxSpeed) || AUTOFIT_MAX_SPEED));
  const base = Math.max(0.05, Number(baseDur) || slotDur);
  const needed = base <= slotDur + 1e-6 ? 1.0 : roundTo2Decimals(base / slotDur);
  const speed = Math.min(cap, Math.max(1.0, needed));
  const finalAudioDuration = r3(base / speed);
  const overflowSec = Math.max(0, r3(finalAudioDuration - slotDur));
  const tooLong = overflowSec > SLOT_FIT_TOLERANCE_SEC;
  return {
    placedStart: start,
    speed,
    finalAudioDuration,
    placedEnd: r3(start + finalAudioDuration),
    slotDur,
    overflowSec: tooLong ? overflowSec : 0,
    tooLong,
  };
}

module.exports = {
  AUTOFIT_MAX_SPEED,
  SLOT_FIT_TOLERANCE_SEC,
  computeSlotLockedFit,
  MAX_NATURAL_SPEED,
  SOFT_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  MIN_MICRO_SLOT_GAP_SEC,
  DEFAULT_MAX_LEFT_VOID_SHIFT_SEC,
  TARGETED_MAX_LEFT_VOID_SHIFT_SEC,
  MAX_RIGHT_ELASTIC_SLACK_SEC,
  r3,
  roundTo2Decimals,
  clampAudioFileSpeed,
  firstPositiveNumber,
  resolveEffectiveBreathingGap,
  computeStage1Speed,
  resolveRightElasticSlack,
  computeContextAwareFitWindow,
};
