/**
 * timelineOps.js — Pure Timeline Operations Module
 *
 * ALL timeline mutations live here as pure functions:
 *   (state, args) => { state, applied, reason? }
 *
 * Rules:
 *   - NO React, NO refs, NO API calls
 *   - Only imports from timestampUtils.js and khmerTextSplitter.js
 *   - Fully unit-testable
 *   - Components and hooks may ONLY change clips/segments by calling these ops
 */

import {
  parseTimeToSeconds,
  formatMinSec,
  getSegmentAudioDuration,
  getSegmentTimelineDuration,
} from './timestampUtils.js';

import {
  splitKhmerTextIntoHalves,
} from './khmerTextSplitter.js';
import { getSegmentRelativePlaybackRateForSegment } from './audioSyncUtils.js';
import { isSegmentSkipTts } from './canonicalSchemas.js';

// ─── Helpers ────────────────────────────────────────────────────────

/** Check if a clip is a full-screen Sponsor Video Ad */
export function isAdClip(clip) {
  if (!clip || typeof clip !== 'object') return false;
  return Boolean(clip.isAd || clip.clipType === 'sponsor_ad');
}

/** Check if a clip is a Gap */
export function isGapClip(clip) {
  if (!clip || isAdClip(clip)) return false;
  if (clip.isDialogue === false && (!clip.name || clip.name === 'Gap')) return true;
  return /^Gap(?: \(Part \d+\))?$/i.test(clip.name || '') || (clip.id && String(clip.id).startsWith('clip-gap'));
}

/**
 * Match a video clip to a dialogue segment using canonical segmentId first.
 * Only falls back to segmentIndex when segmentId is absent (legacy clips),
 * preventing drifted idx+1 segmentIndex values from cross-linking wrong clips
 * after +ឃ្លា insertions or segment deletions.
 */
export function doesClipMatchSegment(clip, segOrId, fallbackSegmentNumber = null) {
  if (!clip || typeof clip !== 'object') return false;
  const targetId = (segOrId && typeof segOrId === 'object')
    ? (segOrId.segmentId ?? segOrId.id ?? fallbackSegmentNumber)
    : segOrId;
  if (targetId === null || targetId === undefined) return false;

  const hasCanonicalSegId = clip.segmentId !== undefined && clip.segmentId !== null && clip.segmentId !== '';
  if (hasCanonicalSegId) {
    return String(clip.segmentId) === String(targetId);
  }
  const hasSegIdx = clip.segmentIndex !== undefined && clip.segmentIndex !== null && clip.segmentIndex !== '';
  if (hasSegIdx) {
    return String(clip.segmentIndex) === String(targetId);
  }
  return false;
}

/** Deterministic unique ID (timestamp + random suffix) */
function uid(prefix = 'clip') {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
}

/** Round to 3 decimal places */
function r3(n) {
  return parseFloat(Number(n).toFixed(3));
}

/** Round to 2 decimal places */
function r2(n) {
  return parseFloat(Number(n).toFixed(2));
}

/** Deep-clone a simple JSON-serializable value */
function deepClone(obj) {
  if (obj === null || obj === undefined) return obj;
  return JSON.parse(JSON.stringify(obj));
}

/**
 * Find segment index matching key (_uid, id, segmentId, or numeric index).
 * Replicates findSegmentIndex from timelineUtils (read-only helper).
 */
function findSegIdx(segments, key) {
  if (!Array.isArray(segments) || segments.length === 0 || key === null || key === undefined) return -1;
  const keyStr = String(key).trim();

  // 1. _uid, id, segmentId match
  let idx = segments.findIndex((s) => {
    if (s._uid && String(s._uid) === keyStr) return true;
    if (s.id !== undefined && s.id !== null && String(s.id) === keyStr) return true;
    if (s.segmentId !== undefined && s.segmentId !== null && String(s.segmentId) === keyStr) return true;
    return false;
  });

  // 2. Numeric index fallback
  if (idx === -1 && typeof key === 'number' && !isNaN(key) && key >= 0 && key < segments.length) {
    idx = key;
  }
  if (idx === -1 && /^\d+$/.test(keyStr)) {
    const num = parseInt(keyStr, 10);
    if (num >= 0 && num < segments.length) idx = num;
  }
  return idx;
}

/** Normalize a clip ensuring numeric start/end/sourceStart/sourceEnd */
function ensureClipNums(clip) {
  if (!clip) return clip;
  return {
    ...clip,
    start: typeof clip.start === 'number' ? clip.start : 0,
    end: typeof clip.end === 'number' ? clip.end : 0,
    sourceStart: typeof clip.sourceStart === 'number' ? clip.sourceStart : (typeof clip.start === 'number' ? clip.start : 0),
    sourceEnd: typeof clip.sourceEnd === 'number' ? clip.sourceEnd : (typeof clip.end === 'number' ? clip.end : 0),
  };
}

// ─── OpResult factory ───────────────────────────────────────────────

function ok(state) {
  if (state && Array.isArray(state.videoClips)) {
    state.videoClips.forEach((c) => {
      if (isGapClip(c)) {
        delete c.segmentId;
        delete c.segmentIndex;
      }
    });
  }
  return { state, applied: true };
}

function noop(state, reason) {
  return { state, applied: false, reason };
}

// ═══════════════════════════════════════════════════════════════════
//  R1 — deleteSegment
//  Remove only the targeted segment. videoClips deep-equal before/after.
//  Survivor ids and times preserved (no ripple, no renumber, no snap).
// ═══════════════════════════════════════════════════════════════════

export function deleteSegment(state, { segKey }) {
  const { videoClips, segments } = state;
  if (!Array.isArray(segments) || segments.length === 0) {
    return noop(state, 'No segments to delete');
  }

  const targetIndex = findSegIdx(segments, segKey);
  if (targetIndex === -1) {
    return noop(state, `Segment not found for key: ${segKey}`);
  }

  // R1: Filter out the target — do NOT renumber, do NOT ripple, do NOT touch times
  const nextSegments = segments.filter((_, idx) => idx !== targetIndex);

  return ok({
    videoClips: deepClone(videoClips), // deep-equal copy (unchanged)
    segments: nextSegments,
  });
}

// ═══════════════════════════════════════════════════════════════════
//  R2 — deleteVideoClip (dialogue clip → Gap merge)
//  Remove dialogue clip; replace its range with ONE Gap merged with
//  adjacent Gaps; segments deep-equal; [0, duration] continuous.
// ═══════════════════════════════════════════════════════════════════

export function deleteVideoClip(state, { clipId, totalDuration }) {
  const { videoClips, segments } = state;
  if (!Array.isArray(videoClips) || videoClips.length === 0) {
    return noop(state, 'No video clips');
  }

  const targetIdx = videoClips.findIndex((c) => c.id === clipId);
  if (targetIdx === -1) {
    return noop(state, `Video clip not found: ${clipId}`);
  }

  const target = videoClips[targetIdx];

  // Full-screen Sponsor Ad clips ripple-left on delete so story duration closes cleanly
  if (isAdClip(target)) {
    return deleteVideoAd(state, { clipId });
  }

  // Guard: this op is for dialogue clips only. Use deleteGap for Gaps.
  if (isGapClip(target)) {
    return noop(state, 'Use deleteGap for Gap clips');
  }

  const targetStart = r3(target.start ?? 0);
  const targetEnd = r3(target.end ?? targetStart);

  // 1. Remove the target and add a replacement Gap
  let remaining = videoClips.filter((c) => c.id !== clipId);

  const gap = {
    id: uid('clip-gap-delete'),
    trackRow: target.trackRow || 0,
    trackId: target.trackId || 'video-1',
    start: targetStart,
    end: targetEnd,
    sourceStart: targetStart,
    sourceEnd: targetEnd,
    name: 'Gap',
    isDialogue: false,
    isMuted: false,
  };
  delete gap.segmentId;
  delete gap.segmentIndex;

  remaining = [...remaining, gap].sort((a, b) => a.start - b.start);

  // 2. Ensure continuous coverage [0, coverageEnd]
  const coverageEnd = remaining.reduce(
    (end, clip) => Math.max(end, Number.isFinite(clip.end) ? clip.end : 0),
    Number.isFinite(totalDuration) ? totalDuration : 0
  );

  const covered = [];
  let cursor = 0;
  remaining.forEach((clip) => {
    if (clip.start > cursor + 0.000001) {
      covered.push({
        ...gap,
        id: uid('clip-gap-fill'),
        start: r3(cursor),
        end: r3(clip.start),
        sourceStart: r3(cursor),
        sourceEnd: r3(clip.start),
      });
    }
    covered.push(clip);
    cursor = Math.max(cursor, clip.end);
  });
  if (coverageEnd > cursor + 0.000001) {
    covered.push({
      ...gap,
      id: uid('clip-gap-end'),
      start: r3(cursor),
      end: r3(coverageEnd),
      sourceStart: r3(cursor),
      sourceEnd: r3(coverageEnd),
    });
  }

  // 3. Merge adjacent Gaps
  const merged = covered.reduce((acc, clip) => {
    const prev = acc[acc.length - 1];
    if (isGapClip(prev) && isGapClip(clip) && clip.start <= prev.end + 0.001) {
      acc[acc.length - 1] = {
        ...prev,
        end: Math.max(prev.end, clip.end),
        sourceStart: prev.start,
        sourceEnd: Math.max(prev.end, clip.end),
      };
      delete acc[acc.length - 1].segmentId;
      delete acc[acc.length - 1].segmentIndex;
    } else {
      acc.push(clip);
    }
    return acc;
  }, []);

  return ok({
    videoClips: merged,
    segments: deepClone(segments), // deep-equal (unchanged)
  });
}

// ═══════════════════════════════════════════════════════════════════
//  R3 — deleteGap (film ripple left)
//  Remove Gap; shift later VIDEO clips AND segments that start at or
//  after the Gap's end left by exact Gap duration (D).
//  Segments starting before the Gap's end are untouched (deep-equal).
//  Ids, source times (sourceStartSec/sourceEndSec), and each segment's
//  subtitle stay attached; only timeline times shift.
// ═══════════════════════════════════════════════════════════════════

export function deleteGap(state, { clipId }) {
  const { videoClips, segments } = state;
  if (!Array.isArray(videoClips) || videoClips.length === 0) {
    return noop(state, 'No video clips');
  }

  const targetIdx = videoClips.findIndex((c) => c.id === clipId);
  if (targetIdx === -1) {
    return noop(state, `Gap clip not found: ${clipId}`);
  }

  const target = videoClips[targetIdx];
  if (!isGapClip(target)) {
    return noop(state, 'Clip is not a Gap — use deleteVideoClip for dialogue clips');
  }

  const gapStart = r3(target.start ?? 0);
  const gapEnd = r3(target.end ?? gapStart);
  const dur = r3(Math.max(0, gapEnd - gapStart));

  // Remove the gap and shift later clips left
  let remaining = videoClips.filter((c) => c.id !== clipId);

  const shifted = remaining.map((clip) => {
    if (clip.start < gapEnd - 0.001) return { ...clip }; // before gap: untouched
    const newStart = Math.max(0, r3(clip.start - dur));
    const newEnd = r3(newStart + (clip.end - clip.start));
    return {
      ...clip,
      start: newStart,
      end: newEnd,
    };
  });

  // Sort and merge newly adjacent Gaps
  const sorted = shifted.sort((a, b) => a.start - b.start);
  const merged = sorted.reduce((acc, clip) => {
    const prev = acc[acc.length - 1];
    if (isGapClip(prev) && isGapClip(clip) && clip.start <= prev.end + 0.001) {
      acc[acc.length - 1] = {
        ...prev,
        end: Math.max(prev.end, clip.end),
        sourceStart: prev.start,
        sourceEnd: Math.max(prev.end, clip.end),
      };
      delete acc[acc.length - 1].segmentId;
      delete acc[acc.length - 1].segmentIndex;
    } else {
      acc.push(clip);
    }
    return acc;
  }, []);

  // Ripple segments starting at or after Gap end
  const segs = Array.isArray(segments) ? segments : [];
  const shiftedSegments = segs.map((seg) => {
    const segStart = typeof seg.startSec === 'number' && !isNaN(seg.startSec)
      ? seg.startSec
      : (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)
        ? seg.audioStartSec
        : (typeof seg.start === 'string' ? parseTimeToSeconds(seg.start, 0) : 0));

    // Segments starting before the Gap's end are untouched
    if (segStart < gapEnd - 0.001) {
      return deepClone(seg);
    }

    // Segments starting at or after the Gap's end shift left by dur
    const updated = { ...seg };
    if (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) {
      updated.startSec = Math.max(0, r3(seg.startSec - dur));
    }
    if (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) {
      updated.endSec = Math.max(0, r3(seg.endSec - dur));
    }
    if (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)) {
      updated.audioStartSec = Math.max(0, r3(seg.audioStartSec - dur));
    }
    if (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec)) {
      updated.audioEndSec = Math.max(0, r3(seg.audioEndSec - dur));
    }
    if (typeof seg.start === 'string' && typeof updated.startSec === 'number') {
      updated.start = formatMinSec(updated.startSec);
    }
    if (typeof seg.end === 'string' && typeof updated.endSec === 'number') {
      updated.end = formatMinSec(updated.endSec);
    }
    if (typeof seg.startTime === 'string' && typeof updated.startSec === 'number') {
      updated.startTime = formatMinSec(updated.startSec);
    }
    if (typeof seg.endTime === 'string' && typeof updated.endSec === 'number') {
      updated.endTime = formatMinSec(updated.endSec);
    }
    if (typeof seg.audioStart === 'string' && typeof updated.audioStartSec === 'number') {
      updated.audioStart = formatMinSec(updated.audioStartSec);
    }
    if (typeof seg.audioEnd === 'string' && typeof updated.audioEndSec === 'number') {
      updated.audioEnd = formatMinSec(updated.audioEndSec);
    }
    return updated;
  });

  return ok({
    videoClips: merged,
    segments: shiftedSegments,
  });
}

