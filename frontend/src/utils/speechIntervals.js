import { parseTimeToSeconds } from './timestampUtils.js';
import {
  shouldSkipNonSpeechTts,
  getNonSpeechLabel,
  isPureDescriptiveSoundLabel,
  isShortEnglishDialogueCue,
  splitMixedVocalizationCue,
} from './translationQuality.js';

function firstFinite(values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function firstParsed(values) {
  for (const value of values) {
    if (value === undefined || value === null || value === '') continue;
    const parsed = parseTimeToSeconds(value, Number.NaN);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function firstValidTime(values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'string') {
      const parsed = parseTimeToSeconds(value, Number.NaN);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return null;
}

function readKhmerText(segment) {
  return String(
    segment?.khmerText ?? segment?.khmerTranslatedText ?? segment?.khmer ?? segment?.textKh ?? ''
  ).trim();
}

function readSourceText(segment) {
  return String(
    segment?.chineseText ??
    segment?.originalChineseText ??
    segment?.originalText ??
    segment?.original ??
    segment?.chinese ??
    segment?.textZh ??
    segment?.spokenAudioText ??
    ''
  ).trim();
}

function hasPrimarySourceField(segment) {
  return Boolean(
    segment?.chineseText ||
    segment?.originalChineseText ||
    segment?.originalText ||
    segment?.original ||
    segment?.chinese ||
    segment?.spokenAudioText
  );
}

function hasGeneratedAudio(segment) {
  return Boolean(segment && (segment.audioUrl || segment.audioPath || segment.audioFile));
}

export function isPureNonSpeechSegment(segment) {
  if (!segment || typeof segment !== 'object') return false;
  if (segment.muted === true || segment.isMuted === true) return false;
  if (segment.isGap || segment.kind === 'gap' || segment.type === 'gap') return false;
  if (hasGeneratedAudio(segment)) return false;

  const sourceText = readSourceText(segment);
  const isShortEnglish = Boolean(sourceText && isShortEnglishDialogueCue(sourceText));
  const isManualOverride = Boolean(
    segment.userAdded ||
    segment.manualTextOverridden ||
    segment.translationSource === 'manual'
  );
  if (isShortEnglish) return false;

  if (
    segment.skipTts === true ||
    segment.skipTTS === true ||
    segment.ttsStatus === 'skipped_non_speech' ||
    segment.status === 'skipped_non_speech'
  ) {
    return true;
  }
  if (segment.keepOriginal === true) {
    return !isManualOverride;
  }
  if (shouldSkipNonSpeechTts(segment)) return true;
  if (sourceText && !hasPrimarySourceField(segment)) {
    if (shouldSkipNonSpeechTts({ ...segment, originalChineseText: sourceText })) return true;
  }
  return Boolean(isPureDescriptiveSoundLabel(readKhmerText(segment)));
}

function resolveSegmentEnd(segment, start) {
  const audioEnd = firstFinite([segment.audioEndSec]);
  if (audioEnd !== null && audioEnd > start) return audioEnd;
  const audioDuration = firstFinite([segment.audioDurationSec, segment.audioDuration]);
  if (audioDuration !== null && audioDuration > 0) return start + audioDuration;
  const subtitleEnd = firstFinite([segment.endSeconds, segment.endSec]) ?? firstParsed([segment.end]);
  if (subtitleEnd !== null && subtitleEnd > start) return subtitleEnd;
  const duration = firstFinite([segment.duration]);
  if (duration !== null && duration > 0) return start + duration;
  return hasGeneratedAudio(segment) ? start + 2.5 : null;
}

function resolveSegmentBounds(segment, { preferSourceTiming = false } = {}) {
  if (!segment || typeof segment !== 'object') return null;
  if (preferSourceTiming) {
    const start = firstValidTime([
      segment.sourceStartSec,
      segment.startSec,
      segment.startSeconds,
      segment.start,
      segment.audioStartSec,
      segment.audioStart,
    ]);
    if (!Number.isFinite(start)) return null;
    const explicitEnd = firstValidTime([
      segment.sourceEndSec,
      segment.endSec,
      segment.endSeconds,
      segment.end,
      segment.audioEndSec,
      segment.audioEnd,
    ]);
    const dur = firstValidTime([
      segment.duration,
      segment.finalAudioDuration,
      segment.audioDurationSec,
      segment.audioDuration,
    ]);
    const end = explicitEnd !== null && explicitEnd > start
      ? explicitEnd
      : (dur !== null && dur > 0 ? start + dur : null);
    return Number.isFinite(end) && end > start ? { start: Math.max(0, start), end } : null;
  }

  const start = firstFinite([segment.audioStartSec, segment.startSeconds, segment.startSec])
    ?? firstParsed([segment.audioStart, segment.start]);
  if (!Number.isFinite(start)) return null;
  const end = resolveSegmentEnd(segment, start);
  return Number.isFinite(end) && end > start ? { start: Math.max(0, start), end } : null;
}

function mergeSortedIntervals(raw, mergeGapSeconds) {
  const merged = [];
  for (const interval of raw) {
    const previous = merged[merged.length - 1];
    if (!previous || interval.start > previous.end + mergeGapSeconds) {
      merged.push({ ...interval });
    } else {
      previous.end = Math.max(previous.end, interval.end);
    }
  }
  return merged;
}

function hasProtectedOverlap(rangeStart, rangeEnd, protectedRanges) {
  if (!Array.isArray(protectedRanges) || protectedRanges.length === 0) return false;
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) return false;
  for (const p of protectedRanges) {
    if (p.start >= rangeEnd) break;
    if (p.end > rangeStart && p.start < rangeEnd) return true;
  }
  return false;
}

function mergeSortedIntervalsGuarded(raw, mergeGapSeconds, protectedRanges = []) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const merged = [];
  for (const interval of raw) {
    const previous = merged[merged.length - 1];
    if (
      !previous ||
      interval.start > previous.end + mergeGapSeconds ||
      hasProtectedOverlap(previous.end, interval.start, protectedRanges)
    ) {
      merged.push({ start: interval.start, end: interval.end });
    } else {
      previous.end = Math.max(previous.end, interval.end);
    }
  }
  return merged;
}

function normalizeProtectedRanges(rawProtected = [], mergeGapSeconds = 0) {
  if (!Array.isArray(rawProtected) || rawProtected.length === 0) return [];
  const normalized = rawProtected
    .map((item) => {
      if (Array.isArray(item) && item.length >= 2) {
        return { start: Number(item[0]), end: Number(item[1]) };
      }
      return {
        start: Number(item?.start ?? item?.startSec ?? item?.startSeconds),
        end: Number(item?.end ?? item?.endSec ?? item?.endSeconds),
      };
    })
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .map((iv) => ({ start: Math.max(0, iv.start), end: iv.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  return mergeSortedIntervals(normalized, Math.max(0, Number(mergeGapSeconds) || 0));
}

function subtractIntervals(window, exclusions, minDurationSec = 0.08) {
  let parts = [{ start: window.start, end: window.end }];
  for (const ex of exclusions) {
    if (ex.start >= window.end) break;
    const next = [];
    for (const part of parts) {
      if (ex.end <= part.start || ex.start >= part.end) {
        next.push(part);
        continue;
      }
      if (ex.start > part.start) next.push({ start: part.start, end: ex.start });
      if (ex.end < part.end) next.push({ start: ex.end, end: part.end });
    }
    parts = next;
    if (!parts.length) break;
  }
  return parts.filter((part) => (part.end - part.start) >= minDurationSec);
}

export function extractProtectedNonSpeechIntervals(segments = [], options = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const preferSourceTiming = Boolean(options?.preferSourceTiming);
  const protectMixed = options?.protectMixed !== false;
  const minSpanSec = Number.isFinite(Number(options?.minSpanSec)) ? Number(options.minSpanSec) : 0.35;
  const mergeGapSeconds = Number.isFinite(Number(options?.mergeGapSeconds))
    ? Math.max(0, Number(options.mergeGapSeconds))
    : 0;
  const raw = [];
  for (const segment of segments) {
    if (isGapSegment(segment)) continue;
    const bounds = resolveSegmentBounds(segment, { preferSourceTiming });
    if (!bounds) continue;
    if (isPureNonSpeechSegment(segment)) {
      raw.push(bounds);
      continue;
    }
    if (protectMixed && segment.muted !== true && segment.isMuted !== true) {
      const sourceText = readSourceText(segment);
      if (sourceText) {
        const sp = splitMixedVocalizationCue(sourceText, bounds.start, bounds.end, { minSpanSec });
        const vStart = Number(sp?.vocalSpan?.startSec);
        const vEnd = Number(sp?.vocalSpan?.endSec);
        if (sp?.split === true && Number.isFinite(vStart) && Number.isFinite(vEnd) && vEnd > vStart) {
          raw.push({ start: Math.max(0, vStart), end: vEnd });
        }
      }
    }
  }
  if (!raw.length) return [];
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  return mergeSortedIntervals(raw, mergeGapSeconds);
}

export function buildSpeakingIntervals(segments = [], optionsOrPadding = 0.12, mergeGapSeconds = 0.25) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const isOptsObj = optionsOrPadding !== null && typeof optionsOrPadding === 'object';
  const defaultPadding = isOptsObj
    ? (Number.isFinite(Number(optionsOrPadding.paddingSeconds)) ? Math.max(0, Number(optionsOrPadding.paddingSeconds)) : 0.12)
    : (Number.isFinite(Number(optionsOrPadding)) ? Math.max(0, Number(optionsOrPadding)) : 0.12);
  const padBeforeSeconds = isOptsObj && Number.isFinite(Number(optionsOrPadding.padBeforeSeconds))
    ? Math.max(0, Number(optionsOrPadding.padBeforeSeconds))
    : defaultPadding;
  const padAfterSeconds = isOptsObj && Number.isFinite(Number(optionsOrPadding.padAfterSeconds))
    ? Math.max(0, Number(optionsOrPadding.padAfterSeconds))
    : defaultPadding;
  const resolvedMergeGap = isOptsObj && Number.isFinite(Number(optionsOrPadding.mergeGapSeconds))
    ? Math.max(0, Number(optionsOrPadding.mergeGapSeconds))
    : (Number.isFinite(Number(mergeGapSeconds)) ? Math.max(0, Number(mergeGapSeconds)) : 0.25);
  const preferSourceTiming = Boolean(isOptsObj && optionsOrPadding.preferSourceTiming);
  const protectNonSpeech = isOptsObj ? optionsOrPadding.protectNonSpeech !== false : true;
  const baseProtectedRanges = isOptsObj && Array.isArray(optionsOrPadding.protectedIntervals)
    ? normalizeProtectedRanges(optionsOrPadding.protectedIntervals, 0)
    : (protectNonSpeech ? extractProtectedNonSpeechIntervals(segments, { preferSourceTiming }) : []);
  const extraProtectedRanges = isOptsObj && Array.isArray(optionsOrPadding.extraProtectedIntervals)
    ? normalizeProtectedRanges(optionsOrPadding.extraProtectedIntervals, 0)
    : [];
  const protectedRanges = extraProtectedRanges.length > 0
    ? normalizeProtectedRanges([...baseProtectedRanges, ...extraProtectedRanges], 0)
    : baseProtectedRanges;

  const rawSpoken = segments
    .filter((segment) => (
      segment &&
      !segment.isGap &&
      segment.kind !== 'gap' &&
      segment.type !== 'gap' &&
      !isPureNonSpeechSegment(segment)
    ))
    .map((segment) => resolveSegmentBounds(segment, { preferSourceTiming }))
    .filter(Boolean);

  if (!rawSpoken.length) return [];

  // Pre-trim raw speech against protected laugh/vocal spans BEFORE padding so padAfter/padBefore
  // never leaves a phantom 40ms-60ms sliver poking out the far side of a trailing/leading mixed vocalSpan!
  const trimmedSpoken = protectedRanges.length > 0
    ? rawSpoken.flatMap((win) => subtractIntervals(win, protectedRanges, 0.001))
    : rawSpoken;
  if (!trimmedSpoken.length) return [];

  const paddedSpoken = trimmedSpoken.map((interval) => ({
    start: Math.max(0, interval.start - padBeforeSeconds),
    end: interval.end + padAfterSeconds,
  }));

  const carved = protectedRanges.length > 0
    ? paddedSpoken.flatMap((win) => subtractIntervals(win, protectedRanges, 0.001))
    : paddedSpoken;
  if (!carved.length) return [];

  carved.sort((a, b) => a.start - b.start || a.end - b.end);
  return mergeSortedIntervalsGuarded(carved, resolvedMergeGap, protectedRanges);
}

function isGapSegment(seg) {
  return !seg || Boolean(seg.isGap || seg.kind === 'gap' || seg.type === 'gap');
}

function partitionNonSpeechAndSpoken(segments, spokenGuardSec) {
  const rawNonSpeech = [];
  const spokenExclusions = [];
  for (const seg of segments) {
    if (isGapSegment(seg)) continue;
    const bounds = resolveSegmentBounds(seg);
    if (!bounds) continue;
    if (isPureNonSpeechSegment(seg)) {
      rawNonSpeech.push(bounds);
    } else if (seg.muted !== true && seg.isMuted !== true) {
      spokenExclusions.push({
        start: Math.max(0, bounds.start - spokenGuardSec),
        end: bounds.end + spokenGuardSec,
      });
    }
  }
  return { rawNonSpeech, spokenExclusions };
}

export function buildNonSpeechVocalIntervals(segments = [], spokenGuardSec = 0.04) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const { rawNonSpeech, spokenExclusions } = partitionNonSpeechAndSpoken(segments, spokenGuardSec);
  if (!rawNonSpeech.length) return [];

  rawNonSpeech.sort((a, b) => a.start - b.start || a.end - b.end);
  spokenExclusions.sort((a, b) => a.start - b.start || a.end - b.end);
  const mergedNonSpeech = mergeSortedIntervals(rawNonSpeech, 0.12);
  const mergedExclusions = mergeSortedIntervals(spokenExclusions, 0.01);

  return mergedNonSpeech.flatMap((win) => subtractIntervals(win, mergedExclusions, 0.08));
}

export function findIntervalAtTime(intervals, time) {
  if (!Array.isArray(intervals) || intervals.length === 0 || !Number.isFinite(time)) return false;
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const interval = intervals[mid];
    if (time >= interval.start && time < interval.end) return true;
    if (time < interval.start) high = mid - 1;
    else low = mid + 1;
  }
  return false;
}
