import { parseTimeToSeconds } from './timestampUtils.js';
import { shouldSkipNonSpeechTts, isPureDescriptiveSoundLabel } from './translationQuality.js';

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

function readKhmerText(segment) {
  return String(
    segment?.khmerText ?? segment?.khmerTranslatedText ?? segment?.khmer ?? segment?.textKh ?? ''
  ).trim();
}

function hasGeneratedAudio(segment) {
  return Boolean(segment && (segment.audioUrl || segment.audioPath || segment.audioFile));
}

export function isPureNonSpeechSegment(segment) {
  if (!segment || typeof segment !== 'object') return false;
  if (segment.muted === true || segment.isMuted === true) return false;
  if (segment.isGap || segment.kind === 'gap' || segment.type === 'gap') return false;
  if (
    segment.keepOriginal === true ||
    segment.skipTts === true ||
    segment.skipTTS === true ||
    segment.ttsStatus === 'skipped_non_speech' ||
    segment.status === 'skipped_non_speech'
  ) {
    return true;
  }
  if (hasGeneratedAudio(segment)) return false;
  return Boolean(shouldSkipNonSpeechTts(segment) || isPureDescriptiveSoundLabel(readKhmerText(segment)));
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

function resolveSegmentBounds(segment) {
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

function subtractIntervals(window, exclusions, minDurationSec = 0.08) {
  let parts = [{ start: window.start, end: window.end }];
  for (const ex of exclusions) {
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

export function buildSpeakingIntervals(segments = [], paddingSeconds = 0.12, mergeGapSeconds = 0.25) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const raw = segments
    .filter((segment) => (
      segment &&
      !segment.isGap &&
      segment.kind !== 'gap' &&
      segment.type !== 'gap' &&
      !isPureNonSpeechSegment(segment)
    ))
    .map(resolveSegmentBounds)
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((interval) => ({
      start: Math.max(0, interval.start - paddingSeconds),
      end: interval.end + paddingSeconds,
    }));

  return mergeSortedIntervals(raw, mergeGapSeconds);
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
    if (time >= interval.start && time <= interval.end) return true;
    if (time < interval.start) high = mid - 1;
    else low = mid + 1;
  }
  return false;
}