// ═══════════════════════════════════════════════════════════════════
//  R4 — splitClip (video clip at playhead)
//  Cuts the clip under the playhead — dialogue, Gap, or single full-
//  length clip of a fresh episode — whether or not anything is selected.
// ═══════════════════════════════════════════════════════════════════

export function splitClip(state, { splitTime, activeClipId, totalDuration, clipDefaults = {} }) {
  const { videoClips, segments } = state;
  let targetClips = Array.isArray(videoClips) && videoClips.length > 0
    ? [...videoClips]
    : [];

  const roundedSplit = r3(splitTime);

  // Materialize virtual/empty clips for a fresh episode
  const isVirtualOrEmpty = targetClips.length === 0 || (targetClips.length === 1 && (!targetClips[0].end || targetClips[0].end <= targetClips[0].start));

  if (isVirtualOrEmpty) {
    const clipDur = totalDuration > 0 ? totalDuration : Math.max(30, roundedSplit + 10);
    targetClips = [{
      id: uid('clip'),
      start: 0,
      end: clipDur,
      sourceStart: 0,
      sourceEnd: clipDur,
      duration: clipDur,
      name: clipDefaults.name || 'Video Clip',
      trackRow: 0,
      trackId: 'video-1',
      ...clipDefaults,
    }];
  } else if (targetClips.length === 1 && (targetClips[0].start || 0) === 0 && totalDuration > targetClips[0].end && roundedSplit > targetClips[0].end - 0.05) {
    targetClips = [{
      ...targetClips[0],
      end: totalDuration,
      sourceEnd: Math.max(Number(targetClips[0].sourceEnd) || 0, totalDuration),
      duration: totalDuration,
    }];
  }

  if (targetClips.length === 0) {
    return noop(state, 'No video clips to split');
  }

  // Find target clip: prefer activeClipId, then any clip containing splitTime
  let targetIndex = -1;
  if (activeClipId) {
    targetIndex = targetClips.findIndex(
      (c) => c.id === activeClipId && roundedSplit > c.start && roundedSplit < c.end
    );
  }
  if (targetIndex === -1) {
    targetIndex = targetClips.findIndex(
      (c) => roundedSplit > c.start && roundedSplit < c.end
    );
  }
  if (targetIndex === -1) {
    return noop(state, 'គ្មាន clip នៅត្រង់ playhead ទេ');
  }

  const target = targetClips[targetIndex];
  // Prevent accidental micro-clip creation (< 0.3s) on split
  const MIN_CLIP_SPLIT_SEC = 0.3;
  if ((roundedSplit - target.start) < MIN_CLIP_SPLIT_SEC || (target.end - roundedSplit) < MIN_CLIP_SPLIT_SEC) {
    return noop(state, 'មិនអាចកាត់ clip ឲ្យខ្លីជាង 0.3 វិនាទីបានទេ');
  }

  const isGap = isGapClip(target);
  const timelineOffset = roundedSplit - target.start;
  const newSourceSplit = r3(target.sourceStart + timelineOffset);
  const targetRow = typeof target.trackRow === 'number' ? target.trackRow : 0;
  const targetTrackId = target.trackId || `video-${targetRow + 1}`;

  const firstPart = {
    ...target,
    trackRow: targetRow,
    trackId: targetTrackId,
    end: roundedSplit,
    sourceEnd: newSourceSplit,
  };

  const newId = uid('clip');
  const baseName = (target.name || 'Clip').replace(/ \(Part \d+\)$/, '');
  const secondPart = {
    ...target,
    id: newId,
    trackRow: targetRow,
    trackId: targetTrackId,
    start: roundedSplit,
    end: target.end,
    sourceStart: newSourceSplit,
    sourceEnd: target.sourceEnd,
    name: isGap ? 'Gap' : `${baseName} (Part 2)`,
  };

  if (isGap) {
    delete firstPart.segmentId;
    delete firstPart.segmentIndex;
    delete secondPart.segmentId;
    delete secondPart.segmentIndex;
  }

  const updated = [...targetClips];
  updated.splice(targetIndex, 1, firstPart, secondPart);

  return {
    state: {
      videoClips: updated,
      segments: deepClone(segments), // R4: segments unchanged for video split
    },
    applied: true,
    activeClipId: firstPart.id,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  R4 (segment) — splitSegment
//  Only when a segment is explicitly selected and playhead is inside it.
//  Includes Khmer/Chinese/English text splitting logic.
// ═══════════════════════════════════════════════════════════════════

function resolveSourceAudioDurationSec(seg, fallbackTimelineDur = 0, relSpeed = 1) {
  if (!seg || typeof seg !== 'object') return null;
  const candidates = [
    seg.audioFileDurationSec,
    seg.originalAudioDuration,
    seg.rawAudioDur,
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  const safeRate = Number.isFinite(relSpeed) && relSpeed > 0 ? relSpeed : 1;
  const fallbackDur = Number.isFinite(fallbackTimelineDur) && fallbackTimelineDur > 0
    ? fallbackTimelineDur
    : getSegmentAudioDuration(seg, 0);
  if (Number.isFinite(fallbackDur) && fallbackDur > 0) {
    const origOffset = typeof seg.audioOffset === 'number' && Number.isFinite(seg.audioOffset) && seg.audioOffset > 0
      ? seg.audioOffset
      : 0;
    return r3(origOffset + (fallbackDur * safeRate));
  }
  return null;
}

export function splitSegment(state, { segKey, splitTime }) {
  const { videoClips, segments } = state;
  if (!Array.isArray(segments) || segments.length === 0) {
    return noop(state, 'No segments to split');
  }

  const targetIndex = findSegIdx(segments, segKey);
  if (targetIndex === -1) {
    return noop(state, `Segment not found for key: ${segKey}`);
  }

  const targetSeg = segments[targetIndex];
  const roundedSplit = r3(splitTime);

  // Determine effective start/end
  const effectiveStart = typeof targetSeg.audioStartSec === 'number' && !isNaN(targetSeg.audioStartSec)
    ? targetSeg.audioStartSec
    : (typeof targetSeg.startSec === 'number' && !isNaN(targetSeg.startSec)
      ? targetSeg.startSec
      : parseTimeToSeconds(targetSeg.start, 0));

  const effectiveEnd = (() => {
    const isTrimmed = Boolean(targetSeg.audioTrimmed || targetSeg.userTrimmed);
    if (isTrimmed && typeof targetSeg.audioEndSec === 'number' && !isNaN(targetSeg.audioEndSec)) {
      return targetSeg.audioEndSec;
    }
    const audioDur = getSegmentAudioDuration(targetSeg, 0);
    const candidates = [effectiveStart + audioDur];
    if (typeof targetSeg.audioEndSec === 'number' && !isNaN(targetSeg.audioEndSec)) {
      candidates.push(targetSeg.audioEndSec);
    }
    return Math.max(...candidates);
  })();

  // Guard 1: playhead must be inside the segment
  if (roundedSplit <= effectiveStart || roundedSplit >= effectiveEnd) {
    return noop(state, 'Playhead is not inside the selected segment');
  }
  // Guard 2: prevent accidental micro-segments (< 0.3s) on split
  const MIN_SEG_SPLIT_SEC = 0.3;
  if ((roundedSplit - effectiveStart) < MIN_SEG_SPLIT_SEC || (effectiveEnd - roundedSplit) < MIN_SEG_SPLIT_SEC) {
    return noop(state, 'មិនអាចកាត់ segment ឲ្យខ្លីជាង 0.3 វិនាទីបានទេ');
  }

  const dur = Math.max(0.2, effectiveEnd - effectiveStart);

  // ── Text splitting ──
  const fullKhmer = (targetSeg.khmerTranslatedText || targetSeg.khmerText || targetSeg.khmer || '').trim();
  let [part1, part2] = splitKhmerTextIntoHalves(fullKhmer);
  if (!part2) {
    const words = fullKhmer.split(/\s+/).filter(Boolean);
    if (words.length >= 2) {
      const ratio = (roundedSplit - effectiveStart) / Math.max(0.1, dur);
      const midWord = Math.max(1, Math.min(words.length - 1, Math.round(words.length * ratio)));
      part1 = words.slice(0, midWord).join(' ');
      part2 = words.slice(midWord).join(' ');
    } else {
      part1 = fullKhmer;
      part2 = fullKhmer;
    }
  }

  // Chinese text
  const fullChinese = (targetSeg.chineseText || targetSeg.originalChineseText || targetSeg.originalText || targetSeg.original || targetSeg.chinese || '').trim();
  let cnPart1 = fullChinese;
  let cnPart2 = '';
  if (fullChinese.length > 4) {
    const ratio = (roundedSplit - effectiveStart) / Math.max(0.1, dur);
    const splitIdx = Math.max(1, Math.min(fullChinese.length - 1, Math.round(fullChinese.length * ratio)));
    const puncts = ['。', '？', '！', '…', '，', '；', '\n'];
    let bestPunctIdx = -1;
    let minPunctDiff = Infinity;
    for (const p of puncts) {
      let pIdx = fullChinese.indexOf(p);
      while (pIdx !== -1) {
        const diff = Math.abs(pIdx + 1 - splitIdx);
        if (diff < minPunctDiff && diff < fullChinese.length * 0.35) {
          minPunctDiff = diff;
          bestPunctIdx = pIdx + 1;
        }
        pIdx = fullChinese.indexOf(p, pIdx + 1);
      }
    }
    const finalCnSplit = bestPunctIdx !== -1 ? bestPunctIdx : splitIdx;
    cnPart1 = fullChinese.slice(0, finalCnSplit).trim();
    cnPart2 = fullChinese.slice(finalCnSplit).trim();
  }

  // English text
  let engPart1 = targetSeg.english || '';
  let engPart2 = targetSeg.english || '';
  if (targetSeg.english) {
    const engWords = targetSeg.english.trim().split(/\s+/).filter(Boolean);
    if (engWords.length >= 2) {
      const ratio = (roundedSplit - effectiveStart) / Math.max(0.1, dur);
      const mid = Math.max(1, Math.min(engWords.length - 1, Math.round(engWords.length * ratio)));
      engPart1 = engWords.slice(0, mid).join(' ');
      engPart2 = engWords.slice(mid).join(' ');
    }
  }

  const dur1 = r2(roundedSplit - effectiveStart);
  const dur2 = r2(effectiveEnd - roundedSplit);
  const hasAudio = Boolean(targetSeg.audioGenerated || targetSeg.audioFile || targetSeg.audioUrl);
  const origOffset = typeof targetSeg.audioOffset === 'number' && !isNaN(targetSeg.audioOffset) ? Math.max(0, targetSeg.audioOffset) : 0;
  const sourceOffsetRate = Math.min(4, Math.max(
    0.5,
    getSegmentRelativePlaybackRateForSegment(targetSeg)
  ));
  const sourceAudioDur = resolveSourceAudioDurationSec(targetSeg, dur, sourceOffsetRate);
  const preservedFileDur = (typeof targetSeg.audioFileDurationSec === 'number' && Number.isFinite(targetSeg.audioFileDurationSec) && targetSeg.audioFileDurationSec > 0)
    ? targetSeg.audioFileDurationSec
    : sourceAudioDur;
  const preservedOrigDur = (typeof targetSeg.originalAudioDuration === 'number' && Number.isFinite(targetSeg.originalAudioDuration) && targetSeg.originalAudioDuration > 0)
    ? targetSeg.originalAudioDuration
    : sourceAudioDur;
  const preservedRawDur = (typeof targetSeg.rawAudioDur === 'number' && Number.isFinite(targetSeg.rawAudioDur) && targetSeg.rawAudioDur > 0)
    ? targetSeg.rawAudioDur
    : sourceAudioDur;
  const rawSeg2Offset = r3(origOffset + (dur1 * sourceOffsetRate));
  const seg2AudioOffset = (Number.isFinite(sourceAudioDur) && sourceAudioDur > 0)
    ? r3(Math.max(0, Math.min(rawSeg2Offset, Math.max(0, sourceAudioDur - 0.05))))
    : Math.max(0, rawSeg2Offset);

  const uid1 = targetSeg._uid ? `${targetSeg._uid}_a` : `seg_${Date.now()}_a_${Math.random().toString(36).substr(2, 4)}`;
  const uid2 = `seg_${Date.now()}_b_${Math.random().toString(36).substr(2, 4)}`;

  const seg1 = {
    ...targetSeg,
    _uid: uid1,
    start: formatMinSec(effectiveStart),
    end: formatMinSec(roundedSplit),
    startSec: effectiveStart,
    endSec: roundedSplit,
    audioStart: formatMinSec(effectiveStart),
    audioEnd: formatMinSec(roundedSplit),
    audioStartSec: effectiveStart,
    audioEndSec: roundedSplit,
    audioOffset: origOffset,
    audioDurationSec: dur1,
    finalAudioDuration: dur1,
    audioDuration: dur1,
    ...(Number.isFinite(preservedFileDur) && preservedFileDur > 0 ? { audioFileDurationSec: preservedFileDur } : {}),
    ...(Number.isFinite(preservedOrigDur) && preservedOrigDur > 0 ? { originalAudioDuration: preservedOrigDur } : {}),
    ...(Number.isFinite(preservedRawDur) && preservedRawDur > 0 ? { rawAudioDur: preservedRawDur } : {}),
    audioTrimmed: true,
    userTrimmed: true,
    khmer: part1,
    khmerText: part1,
    khmerTranslatedText: part1,
    textKh: part1,
    chineseText: cnPart1,
    original: cnPart1,
    originalText: cnPart1,
    originalChineseText: cnPart1,
    textZh: cnPart1,
    english: engPart1,
    audioGenerated: hasAudio,
    audioFile: targetSeg.audioFile || null,
    audioPath: targetSeg.audioPath || null,
    audioUrl: targetSeg.audioUrl || null,
    audioFileName: targetSeg.audioFileName || null,
    rawAudioPath: targetSeg.rawAudioPath || null,
    rawAudioFile: targetSeg.rawAudioFile || null,
    audioOutdated: false,
    ttsStatus: targetSeg.ttsStatus || (hasAudio ? 'ready' : 'pending'),
    userShifted: true,
  };
  delete seg1.renderedEnd;
  delete seg1.renderedDuration;

  const seg2 = {
    ...targetSeg,
    _uid: uid2,
    id: uid('seg'),
    start: formatMinSec(roundedSplit),
    end: formatMinSec(effectiveEnd),
    startSec: roundedSplit,
    endSec: effectiveEnd,
    audioStart: formatMinSec(roundedSplit),
    audioEnd: formatMinSec(effectiveEnd),
    audioStartSec: roundedSplit,
    audioEndSec: effectiveEnd,
    audioOffset: seg2AudioOffset,
    audioDurationSec: dur2,
    finalAudioDuration: dur2,
    audioDuration: dur2,
    ...(Number.isFinite(preservedFileDur) && preservedFileDur > 0 ? { audioFileDurationSec: preservedFileDur } : {}),
    ...(Number.isFinite(preservedOrigDur) && preservedOrigDur > 0 ? { originalAudioDuration: preservedOrigDur } : {}),
    ...(Number.isFinite(preservedRawDur) && preservedRawDur > 0 ? { rawAudioDur: preservedRawDur } : {}),
    audioTrimmed: true,
    userTrimmed: true,
    khmer: part2,
    khmerText: part2,
    khmerTranslatedText: part2,
    textKh: part2,
    chineseText: cnPart2 || cnPart1,
    original: cnPart2 || cnPart1,
    originalText: cnPart2 || cnPart1,
    originalChineseText: cnPart2 || cnPart1,
    textZh: cnPart2 || cnPart1,
    english: engPart2,
    audioGenerated: hasAudio,
    audioFile: targetSeg.audioFile || null,
    audioPath: targetSeg.audioPath || null,
    audioUrl: targetSeg.audioUrl || null,
    audioFileName: targetSeg.audioFileName || null,
    rawAudioPath: targetSeg.rawAudioPath || null,
    rawAudioFile: targetSeg.rawAudioFile || null,
    audioOutdated: false,
    ttsStatus: targetSeg.ttsStatus || (hasAudio ? 'ready' : 'pending'),
    userShifted: true,
  };
  delete seg2.renderedEnd;
  delete seg2.renderedDuration;

  const nextSegments = [...segments];
  nextSegments.splice(targetIndex, 1, seg1, seg2);

  // Re-index id/segmentId
  const reindexed = nextSegments.map((item, idx) => ({
    ...item,
    id: idx + 1,
    segmentId: idx + 1,
  }));

  return {
    state: {
      videoClips: deepClone(videoClips), // segments-only split: videoClips unchanged
      segments: reindexed,
    },
    applied: true,
    newSegmentId: uid2,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  trimClip — Trim a video clip or segment start or end
// ═══════════════════════════════════════════════════════════════════

export function trimClip(state, { clipId, edge, newTime, maxSourceDuration = Infinity }) {
  const { videoClips, segments } = state;
  if (clipId === null || clipId === undefined || clipId === '') {
    return noop(state, 'Missing clipId');
  }

  const isStart = edge === 'start' || edge === 'left' || edge === 'trim-left';
  const MIN_CLIP_DURATION = 0.2;

  // 1. Check videoClips
  const videoIndex = Array.isArray(videoClips) ? videoClips.findIndex((c) => c.id === clipId) : -1;
  if (videoIndex !== -1) {
    const clip = ensureClipNums(videoClips[videoIndex]);
    const effectiveMaxSource = isAdClip(clip)
      ? Math.min(maxSourceDuration, Number(clip.duration) > 0 ? Number(clip.duration) : Infinity)
      : maxSourceDuration;
    const targetRow = typeof clip.trackRow === 'number' ? clip.trackRow : 0;

    if (isStart) {
      const delta = newTime - clip.start;
      const proposedStart = Math.max(0, newTime);
      const proposedSourceStart = clip.sourceStart + delta;

      if (proposedStart > clip.end - MIN_CLIP_DURATION) return noop(state, 'Trim would make clip too short');
      if (proposedSourceStart < 0) return noop(state, 'Source start would be negative');
      if (proposedSourceStart > clip.sourceEnd - MIN_CLIP_DURATION) return noop(state, 'Source range too narrow');

      // Check overlap with prior clips on same track
      for (let i = 0; i < videoClips.length; i++) {
        if (i === videoIndex) continue;
        const other = ensureClipNums(videoClips[i]);
        const otherRow = typeof other.trackRow === 'number' ? other.trackRow : 0;
        if (otherRow === targetRow && other.end <= clip.start + 0.001) {
          if (proposedStart < other.end - 0.001) {
            return noop(state, `Trim would overlap with clip "${other.name || other.id}"`);
          }
        }
      }

      const nextClips = [...videoClips];
      nextClips[videoIndex] = {
        ...clip,
        start: r3(proposedStart),
        sourceStart: r3(proposedSourceStart),
      };
      return ok({ videoClips: nextClips, segments: deepClone(segments) });
    } else {
      const delta = newTime - clip.end;
      const proposedEnd = Math.max(clip.start + MIN_CLIP_DURATION, newTime);
      const proposedSourceEnd = clip.sourceEnd + delta;

      if (proposedEnd < clip.start + MIN_CLIP_DURATION) return noop(state, 'Trim would make clip too short');
      if (isFinite(effectiveMaxSource) && proposedSourceEnd > effectiveMaxSource + 0.05) return noop(state, 'Exceeds source duration');
      if (proposedSourceEnd < clip.sourceStart + MIN_CLIP_DURATION) return noop(state, 'Source range too narrow');

      // Check overlap with next clips on same track
      for (let i = 0; i < videoClips.length; i++) {
        if (i === videoIndex) continue;
        const other = ensureClipNums(videoClips[i]);
        const otherRow = typeof other.trackRow === 'number' ? other.trackRow : 0;
        if (otherRow === targetRow && other.start >= clip.end - 0.001) {
          if (proposedEnd > other.start + 0.001) {
            return noop(state, `Trim would overlap with clip "${other.name || other.id}"`);
          }
        }
      }

      const nextClips = [...videoClips];
      nextClips[videoIndex] = {
        ...clip,
        end: r3(proposedEnd),
        sourceEnd: r3(proposedSourceEnd),
      };
      return ok({ videoClips: nextClips, segments: deepClone(segments) });
    }
  }

  // 2. Check segments
  const segIndex = findSegIdx(segments, clipId);

  if (segIndex !== -1) {
    const seg = segments[segIndex];
    if (isStart) {
      const currentStart = typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)
        ? seg.audioStartSec
        : (typeof seg.startSec === 'number' && !isNaN(seg.startSec)
          ? seg.startSec
          : parseTimeToSeconds(seg.audioStart ?? seg.start, 0));
      const proposedStart = Math.max(0, r2(newTime));
      const currentEnd = typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec)
        ? seg.audioEndSec
        : (typeof seg.endSec === 'number' ? seg.endSec : proposedStart + 0.5);
      if (proposedStart > currentEnd - MIN_CLIP_DURATION) {
        return noop(state, 'Trim would make segment too short');
      }

      const relSpeed = Math.min(4, Math.max(0.5, getSegmentRelativePlaybackRateForSegment(seg)));
      const origOffset = typeof seg.audioOffset === 'number' && Number.isFinite(seg.audioOffset) ? Math.max(0, seg.audioOffset) : 0;
      const currentDur = Math.max(0, currentEnd - currentStart);
      const sourceAudioDur = resolveSourceAudioDurationSec(seg, currentDur, relSpeed);
      const deltaSec = proposedStart - currentStart;
      let nextAudioOffset = Math.max(0, r3(origOffset + (deltaSec * relSpeed)));
      if (Number.isFinite(sourceAudioDur) && sourceAudioDur > 0) {
        nextAudioOffset = Math.min(nextAudioOffset, Math.max(0, r3(sourceAudioDur - 0.05)));
      }

      const nextSegments = [...segments];
      const newDur = r2(currentEnd - proposedStart);
      const updatedSeg = {
        ...seg,
        startSec: proposedStart,
        audioStartSec: proposedStart,
        audioOffset: nextAudioOffset,
        duration: newDur,
        audioDurationSec: newDur,
        finalAudioDuration: newDur,
        ...(Number.isFinite(sourceAudioDur) && sourceAudioDur > 0 ? {
          audioFileDurationSec: (typeof seg.audioFileDurationSec === 'number' && seg.audioFileDurationSec > 0) ? seg.audioFileDurationSec : sourceAudioDur,
          originalAudioDuration: (typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0) ? seg.originalAudioDuration : sourceAudioDur,
          rawAudioDur: (typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0) ? seg.rawAudioDur : sourceAudioDur,
        } : {}),
        start: formatMinSec(proposedStart),
        startTime: formatMinSec(proposedStart),
        audioStart: formatMinSec(proposedStart),
        audioTrimmed: true,
        userTrimmed: true,
      };
      delete updatedSeg.renderedEnd;
      delete updatedSeg.renderedDuration;
      nextSegments[segIndex] = updatedSeg;
      const promoted = promoteNonCollidingVoiceClips(nextSegments);
      return ok({ videoClips: deepClone(videoClips), segments: promoted.segments });
    } else {
      const currentStart = typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)
        ? seg.audioStartSec
        : (typeof seg.startSec === 'number' ? seg.startSec : 0);
      const proposedEnd = r2(newTime);
      if (proposedEnd < currentStart + MIN_CLIP_DURATION) {
        return noop(state, 'Trim would make segment too short');
      }

      const nextSegments = [...segments];
      const newDur = r2(proposedEnd - currentStart);
      const updatedSeg = {
        ...seg,
        endSec: proposedEnd,
        audioEndSec: proposedEnd,
        duration: newDur,
        audioDurationSec: newDur,
        finalAudioDuration: newDur,
        end: formatMinSec(proposedEnd),
        endTime: formatMinSec(proposedEnd),
        audioEnd: formatMinSec(proposedEnd),
        audioTrimmed: true,
        userTrimmed: true,
      };
      delete updatedSeg.renderedEnd;
      delete updatedSeg.renderedDuration;
      nextSegments[segIndex] = updatedSeg;
      const promoted = promoteNonCollidingVoiceClips(nextSegments);
      return ok({ videoClips: deepClone(videoClips), segments: promoted.segments });
    }
  }

  return noop(state, `Clip or segment not found: ${clipId}`);
}

// ═══════════════════════════════════════════════════════════════════
//  moveClip — Move a video clip or segment along the timeline
// ═══════════════════════════════════════════════════════════════════

function isVoiceCollisionSegmentForMove(seg, hasAnyAudioRef = false) {
  if (!seg || typeof seg !== 'object') return false;
  if (
    seg.skipTts ||
    seg.subtitleOnly ||
    seg.isSilentScene ||
    seg.muted ||
    seg.isMuted ||
    seg.hidden ||
    seg.audioFileMissing ||
    seg.hasAudio === false ||
    seg.ttsStatus === 'empty_text'
  ) {
    return false;
  }
  const hasExplicitAudioField = Boolean('audioUrl' in seg || 'audioPath' in seg || 'audioFile' in seg);
  const hasAudioRef = Boolean(
    (typeof seg.audioUrl === 'string' && seg.audioUrl.trim()) ||
    (typeof seg.audioPath === 'string' && seg.audioPath.trim()) ||
    (typeof seg.audioFile === 'string' && seg.audioFile.trim())
  );
  if (hasAnyAudioRef || hasExplicitAudioField) return hasAudioRef;
  return true;
}

const VOICE_MOVE_OVERLAP_EPS = 0.002;
const VOICE_MOVE_AUTO_CLAMP_TOLERANCE = 0.025;

function findNearestNonOverlappingVoiceStart(ranges, proposedStart, clipDur) {
  const safeProposed = Math.max(0, Number.isFinite(proposedStart) ? proposedStart : 0);
  if (!Array.isArray(ranges) || ranges.length === 0) return r3(safeProposed);
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);

  const fittingGaps = [];
  let cursor = 0;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i];
    if (r.start > cursor) {
      if ((r.start - cursor) >= clipDur - VOICE_MOVE_OVERLAP_EPS) {
        fittingGaps.push({ start: cursor, end: r.start });
      }
    }
    if (r.end > cursor) cursor = r.end;
  }
  fittingGaps.push({ start: cursor, end: Infinity });

  let bestStart = r3(Math.max(cursor, safeProposed));
  let bestDist = Math.abs(bestStart - safeProposed);
  for (let i = 0; i < fittingGaps.length; i++) {
    const gap = fittingGaps[i];
    const maxGapStart = gap.end === Infinity ? Infinity : Math.max(gap.start, gap.end - clipDur);
    const candStart = r3(Math.max(gap.start, Math.min(safeProposed, maxGapStart)));
    const dist = Math.abs(candStart - safeProposed);
    if (dist < bestDist - VOICE_MOVE_OVERLAP_EPS || (Math.abs(dist - bestDist) <= VOICE_MOVE_OVERLAP_EPS && candStart > bestStart)) {
      bestDist = dist;
      bestStart = candStart;
    }
  }
  return Math.max(0, bestStart);
}

