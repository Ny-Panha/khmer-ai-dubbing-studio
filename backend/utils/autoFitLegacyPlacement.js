const r2 = (n) => parseFloat(Number(n || 0).toFixed(2));
const r3 = (n) => parseFloat(Number(n || 0).toFixed(3));

function tryShiftLeftIntoGap(cur, prev, next, remaining, { minGapSec, maxLeftShiftSec }) {
  if (cur.userShifted || remaining <= 0.005) return { remaining, shifted: false };
  const prevBoundary = prev ? prev.end + minGapSec : 0;
  const availLeft = Math.max(0, cur.start - prevBoundary);
  const alreadyShiftedLeft = Math.max(0, cur.slotStart - cur.start);
  const leftBudget = Math.max(0, maxLeftShiftSec - alreadyShiftedLeft);
  const shiftLeft = Math.min(remaining, availLeft, leftBudget);
  if (shiftLeft <= 0.005) return { remaining, shifted: false };

  cur.start = r3(cur.start - shiftLeft);
  cur.end = r3(cur.start + cur.dur);
  cur.moved = true;
  return { remaining: Math.max(0, cur.end - (next.start - minGapSec)), shifted: true };
}

function tryNudgeRightIntoGap(cur, next, nextNext, remaining, { minGapSec, maxRightShiftSec }) {
  if (next.userShifted || remaining <= 0.005) return { remaining, nudged: false };
  const nextRightBoundary = nextNext ? nextNext.start - minGapSec : Infinity;
  const availRight = Number.isFinite(nextRightBoundary)
    ? Math.max(0, nextRightBoundary - next.end)
    : maxRightShiftSec;
  const alreadyShiftedRight = Math.max(0, next.start - next.slotStart);
  const rightBudget = Math.max(0, maxRightShiftSec - alreadyShiftedRight);
  const shiftRight = Math.min(remaining, availRight, rightBudget);
  if (shiftRight <= 0.005) return { remaining, nudged: false };

  next.start = r3(next.start + shiftRight);
  next.end = r3(next.start + next.dur);
  next.moved = true;
  return { remaining: Math.max(0, cur.end - (next.start - minGapSec)), nudged: true };
}

function commitLegacyPlacedItems(out, spoken) {
  let realignedCount = 0;
  let remainingOverlapsCount = 0;
  for (let k = 0; k < spoken.length; k++) {
    const item = spoken[k];
    const prev = k > 0 ? spoken[k - 1] : null;
    const next = k + 1 < spoken.length ? spoken[k + 1] : null;
    const seg = out[item.origIdx];
    const finalStart = r2(Math.max(0, item.start));
    const finalEnd = r2(finalStart + item.dur);
    const overlapsPrev = Boolean(prev && finalStart < r2(prev.start + prev.dur) - 0.01);
    const overlapsNext = Boolean(next && finalEnd > r2(next.start) - 0.01);
    const overflowsLastSlot = Boolean(!next && finalEnd > r2(item.slotEnd) + 0.05);
    if (overlapsNext) remainingOverlapsCount++;

    const prevTrackRow = typeof seg.trackRow === "number" ? seg.trackRow : 0;
    const nextTrackRow = seg.userShifted ? prevTrackRow : (overlapsPrev ? Math.max(1, prevTrackRow) : 0);
    if (Math.abs(finalStart - item.origStart) > 0.009 || nextTrackRow !== prevTrackRow) realignedCount++;

    seg.audioStartSec = finalStart;
    seg.audioEndSec = finalEnd;
    seg.trackRow = nextTrackRow;
    seg.audioOverrun = Boolean(overlapsNext || overflowsLastSlot);
    if (!seg.audioOverrun) delete seg.overrunRatio;
  }
  return { realignedCount, remainingOverlapsCount };
}

function collectLegacySpokenItems(out, helpers) {
  const spoken = [];
  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    if (!helpers.isActiveSpokenSegment(seg)) continue;
    const slotStart = helpers.getSlotStart(seg, i);
    const slotEnd = helpers.getSlotEnd(seg, slotStart);
    const curStart = typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec)
      ? seg.audioStartSec
      : slotStart;
    const dur = helpers.getEffectiveAudioDuration(seg, Math.max(0.2, slotEnd - slotStart));
    spoken.push({
      origIdx: i,
      slotStart,
      slotEnd,
      origStart: curStart,
      start: curStart,
      dur,
      end: r3(curStart + dur),
      userShifted: Boolean(seg.userShifted),
      moved: false,
    });
  }
  spoken.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.origIdx - b.origIdx));
  return spoken;
}

function resolveLegacyNoOverlapPlacement(segments, helpers, opts = {}) {
  const { minGapSec = 0.05, maxLeftShiftSec = 0.85, maxRightShiftSec = 0.45 } = opts;
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      segments: [],
      realignedCount: 0,
      leftShiftedCount: 0,
      rightNudgedCount: 0,
      resolvedOverlapsCount: 0,
      remainingOverlapsCount: 0,
    };
  }

  const out = segments.map((s) => ({ ...s }));
  const spoken = collectLegacySpokenItems(out, helpers);

  let leftShiftedCount = 0;
  let rightNudgedCount = 0;
  let resolvedOverlapsCount = 0;
  for (let k = 0; k < spoken.length - 1; k++) {
    const cur = spoken[k];
    const next = spoken[k + 1];
    const initialOverlap = cur.end - (next.start - minGapSec);
    if (initialOverlap <= 0.005) continue;
    const leftRes = tryShiftLeftIntoGap(cur, k > 0 ? spoken[k - 1] : null, next, initialOverlap, { minGapSec, maxLeftShiftSec });
    if (leftRes.shifted) leftShiftedCount++;
    const rightRes = tryNudgeRightIntoGap(cur, next, k + 2 < spoken.length ? spoken[k + 2] : null, leftRes.remaining, { minGapSec, maxRightShiftSec });
    if (rightRes.nudged) rightNudgedCount++;
    if (rightRes.remaining <= 0.015) resolvedOverlapsCount++;
  }

  const { realignedCount, remainingOverlapsCount } = commitLegacyPlacedItems(out, spoken);
  return {
    segments: out,
    realignedCount,
    leftShiftedCount,
    rightNudgedCount,
    resolvedOverlapsCount,
    remainingOverlapsCount,
  };
}

module.exports = {
  resolveLegacyNoOverlapPlacement,
};
