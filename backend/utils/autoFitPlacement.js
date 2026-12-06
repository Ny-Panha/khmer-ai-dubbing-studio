const path = require("path");
const { parseTimeToSec } = require("../models/timestampUtils");
const { isSegmentMuted } = require("../models/segmentModel");
const { shouldSkipNonSpeechTts } = require("./translationQuality");

const r2 = (n) => parseFloat(Number(n || 0).toFixed(2));
const r3 = (n) => parseFloat(Number(n || 0).toFixed(3));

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
  return Boolean(seg.audioUrl || seg.audioPath || seg.audioFile || Number(seg.audioDurationSec || seg.audioDuration || 0) > 0);
}

/**
 * Compute per-segment non-overlap duration deadline (distance to next spoken clip minus minGapSec).
 * Returns a Map<origIdx, { clipStart, slotStart, slotEnd, slotDur, nextStart, nonOverlapMaxDur }>.
 */
function computeNextClipBudgets(segments = [], { minGapSec = 0.05 } = {}) {
  const map = new Map();
  if (!Array.isArray(segments) || segments.length === 0) return map;

  const spokenEntries = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const slotStart = getSlotStart(seg, i);
    const slotEnd = getSlotEnd(seg, slotStart);
    const slotDur = Math.max(0.2, slotEnd - slotStart);
    const clipStart = (seg.userShifted && typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec))
      ? seg.audioStartSec
      : ((typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec)) ? seg.audioStartSec : slotStart);

    const entry = { origIdx: i, seg, slotStart, slotEnd, slotDur, clipStart, nextStart: null, nonOverlapMaxDur: null };
    map.set(i, entry);
    if (isActiveSpokenSegment(seg)) {
      spokenEntries.push(entry);
    }
  }

  spokenEntries.sort((a, b) => (a.clipStart !== b.clipStart ? a.clipStart - b.clipStart : a.origIdx - b.origIdx));

  for (let k = 0; k < spokenEntries.length; k++) {
    const cur = spokenEntries[k];
    const next = k + 1 < spokenEntries.length ? spokenEntries[k + 1] : null;
    if (next && next.clipStart > cur.clipStart + 0.15) {
      cur.nextStart = next.clipStart;
      cur.nonOverlapMaxDur = r3(Math.max(0.25, next.clipStart - cur.clipStart - minGapSec));
    }
  }

  return map;
}

/**
 * Resolve zero-overlap single-track voice placement after Step 3 Auto-Fit stretching:
 * 1. If clip #N still slightly overflows into clip #(N+1), borrow empty gap BEFORE clip #N
 *    (shift clip #N earlier up to maxLeftShiftSec, bounded by prevEnd + minGapSec) so #N ends
 *    cleanly right before #(N+1) on VOICE 1 without cutting words or exceeding 2.00x.
 * 2. If left gap is full and a small overlap remains, gently nudge #(N+1) right up to
 *    maxRightShiftSec if #(N+1) has spare silence before #(N+2) and is not userShifted.
 * 3. Reset trackRow = 0 on every non-colliding clip so previously staggered clips snap back
 *    sequentially onto VOICE 1 (end-to-end, zero overlap).
 */