export function moveClip(state, { clipId, newStart, trackRow, subTrackRow, segmentRows = null, clampOnOverlap = false }) {
  const { videoClips, segments } = state;
  if (clipId === null || clipId === undefined || clipId === '') {
    return noop(state, 'Missing clipId');
  }

  // 1. Check if clipId is in videoClips
  const videoIndex = Array.isArray(videoClips) ? videoClips.findIndex((c) => c.id === clipId) : -1;
  if (videoIndex !== -1) {
    const clip = ensureClipNums(videoClips[videoIndex]);
    const duration = clip.end - clip.start;
    const safeStart = Math.max(0, r3(newStart));
    const safeEnd = r3(safeStart + duration);
    const targetRow = typeof trackRow === 'number' ? Math.max(0, trackRow) : (clip.trackRow || 0);

    // Invariant: a move may not create overlapping clips on the video track (op returns applied:false with reason instead of overlapping)
    for (let i = 0; i < videoClips.length; i++) {
      if (i === videoIndex) continue;
      const other = ensureClipNums(videoClips[i]);
      const otherRow = typeof other.trackRow === 'number' ? other.trackRow : 0;
      if (otherRow === targetRow) {
        if (Math.max(safeStart, other.start) < Math.min(safeEnd, other.end) - 0.001) {
          return noop(state, `Move would overlap with video clip "${other.name || other.id}" at [${other.start}s, ${other.end}s]`);
        }
      }
    }

    const nextClips = [...videoClips];
    nextClips[videoIndex] = {
      ...clip,
      start: safeStart,
      end: safeEnd,
      ...(typeof trackRow === 'number' ? { trackRow: targetRow, trackId: `video-${targetRow + 1}` } : {}),
      // sourceStart and sourceEnd remain unchanged during move
    };

    return ok({
      videoClips: nextClips,
      segments: deepClone(segments),
    });
  }

  // 2. Check if clipId is in segments
  const segIndex = findSegIdx(segments, clipId);

  if (segIndex !== -1) {
    const seg = segments[segIndex];
    const origStart = (typeof seg.sourceStartSec === 'number' && !isNaN(seg.sourceStartSec) && seg.sourceStartSec >= 0)
      ? seg.sourceStartSec
      : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec) && seg.startSec >= 0)
        ? seg.startSec
        : parseTimeToSeconds(seg.start ?? seg.startTime, 0));
    const origEnd = (typeof seg.sourceEndSec === 'number' && !isNaN(seg.sourceEndSec) && seg.sourceEndSec > origStart)
      ? seg.sourceEndSec
      : ((typeof seg.endSec === 'number' && !isNaN(seg.endSec) && seg.endSec > origStart)
        ? seg.endSec
        : r2(origStart + Math.max(0.3, getSegmentAudioDuration(seg, 2.2))));
    const curBounds = resolveVoiceSegmentBounds(seg, segIndex);
    const dur = r3(Math.max(0.1, curBounds.end - curBounds.start));
    let safeStart = Math.max(0, r3(newStart));
    let safeEnd = r3(safeStart + dur);
    const curRow = (Array.isArray(segmentRows) && typeof segmentRows[segIndex] === 'number')
      ? Math.max(0, segmentRows[segIndex])
      : (typeof seg.trackRow === 'number' ? Math.max(0, seg.trackRow) : 0);
    const targetRow = typeof trackRow === 'number' ? Math.max(0, trackRow) : curRow;

    // Invariant: moving a rendered voice segment must not drop it overlapping another rendered
    // voice segment on the target voice lane (mirrors videoClips no-overlap guard).
    const isSubtitleOnlyDrag = typeof subTrackRow === 'number';
    const hasAnyAudioRef = segments.some((s) => Boolean(
      s && (
        (typeof s.audioUrl === 'string' && s.audioUrl.trim()) ||
        (typeof s.audioPath === 'string' && s.audioPath.trim()) ||
        (typeof s.audioFile === 'string' && s.audioFile.trim())
      )
    ));
    if (!isSubtitleOnlyDrag && isVoiceCollisionSegmentForMove(seg, hasAnyAudioRef)) {
      const targetLaneRanges = [];
      let maxBlockingOverlap = 0;
      let blockingClip = null;
      let blockingBounds = null;
      for (let i = 0; i < segments.length; i++) {
        if (i === segIndex) continue;
        const other = segments[i];
        if (!isVoiceCollisionSegmentForMove(other, hasAnyAudioRef)) continue;
        const otherRow = (Array.isArray(segmentRows) && typeof segmentRows[i] === 'number')
          ? Math.max(0, segmentRows[i])
          : (typeof other.trackRow === 'number' ? Math.max(0, other.trackRow) : 0);
        if (otherRow !== targetRow) continue;
        const otherBounds = resolveVoiceSegmentBounds(other, i);
        targetLaneRanges.push(otherBounds);
        const newOverlap = Math.min(safeEnd, otherBounds.end) - Math.max(safeStart, otherBounds.start);
        if (newOverlap > VOICE_MOVE_OVERLAP_EPS) {
          let isBlocking = targetRow !== curRow;
          if (!isBlocking) {
            const prevOverlap = Math.min(curBounds.end, otherBounds.end) - Math.max(curBounds.start, otherBounds.start);
            if (prevOverlap <= VOICE_MOVE_OVERLAP_EPS || newOverlap >= prevOverlap - VOICE_MOVE_OVERLAP_EPS) {
              isBlocking = true;
            }
          }
          if (isBlocking && newOverlap > maxBlockingOverlap) {
            maxBlockingOverlap = newOverlap;
            blockingClip = { other, index: i };
            blockingBounds = otherBounds;
          }
        }
      }

      if (blockingClip) {
        if (clampOnOverlap || maxBlockingOverlap <= VOICE_MOVE_AUTO_CLAMP_TOLERANCE) {
          safeStart = findNearestNonOverlappingVoiceStart(targetLaneRanges, safeStart, dur);
          safeEnd = r3(safeStart + dur);
        } else {
          return noop(
            state,
            `Move would overlap with voice clip #${blockingClip.other.id ?? (blockingClip.index + 1)} at [${blockingBounds.start}s, ${blockingBounds.end}s] on voice-${targetRow + 1}`
          );
        }
      }
    }

    const nextSegments = [...segments];
    const movedSeg = {
      ...seg,
      sourceStartSec: r2(origStart),
      sourceEndSec: r2(origEnd),
      startSec: safeStart,
      endSec: safeEnd,
      duration: dur,
      audioStartSec: safeStart,
      audioEndSec: safeEnd,
      audioDurationSec: dur,
      audioDuration: dur,
      ...(typeof seg.finalAudioDuration === 'number' || seg.audioUrl || seg.audioPath || seg.audioFile
        ? { finalAudioDuration: dur }
        : {}),
      start: formatMinSec(safeStart),
      end: formatMinSec(safeEnd),
      startTime: formatMinSec(safeStart),
      endTime: formatMinSec(safeEnd),
      audioStart: formatMinSec(safeStart),
      audioEnd: formatMinSec(safeEnd),
      userShifted: true,
      trackRow: targetRow,
      trackId: `voice-${targetRow + 1}`,
      ...(typeof subTrackRow === 'number' ? { subTrackRow: Math.max(0, subTrackRow), userSubShifted: true } : {}),
      // Subtitle belongs to segment and follows the move
    };
    delete movedSeg.renderedEnd;
    delete movedSeg.renderedDuration;
    nextSegments[segIndex] = movedSeg;

    const promoted = promoteNonCollidingVoiceClips(nextSegments);
    return ok({
      videoClips: deepClone(videoClips),
      segments: promoted.segments,
    });
  }

  return noop(state, `Clip or segment not found: ${clipId}`);
}

