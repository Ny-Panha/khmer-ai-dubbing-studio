import {
  parseTimeToSeconds,
  formatMinSec,
  getSegmentAudioDuration,
  getSegmentTimelineDuration,
} from './timestampUtils.js';
import { isGapClip, resolveVoiceSegmentBounds } from './timelineOps.js';
import { stripBlockedGrandparentPronounMeta } from './pronounUtils.js';
import { resolveCanonicalKhmerText } from './subtitleImportReplace.js';
export { doesClipMatchSegment } from './timelineOps.js';

/**
 * Timeline mathematical and non-linear editing (NLE) data manipulation utilities
 * Supports canonical numeric seconds and strict separation of:
 * - Timeline Placement: [start, end]
 * - Source Media Boundaries: [sourceStart, sourceEnd]
 */

/**
 * Calculates pixels per second for given zoom factor
 * @param {number} zoom - Zoom factor between 0.5 and 3.0
 * @returns {number}
 */
export function getPixelsPerSecond(zoom = 1) {
  return 45 * Math.max(0.5, Math.min(3.0, zoom));
}

/**
 * Normalize and validate a single clip, ensuring canonical numeric timestamps
 * and backward compatibility with legacy saved projects.
 * @param {Object} clip 
 * @param {number} [fallbackDuration=0] 
 * @returns {Object}
 */
export function normalizeClip(clip, fallbackDuration = 0) {
  if (!clip || typeof clip !== 'object') {
    return {
      id: `clip-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      name: 'Video Clip',
      start: 0,
      end: Math.max(0.3, fallbackDuration),
      sourceStart: 0,
      sourceEnd: Math.max(0.3, fallbackDuration),
    };
  }

  const rawStart = typeof clip.start === 'number' && !isNaN(clip.start)
    ? clip.start
    : parseTimeToSeconds(clip.start, 0);
  const rawEnd = typeof clip.end === 'number' && !isNaN(clip.end)
    ? clip.end
    : parseTimeToSeconds(clip.end, rawStart + (fallbackDuration || 3.0));

  const minClipLen = isGapClip(clip) ? 0.01 : 0.1;
  const start = Math.max(0, parseFloat(rawStart.toFixed(3)));
  const end = Math.max(start + minClipLen, parseFloat(rawEnd.toFixed(3)));

  // Backward compatibility: If sourceStart / sourceEnd are missing, inherit from start / end
  const rawSourceStart = typeof clip.sourceStart === 'number' && !isNaN(clip.sourceStart)
    ? clip.sourceStart
    : (typeof clip.source_in === 'number' ? clip.source_in : start);

  const rawSourceEnd = typeof clip.sourceEnd === 'number' && !isNaN(clip.sourceEnd)
    ? clip.sourceEnd
    : (typeof clip.source_out === 'number' ? clip.source_out : (rawSourceStart + (end - start)));

  const sourceStart = Math.max(0, parseFloat(rawSourceStart.toFixed(3)));
  const sourceEnd = Math.max(sourceStart + minClipLen, parseFloat(rawSourceEnd.toFixed(3)));

  const hasMute = clip.isMuted !== undefined || clip.muted !== undefined;
  const mutedFlag = Boolean(clip.isMuted === true || clip.muted === true);

  return {
    ...clip,
    id: clip.id || `clip-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
    name: clip.name || 'Video Clip',
    trackRow: typeof clip.trackRow === 'number' ? clip.trackRow : 0,
    trackId: clip.trackId || `video-${(clip.trackRow || 0) + 1}`,
    start,
    end,
    sourceStart,
    sourceEnd,
    ...(hasMute ? { isMuted: mutedFlag, muted: mutedFlag } : {}),
  };
}

/**
 * Normalize an array of clips and sort them chronologically by timeline start
 * @param {Array} clips 
 * @param {number} [totalDuration=0] 
 * @returns {Array}
 */
export function normalizeClips(clips = [], totalDuration = 0) {
  if (!Array.isArray(clips) || clips.length === 0) {
    if (totalDuration > 0) {
      return [normalizeClip({ id: `clip-${Date.now()}`, start: 0, end: totalDuration }, totalDuration)];
    }
    return [];
  }
  return clips.map((c) => normalizeClip(c, totalDuration)).sort((a, b) => a.start - b.start);
}

/**
 * Map a timeline position (playhead time) to the corresponding source media playback time.
 * Essential for NLE preview: when playing a clip that references source 12s-20s placed at timeline 0s-8s,
 * playhead 2.0s maps to source frame 14.0s.
 * @param {number} timelineTime 
 * @param {Array} clips 
 * @returns {{ inClip: boolean, sourceTime: number|null, clip: Object|null, clipIndex: number, isGap: boolean, nextClip: Object|null }}
 */
export function mapTimelineToSourceTime(timelineTime, clips = []) {
  const safeTime = Number.isFinite(timelineTime) ? Math.max(0, timelineTime) : 0;
  if (!Array.isArray(clips) || clips.length === 0) {
    return { inClip: false, sourceTime: safeTime, clip: null, clipIndex: -1, isGap: false, nextClip: null };
  }

  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if (!c) continue;
    const cStart = Number.isFinite(c.start) ? c.start : 0;
    const cEnd = Number.isFinite(c.end) ? c.end : (cStart + 0.1);
    const cSourceStart = Number.isFinite(c.sourceStart) ? c.sourceStart : cStart;

    if (safeTime >= cStart && safeTime < cEnd) {
      const offset = safeTime - cStart;
      const calcSource = cSourceStart + offset;
      const sourceTime = Number.isFinite(calcSource) ? parseFloat(calcSource.toFixed(3)) : 0;
      return {
        inClip: true,
        sourceTime,
        clip: c,
        clipIndex: i,
        isGap: isGapClip(c),
        nextClip: null,
      };
    }
  }

  // Not inside any clip -> check if in unclipped space before/between/after clips
  const nextClip = clips.find((c) => c && (Number.isFinite(c.start) ? c.start : 0) > safeTime) || null;
  return {
    inClip: false,
    sourceTime: null,
    clip: null,
    clipIndex: -1,
    isGap: true,
    nextClip,
  };
}

/**
 * Map a source media timestamp to its timeline position (if present in clips)
 * @param {number} sourceTime 
 * @param {Array} clips 
 * @returns {number|null}
 */
export function mapSourceToTimelineTime(sourceTime, clips = [], fromIndex = 0) {
  if (!Array.isArray(clips) || clips.length === 0) return sourceTime;
  const startIdx = typeof fromIndex === 'number' && fromIndex >= 0 && fromIndex < clips.length ? fromIndex : 0;

  const matchClip = (c) => {
    if (!c) return null;
    const cSrcStart = Number.isFinite(c.sourceStart) ? c.sourceStart : (Number.isFinite(c.start) ? c.start : 0);
    const cSrcEnd = Number.isFinite(c.sourceEnd) ? c.sourceEnd : (Number.isFinite(c.end) ? c.end : cSrcStart);
    if (sourceTime >= cSrcStart && sourceTime <= cSrcEnd) {
      const offset = sourceTime - cSrcStart;
      return parseFloat(((Number.isFinite(c.start) ? c.start : 0) + offset).toFixed(3));
    }
    return null;
  };

  // 1. Check fromIndex
  const curMapped = matchClip(clips[startIdx]);
  if (curMapped !== null) return curMapped;

  // 2. Check next clip in timeline order
  if (startIdx + 1 < clips.length) {
    const nextMapped = matchClip(clips[startIdx + 1]);
    if (nextMapped !== null) return nextMapped;
  }

  // 3. Scan forward in timeline order
  for (let i = startIdx + 2; i < clips.length; i++) {
    const mapped = matchClip(clips[i]);
    if (mapped !== null) return mapped;
  }

  // 4. Fallback: scan backward if seeked before
  for (let i = startIdx - 1; i >= 0; i--) {
    const mapped = matchClip(clips[i]);
    if (mapped !== null) return mapped;
  }

  return null;
}



/**
 * Trim a clip's start (in-point) or end (out-point).
 * Updates BOTH timeline placement and source media boundaries.
 * @param {Array} clips 
 * @param {string} clipId 
 * @param {'start'|'end'|'left'|'right'} edge 
 * @param {number} newTime - New proposed timestamp for that edge
 * @param {number} [maxSourceDuration=Infinity] - Total duration of source video file
 * @returns {Array|null}
 */