function resolveAutoFitNoOverlapPlacement(
  segments = [],
  {
    minGapSec = 0.05,
    maxLeftShiftSec = 0.85,
    maxRightShiftSec = 0.45,
  } = {}
) {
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
  const spoken = [];

  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    if (!isActiveSpokenSegment(seg)) continue;
    const slotStart = getSlotStart(seg, i);
    const slotEnd = getSlotEnd(seg, slotStart);
    const curStart = (typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec))
      ? seg.audioStartSec
      : slotStart;
    const dur = getEffectiveAudioDuration(seg, Math.max(0.2, slotEnd - slotStart));
    spoken.push({
      origIdx: i,
      seg,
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

  let leftShiftedCount = 0;
  let rightNudgedCount = 0;
  let resolvedOverlapsCount = 0;

  // Pass 1: Resolve collisions between adjacent spoken clips
  for (let k = 0; k < spoken.length - 1; k++) {
    const cur = spoken[k];
    const next = spoken[k + 1];
    const prev = k > 0 ? spoken[k - 1] : null;
    const nextNext = k + 2 < spoken.length ? spoken[k + 2] : null;

    const neededEnd = next.start - minGapSec;
    const initialOverlap = cur.end - neededEnd;
    if (initialOverlap <= 0.005) continue;

    let remaining = initialOverlap;

    // Step 1: Borrow empty gap BEFORE cur (move cur slightly earlier so it finishes cleanly before next)
    if (!cur.userShifted && remaining > 0.005) {
      const prevBoundary = prev ? (prev.end + minGapSec) : 0;
      const availLeft = Math.max(0, cur.start - prevBoundary);
      const alreadyShiftedLeft = Math.max(0, cur.slotStart - cur.start);
      const leftBudget = Math.max(0, maxLeftShiftSec - alreadyShiftedLeft);
      const shiftLeft = Math.min(remaining, availLeft, leftBudget);
      if (shiftLeft > 0.005) {
        cur.start = r3(cur.start - shiftLeft);
        cur.end = r3(cur.start + cur.dur);
        cur.moved = true;
        leftShiftedCount++;
        remaining = Math.max(0, cur.end - (next.start - minGapSec));
      }
    }

    // Step 2: Gentle right-nudge on next if left gap wasn't enough and next has free room after it
    if (!next.userShifted && remaining > 0.005) {
      const nextRightBoundary = nextNext ? (nextNext.start - minGapSec) : Infinity;
      const availRight = Number.isFinite(nextRightBoundary)
        ? Math.max(0, nextRightBoundary - next.end)
        : maxRightShiftSec;
      const alreadyShiftedRight = Math.max(0, next.start - next.slotStart);
      const rightBudget = Math.max(0, maxRightShiftSec - alreadyShiftedRight);
      const shiftRight = Math.min(remaining, availRight, rightBudget);
      if (shiftRight > 0.005) {
        next.start = r3(next.start + shiftRight);
        next.end = r3(next.start + next.dur);
        next.moved = true;
        rightNudgedCount++;
        remaining = Math.max(0, cur.end - (next.start - minGapSec));
      }
    }

    if (remaining <= 0.015) {
      resolvedOverlapsCount++;
    }
  }

  // Pass 2: Commit normalized audioStartSec / audioEndSec / trackRow / audioOverrun
  let realignedCount = 0;
  let remainingOverlapsCount = 0;

  for (let k = 0; k < spoken.length; k++) {
    const item = spoken[k];
    const prev = k > 0 ? spoken[k - 1] : null;
    const next = k + 1 < spoken.length ? spoken[k + 1] : null;
    const seg = out[item.origIdx];

    const finalStart = r2(Math.max(0, item.start));
    const finalEnd = r2(finalStart + item.dur);

    const overlapsPrev = Boolean(prev && finalStart < (r2(prev.start + prev.dur) - 0.01));
    const overlapsNext = Boolean(next && finalEnd > (r2(next.start) - 0.01));
    const overflowsLastSlot = Boolean(!next && finalEnd > (r2(item.slotEnd) + 0.05));

    if (overlapsNext) {
      remainingOverlapsCount++;
    }

    const prevTrackRow = typeof seg.trackRow === "number" ? seg.trackRow : 0;
    const nextTrackRow = seg.userShifted
      ? prevTrackRow
      : (overlapsPrev ? Math.max(1, prevTrackRow) : 0);

    const startChanged = Math.abs(finalStart - item.origStart) > 0.009;
    const rowChanged = nextTrackRow !== prevTrackRow;
    if (startChanged || rowChanged) {
      realignedCount++;
    }

    seg.audioStartSec = finalStart;
    seg.audioEndSec = finalEnd;
    seg.trackRow = nextTrackRow;
    seg.audioOverrun = Boolean(overlapsNext || overflowsLastSlot);
    if (!seg.audioOverrun) {
      delete seg.overrunRatio;
    }
  }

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
  stripUrlQuery,
  extractCleanAudioCandidate,
  appendCacheBustParam,
  computeNextClipBudgets,
  resolveAutoFitNoOverlapPlacement,
};