/** Resolve a segment's display clip number (e.g. 4 for #4) */
function resolveSegClipNumber(seg, fallbackIdx) {
  if (typeof seg?.id === 'number' && Number.isFinite(seg.id)) return seg.id;
  if (typeof seg?.segmentId === 'number' && Number.isFinite(seg.segmentId)) return seg.segmentId;
  if (typeof seg?.id === 'string' && /^\d+$/.test(seg.id.trim())) return parseInt(seg.id.trim(), 10);
  return fallbackIdx + 1;
}

/**
 * Resolve a segment's full untrimmed playable duration at its current speed.
 * Preserves speed-adjusted duration (baseAudioDurationSec / speed) and restores
 * full duration if a clip was previously trimmed so Auto-Align NEVER cuts audio.
 */
function resolveAutoAlignPlayableDuration(seg, fallbackSpan) {
  const { fileSpeed, effectiveSpeed } = parseEffectiveSpeedNumber(seg);

  // 1. Prefer canonical unscaled 1.0x base duration divided by current speed
  const baseDurCandidates = [seg?.baseAudioDurationSec, seg?.rawAudioDurationSec, seg?.naturalAudioDuration];
  for (const cand of baseDurCandidates) {
    const num = Number(cand);
    if (Number.isFinite(num) && num > 0) {
      return r2(Math.max(0.35, num / effectiveSpeed));
    }
  }

  // 2. Fall back to full audio file duration scaled by fileSpeed / effectiveSpeed
  const fileDur = Number(seg?.audioFileDurationSec);
  if (Number.isFinite(fileDur) && fileDur > 0) {
    return r2(Math.max(0.35, (fileDur * fileSpeed) / effectiveSpeed));
  }

  // 3. If clip was previously trimmed, recover untrimmed full speech duration
  if (seg?.audioTrimmed || seg?.userTrimmed) {
    const untrimmedCandidates = [seg?.rawAudioDur, seg?.originalAudioDuration];
    for (const cand of untrimmedCandidates) {
      const num = Number(cand);
      if (Number.isFinite(num) && num > 0) {
        const adjusted = Math.abs(effectiveSpeed - fileSpeed) > 0.005
          ? (num * fileSpeed) / effectiveSpeed
          : num;
        return r2(Math.max(0.35, adjusted));
      }
    }
  }

  const stdDur = getSegmentTimelineDuration({ ...seg, audioTrimmed: false, userTrimmed: false }, fallbackSpan);
  return r2(Math.max(0.35, stdDur));
}