export function trimClip(clips = [], clipId, edge, newTime, maxSourceDuration = Infinity) {
  if (!Array.isArray(clips) || clips.length === 0 || !clipId) return null;
  const index = clips.findIndex((c) => c.id === clipId);
  if (index === -1) return null;

  const clip = normalizeClip(clips[index]);
  const isStart = edge === 'start' || edge === 'left';
  const MIN_CLIP_DURATION = 0.2;

  if (isStart) {
    // Trimming the left edge (in-point):
    // proposed new timeline start
    const delta = newTime - clip.start;
    const proposedTimelineStart = Math.max(0, newTime);
    const proposedSourceStart = clip.sourceStart + delta;

    // Boundary validations:
    // 1. Must leave at least MIN_CLIP_DURATION
    if (proposedTimelineStart > clip.end - MIN_CLIP_DURATION) return null;
    // 2. Source start must not be negative
    if (proposedSourceStart < 0) return null;
    // 3. Source start cannot exceed source end - MIN_CLIP_DURATION
    if (proposedSourceStart > clip.sourceEnd - MIN_CLIP_DURATION) return null;

    const updatedClip = {
      ...clip,
      start: parseFloat(proposedTimelineStart.toFixed(3)),
      sourceStart: parseFloat(proposedSourceStart.toFixed(3)),
    };

    const nextClips = [...clips];
    nextClips[index] = updatedClip;
    return nextClips;
  } else {
    // Trimming the right edge (out-point):
    // proposed new timeline end
    const delta = newTime - clip.end;
    const proposedTimelineEnd = Math.max(clip.start + MIN_CLIP_DURATION, newTime);
    const proposedSourceEnd = clip.sourceEnd + delta;

    // Boundary validations:
    // 1. Must be after start + MIN_CLIP_DURATION
    if (proposedTimelineEnd < clip.start + MIN_CLIP_DURATION) return null;
    // 2. Source end cannot exceed maximum source media duration
    if (isFinite(maxSourceDuration) && proposedSourceEnd > maxSourceDuration + 0.05) return null;
    // 3. Source end must be greater than source start + MIN_CLIP_DURATION
    if (proposedSourceEnd < clip.sourceStart + MIN_CLIP_DURATION) return null;

    const updatedClip = {
      ...clip,
      end: parseFloat(proposedTimelineEnd.toFixed(3)),
      sourceEnd: parseFloat(proposedSourceEnd.toFixed(3)),
    };

    const nextClips = [...clips];
    nextClips[index] = updatedClip;
    return nextClips;
  }
}

/**
 * Move a clip along the timeline, preserving its duration and source media in/out points.
 * @param {Array} clips 
 * @param {string} clipId 
 * @param {number} newStart - New timeline start position
 * @returns {Array|null}
 */
export function moveClip(clips = [], clipId, newStart) {
  if (!Array.isArray(clips) || clips.length === 0 || !clipId) return null;
  const index = clips.findIndex((c) => c.id === clipId);
  if (index === -1) return null;

  const clip = normalizeClip(clips[index]);
  const duration = clip.end - clip.start;
  const safeStart = Math.max(0, parseFloat(newStart.toFixed(3)));
  const safeEnd = parseFloat((safeStart + duration).toFixed(3));

  const updatedClip = {
    ...clip,
    start: safeStart,
    end: safeEnd,
    // Note: sourceStart and sourceEnd remain unchanged during move
  };

  const nextClips = [...clips];
  nextClips[index] = updatedClip;
  return nextClips;
}

/**
 * Resolve the next clip target when playback reaches the end of currentClipIdx.
 * - Contiguous next clips (nextSrcStart <= srcNow + 0.15) flow naturally with zero seek.
 * - Non-contiguous forward jumps (nextSrcStart > srcNow + 0.15) coalesce past chained
 *   degenerate non-contiguous micro-slivers (< 0.25s) so rapid back-to-back seeks
 *   cannot stall the HTML5 video decoder.
 * - Never seeks backward during forward playback.
 */
export function resolveForwardPlaybackTransition(videoClips, currentClipIdx, srcNow, realDur = 0, minMicroClipSec = 0.25) {
  if (!Array.isArray(videoClips) || currentClipIdx < 0 || currentClipIdx >= videoClips.length - 1) {
    return { action: 'end', nextClipIdx: -1, targetSrc: null, skippedMicroCount: 0 };
  }

  let nextClipIdx = currentClipIdx + 1;
  let nextClip = videoClips[nextClipIdx];
  if (!nextClip) {
    return { action: 'end', nextClipIdx: -1, targetSrc: null, skippedMicroCount: 0 };
  }

  let nextSrcStart = Number.isFinite(nextClip.sourceStart)
    ? nextClip.sourceStart
    : (Number.isFinite(nextClip.start) ? nextClip.start : 0);

  if (nextSrcStart > srcNow + 0.15) {
    let skippedMicroCount = 0;
    while (nextClipIdx < videoClips.length - 1) {
      const cand = videoClips[nextClipIdx];
      const candStart = Number.isFinite(cand?.sourceStart)
        ? cand.sourceStart
        : (Number.isFinite(cand?.start) ? cand.start : 0);
      const candEnd = Number.isFinite(cand?.sourceEnd)
        ? cand.sourceEnd
        : (Number.isFinite(cand?.end) ? cand.end : realDur);
      const candDur = candEnd - candStart;

      const after = videoClips[nextClipIdx + 1];
      const afterStart = Number.isFinite(after?.sourceStart)
        ? after.sourceStart
        : (Number.isFinite(after?.start) ? after.start : 0);

      // Coalesce ONLY if this clip is a degenerate micro-sliver (< minMicroClipSec)
      // AND the clip right after it would ALSO trigger another non-contiguous seek.
      if (candDur < minMicroClipSec && afterStart > candEnd + 0.15) {
        nextClipIdx += 1;
        nextClip = after;
        nextSrcStart = afterStart;
        skippedMicroCount += 1;
      } else {
        break;
      }
    }
    return { action: 'seek', nextClipIdx, targetSrc: nextSrcStart, skippedMicroCount };
  }

  if (nextSrcStart >= srcNow - 0.15) {
    return { action: 'flow', nextClipIdx, targetSrc: nextSrcStart, skippedMicroCount: 0 };
  }

  return { action: 'hold', nextClipIdx: currentClipIdx, targetSrc: null, skippedMicroCount: 0 };
}

/**
 * Find dialogue segments that belong to a video clip
 * @param {Object} clip - The video clip
 * @param {Array} segments - Array of dialogue segments
 * @returns {Array<number>} - Indices of associated segments in segments array
 */
export function findAssociatedSegmentIndices(clip, segments = []) {
  if (!clip || !Array.isArray(segments) || segments.length === 0) return [];
  
  const clipSourceStart = Number.isFinite(clip.sourceStart) ? clip.sourceStart : (Number.isFinite(clip.start) ? clip.start : 0);
  const clipSourceEnd = Number.isFinite(clip.sourceEnd) ? clip.sourceEnd : (Number.isFinite(clip.end) ? clip.end : clipSourceStart + 0.1);
  const clipSegIdx = Number.isFinite(clip.segmentIndex) ? clip.segmentIndex : null;
  const clipSegId = clip.segmentId !== undefined && clip.segmentId !== null && clip.segmentId !== '' ? String(clip.segmentId) : null;

  return segments.map((seg, idx) => {
    if (!seg || typeof seg !== 'object') return -1;
    // 1. Explicit clipId or canonical segmentId match (do not cross-match drifted segmentIndex when segmentId exists)
    if (seg.clipId && clip.id && String(seg.clipId) === String(clip.id)) {
      return idx;
    }
    if (clipSegId) {
      if (seg.id !== undefined && seg.id !== null && String(seg.id) === clipSegId) {
        return idx;
      }
    } else if (clipSegIdx !== null && (seg.id === clipSegIdx || seg.id === String(clipSegIdx) || (idx + 1) === clipSegIdx)) {
      return idx;
    }

    // 2. Source timestamp match (only for dialogue clips)
    if (clip.isDialogue !== false) {
      const segSourceStart = Number.isFinite(seg.sourceStartSec) 
        ? seg.sourceStartSec 
        : (Number.isFinite(seg.startSec) ? seg.startSec : parseTimeToSeconds(seg.start, idx * 4));
      
      if (segSourceStart >= clipSourceStart - 0.05 && segSourceStart < clipSourceEnd - 0.05) {
        return idx;
      }
    }

    return -1;
  }).filter(idx => idx !== -1);
}