function resolveAutoAlignAnchorStart(seg, idx) {
  if (typeof seg?.startSec === 'number' && Number.isFinite(seg.startSec) && seg.startSec >= 0) {
    return seg.startSec;
  }
  if (typeof seg?.sourceStartSec === 'number' && Number.isFinite(seg.sourceStartSec) && seg.sourceStartSec >= 0) {
    return seg.sourceStartSec;
  }
  if (typeof seg?.audioStartSec === 'number' && Number.isFinite(seg.audioStartSec) && seg.audioStartSec >= 0) {
    return seg.audioStartSec;
  }
  return parseTimeToSeconds(seg?.start ?? seg?.startTime ?? seg?.audioStart, idx * 3.5);
}

function resolveAutoAlignCanonicalEnd(seg, anchorStart) {
  if (typeof seg?.endSec === 'number' && Number.isFinite(seg.endSec) && seg.endSec > anchorStart) {
    return seg.endSec;
  }
  if (typeof seg?.sourceEndSec === 'number' && Number.isFinite(seg.sourceEndSec) && seg.sourceEndSec > anchorStart) {
    return seg.sourceEndSec;
  }
  if (typeof seg?.audioEndSec === 'number' && Number.isFinite(seg.audioEndSec) && seg.audioEndSec > anchorStart) {
    return seg.audioEndSec;
  }
  return anchorStart + 2.2;
}

export const DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC = 0.01;
// With a 10 ms target, a magnetic snap can advance speech by at most 50 ms.
export const AUTO_ALIGN_NEAR_GAP_SEC = 0.06;
// A long run of overlapping speech can still overflow at the speed limit.
// Protect known dialogue onsets before the editor autosaves a late placement.
const AUTO_ALIGN_MAX_ONSET_DELAY_MS = 100;
const DEFAULT_AUTO_FIT_BREATHING_GAP_SEC = 0.12;
const DEFAULT_AUTO_ALIGN_MAX_PLAYBACK_SPEED = 1.45;

function parseEffectiveSpeedNumber(seg) {
  const fileSpeedRaw = Number(seg?.audioFileSpeed ?? seg?.appliedSpeed ?? 1);
  const fileSpeed = Number.isFinite(fileSpeedRaw) && fileSpeedRaw > 0 ? fileSpeedRaw : 1;
  const rawSpeedVal = seg?.speed;
  const parsedSpeed = (
    rawSpeedVal === undefined ||
    rawSpeedVal === null ||
    rawSpeedVal === '' ||
    String(rawSpeedVal).trim().toLowerCase() === 'normal'
  )
    ? NaN
    : Number(String(rawSpeedVal).replace(/x$/i, ''));
  const appliedSpeedRaw = Number(seg?.appliedSpeed);
  const hasValidApplied = Number.isFinite(appliedSpeedRaw) && appliedSpeedRaw > 0;
  // Preserve Auto-Fit / TTS appliedSpeed when speed stayed default 1.0 (or empty) and userCustomSpeed is false
  const useAppliedAsEffective = Boolean(
    !seg?.userCustomSpeed &&
    hasValidApplied &&
    (!Number.isFinite(parsedSpeed) || Math.abs(parsedSpeed - 1.0) < 0.005)
  );
  const effectiveSpeed = useAppliedAsEffective
    ? appliedSpeedRaw
    : (Number.isFinite(parsedSpeed) && parsedSpeed > 0
      ? parsedSpeed
      : (hasValidApplied ? appliedSpeedRaw : fileSpeed));
  return { fileSpeed, effectiveSpeed };
}

function resolveAutoAlignBaseDuration(seg, playableDur, effectiveSpeed) {
  const baseDurCandidates = [seg?.baseAudioDurationSec, seg?.rawAudioDurationSec, seg?.naturalAudioDuration];
  for (const cand of baseDurCandidates) {
    const num = Number(cand);
    if (Number.isFinite(num) && num > 0) return r2(num);
  }
  const fileDur = Number(seg?.audioFileDurationSec);
  if (Number.isFinite(fileDur) && fileDur > 0) {
    const { fileSpeed } = parseEffectiveSpeedNumber(seg);
    return r2(fileDur * fileSpeed);
  }
  return r2(playableDur * effectiveSpeed);
}

export function resolveVoiceSegmentBounds(seg, idx = 0) {
  if (!seg || typeof seg !== 'object') return { start: 0, end: 0 };
  const start = (typeof seg.audioStartSec === 'number' && Number.isFinite(seg.audioStartSec))
    ? seg.audioStartSec
    : resolveAutoAlignAnchorStart(seg, idx);

  if (typeof seg.renderedEnd === 'number' && Number.isFinite(seg.renderedEnd) && seg.renderedEnd > start) {
    return { start, end: r3(seg.renderedEnd) };
  }

  const isUserTrimmed = Boolean(seg.userTrimmed);
  if (isUserTrimmed && typeof seg.audioEndSec === 'number' && Number.isFinite(seg.audioEndSec) && seg.audioEndSec > start) {
    return { start, end: r3(seg.audioEndSec) };
  }

  const slotStart = (typeof seg.startSec === 'number' && Number.isFinite(seg.startSec))
    ? seg.startSec
    : start;
  const slotEnd = (typeof seg.endSec === 'number' && Number.isFinite(seg.endSec) && seg.endSec > slotStart)
    ? seg.endSec
    : resolveAutoAlignCanonicalEnd(seg, slotStart);
  const audioSpan = (typeof seg.audioEndSec === 'number' && Number.isFinite(seg.audioEndSec) && seg.audioEndSec > start)
    ? (seg.audioEndSec - start)
    : null;

  const effectiveDur = getSegmentTimelineDuration(seg, 0);

  if (Number.isFinite(effectiveDur) && effectiveDur > 0) {
    return { start, end: r3(start + effectiveDur) };
  }

  if (audioSpan !== null) {
    return { start, end: r3(start + audioSpan) };
  }

  const slotSpan = Math.max(0.2, slotEnd - slotStart);
  const fallbackDur = getSegmentAudioDuration(seg, slotSpan);
  return { start, end: r3(start + Math.max(0.1, fallbackDur)) };
}

/**
 * Automatically promote any non-userShifted clips currently on secondary tracks (trackRow > 0)
 * back onto VOICE 1 (trackRow = 0) whenever their interval no longer collides on VOICE 1.
 */
export function promoteNonCollidingVoiceClips(segments = [], { gapTolerance = 0.01 } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return { segments: Array.isArray(segments) ? segments : [], promotedCount: 0, promotedIndices: [] };
  }

  const out = segments.map((s) => (s ? { ...s } : s));
  const entries = [];
  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    if (!seg || seg.muted || seg.isMuted) continue;
    const { start, end } = resolveVoiceSegmentBounds(seg, i);
    entries.push({ origIdx: i, start, end });
  }
  entries.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.origIdx - b.origIdx));

  const track1Intervals = [];
  for (const entry of entries) {
    const seg = out[entry.origIdx];
    const row = typeof seg.trackRow === 'number' ? seg.trackRow : 0;
    if (row === 0) {
      track1Intervals.push(entry);
    }
  }

  const promotedIndices = [];
  for (const entry of entries) {
    const seg = out[entry.origIdx];
    const row = typeof seg.trackRow === 'number' ? seg.trackRow : 0;
    if (row <= 0 || seg.userShifted) continue;

    const collides = track1Intervals.some(
      (occ) => occ.origIdx !== entry.origIdx && entry.start < (occ.end - gapTolerance) && entry.end > (occ.start + gapTolerance)
    );
    if (collides) continue;

    seg.trackRow = 0;
    seg.trackId = 'voice-1';
    seg.audioOverrun = false;
    delete seg.overrunRatio;
    delete seg.overflowSec;
    track1Intervals.push(entry);
    promotedIndices.push(entry.origIdx);
  }

  return { segments: out, promotedCount: promotedIndices.length, promotedIndices };
}

function ceilSpeed2(val) {
  return Number.isFinite(val) ? Math.ceil(val * 100 - 1e-9) / 100 : 1.0;
}

function isActiveSpokenVoiceSegment(seg) {
  if (!seg || typeof seg !== 'object' || seg.muted) return false;
  return Boolean(
    seg.audioUrl ||
    seg.audioPath ||
    seg.audioFile ||
    Number(seg.baseAudioDurationSec || seg.finalAudioDuration || seg.audioDurationSec || seg.audioDuration || 0) > 0
  );
}

/**
 * Context-aware single-clip Auto-Fit (pure local timeline op):
 * Measures the true available window [prevEnd + gap, nextStart - gap] on VOICE 1,
 * borrows empty left void when safe, calculates natural speed (1.0x..maxSpeed),
 * moves the clip back onto VOICE 1 (trackRow = 0), and promotes any unblocked Track 2 neighbors.
 */
export function computeSingleClipAutoFitLocally(
  segments = [],
  targetIndex = -1,
  {
    minGapSec = DEFAULT_AUTO_FIT_BREATHING_GAP_SEC,
    maxSpeed = 1.5,
    maxLeftShiftSec = 1.5,
    totalDuration = 0,
  } = {}
) {
  if (!Array.isArray(segments) || targetIndex < 0 || targetIndex >= segments.length) {
    return { segments, fittedSegment: null, promotedCount: 0, changed: false };
  }
  const targetSeg = segments[targetIndex];
  if (!targetSeg || targetSeg.muted) {
    return { segments, fittedSegment: null, promotedCount: 0, changed: false };
  }

  const spoken = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (!isActiveSpokenVoiceSegment(s) && i !== targetIndex) continue;
    const slotStart = Math.max(0, resolveAutoAlignAnchorStart(s, i));
    const slotEnd = resolveAutoAlignCanonicalEnd(s, slotStart);
    spoken.push({ origIdx: i, slotStart, slotEnd, slotDur: Math.max(0.2, slotEnd - slotStart) });
  }
  spoken.sort((a, b) => (a.slotStart !== b.slotStart ? a.slotStart - b.slotStart : a.origIdx - b.origIdx));

  const pos = spoken.findIndex((entry) => entry.origIdx === targetIndex);
  if (pos < 0) return { segments, fittedSegment: null, promotedCount: 0, changed: false };

  const cur = spoken[pos];
  const prevEntry = pos > 0 ? spoken[pos - 1] : null;
  const nextEntry = pos + 1 < spoken.length ? spoken[pos + 1] : null;

  let prevEnd = null;
  if (prevEntry) {
    const prevBounds = resolveVoiceSegmentBounds(segments[prevEntry.origIdx], prevEntry.origIdx);
    prevEnd = r3(prevBounds.end);
  }

  let nextStart = null;
  if (nextEntry) {
    const nextSeg = segments[nextEntry.origIdx];
    nextStart = Number.isFinite(Number(nextSeg.audioStartSec)) ? Number(nextSeg.audioStartSec) : nextEntry.slotStart;
  }

  const { fileSpeed, effectiveSpeed } = parseEffectiveSpeedNumber(targetSeg);
  const playableDur = resolveAutoAlignPlayableDuration(targetSeg, cur.slotDur);
  const baseDur = r3(Math.max(0.2, resolveAutoAlignBaseDuration(targetSeg, playableDur, effectiveSpeed)));

  const safeSlotStart = r3(Math.max(0, cur.slotStart));
  const minSafeStart = prevEnd === null ? safeSlotStart : r3(Math.max(0, prevEnd + minGapSec));
  const anchorStart = prevEnd === null ? safeSlotStart : r3(Math.max(safeSlotStart, minSafeStart));

  const hasNext = nextStart !== null && Number.isFinite(nextStart);
  const hasEndBound = !hasNext && Number.isFinite(totalDuration) && totalDuration > anchorStart + 0.35;
  const effectiveGap = hasNext
    ? ((nextStart - anchorStart) > 0 && (nextStart - anchorStart) < 0.5
      ? Math.min(minGapSec, Math.max(0.04, r3((nextStart - anchorStart) * 0.24)))
      : minGapSec)
    : 0;
  const windowEnd = hasNext
    ? r3(nextStart - effectiveGap)
    : (hasEndBound ? r3(totalDuration) : null);

  let placedStart = anchorStart;
  if (windowEnd !== null && (anchorStart + baseDur) > (windowEnd + 1e-6) && prevEnd !== null) {
    const freeLeftVoid = Math.max(0, r3(anchorStart - minSafeStart));
    const availFromAnchor = Math.max(0, windowEnd - anchorStart);
    const neededShift = Math.max(0, r3(baseDur - availFromAnchor));
    const shift = r3(Math.min(freeLeftVoid, maxLeftShiftSec, neededShift));
    if (shift > 0.01) {
      placedStart = r3(Math.max(minSafeStart, anchorStart - shift));
    }
  }

  const cappedMaxSpeed = Math.min(1.5, Math.max(1.0, Number(maxSpeed) || 1.5));
  let speed = 1.0;
  if (windowEnd !== null) {
    const availSlot = windowEnd - placedStart;
    if (availSlot <= 0) {
      speed = cappedMaxSpeed;
    } else if (baseDur > availSlot + 1e-6) {
      speed = Math.min(cappedMaxSpeed, Math.max(1.0, ceilSpeed2(baseDur / availSlot)));
    }
  }

  const finalAudioDuration = r3(baseDur / speed);
  const placedEnd = r3(placedStart + finalAudioDuration);
  const fileDur = (typeof targetSeg.audioFileDurationSec === 'number' && Number.isFinite(targetSeg.audioFileDurationSec) && targetSeg.audioFileDurationSec > 0)
    ? r3(targetSeg.audioFileDurationSec)
    : r3(baseDur / fileSpeed);
  const fittedSeg = {
    ...targetSeg,
    speed,
    appliedSpeed: speed,
    audioFileSpeed: fileSpeed,
    audioFileDurationSec: fileDur,
    baseAudioDurationSec: baseDur,
    rawAudioDurationSec: baseDur,
    naturalAudioDuration: baseDur,
    finalAudioDuration,
    audioDurationSec: finalAudioDuration,
    audioDuration: finalAudioDuration,
    rawAudioDur: finalAudioDuration,
    originalAudioDuration: finalAudioDuration,
    audioStartSec: placedStart,
    audioEndSec: placedEnd,
    trackRow: 0,
    trackId: 'voice-1',
    userShifted: false,
    audioTrimmed: false,
    userTrimmed: false,
    audioOverrun: false,
    userCustomSpeed: false,
    speedPending: false,
    audioOutdated: false,
    ttsStatus: 'ready',
  };
  delete fittedSeg.overrunRatio;
  delete fittedSeg.overflowSec;
  delete fittedSeg.waveformDuration;
  delete fittedSeg.peaksDuration;
  delete fittedSeg.renderedEnd;
  delete fittedSeg.renderedDuration;

  const updated = [...segments];
  updated[targetIndex] = fittedSeg;
  const promoted = promoteNonCollidingVoiceClips(updated);
  return {
    segments: promoted.segments,
    fittedSegment: promoted.segments[targetIndex],
    promotedCount: promoted.promotedCount,
    changed: true,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  R5 — Align VOICE 1 against the original dialogue. Keep the script slots
//  independent from the playable audio bounds so repeated clicks cannot
//  turn small corrections into a cumulative shift.
// ═══════════════════════════════════════════════════════════════════

export function autoAlign(state, { totalDuration = 0, options = {} } = {}) {
  const { videoClips, segments } = state;
  if (!Array.isArray(segments) || segments.length === 0) {
    return noop(state, 'No segments to align');
  }

  const inputCount = segments.length;
  const gapMs = Math.round(1000 * (Number.isFinite(options.minGapSec) && options.minGapSec >= 0
    ? options.minGapSec
    : DEFAULT_AUTO_ALIGN_BREATHING_GAP_SEC));
  const nearGapMs = Math.round(AUTO_ALIGN_NEAR_GAP_SEC * 1000);
  const maxPlaybackSpeed = Number.isFinite(options.maxPlaybackSpeed) && options.maxPlaybackSpeed >= 1.0
    ? Math.min(1.5, options.maxPlaybackSpeed)
    : DEFAULT_AUTO_ALIGN_MAX_PLAYBACK_SPEED;
  const videoEndBound = Array.isArray(videoClips) && videoClips.length > 0
    ? videoClips.reduce((max, c) => (c && !isGapClip(c) && Number.isFinite(Number(c.end)) ? Math.max(max, Number(c.end)) : max), 0)
    : 0;
  const timelineEndBound = Number.isFinite(Number(totalDuration)) && Number(totalDuration) > 0
    ? Number(totalDuration)
    : videoEndBound;

  // Plan in playback order, then write back to the same indices. Subtitle-only
  // rows and missing or muted audio must not reserve space on the voice track.
  const hasAudioRef = segments.some(seg => seg?.audioUrl || seg?.audioFile || seg?.audioPath);
  const aligned = segments.map(seg => {
    const copy = { ...seg };
    delete copy.renderedEnd;
    delete copy.renderedDuration;
    return copy;
  });
  const ordered = segments.flatMap((seg, index) => {
    if (!isVoiceCollisionSegmentForMove(seg, hasAudioRef) || isSegmentSkipTts(seg)) return [];
    const slot = resolveAutoAlignAnchorStart(seg, index);
    const start = Number.isFinite(seg.audioStartSec) ? Math.max(0, seg.audioStartSec) : slot;
    return [{ seg, index, start, slot }];
  }).sort((a, b) => a.start - b.start || a.index - b.index);
  if (!ordered.length) return noop(state, 'គ្មានឃ្លាសំឡេងសម្រាប់ Auto-Align');

  // The old aligner overwrote every script slot, even manually moved ones.
  // A single matching pair of script/audio bounds is also common in a normal
  // edit. Only recover slots when the whole track has the old 10 ms pattern.
  const wasPacked = ordered.length > 1 && ordered.every(({ seg, start, slot }, i) =>
    slot === start && Number.isFinite(seg.audioEndSec) && seg.endSec === seg.audioEndSec &&
    (i === 0 || Math.round(start * 1000) - Math.round(ordered[i - 1].seg.audioEndSec * 1000) === 10)
  );
  const voices = ordered.map(({ seg, index, start, slot }) => {
    const source = [seg.sourceStartSec, seg.speechStartSec].find(t => Number.isFinite(t) && t >= 0);
    const restoreSlot = wasPacked && source !== undefined && seg.sourceEndSec > source &&
      (slot !== source || seg.endSec !== seg.sourceEndSec) &&
      (!seg.userShifted || (ordered.length >= 3 && Math.abs(slot - source) * 1000 > AUTO_ALIGN_MAX_ONSET_DELAY_MS));
    const anchor = seg.userShifted && !restoreSlot ? slot : (source ?? start);
    const slotStart = restoreSlot ? source : slot;
    const end = restoreSlot ? seg.sourceEndSec : resolveAutoAlignCanonicalEnd(seg, slotStart);
    const fallbackSpan = Number.isFinite(seg.audioEndSec) && seg.audioEndSec > start
      ? seg.audioEndSec - start
      : Math.max(0.35, end - slotStart);
    const playable = Math.max(0.001, r3(getSegmentTimelineDuration(seg, fallbackSpan)));
    return {
      seg, index, start, anchor, anchorMs: Math.round(anchor * 1000), slotStart, end, restoreSlot,
      hasSourceTiming: source !== undefined, clipNumber: resolveSegClipNumber(seg, index),
      originalEndMs: Math.round((start + playable) * 1000),
      fullClipDuration: seg.audioTrimmed || seg.userTrimmed
        ? resolveAutoAlignPlayableDuration(seg, fallbackSpan)
        : playable,
    };
  });

  const reviewClipNumbers = [];
  let groupStart = 0;
  let previousEndMs = null;

  for (let i = 0; i < voices.length; i++) {
    const voice = voices[i];
    const { seg, index, start, anchor, anchorMs, slotStart, end, restoreSlot, fullClipDuration } = voice;
    const { effectiveSpeed: currentSpeed, fileSpeed } = parseEffectiveSpeedNumber(seg);
    const baseDur = resolveAutoAlignBaseDuration(seg, fullClipDuration, currentSpeed);
    const snap = previousEndMs !== null && anchorMs - previousEndMs <= nearGapMs;
    if (!snap) groupStart = i;
    const startMs = snap ? previousEndMs + gapMs : anchorMs;
    const delayMs = startMs - anchorMs;
    // A previously packed voice can be many seconds early. Only accept a
    // correction beyond the normal tolerance if it reduces an existing error.
    const priorErrorMs = Math.abs(Math.round(start * 1000) - anchorMs);
    if (voice.hasSourceTiming && delayMs > AUTO_ALIGN_MAX_ONSET_DELAY_MS && delayMs > priorErrorMs) {
      // A linked run cannot fit without losing sync. Retain its original
      // edits, including any overlapping tail, and resume at the next pause.
      let heldEndMs = 0;
      let lastHeld = i;
      for (let j = groupStart; j < voices.length; j++) {
        const held = voices[j];
        if (j > i && held.anchorMs > heldEndMs + nearGapMs) break;
        held.plan = null;
        reviewClipNumbers.push(held.clipNumber);
        heldEndMs = Math.max(heldEndMs, held.originalEndMs);
        lastHeld = j;
      }
      i = lastHeld;
      previousEndMs = heldEndMs;
      continue;
    }
    let placedStart = startMs / 1000;
    let finalSpeed = currentSpeed;
    let finalDuration = fullClipDuration;
    let truePlayableDur = fullClipDuration;
    let placedEnd = (startMs + Math.round(finalDuration * 1000)) / 1000;
    let snappedOverhang = false;
    let speedModified = false;
    let endBoundClamped = false;
    let unclampableEndOverrun = false;
    let overflowSec = 0;

    // Keep an overlong Auto-Fit clip from pushing a whole exchange late.
    // Only adjust a baked voice when even the next onset would miss the
    // snap window. A manual speed or trim always takes precedence.
    const next = voices[i + 1];
    const availableMs = next ? next.anchorMs - gapMs - startMs : 0;
    if (next && availableMs > 0 && Math.round(fullClipDuration * 1000) - availableMs > nearGapMs &&
        seg.autoFitted && !seg.userCustomSpeed && !seg.speedPending && !seg.userTrimmed && !seg.audioTrimmed &&
        currentSpeed < maxPlaybackSpeed && seg.audioFileDurationSec > 0) {
      const fileBase = seg.audioFileDurationSec * fileSpeed;
      const availableSec = availableMs / 1000;
      const needed = Math.ceil((fileBase / availableSec) * 10000) / 10000;
      const speed = Math.min(needed, maxPlaybackSpeed);
      if (speed > currentSpeed) {
        finalSpeed = speed;
        finalDuration = r3(fileBase / finalSpeed);
        truePlayableDur = finalDuration;
        placedEnd = r3(placedStart + finalDuration);
        speedModified = true;
      }
    }

    // Only the first clip can move left independently. Clamping an interior
    // clip would put the next start before the end of the playable audio.
    if (timelineEndBound > 0 && placedEnd > timelineEndBound + 0.01) {
      if (previousEndMs === null && placedStart > 0.01) {
        const shift = r3(Math.min(placedStart, placedEnd - timelineEndBound));
        if (shift > 0.01) {
          placedStart = r3(Math.max(0, placedStart - shift));
          placedEnd = r3(placedStart + finalDuration);
          snappedOverhang = true;
        }
      }
      if (placedEnd > timelineEndBound + 0.01) {
        const availToEnd = r3(timelineEndBound - placedStart);
        if (i === voices.length - 1 && availToEnd >= 0.35) {
          const neededSpeed = Math.ceil((baseDur / availToEnd) * 100 - 1e-9) / 100;
          if (!seg.userCustomSpeed && neededSpeed <= maxPlaybackSpeed) {
            finalSpeed = Math.max(currentSpeed, neededSpeed);
            finalDuration = r3(baseDur / finalSpeed);
            truePlayableDur = finalDuration;
            placedEnd = r3(Math.min(timelineEndBound, placedStart + finalDuration));
            speedModified = Math.abs(finalSpeed - currentSpeed) > 0.005;
            snappedOverhang = true;
          } else {
            if (!seg.userCustomSpeed && maxPlaybackSpeed > currentSpeed) {
              finalSpeed = maxPlaybackSpeed;
              speedModified = true;
            }
            truePlayableDur = r3(Math.max(0.35, baseDur / finalSpeed));
            if (placedStart + truePlayableDur <= timelineEndBound + 0.01) {
              finalDuration = truePlayableDur;
              placedEnd = r3(Math.min(timelineEndBound, placedStart + finalDuration));
              snappedOverhang = true;
            } else {
              placedEnd = r3(timelineEndBound);
              finalDuration = r3(Math.max(0.35, placedEnd - placedStart));
              overflowSec = r3(Math.max(0, truePlayableDur - finalDuration));
              endBoundClamped = overflowSec > 0.01;
              snappedOverhang = true;
            }
          }
        } else {
          overflowSec = r3(Math.max(0, placedEnd - timelineEndBound));
          unclampableEndOverrun = overflowSec > 0.01;
        }
      }
    }

    const hasEndOverrun = endBoundClamped || unclampableEndOverrun;
    previousEndMs = Math.round(placedEnd * 1000);

    const prevStart = typeof seg.startSec === 'number' && Number.isFinite(seg.startSec) ? r3(seg.startSec) : null;
    const prevAudioStart = typeof seg.audioStartSec === 'number' && Number.isFinite(seg.audioStartSec)
      ? r3(seg.audioStartSec)
      : prevStart;
    const prevAudioEnd = typeof seg.audioEndSec === 'number' && Number.isFinite(seg.audioEndSec)
      ? r3(seg.audioEndSec)
      : null;
    const prevRow = typeof seg.trackRow === 'number' ? seg.trackRow : 0;
    const posOrEndChanged = restoreSlot || prevAudioStart !== placedStart || prevAudioEnd !== placedEnd;
    const trimStateChanged = Boolean(seg.audioTrimmed) !== endBoundClamped || Boolean(seg.userTrimmed) || Number(seg.audioOffset || 0) > 0;
    const overrunStateChanged = Boolean(seg.audioOverrun) !== hasEndOverrun;

    const changed = posOrEndChanged || prevRow !== 0 || trimStateChanged || overrunStateChanged || speedModified;
    const cleanSeg = { ...aligned[index] };
    delete cleanSeg.overrunRatio;
    delete cleanSeg.overflowSec;
    delete cleanSeg.audioTrimStartSec;
    delete cleanSeg.audioTrimEndSec;
    if (
      speedModified ||
      snappedOverhang ||
      (typeof cleanSeg.waveformDuration === 'number' && Math.abs(cleanSeg.waveformDuration - finalDuration) > 0.05) ||
      (typeof cleanSeg.peaksDuration === 'number' && Math.abs(cleanSeg.peaksDuration - finalDuration) > 0.05)
    ) {
      delete cleanSeg.waveformDuration;
      delete cleanSeg.peaksDuration;
    }

    const preservedRawAudioDur = (typeof seg.rawAudioDur === 'number' && Number.isFinite(seg.rawAudioDur) && seg.rawAudioDur > 0)
      ? seg.rawAudioDur
      : truePlayableDur;
    const preservedOriginalAudioDur = (typeof seg.originalAudioDuration === 'number' && Number.isFinite(seg.originalAudioDuration) && seg.originalAudioDuration > 0)
      ? seg.originalAudioDuration
      : truePlayableDur;

    const alignedSeg = {
      ...cleanSeg,
      id: seg.id !== undefined ? seg.id : (index + 1),
      segmentId: seg.segmentId !== undefined ? seg.segmentId : (seg.id !== undefined ? seg.id : (index + 1)),
      sourceStartSec: seg.sourceStartSec !== undefined ? seg.sourceStartSec : anchor,
      sourceEndSec: seg.sourceEndSec !== undefined ? seg.sourceEndSec : end,
      startSec: slotStart,
      endSec: end,
      duration: restoreSlot ? r3(end - slotStart) : (seg.duration ?? r3(end - slotStart)),
      audioStartSec: placedStart,
      audioEndSec: placedEnd,
      audioDurationSec: finalDuration,
      audioDuration: finalDuration,
      finalAudioDuration: hasEndOverrun ? truePlayableDur : finalDuration,
      rawAudioDur: hasEndOverrun ? preservedRawAudioDur : finalDuration,
      originalAudioDuration: hasEndOverrun ? preservedOriginalAudioDur : finalDuration,
      ...((snappedOverhang || hasEndOverrun) ? {
        baseAudioDurationSec: baseDur,
        rawAudioDurationSec: baseDur,
        naturalAudioDuration: baseDur,
      } : {}),
      ...(speedModified ? {
        speed: finalSpeed,
        appliedSpeed: finalSpeed,
        audioFileSpeed: fileSpeed,
      } : {}),
      audioOffset: 0,
      audioTrimmed: endBoundClamped,
      userTrimmed: false,
      audioOverrun: hasEndOverrun,
      ...(hasEndOverrun ? {
        overflowSec,
        overrunRatio: r3(overflowSec / Math.max(0.1, finalDuration)),
      } : {}),
      trackRow: 0,
      trackId: 'voice-1',
      ...(restoreSlot ? {
        start: formatMinSec(slotStart),
        end: formatMinSec(end),
        startTime: formatMinSec(slotStart),
        endTime: formatMinSec(end),
      } : {}),
      audioStart: formatMinSec(placedStart),
      audioEnd: formatMinSec(placedEnd),
      needsTimeStretch: false,
    };

    voice.plan = {
      segment: alignedSeg, changed, snap, packed: prevRow !== 0, hasEndOverrun,
      reviewTiming: voice.hasSourceTiming && Math.abs(Math.round(placedStart * 1000) - anchorMs) > AUTO_ALIGN_MAX_ONSET_DELAY_MS,
      snappedOverhang: snappedOverhang && changed, refitted: speedModified && !snappedOverhang,
    };
  }

  const placed = voices.filter(v => v.plan);
  if (!placed.length) {
    return noop(state, `⚠️ រក្សា timing ដើម។ ពិនិត្យឃ្លា #${reviewClipNumbers.slice(0, 6).join(', #')} ដែលជាន់គ្នា។`);
  }
  // A retained group can still be on an old, shortened timeline. Do not
  // splice that group into a recovered scene over another voice.
  let previousVoice = null;
  for (const voice of voices) {
    if (previousVoice?.plan && !voice.plan &&
        Math.round(voice.start * 1000) < Math.round(previousVoice.plan.segment.audioEndSec * 1000) + gapMs) {
      return noop(state, `⚠️ រក្សា timing ដើម។ ពិនិត្យឃ្លា #${previousVoice.clipNumber} និង #${voice.clipNumber} មុន Auto-Align។`);
    }
    aligned[voice.index] = voice.plan?.segment ?? voice.seg;
    previousVoice = voice;
  }
  const clipsWith = key => placed.filter(v => v.plan[key]).map(v => v.clipNumber);
  const movedClipNumbers = clipsWith('changed');
  const packedFromOtherLanes = clipsWith('packed');
  const snappedOverhangClipNumbers = clipsWith('snappedOverhang');

  // R5 Hard guard: segment count in == segment count out
  if (aligned.length !== inputCount) {
    return noop(state, `Auto-Align count mismatch (in: ${inputCount}, out: ${aligned.length}). Aborted.`);
  }

  return {
    ...ok({
      videoClips: deepClone(videoClips), // R5: autoAlign is move-only on segments; videoClips unchanged
      segments: aligned,
    }),
    report: {
      totalCount: voices.length,
      gapSec: gapMs / 1000,
      snappedPairs: clipsWith('snap').length,
      timingReviewClipNumbers: clipsWith('reviewTiming'),
      refittedClipNumbers: clipsWith('refitted'),
      alignedCount: movedClipNumbers.length,
      movedClipNumbers,
      packedFromOtherLanesCount: packedFromOtherLanes.length,
      packedFromOtherLanes,
      snappedOverhangCount: snappedOverhangClipNumbers.length,
      snappedOverhangClipNumbers,
      untouchedCount: reviewClipNumbers.length,
      untouchedClipNumbers: reviewClipNumbers,
      relanedClips: [],
      overrunClips: clipsWith('hasEndOverrun'),
    },
  };
}

// ═══════════════════════════════════════════════════════════════════
//  releaseSegmentFromManual — Hand a single userShifted segment back
//  to Auto-Align control (clears userShifted + manual trackRow override
//  and restores canonical slot anchor without auto-running Auto-Align).
// ═══════════════════════════════════════════════════════════════════

export function releaseSegmentFromManual(state, { segKey }) {
  const { videoClips = [], segments = [] } = state || {};
  if (!Array.isArray(segments) || segments.length === 0) {
    return noop(state, 'No segments available');
  }

  const segIndex = findSegIdx(segments, segKey);
  if (segIndex === -1) {
    return noop(state, `Segment not found: ${segKey}`);
  }

  const seg = segments[segIndex];
  if (!seg.userShifted) {
    return noop(state, 'Segment is already managed by Auto-Align');
  }

  const clipNumber = resolveSegClipNumber(seg, segIndex);

  // Resolve canonical slot start/end for the NEXT Auto-Align click:
  // 1) Paired dialogue video clip (if timeline was split by subs)
  // 2) Original sourceStartSec / speechStartSec preserved before manual drag
  // 3) Current startSec / endSec fallback
  let pairedVideoClip = null;
  if (Array.isArray(videoClips) && videoClips.length > 0 && seg.id !== undefined && seg.id !== null) {
    pairedVideoClip = videoClips.find((c) => {
      if (!c || isGapClip(c)) return false;
      const match = doesClipMatchSegment(c, seg);
      return match && typeof c.start === 'number' && !isNaN(c.start) && c.start >= 0;
    }) || null;
  }

  const fallbackStart = (typeof seg.startSec === 'number' && !isNaN(seg.startSec) && seg.startSec >= 0)
    ? seg.startSec
    : parseTimeToSeconds(seg.start ?? seg.startTime, 0);
  const fallbackEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec) && seg.endSec > fallbackStart)
    ? seg.endSec
    : r2(fallbackStart + Math.max(0.35, getSegmentAudioDuration(seg, 2.0)));

  let canonicalStart = fallbackStart;
  let canonicalEnd = fallbackEnd;
  if (pairedVideoClip) {
    canonicalStart = r2(pairedVideoClip.start);
    canonicalEnd = (typeof pairedVideoClip.end === 'number' && !isNaN(pairedVideoClip.end) && pairedVideoClip.end > canonicalStart)
      ? r2(pairedVideoClip.end)
      : r2(canonicalStart + Math.max(0.35, fallbackEnd - fallbackStart));
  } else if (typeof seg.sourceStartSec === 'number' && !isNaN(seg.sourceStartSec) && seg.sourceStartSec >= 0) {
    canonicalStart = r2(seg.sourceStartSec);
    canonicalEnd = (typeof seg.sourceEndSec === 'number' && !isNaN(seg.sourceEndSec) && seg.sourceEndSec > canonicalStart)
      ? r2(seg.sourceEndSec)
      : r2(canonicalStart + Math.max(0.35, fallbackEnd - fallbackStart));
  } else if (typeof seg.speechStartSec === 'number' && !isNaN(seg.speechStartSec) && seg.speechStartSec >= 0) {
    canonicalStart = r2(seg.speechStartSec);
    canonicalEnd = (typeof seg.speechEndSec === 'number' && !isNaN(seg.speechEndSec) && seg.speechEndSec > canonicalStart)
      ? r2(seg.speechEndSec)
      : r2(canonicalStart + Math.max(0.35, fallbackEnd - fallbackStart));
  }

  // Keep current voice clip audioStartSec/audioEndSec untouched until owner explicitly clicks Auto-Align
  const keptAudioStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
    ? r2(seg.audioStartSec)
    : r2(fallbackStart);
  const keptAudioEnd = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > keptAudioStart)
    ? r2(seg.audioEndSec)
    : r2(keptAudioStart + Math.max(0.35, getSegmentAudioDuration(seg, fallbackEnd - fallbackStart)));

  const nextSegments = [...segments];
  nextSegments[segIndex] = {
    ...seg,
    userShifted: false,
    trackRow: 0,
    trackId: 'voice-1',
    sourceStartSec: canonicalStart,
    sourceEndSec: canonicalEnd,
    startSec: canonicalStart,
    endSec: canonicalEnd,
    start: formatMinSec(canonicalStart),
    end: formatMinSec(canonicalEnd),
    startTime: formatMinSec(canonicalStart),
    endTime: formatMinSec(canonicalEnd),
    audioStartSec: keptAudioStart,
    audioEndSec: keptAudioEnd,
    audioStart: formatMinSec(keptAudioStart),
    audioEnd: formatMinSec(keptAudioEnd),
  };

  return {
    ...ok({
      videoClips: deepClone(videoClips),
      segments: nextSegments,
    }),
    clipNumber,
    canonicalStart,
  };
}