/**
 * Synchronize dialogue segments when a video clip moves on the timeline.
 * Preserves source media anchors, relative offsets within the clip, and prevents drift.
 * 
 * @param {Object} clip - The video clip being moved
 * @param {number} newStart - The new timeline start position for the clip
 * @param {Array} segments - Array of script/dialogue segments
 * @returns {Array} - New updated segments array (or original if no associated segments)
 */
export function syncSegmentsWithMovedClip(clip, newStartOrClip, segments = []) {
  const newStart = typeof newStartOrClip === 'object' && newStartOrClip !== null
    ? newStartOrClip.start
    : newStartOrClip;
  if (!clip || !Array.isArray(segments) || segments.length === 0 || !Number.isFinite(newStart)) {
    return segments;
  }

  const associatedIndices = findAssociatedSegmentIndices(clip, segments);
  if (associatedIndices.length === 0) {
    return segments;
  }

  const oldClipStart = Number.isFinite(clip.start) ? clip.start : 0;
  const clipSourceStart = Number.isFinite(clip.sourceStart) ? clip.sourceStart : oldClipStart;
  const isRestoringToSource = Math.abs(newStart - clipSourceStart) < 0.05;

  const updatedSegments = [...segments];

  associatedIndices.forEach((segIdx) => {
    const seg = segments[segIdx];
    const origSourceStart = Number.isFinite(seg.sourceStartSec) 
      ? seg.sourceStartSec 
      : (Number.isFinite(seg.startSec) ? seg.startSec : 0);
    const origSourceEnd = Number.isFinite(seg.sourceEndSec) 
      ? seg.sourceEndSec 
      : (Number.isFinite(seg.endSec) ? seg.endSec : origSourceStart + 3.0);
    const segDur = Math.max(0.3, origSourceEnd - origSourceStart);
    const audioDur = Number.isFinite(seg.audioDurationSec) && seg.audioDurationSec > 0
      ? seg.audioDurationSec
      : (Number.isFinite(seg.audioEndSec) && Number.isFinite(seg.audioStartSec) && seg.audioEndSec > seg.audioStartSec ? seg.audioEndSec - seg.audioStartSec : segDur);

    let nextStartSec;
    let nextAudioStartSec;

    if (isRestoringToSource) {
      // Snapping back cleanly to original source media time (0 drift)
      nextStartSec = origSourceStart;
      nextAudioStartSec = origSourceStart;
    } else {
      // Offset relative to clip start
      const offsetInClip = Math.max(0, origSourceStart - clipSourceStart);
      nextStartSec = Math.max(0, parseFloat((newStart + offsetInClip).toFixed(2)));
      nextAudioStartSec = nextStartSec;
    }

    const nextEndSec = parseFloat((nextStartSec + segDur).toFixed(2));
    const nextAudioEndSec = parseFloat((nextAudioStartSec + audioDur).toFixed(2));

    updatedSegments[segIdx] = {
      ...seg,
      sourceStartSec: origSourceStart,
      sourceEndSec: origSourceEnd,
      startSec: nextStartSec,
      endSec: nextEndSec,
      audioStartSec: nextAudioStartSec,
      audioEndSec: nextAudioEndSec,
      start: formatMinSec(nextStartSec),
      end: formatMinSec(nextEndSec),
      audioStart: formatMinSec(nextAudioStartSec),
      audioEnd: formatMinSec(nextAudioEndSec),
      userShifted: true,
    };
  });

  return updatedSegments;
}



/**
 * Test if a segment matches a target identifier (by _uid, id, segmentId, or index).
 * Uses the exact predicate aligned with TimelineTracksCanvas (L246).
 *
 * @param {Object} seg - Segment object
 * @param {string|number} key - Identifier to match (_uid, id, segmentId, or index)
 * @param {number} [idx] - 0-based array index of the segment
 * @returns {boolean}
 */
export function isSegmentMatch(seg, key, idx) {
  if (key === null || key === undefined || !seg) return false;
  const keyStr = String(key).trim();
  // 1. Direct _uid match
  if (seg._uid && String(seg._uid) === keyStr) return true;
  // 2. Direct id match or index match if id not set
  if (seg.id !== undefined && seg.id !== null) {
    if (String(seg.id) === keyStr) return true;
  } else if (typeof idx === 'number' && Number(key) === idx) {
    return true;
  }
  // 3. SegmentId match
  if (seg.segmentId !== undefined && seg.segmentId !== null && String(seg.segmentId) === keyStr) {
    return true;
  }
  // 4. Index match fallback when key is numeric
  if (typeof idx === 'number' && (Number(key) === idx || keyStr === String(idx))) {
    return true;
  }
  return false;
}

/**
 * Find the index of a segment matching key (_uid, id, segmentId, or numeric index).
 *
 * @param {Array} segments
 * @param {string|number} key
 * @returns {number} Index of segment or -1
 */
export function findSegmentIndex(segments, key) {
  if (!Array.isArray(segments) || segments.length === 0 || key === null || key === undefined) {
    return -1;
  }
  const keyStr = String(key).trim();
  // 1. First priority: Match by unique identifiers (_uid, id, segmentId)
  let targetIndex = segments.findIndex((s) => {
    if (s._uid && String(s._uid) === keyStr) return true;
    if (s.id !== undefined && s.id !== null && String(s.id) === keyStr) return true;
    if (s.segmentId !== undefined && s.segmentId !== null && String(s.segmentId) === keyStr) return true;
    return false;
  });

  // 2. Second priority: If key was passed as a number, check 0-based array index
  if (targetIndex === -1 && typeof key === 'number' && !isNaN(key)) {
    if (key >= 0 && key < segments.length) {
      targetIndex = key;
    }
  }

  // 3. Third priority: String numeric index fallback
  if (targetIndex === -1 && /^\d+$/.test(keyStr)) {
    const num = parseInt(keyStr, 10);
    if (num >= 0 && num < segments.length) {
      targetIndex = num;
    }
  }

  return targetIndex;
}



/**
 * Bridge / close eligible gaps between video clips by shifting subsequent clips left.
 * Preserves source media in/out points.
 * @param {Array} clips 
 * @param {number} [maxGapThreshold=Infinity] - Max gap duration in seconds to close
 * @returns {Array}
 */
export function bridgeClipGaps(clips = [], maxGapThreshold = Infinity) {
  if (!Array.isArray(clips) || clips.length === 0) return [];
  const sorted = [...clips].sort((a, b) => a.start - b.start);

  // Snap first clip to 0 if there is a leading gap at the start of the timeline!
  const leadOffset = sorted[0].start > 0.04 ? sorted[0].start : 0;
  const firstDur = sorted[0].end - sorted[0].start;
  const firstStart = Math.max(0, parseFloat((sorted[0].start - leadOffset).toFixed(3)));
  const bridged = [{
    ...sorted[0],
    start: firstStart,
    end: parseFloat((firstStart + firstDur).toFixed(3)),
  }];

  for (let i = 1; i < sorted.length; i++) {
    const prev = bridged[i - 1];
    const curr = sorted[i];
    const shiftedCurrStart = Math.max(0, curr.start - leadOffset);
    const gap = shiftedCurrStart - prev.end;

    if (gap > 0.04 && gap <= maxGapThreshold) {
      // Shift current clip to touch previous clip's end
      const dur = curr.end - curr.start;
      const newStart = prev.end;
      const newEnd = parseFloat((newStart + dur).toFixed(3));
      bridged.push({
        ...curr,
        start: newStart,
        end: newEnd,
      });
    } else {
      const dur = curr.end - curr.start;
      bridged.push({
        ...curr,
        start: shiftedCurrStart,
        end: parseFloat((shiftedCurrStart + dur).toFixed(3)),
      });
    }
  }

  // Strip segmentId and segmentIndex from any Gap clip in bridged
  return bridged.map((c) => {
    const isGap = c.name === 'Gap' || c.isDialogue === false || (c.id && String(c.id).startsWith('clip-gap'));
    if (isGap) {
      const copy = { ...c };
      delete copy.segmentId;
      delete copy.segmentIndex;
      return copy;
    }
    return c;
  });
}