// ═══════════════════════════════════════════════════════════════════
//  Full-Screen Sponsor Video Ad Operations (Atomic Ripple Insert/Delete)
// ═══════════════════════════════════════════════════════════════════

function shiftTimelineSegmentsByDelta(segments, fromTime, deltaSec) {
  const segs = Array.isArray(segments) ? segments : [];
  return segs.map((seg) => {
    const segStart = typeof seg.startSec === 'number' && !isNaN(seg.startSec)
      ? seg.startSec
      : (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)
        ? seg.audioStartSec
        : (typeof seg.start === 'string' ? parseTimeToSeconds(seg.start, 0) : 0));

    if (segStart < fromTime - 0.001) {
      return deepClone(seg);
    }

    const updated = deepClone(seg);
    if (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) {
      updated.startSec = Math.max(0, r3(seg.startSec + deltaSec));
    }
    if (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) {
      updated.endSec = Math.max(0, r3(seg.endSec + deltaSec));
    }
    if (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)) {
      updated.audioStartSec = Math.max(0, r3(seg.audioStartSec + deltaSec));
    }
    if (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec)) {
      updated.audioEndSec = Math.max(0, r3(seg.audioEndSec + deltaSec));
    }
    if (typeof updated.startSec === 'number') {
      const fStart = formatMinSec(updated.startSec);
      updated.start = fStart;
      updated.startTime = fStart;
    }
    if (typeof updated.endSec === 'number') {
      const fEnd = formatMinSec(updated.endSec);
      updated.end = fEnd;
      updated.endTime = fEnd;
    }
    if (typeof updated.audioStartSec === 'number') {
      updated.audioStart = formatMinSec(updated.audioStartSec);
    }
    if (typeof updated.audioEndSec === 'number') {
      updated.audioEnd = formatMinSec(updated.audioEndSec);
    }
    // Preserve immutable sourceCueId & original source timestamps
    if (seg.sourceCueId !== undefined) updated.sourceCueId = seg.sourceCueId;
    if (seg.sourceStartSec !== undefined) updated.sourceStartSec = seg.sourceStartSec;
    if (seg.sourceEndSec !== undefined) updated.sourceEndSec = seg.sourceEndSec;
    return updated;
  });
}

function shiftFramingDataByDelta(framingKeyframes, framingOverrides, fromTime, deltaSec) {
  const nextKeyframes = Array.isArray(framingKeyframes)
    ? framingKeyframes.map((k) => (k && Number.isFinite(k.time) && k.time >= fromTime - 0.001
        ? { ...k, time: Math.max(0, r2(k.time + deltaSec)) }
        : k))
    : undefined;
  const nextOverrides = Array.isArray(framingOverrides)
    ? framingOverrides.map((o) => (o && Number.isFinite(o.startSec) && o.startSec >= fromTime - 0.001
        ? {
            ...o,
            startSec: Math.max(0, r2(o.startSec + deltaSec)),
            endSec: Number.isFinite(o.endSec) ? Math.max(0, r2(o.endSec + deltaSec)) : o.endSec,
          }
        : o))
    : undefined;
  return { nextKeyframes, nextOverrides };
}

export function insertVideoAd(state, {
  adClip,
  insertTime = 0,
  activeClipId = null,
  totalDuration = 0,
  placement = 'manual',
  dedupePlacement = false,
  clipDefaults = {},
} = {}) {
  const { videoClips, segments, framingKeyframes, framingOverrides } = state || {};
  const adUrl = adClip?.videoUrl || adClip?.url || null;
  const adPath = adClip?.videoPath || adClip?.path || null;
  if (!adUrl && !adPath) {
    return noop(state, 'Missing sponsor video URL or path');
  }

  const rawAdDur = Number(adClip?.duration ?? adClip?.durationSec ?? 0);
  const adDur = Number.isFinite(rawAdDur) && rawAdDur > 0.05 ? r3(rawAdDur) : 0;
  if (adDur <= 0.05) {
    return noop(state, 'Sponsor video duration must be greater than 0.05s');
  }

  let workingClips = Array.isArray(videoClips) ? deepClone(videoClips) : [];
  const isVirtualOrEmpty = workingClips.length === 0 || (
    workingClips.length === 1 && (!workingClips[0].end || workingClips[0].end <= workingClips[0].start)
  );
  if (isVirtualOrEmpty) {
    const baseDur = totalDuration > 0 ? r3(totalDuration) : Math.max(30, r3(insertTime) + 10);
    workingClips = [{
      id: uid('clip'),
      start: 0,
      end: baseDur,
      sourceStart: 0,
      sourceEnd: baseDur,
      duration: baseDur,
      name: clipDefaults.name || 'Video 1',
      trackRow: 0,
      trackId: 'video-1',
      ...clipDefaults,
    }];
  }

  workingClips = workingClips.map(ensureClipNums).sort((a, b) => a.start - b.start);
  const maxEnd = workingClips.reduce((m, c) => Math.max(m, Number(c.end) || 0), 0);

  if (dedupePlacement && (placement === 'preroll' || placement === 'postroll')) {
    const alreadyHas = workingClips.some((c) => {
      if (!isAdClip(c)) return false;
      if (c.adPlacement && c.adPlacement === placement) return true;
      if (placement === 'preroll' && c.start <= 0.05 && ((adUrl && c.videoUrl === adUrl) || (adPath && c.videoPath === adPath))) return true;
      if (placement === 'postroll' && c.end >= maxEnd - 0.05 && ((adUrl && c.videoUrl === adUrl) || (adPath && c.videoPath === adPath))) return true;
      return false;
    });
    if (alreadyHas) {
      return noop(state, `Duplicate ${placement} ad prevented`);
    }
  }

  let insertAt = 0;
  if (placement === 'preroll') {
    insertAt = 0;
  } else if (placement === 'postroll') {
    insertAt = r3(maxEnd);
  } else {
    const safeInsert = Number.isFinite(Number(insertTime)) ? Math.max(0, r3(Number(insertTime))) : 0;
    const spanningIdx = workingClips.findIndex((c) => {
      if (activeClipId && c.id !== activeClipId && safeInsert > c.start && safeInsert < c.end) return false;
      return safeInsert > c.start + 0.05 && safeInsert < c.end - 0.05;
    });
    const fallbackSpanIdx = spanningIdx !== -1
      ? spanningIdx
      : workingClips.findIndex((c) => safeInsert > c.start + 0.05 && safeInsert < c.end - 0.05);

    if (fallbackSpanIdx !== -1) {
      const spanClip = workingClips[fallbackSpanIdx];
      if ((safeInsert - spanClip.start) >= 0.3 && (spanClip.end - safeInsert) >= 0.3) {
        const splitRes = splitClip({ videoClips: workingClips, segments }, {
          splitTime: safeInsert,
          activeClipId: spanClip.id,
          totalDuration: maxEnd,
          clipDefaults,
        });
        if (splitRes.applied) {
          workingClips = splitRes.state.videoClips;
          insertAt = safeInsert;
        } else {
          insertAt = Math.abs(safeInsert - spanClip.start) <= Math.abs(spanClip.end - safeInsert)
            ? r3(spanClip.start)
            : r3(spanClip.end);
        }
      } else {
        insertAt = Math.abs(safeInsert - spanClip.start) <= Math.abs(spanClip.end - safeInsert)
          ? r3(spanClip.start)
          : r3(spanClip.end);
      }
    } else if (safeInsert >= maxEnd - 0.05) {
      insertAt = r3(maxEnd);
    } else {
      const nearBoundary = workingClips.find((c) => Math.abs(c.start - safeInsert) <= 0.1 || Math.abs(c.end - safeInsert) <= 0.1);
      if (nearBoundary) {
        insertAt = Math.abs(nearBoundary.start - safeInsert) <= Math.abs(nearBoundary.end - safeInsert)
          ? r3(nearBoundary.start)
          : r3(nearBoundary.end);
      } else {
        insertAt = safeInsert;
      }
    }
  }

  // Ripple-shift all clips at or after insertAt right by +adDur (keeping sourceStart/sourceEnd intact)
  const shiftedClips = workingClips.map((c) => {
    if (c.start < insertAt - 0.001) return c;
    return {
      ...c,
      start: r3(c.start + adDur),
      end: r3(c.end + adDur),
    };
  });

  const adSrcStart = Number.isFinite(Number(adClip?.sourceStart)) ? Math.max(0, r3(Number(adClip.sourceStart))) : 0;
  const newAdClip = {
    id: adClip?.id || uid('clip-ad'),
    trackRow: 0,
    trackId: 'video-1',
    start: r3(insertAt),
    end: r3(insertAt + adDur),
    sourceStart: adSrcStart,
    sourceEnd: r3(adSrcStart + adDur),
    duration: r3(Number(adClip?.duration) > 0 ? Number(adClip.duration) : adDur),
    name: adClip?.name || adClip?.originalName || 'Sponsor Ad',
    videoUrl: adUrl,
    videoPath: adPath,
    isAd: true,
    clipType: 'sponsor_ad',
    isDialogue: false,
    isMuted: Boolean(adClip?.isMuted),
    adVolume: Number.isFinite(Number(adClip?.adVolume)) ? Math.max(0, Math.min(2, Number(adClip.adVolume))) : 1.0,
    hasAudio: adClip?.hasAudio !== false,
    waveformPeaks: Array.isArray(adClip?.waveformPeaks) ? adClip.waveformPeaks : null,
    adPlacement: placement,
  };

  const nextVideoClips = [...shiftedClips, newAdClip].sort((a, b) => a.start - b.start);
  const nextSegments = shiftTimelineSegmentsByDelta(segments, insertAt, adDur);
  const { nextKeyframes, nextOverrides } = shiftFramingDataByDelta(framingKeyframes, framingOverrides, insertAt, adDur);

  return {
    ...ok({
      videoClips: nextVideoClips,
      segments: nextSegments,
      ...(nextKeyframes !== undefined ? { framingKeyframes: nextKeyframes } : {}),
      ...(nextOverrides !== undefined ? { framingOverrides: nextOverrides } : {}),
    }),
    activeClipId: newAdClip.id,
    insertedAt: insertAt,
    adDuration: adDur,
  };
}

export function deleteVideoAd(state, { clipId } = {}) {
  const { videoClips, segments, framingKeyframes, framingOverrides } = state || {};
  if (!Array.isArray(videoClips) || videoClips.length === 0) {
    return noop(state, 'No video clips');
  }

  const targetIdx = videoClips.findIndex((c) => c.id === clipId);
  if (targetIdx === -1) {
    return noop(state, `Sponsor ad clip not found: ${clipId}`);
  }

  const target = videoClips[targetIdx];
  if (!isAdClip(target)) {
    return noop(state, 'Clip is not a sponsor ad');
  }

  const adStart = r3(target.start ?? 0);
  const adEnd = r3(target.end ?? adStart);
  const dur = r3(Math.max(0, adEnd - adStart));

  const shiftedClips = videoClips
    .filter((c) => c.id !== clipId)
    .map((clip) => {
      if (clip.start < adEnd - 0.001) return { ...clip };
      const newStart = Math.max(0, r3(clip.start - dur));
      const newEnd = r3(newStart + (clip.end - clip.start));
      return {
        ...clip,
        start: newStart,
        end: newEnd,
      };
    })
    .sort((a, b) => a.start - b.start);

  const nextSegments = shiftTimelineSegmentsByDelta(segments, adEnd, -dur);
  const { nextKeyframes, nextOverrides } = shiftFramingDataByDelta(framingKeyframes, framingOverrides, adEnd, -dur);

  return ok({
    videoClips: shiftedClips,
    segments: nextSegments,
    ...(nextKeyframes !== undefined ? { framingKeyframes: nextKeyframes } : {}),
    ...(nextOverrides !== undefined ? { framingOverrides: nextOverrides } : {}),
  });
}