/**
 * Auto-split video track into separate clips matching each dialogue/subtitle segment (CapCut style)
 * Assigns valid sourceStart and sourceEnd for each clip.
 * @param {Array} segments - Array of script segments with start/end
 * @param {number} totalDuration - Total video duration in seconds
 * @param {string} [videoName='Video'] - Original video name
 * @returns {Array} - Array of split video clips
 */
export function autoSplitVideoBySegments(segments = [], totalDuration = 0, _videoName = 'Video') {
  if (!segments || segments.length === 0 || totalDuration <= 0) return [];

  // Parse segments into sorted numeric intervals (prioritizing canonical numeric seconds)
  const intervals = segments.map((seg, idx) => {
    if (!seg || typeof seg !== 'object') return { start: 0, end: 0 };
    const rawStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
      ? seg.audioStartSec
      : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
          ? seg.startSec
          : parseTimeToSeconds(seg.audioStart ?? seg.start, idx * 3.5));
    const rawEnd = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec))
      ? seg.audioEndSec
      : ((typeof seg.endSec === 'number' && !isNaN(seg.endSec))
          ? seg.endSec
          : parseTimeToSeconds(seg.audioEnd ?? seg.end, rawStart + 3.0));
    const start = Math.max(0, Math.min(totalDuration, rawStart));
    const end = Math.max(start + 0.3, Math.min(totalDuration, rawEnd));

    const canonicalNum = seg.segmentId ?? seg.id ?? (idx + 1);

    return {
      start: parseFloat(start.toFixed(2)),
      end: parseFloat(end.toFixed(2)),
      speaker: seg.speaker || `Line #${canonicalNum}`,
      khmer: seg.khmer || '',
      index: canonicalNum,
      id: seg.id ?? canonicalNum,
    };
  }).filter((s) => s.end > s.start);

  if (intervals.length === 0) return [];

  const sortedIntervals = [...intervals].sort((a, b) => a.start - b.start);
  const clips = [];
  let curTime = 0;

  sortedIntervals.forEach((it, idx) => {
    // If dialogue overlaps into previous clip (it.start < curTime):
    // In video editing on a single track, dialogue clip N cuts to dialogue clip N+1 when speaker N+1 begins.
    // Clamp the previous clip's end to it.start so video cuts cleanly at dialogue onset with 0 overlap.
    if (it.start < curTime) {
      const prevClip = clips[clips.length - 1];
      if (prevClip) {
        const adjustedEnd = Math.max(prevClip.start + 0.2, it.start);
        prevClip.end = parseFloat(adjustedEnd.toFixed(2));
        prevClip.sourceEnd = parseFloat(adjustedEnd.toFixed(2));
        curTime = adjustedEnd;
      }
    }

    // Create a Gap clip for ANY positive space before this dialogue start (no 0.15s absorption)
    // so every dialogue clip begins cleanly at its own exact start with zero leftover head.
    const gapStart = parseFloat(curTime.toFixed(2));
    const targetStart = parseFloat(it.start.toFixed(2));
    if (targetStart > gapStart) {
      const gapClip = {
        id: `clip-gap-${Date.now()}-${idx}`,
        trackRow: 0,
        trackId: 'video-1',
        start: gapStart,
        end: targetStart,
        sourceStart: gapStart,
        sourceEnd: targetStart,
        name: 'Gap',
        isDialogue: false,
        isMuted: false,
      };
      delete gapClip.segmentId;
      delete gapClip.segmentIndex;
      clips.push(gapClip);
      curTime = targetStart;
    }

    const clipStart = parseFloat(curTime.toFixed(2));
    const nextIt = sortedIntervals[idx + 1];
    let rawClipEnd = it.end;
    // If the next speaker interrupts / overlaps before current speaker finishes:
    if (nextIt && nextIt.start < rawClipEnd) {
      rawClipEnd = Math.max(clipStart + 0.2, nextIt.start);
    }
    const clipEnd = parseFloat(Math.min(totalDuration, Math.max(clipStart + 0.2, rawClipEnd)).toFixed(2));
    if (clipEnd <= clipStart) {
      return;
    }

    // Video clip matching this dialogue line (Auto-Cut only cuts — never mutes)
    clips.push({
      id: `clip-seg-${Date.now()}-${idx}`,
      trackRow: 0,
      trackId: 'video-1',
      start: clipStart,
      end: clipEnd,
      sourceStart: clipStart,
      sourceEnd: clipEnd,
      name: `#${it.index} ${it.speaker}`,
      isDialogue: true,
      segmentIndex: it.index,
      segmentId: it.id || it.index,
      isMuted: false,
    });

    curTime = clipEnd;
  });

  // Outro clip if video continues past last segment
  const outroStart = parseFloat(curTime.toFixed(2));
  const outroEnd = parseFloat(totalDuration.toFixed(2));
  if (outroEnd > outroStart) {
    const outroClip = {
      id: `clip-outro-${Date.now()}`,
      trackRow: 0,
      trackId: 'video-1',
      start: outroStart,
      end: outroEnd,
      sourceStart: outroStart,
      sourceEnd: outroEnd,
      name: 'Outro',
      isDialogue: false,
      isMuted: false,
    };
    delete outroClip.segmentId;
    delete outroClip.segmentIndex;
    clips.push(outroClip);
  }

  return clips;
}

/**
 * Preserves segment identifiers and fills missing IDs while ensuring React keys exist
 */
export function sanitizeScriptData(scriptData) {
  if (!scriptData) return scriptData;
  if (!Array.isArray(scriptData.segments)) return scriptData;
  const sanitizedSegments = scriptData.segments
    .filter((seg) => seg && typeof seg === 'object')
    .map((seg, idx) => {
      const cn = (seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || seg.chinese || '').trim();
      const km = resolveCanonicalKhmerText(seg);
      const cleanSeg = stripBlockedGrandparentPronounMeta(seg);
      const hasAnyKhmerField =
        cleanSeg.khmer !== undefined ||
        cleanSeg.khmerText !== undefined ||
        cleanSeg.khmerTranslatedText !== undefined ||
        cleanSeg.textKh !== undefined ||
        cleanSeg.khmer_dialogue !== undefined;
      return {
        ...cleanSeg,
        id: cleanSeg.id ?? cleanSeg.segmentId ?? idx + 1,
        segmentId: cleanSeg.segmentId ?? cleanSeg.id ?? idx + 1,
        chineseText: cn,
        originalChineseText: cn,
        originalText: cn,
        original: cn,
        ...(hasAnyKhmerField ? {
          khmer: km,
          khmerText: km,
          khmerTranslatedText: km,
          textKh: km,
        } : {}),
        _uid: cleanSeg._uid || `seg_${idx + 1}_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
      };
    });
  return {
    ...scriptData,
    segments: sanitizedSegments,
  };
}

/**
 * Deterministically resolves the dialogue segment at a target timeline time.
 * Uses half-open interval [start, end) to strictly prevent boundary collisions between adjacent segments.
 * Returns null if targetTime falls in a gap (silence) between segments.
 */
/**
 * Resolve the active timeline [start, end] bounds for a dialogue segment.
 * Prioritizes placed voice-clip timing (`audioStartSec` + speed-aware duration / `audioEndSec`)
 * so playhead auto-follow matches the rendered VOICE clip and Auto-Fit/Auto-Align placements,
 * with full fallback to `startSec` / `endSec` for text-only or pre-TTS segments.
 *
 * @param {Object} seg
 * @returns {{ start: number, end: number }}
 */
export function resolveSegmentTimeBounds(seg) {
  if (!seg || typeof seg !== 'object') return { start: 0, end: 0 };

  const start = (typeof seg.audioStartSec === 'number' && Number.isFinite(seg.audioStartSec))
    ? seg.audioStartSec
    : ((typeof seg.startSec === 'number' && Number.isFinite(seg.startSec))
      ? seg.startSec
      : (parseTimeToSeconds ? parseTimeToSeconds(seg.audioStart ?? seg.start ?? seg.startTime, 0) : 0));

  const audioEnd = (typeof seg.audioEndSec === 'number' && Number.isFinite(seg.audioEndSec) && seg.audioEndSec > start)
    ? seg.audioEndSec
    : NaN;
  const slotEnd = (typeof seg.endSec === 'number' && Number.isFinite(seg.endSec) && seg.endSec > start)
    ? seg.endSec
    : (parseTimeToSeconds ? parseTimeToSeconds(seg.end ?? seg.endTime, NaN) : NaN);

  if (seg.userTrimmed && Number.isFinite(audioEnd)) {
    return { start, end: audioEnd };
  }

  const playableDur = getSegmentTimelineDuration(seg, 0);
  if (Number.isFinite(playableDur) && playableDur > 0) {
    return { start, end: parseFloat((start + playableDur).toFixed(3)) };
  }

  if (Number.isFinite(audioEnd)) {
    return { start, end: audioEnd };
  }
  if (Number.isFinite(slotEnd) && slotEnd > start) {
    return { start, end: slotEnd };
  }

  const fallbackDur = (typeof seg.duration === 'number' && Number.isFinite(seg.duration) && seg.duration > 0)
    ? seg.duration
    : getSegmentAudioDuration(seg, 2.5);
  return { start, end: parseFloat((start + Math.max(0.1, fallbackDur)).toFixed(3)) };
}

export function resolveSegmentAtTime(segments, targetTime) {
  if (!Array.isArray(segments) || segments.length === 0 || !Number.isFinite(targetTime)) return null;

  // Find segments where targetTime is within active timeline [start, end)
  const matches = segments.filter((seg) => {
    if (!seg || typeof seg !== 'object') return false;
    const { start: s, end: e } = resolveSegmentTimeBounds(seg);

    // Half-open interval: s <= targetTime < e (boundary edge belongs to subsequent segment)
    return targetTime >= s && targetTime < (e - 0.001);
  });

  if (matches.length > 0) {
    // If overlaps exist, select the segment with latest start time
    return matches.reduce((latest, s) => {
      const sStart = resolveSegmentTimeBounds(s).start;
      const latestStart = resolveSegmentTimeBounds(latest).start;
      return sStart >= latestStart ? s : latest;
    }, matches[0]);
  }

  // Fallback for exact terminal boundary of the very last segment
  const lastMatch = segments.find((seg) => {
    if (!seg || typeof seg !== 'object') return false;
    const { start: s, end: e } = resolveSegmentTimeBounds(seg);
    return Math.abs(targetTime - e) <= 0.015 && targetTime >= s;
  });

  return lastMatch || null;
}

/**
 * Resolve the exact timeline start timestamp (in seconds) of a segment's VOICE clip.
 * Matches VOICE track rendering priority: audioStartSec -> startSec -> parsed string start -> fallback idx * 4.
 *
 * @param {Object} seg
 * @param {number} [idx=0]
 * @returns {number} Non-negative start seconds
 */
export function resolveVoiceClipStartSec(seg, idx = 0) {
  if (!seg || typeof seg !== 'object') return 0;
  const safeIdx = Number.isFinite(idx) && idx >= 0 ? idx : 0;
  if (typeof seg.audioStartSec === 'number' && Number.isFinite(seg.audioStartSec)) {
    return Math.max(0, seg.audioStartSec);
  }
  if (typeof seg.startSec === 'number' && Number.isFinite(seg.startSec)) {
    return Math.max(0, seg.startSec);
  }
  const rawStr = seg.audioStart ?? seg.start ?? seg.startTime;
  return Math.max(0, parseTimeToSeconds(rawStr, safeIdx * 4));
}

/**
 * Computes the horizontal scrollLeft needed to center a timeline timestamp inside the track viewport.
 * Matches TimelineEditor viewport geometry (including sticky track header offset).
 *
 * @param {number} timeSec
 * @param {number} pixelsPerSecond
 * @param {number} clientWidth
 * @param {number} [trackHeaderWidth=112]
 * @returns {number}
 */
export function computeTimelineScrollForTime(timeSec, pixelsPerSecond, clientWidth, trackHeaderWidth = 112) {
  const safeTime = Number.isFinite(timeSec) ? Math.max(0, timeSec) : 0;
  const safePps = Number.isFinite(pixelsPerSecond) && pixelsPerSecond > 0 ? pixelsPerSecond : 45;
  const safeWidth = Number.isFinite(clientWidth) && clientWidth > 0 ? clientWidth : 0;
  if (safeWidth <= 0) return 0;

  const playheadAbsoluteX = safeTime * safePps + trackHeaderWidth;
  const centerThreshold = safeWidth / 2;
  return playheadAbsoluteX > centerThreshold
    ? Math.max(0, Math.round(playheadAbsoluteX - centerThreshold))
    : 0;
}

/**
 * Voice clips can ONLY ever be dropped onto voice lanes — NEVER onto video, subtitle, or BGM tracks.
 *
 * @param {string|null|undefined} targetTrackType
 * @returns {boolean}
 */
export function isVoiceDropTargetAllowed(targetTrackType) {
  return String(targetTrackType || '').toLowerCase() === 'voice';
}

/**
 * Clamp a dragged voice clip's vertical translateY offset strictly within the voice lanes area
 * (from the top voice lane `voice_0` down to the bottom voice lane).
 * Prevents the dragged clip preview/ghost from ever overlapping the VIDEO track above
 * or non-voice tracks below.
 *
 * @param {Object} params
 * @returns {{ clampedY: number, minDeltaY: number, maxDeltaY: number }}
 */
export function clampVoiceDragY({
  deltaY = 0,
  curRow = 0,
  voiceRowCount = 2,
  laneHeight = 48,
  firstLaneTop = null,
  lastLaneTop = null,
  originLaneTop = null,
} = {}) {
  const safeRow = Math.max(0, Number.isFinite(curRow) ? Math.floor(curRow) : 0);
  const safeRowCount = Math.max(2, Number.isFinite(voiceRowCount) ? Math.floor(voiceRowCount) : 2);
  const safeLaneHeight = Number.isFinite(laneHeight) && laneHeight > 0 ? laneHeight : 48;
  const safeDeltaY = Number.isFinite(deltaY) ? deltaY : 0;

  const hasDomTops = Number.isFinite(firstLaneTop) && Number.isFinite(originLaneTop);
  const minDeltaY = hasDomTops
    ? Math.min(0, Math.round(firstLaneTop - originLaneTop))
    : -(safeRow * safeLaneHeight);

  const hasDomBottom = Number.isFinite(lastLaneTop) && Number.isFinite(originLaneTop);
  const maxDeltaY = hasDomBottom
    ? Math.max(0, Math.round(lastLaneTop - originLaneTop))
    : Math.max(0, (safeRowCount - 1 - safeRow) * safeLaneHeight);

  const clampedY = Math.max(minDeltaY, Math.min(maxDeltaY, safeDeltaY));
  return { clampedY, minDeltaY, maxDeltaY };
}

/**
 * Resolve the target VOICE lane index for a voice clip drag/drop.
 * - The VIDEO track is NEVER a valid drop target for a voice clip.
 * - Any upward drag past the top voice lane (`voice_0`) is clamped to `0`.
 * - Normal voice-to-voice lane moves resolve cleanly across all available voice lanes.
 *
 * @param {Object} params
 * @returns {number}
 */
export function resolveVoiceDropRow({
  pointerLaneType = null,
  pointerLaneRow = null,
  pointerClientY = null,
  firstLaneTop = null,
  lastLaneBottom = null,
  deltaY = 0,
  curRow = 0,
  voiceRowCount = 2,
  laneHeight = 48,
} = {}) {
  const safeRow = Math.max(0, Number.isFinite(curRow) ? Math.floor(curRow) : 0);
  const maxRow = Math.max(1, (Number.isFinite(voiceRowCount) ? Math.floor(voiceRowCount) : 2) - 1);
  const safeLaneHeight = Number.isFinite(laneHeight) && laneHeight > 0 ? laneHeight : 48;
  const safeDeltaY = Number.isFinite(deltaY) ? deltaY : 0;

  if (isVoiceDropTargetAllowed(pointerLaneType) && Number.isFinite(pointerLaneRow) && pointerLaneRow >= 0) {
    return Math.min(maxRow, Math.max(0, Math.floor(pointerLaneRow)));
  }

  // Pointer dragged above the top voice lane (e.g. over VIDEO track or ruler) -> clamp to top voice lane (0)
  if (Number.isFinite(pointerClientY) && Number.isFinite(firstLaneTop) && pointerClientY < firstLaneTop) {
    return 0;
  }

  // Pointer dragged below the bottom voice lane -> clamp to bottom available voice lane
  if (Number.isFinite(pointerClientY) && Number.isFinite(lastLaneBottom) && pointerClientY > lastLaneBottom) {
    return maxRow;
  }

  if (safeDeltaY < -20) {
    const rowShift = Math.min(-1, Math.round(safeDeltaY / safeLaneHeight));
    return Math.max(0, safeRow + rowShift);
  }
  if (safeDeltaY > 20) {
    const rowShift = Math.max(1, Math.round(safeDeltaY / safeLaneHeight));
    return Math.min(maxRow, safeRow + rowShift);
  }
  return Math.min(maxRow, safeRow);
}

const VOICE_SNAP_EPS = 0.002;
const VOICE_PLAYHEAD_ORIGIN_EPS = 0.05; // > 1-2 video frames (~16-33ms) so <video> seek jitter on mousedown never traps tail snap
const VOICE_DRAG_DEADZONE_PX = 3;

/**
 * Determine whether a script segment is an actually rendered voice clip on the timeline
 * that should participate in drag collision bounds / magnetic snapping.
 * Skips audio-less, skipped, subtitle-only, silent-scene, muted, or hidden segments
 * so they never act as invisible brick walls on VOICE 1 / VOICE 2.
 */
export function isRenderedVoiceCollisionSegment(seg, hasAnyAudioRef = false) {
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
  const hasExplicitAudioField = Boolean(
    'audioUrl' in seg || 'audioPath' in seg || 'audioFile' in seg
  );
  const hasAudioRef = Boolean(
    (typeof seg.audioUrl === 'string' && seg.audioUrl.trim()) ||
    (typeof seg.audioPath === 'string' && seg.audioPath.trim()) ||
    (typeof seg.audioFile === 'string' && seg.audioFile.trim())
  );
  if (hasAnyAudioRef || hasExplicitAudioField) {
    return hasAudioRef;
  }
  return true;
}

export function hasAnyRenderedVoiceAudio(scriptSegments = []) {
  if (!Array.isArray(scriptSegments)) return false;
  return scriptSegments.some((s) => Boolean(
    s && (
      (typeof s.audioUrl === 'string' && s.audioUrl.trim()) ||
      (typeof s.audioPath === 'string' && s.audioPath.trim()) ||
      (typeof s.audioFile === 'string' && s.audioFile.trim())
    )
  ));
}

/**
 * Resolve the canonical effective [start, end] range of a rendered VOICE clip on the timeline.
 * Uses the actual speed-adjusted & trimmed rendered duration (never stale un-scaled
 * rawAudioDuration, stale endSec, or stale pre-Auto-Fit audioEndSec) so lane allocation,
 * Track 1 collision clamping, and Track 2 -> Track 1 drops match what is rendered on screen.
 *
 * @param {Object} seg
 * @param {number} [idx=0]
 * @returns {{ start: number, end: number }}
 */
export function resolveVoiceSegmentEffectiveRange(seg, idx = 0) {
  return resolveVoiceSegmentBounds(seg, idx);
}

export function allocateVoiceSegmentRows(segments = []) {
  const rowEndTimes = {};
  const hasAnyAudioRef = hasAnyRenderedVoiceAudio(segments);

  return segments.map((seg, idx) => {
    if (!isRenderedVoiceCollisionSegment(seg, hasAnyAudioRef)) {
      return (typeof seg?.trackRow === 'number' && seg.trackRow >= 0) ? seg.trackRow : 0;
    }

    const { start, end } = resolveVoiceSegmentEffectiveRange(seg, idx);
    if ((typeof seg.trackRow === 'number' && seg.userShifted) || (seg.trackRow === 0 && seg.autoFitStatus)) {
      const row = Math.max(0, seg.trackRow);
      rowEndTimes[row] = Math.max(rowEndTimes[row] || 0, end);
      return row;
    }

    let targetRow = 0;
    while (rowEndTimes[targetRow] !== undefined && start < rowEndTimes[targetRow] - 0.08 && targetRow < 3) {
      targetRow++;
    }
    rowEndTimes[targetRow] = Math.max(rowEndTimes[targetRow] || 0, end);
    return targetRow;
  });
}

function defaultResolveSegmentRange(seg, idx) {
  return resolveVoiceSegmentEffectiveRange(seg, idx);
}

function collectTargetLaneRanges(scriptSegments, segmentRows, targetRow, draggedIndex, resolveRange) {
  const ranges = [];
  const hasAnyAudioRef = hasAnyRenderedVoiceAudio(scriptSegments);
  for (let i = 0; i < scriptSegments.length; i++) {
    if (i === draggedIndex) continue;
    const other = scriptSegments[i];
    if (!isRenderedVoiceCollisionSegment(other, hasAnyAudioRef)) continue;
    const otherRow = segmentRows[i] ?? (other.trackRow || 0);
    if (otherRow !== targetRow) continue;
    const range = resolveRange(other, i);
    if (range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start) {
      ranges.push({ start: range.start, end: range.end });
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  return ranges;
}

function overlapsLaneRanges(ranges, start, end) {
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (Math.max(start, r.start) < Math.min(end, r.end) - VOICE_SNAP_EPS) {
      return true;
    }
  }
  return false;
}

function computeSameLaneBounds(targetRanges, origStart, origEnd) {
  const clipDur = Math.max(0.05, origEnd - origStart);
  let strictPrevBound = 0;
  let strictNextBound = Infinity;
  let hasPrevVoice = false;

  let overlapPrevBound = 0;
  let overlapNextBound = Infinity;
  let hasOverlapPrev = false;
  let hasOverlapNext = false;
  const origMid = (origStart + origEnd) / 2;

  for (let i = 0; i < targetRanges.length; i++) {
    const range = targetRanges[i];
    if (range.end <= origStart + 0.05) {
      if (!hasPrevVoice || range.end > strictPrevBound) {
        strictPrevBound = range.end;
        hasPrevVoice = true;
      }
    } else if (range.start >= origEnd - 0.05) {
      if (range.start < strictNextBound) strictNextBound = range.start;
    } else {
      const rangeMid = (range.start + range.end) / 2;
      if (range.start < origStart && rangeMid <= origMid) {
        if (!hasOverlapPrev || range.end > overlapPrevBound) {
          overlapPrevBound = range.end;
          hasOverlapPrev = true;
        }
      } else if (range.end > origEnd && rangeMid > origMid) {
        if (!hasOverlapNext || range.start < overlapNextBound) {
          overlapNextBound = range.start;
          hasOverlapNext = true;
        }
      }
    }
  }

  let prevBound = strictPrevBound;
  let nextBound = strictNextBound;

  // Only tighten bounds using pre-existing overlapping clips if it never inverts [prevBound, nextBound - clipDur]
  // and never freezes a clip in place (always lets user drag smoothly away into open space).
  const candidatePrev = hasOverlapPrev ? Math.max(strictPrevBound, overlapPrevBound) : strictPrevBound;
  const candidateNext = hasOverlapNext ? Math.min(strictNextBound, overlapNextBound) : strictNextBound;

  const canFitWithBoth = candidateNext === Infinity || (candidatePrev <= candidateNext - clipDur + VOICE_SNAP_EPS);
  if (canFitWithBoth) {
    prevBound = candidatePrev;
    nextBound = candidateNext;
    if (hasOverlapPrev) hasPrevVoice = true;
  } else if (hasOverlapNext && !hasOverlapPrev && strictPrevBound <= candidateNext - clipDur + VOICE_SNAP_EPS) {
    nextBound = candidateNext;
  } else if (hasOverlapPrev && !hasOverlapNext && (strictNextBound === Infinity || candidatePrev <= strictNextBound - clipDur + VOICE_SNAP_EPS)) {
    prevBound = candidatePrev;
    hasPrevVoice = true;
  }

  // Final anti-lock guard: never return inverted bounds that prevent horizontal movement
  if (nextBound !== Infinity && prevBound > nextBound - clipDur + VOICE_SNAP_EPS) {
    prevBound = strictPrevBound;
    nextBound = strictNextBound;
    if (nextBound !== Infinity && prevBound > nextBound - clipDur + VOICE_SNAP_EPS) {
      nextBound = Infinity;
    }
  }

  return { prevBound, nextBound, hasPrevVoice };
}

function resolveCrossLaneBoundsAndClamp(targetRanges, proposedStart, clipDur) {
  const safeProposed = Math.max(0, Number.isFinite(proposedStart) ? proposedStart : 0);
  if (!Array.isArray(targetRanges) || targetRanges.length === 0) {
    return { clampedStart: safeProposed, prevBound: 0, nextBound: Infinity, overlapped: false };
  }

  // Build merged free gaps on [0, Infinity) that can hold clipDur without overlapping any target range
  const fittingGaps = [];
  let cursor = 0;
  for (let i = 0; i < targetRanges.length; i++) {
    const r = targetRanges[i];
    if (r.start > cursor) {
      const gapStart = cursor;
      const gapEnd = r.start;
      if ((gapEnd - gapStart) >= clipDur - VOICE_SNAP_EPS) {
        fittingGaps.push({ start: gapStart, end: gapEnd });
      }
    }
    if (r.end > cursor) cursor = r.end;
  }
  fittingGaps.push({ start: cursor, end: Infinity });

  // Already sits inside a non-overlapping free gap -> clamp strictly within [gap.start, gap.end - clipDur] to prevent 1-2ms edge bleed
  for (let i = 0; i < fittingGaps.length; i++) {
    const gap = fittingGaps[i];
    const fitsLeft = safeProposed >= gap.start - VOICE_SNAP_EPS;
    const fitsRight = gap.end === Infinity || (safeProposed + clipDur) <= gap.end + VOICE_SNAP_EPS;
    if (fitsLeft && fitsRight) {
      const maxInGap = gap.end === Infinity ? Infinity : Math.max(gap.start, gap.end - clipDur);
      const exactStart = parseFloat(Math.max(gap.start, Math.min(safeProposed, maxInGap)).toFixed(3));
      return {
        clampedStart: exactStart,
        prevBound: gap.start,
        nextBound: gap.end,
        overlapped: false,
      };
    }
  }

  // Proposed position overlaps an existing clip on targetRow -> clamp to nearest non-overlapping slot
  let bestGap = fittingGaps[fittingGaps.length - 1];
  let bestStart = Math.max(bestGap.start, safeProposed);
  let bestDist = Math.abs(bestStart - safeProposed);
  for (let i = 0; i < fittingGaps.length; i++) {
    const gap = fittingGaps[i];
    const candStart = gap.end === Infinity
      ? Math.max(gap.start, safeProposed)
      : Math.max(gap.start, Math.min(safeProposed, gap.end - clipDur));
    const dist = Math.abs(candStart - safeProposed);
    if (dist < bestDist - VOICE_SNAP_EPS || (Math.abs(dist - bestDist) <= VOICE_SNAP_EPS && candStart > bestStart)) {
      bestDist = dist;
      bestStart = Math.max(0, candStart);
      bestGap = gap;
    }
  }

  return {
    clampedStart: parseFloat(bestStart.toFixed(3)),
    prevBound: bestGap.start,
    nextBound: bestGap.end,
    overlapped: true,
  };
}

function isHorizontalDragInDeadzone({
  deltaX,
  hasMovedHorizontally,
  isSameLane,
  proposedStart,
  origStart,
  safePps,
}) {
  if (hasMovedHorizontally === false) return true;
  if (hasMovedHorizontally === true) return false;
  if (typeof deltaX === 'number' && Number.isFinite(deltaX)) {
    return Math.abs(deltaX) < VOICE_DRAG_DEADZONE_PX;
  }
  if (isSameLane) {
    return Math.abs(proposedStart - origStart) * safePps < VOICE_DRAG_DEADZONE_PX;
  }
  return false;
}

function isSnapCandidateSafe({ candStart, clipDur, isSameLane, prevBound, nextBound, targetRanges }) {
  if (!Number.isFinite(candStart) || candStart < -VOICE_SNAP_EPS) return false;
  const safeStart = Math.max(0, candStart);
  const safeEnd = safeStart + clipDur;
  if (isSameLane) {
    if (safeStart < prevBound - VOICE_SNAP_EPS) return false;
    if (nextBound !== Infinity && safeEnd > nextBound + VOICE_SNAP_EPS) return false;
  }
  return !overlapsLaneRanges(targetRanges, safeStart, safeEnd);
}

function pickBestSafeSnapCandidate({
  origStart,
  origEnd,
  clipDur,
  rawProposedStart,
  isSameLane,
  prevBound,
  nextBound,
  targetRanges,
  snapThreshold,
  currentLiveTime,
}) {
  const rawProposedEnd = rawProposedStart + clipDur;
  let bestDist = snapThreshold;
  let bestMatch = null;

  const tryCandidate = (candStart, snapTarget, dist) => {
    if (!(dist < bestDist)) return;
    if (!isSnapCandidateSafe({ candStart, clipDur, isSameLane, prevBound, nextBound, targetRanges })) {
      return;
    }
    const safeStart = Math.max(0, candStart);
    bestDist = dist;
    bestMatch = { newStart: safeStart, newEnd: safeStart + clipDur, snapTime: snapTarget };
  };

  // 1. Timeline origin (0.0s) — never yank back to 0 when dragging right away from 0
  const distZero = Math.abs(rawProposedStart);
  const pullingAwayFromZero = isSameLane && rawProposedStart > origStart && distZero > Math.abs(origStart);
  if (!pullingAwayFromZero) {
    tryCandidate(0, 0, distZero);
  }

  // 2. Playhead — ONLY snap when actively dragging CLOSER to playhead & non-overlapping on targetRow.
  // Skip when playhead sits at origStart (auto-seeked on mousedown) so dragging left never snaps the clip's tail
  // back to its own previous start position (e.g. 00:30.0).
  const isPlayheadAtDragOrigin =
    typeof currentLiveTime === 'number' &&
    Number.isFinite(currentLiveTime) &&
    Math.abs(currentLiveTime - origStart) <= VOICE_PLAYHEAD_ORIGIN_EPS;
  if (typeof currentLiveTime === 'number' && Number.isFinite(currentLiveTime) && currentLiveTime >= 0 && !isPlayheadAtDragOrigin) {
    const origDistStart = Math.abs(origStart - currentLiveTime);
    const distStart = Math.abs(rawProposedStart - currentLiveTime);
    if (distStart < origDistStart - VOICE_SNAP_EPS) {
      tryCandidate(currentLiveTime, currentLiveTime, distStart);
    }
    const origDistEnd = Math.abs(origEnd - currentLiveTime);
    const distEnd = Math.abs(rawProposedEnd - currentLiveTime);
    if (distEnd < origDistEnd - VOICE_SNAP_EPS) {
      tryCandidate(currentLiveTime - clipDur, currentLiveTime, distEnd);
    }
  }

  // 3. Adjacent VOICE clip edges on targetRow (strictly non-overlapping, never pulls backwards onto a neighbor)
  for (let i = 0; i < targetRanges.length; i++) {
    const range = targetRanges[i];

    // Snap dragged start to other clip's end (flush right of previous clip)
    const distStartToEnd = Math.abs(rawProposedStart - range.end);
    const pullingAwayFromPrev =
      isSameLane &&
      rawProposedStart > origStart &&
      origStart >= range.end - VOICE_SNAP_EPS &&
      distStartToEnd > Math.abs(origStart - range.end);
    if (!pullingAwayFromPrev) {
      tryCandidate(range.end, range.end, distStartToEnd);
    }

    // Snap dragged end to other clip's start (ONLY if range.start - clipDur doesn't overlap any clip on targetRow)
    const distEndToStart = Math.abs(rawProposedEnd - range.start);
    const pullingAwayFromNext =
      isSameLane &&
      rawProposedEnd < origEnd &&
      origEnd <= range.start + VOICE_SNAP_EPS &&
      distEndToStart > Math.abs(origEnd - range.start);
    if (!pullingAwayFromNext) {
      tryCandidate(range.start - clipDur, range.start, distEndToStart);
    }
  }

  return bestMatch;
}

/**
 * Compute dragged VOICE clip horizontal position and magnetic snap time.
 * Snap targets are STRICTLY other VOICE clips (`scriptSegments`) — NEVER video clips or video boundaries.
 * Enforces deadzone/click guard, strict no-overlap snapping on both same-lane and cross-lane drags,
 * and playhead approach safety so clips never jump backwards into an overlap.
 *
 * @param {Object} params
 * @returns {{ newStart: number, newEnd: number, snapTime: number|null, prevBound: number, nextBound: number }}
 */
export function computeVoiceDragPosition({
  origStart = 0,
  origEnd = 0,
  proposedStart = 0,
  draggedIndex = -1,
  curRow = 0,
  targetRow = 0,
  scriptSegments = [],
  segmentRows = [],
  getSegEffectiveRange = null,
  snappingEnabled = true,
  shiftKey = false,
  pps = 45,
  currentLiveTime = null,
  deltaX = null,
  hasMovedHorizontally = null,
  bypassedViaOtherLane = false,
} = {}) {
  const safeOrigStart = Math.max(0, Number.isFinite(origStart) ? origStart : 0);
  const clipDur = Math.max(0.05, (Number.isFinite(origEnd) ? origEnd : safeOrigStart) - safeOrigStart);
  const safeOrigEnd = safeOrigStart + clipDur;
  const safePps = Number.isFinite(pps) && pps > 0 ? pps : 45;
  const isSameLane = targetRow === curRow;
  const useSameLaneBounds = isSameLane && !bypassedViaOtherLane;

  const rawProposed = Math.max(0, Number.isFinite(proposedStart) ? proposedStart : safeOrigStart);
  const inDeadzone = isHorizontalDragInDeadzone({
    deltaX,
    hasMovedHorizontally,
    isSameLane,
    proposedStart: rawProposed,
    origStart: safeOrigStart,
    safePps,
  });

  let newStart = inDeadzone ? safeOrigStart : rawProposed;
  let newEnd = newStart + clipDur;
  let snapTime = null;
  let prevBound = 0;
  let nextBound = Infinity;

  if (!Array.isArray(scriptSegments) || scriptSegments.length === 0) {
    return { newStart, newEnd, snapTime, prevBound, nextBound };
  }

  const snapThreshold = Math.min(0.2, Math.max(0.06, 8 / safePps));
  const resolveRange = typeof getSegEffectiveRange === 'function'
    ? getSegEffectiveRange
    : defaultResolveSegmentRange;

  const targetRanges = collectTargetLaneRanges(
    scriptSegments,
    segmentRows,
    targetRow,
    draggedIndex,
    resolveRange
  );

  if (useSameLaneBounds) {
    const bounds = computeSameLaneBounds(targetRanges, safeOrigStart, safeOrigEnd);
    prevBound = bounds.prevBound;
    nextBound = bounds.nextBound;
  }

  // 1. Safe magnetic snapping (only outside horizontal deadzone & strictly non-overlapping on targetRow)
  if (snappingEnabled && !shiftKey && !inDeadzone) {
    const snapped = pickBestSafeSnapCandidate({
      origStart: safeOrigStart,
      origEnd: safeOrigEnd,
      clipDur,
      rawProposedStart: newStart,
      isSameLane: useSameLaneBounds,
      prevBound,
      nextBound,
      targetRanges,
      snapThreshold,
      currentLiveTime,
    });
    if (snapped) {
      newStart = snapped.newStart;
      newEnd = snapped.newEnd;
      snapTime = snapped.snapTime;
    }
  }

  // 2. Strict No-Overlap Clamp on both same-lane and cross-lane / round-trip bypass drags
  if (useSameLaneBounds) {
    if (!inDeadzone) {
      if (newStart < prevBound) {
        newStart = prevBound;
        newEnd = newStart + clipDur;
      }
      if (nextBound !== Infinity && newEnd > nextBound) {
        const clampedStart = nextBound - clipDur;
        if (clampedStart >= prevBound) {
          newStart = clampedStart;
          newEnd = nextBound;
        } else {
          newStart = prevBound;
          newEnd = newStart + clipDur;
        }
      }
    }
  } else {
    const crossFit = resolveCrossLaneBoundsAndClamp(targetRanges, newStart, clipDur);
    prevBound = crossFit.prevBound;
    nextBound = crossFit.nextBound;
    if (crossFit.overlapped || Math.abs(crossFit.clampedStart - newStart) > 0) {
      newStart = crossFit.clampedStart;
      newEnd = parseFloat((newStart + clipDur).toFixed(3));
      if (crossFit.overlapped) snapTime = null;
    }
  }

  return {
    newStart,
    newEnd,
    snapTime,
    prevBound,
    nextBound,
    hasOverlap: overlapsLaneRanges(targetRanges, newStart, newEnd),
  };
}

/**
 * Determine whether a timeline drag should scrub the playhead & preview video in real time.
 * Scope: PAUSED voice-clip MOVE drags only (never during playback, never trim, never video/subtitle drags).
 *
 * @param {Object} params
 * @returns {number|null} Clamped timeline timestamp in seconds, or null when drag-scrub is suppressed
 */
export function resolveVoiceDragScrubTime({
  itemType = null,
  mode = null,
  isPlaying = false,
  dragStartSec = null,
  totalDuration = 0,
} = {}) {
  if (isPlaying || itemType !== 'audio' || mode !== 'move') {
    return null;
  }
  if (typeof dragStartSec !== 'number' || !Number.isFinite(dragStartSec)) {
    return null;
  }
  const safeMax = (typeof totalDuration === 'number' && Number.isFinite(totalDuration) && totalDuration > 0)
    ? totalDuration
    : Infinity;
  const clamped = Math.max(0, Math.min(safeMax, dragStartSec));
  return parseFloat(clamped.toFixed(3));
}

/**
 * Canonical gender/voice resolver for timeline voice clips.
 * Precedence:
 *   1. Segment's explicit voiceId / khmerVoiceId / voice (Piseth -> male, Sreymom -> female)
 *      ALWAYS wins over stale speakerName (e.g. speaker="តួអង្គស្រី" manually switched to Piseth!).
 *   2. Segment's explicit gender fields (voiceGender / speakerGender / gender).
 *   3. speakerRegistry voiceId / gender for the segment's speaker.
 *   4. Fallback speakerName keywords (ស្រី/female vs ប្រុស/male) or defaultVoiceId.
 *
 * @param {Object} seg
 * @param {Object|null} [speakerRegistry=null]
 * @param {string} [defaultVoiceId='km-KH-PisethNeural']
 * @returns {boolean} true if female (Sreymom), false if male (Piseth)
 */
export function resolveSegmentIsFemale(seg, speakerRegistry = null, defaultVoiceId = 'km-KH-PisethNeural') {
  if (!seg || typeof seg !== 'object') {
    return String(defaultVoiceId || '').includes('Sreymom');
  }

  // 1. Explicit voiceId on segment takes highest priority (instant manual voice switch wins over stale speakerName!)
  const directVoice = String(seg.voiceId || seg.khmerVoiceId || seg.voice || '').trim();
  if (directVoice) {
    if (directVoice.includes('Sreymom') || directVoice === 'km') return true;
    if (directVoice.includes('Piseth')) return false;
  }

  // 2. Explicit segment gender fields
  const explicitGender = String(seg.voiceGender || seg.speakerGender || seg.gender || '').toUpperCase().trim();
  if (explicitGender === 'FEMALE' || explicitGender === 'GIRL' || explicitGender === 'WOMAN') return true;
  if (explicitGender === 'MALE' || explicitGender === 'BOY' || explicitGender === 'MAN') return false;

  // 3. Speaker registry voice/gender
  const speakerName = String(seg.speaker || seg.speakerName || '').trim();
  const regEntry = speakerRegistry
    ? (speakerRegistry[seg.speakerId] || speakerRegistry[speakerName] || null)
    : null;
  if (regEntry) {
    const regVoice = String(regEntry.voiceId || regEntry.khmerVoiceId || '').trim();
    if (regVoice.includes('Sreymom') || regVoice === 'km') return true;
    if (regVoice.includes('Piseth')) return false;
    const regGender = String(regEntry.voiceGender || regEntry.gender || '').toUpperCase().trim();
    if (regGender === 'FEMALE') return true;
    if (regGender === 'MALE') return false;
  }

  // 4. Fallback to speakerName keywords
  const lowerName = speakerName.toLowerCase();
  if (speakerName.includes('ស្រី') || lowerName.includes('female')) return true;
  if (speakerName.includes('ប្រុស') || lowerName.includes('male')) return false;

  return String(defaultVoiceId || '').includes('Sreymom') || defaultVoiceId === 'km';
}

