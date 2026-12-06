import { parseTimeToSeconds } from './timestampUtils';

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

export function buildSpeakingIntervals(segments = [], paddingSeconds = 0.12, mergeGapSeconds = 0.25) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const raw = segments
    .filter((segment) => segment && !segment.isGap && segment.kind !== 'gap' && segment.type !== 'gap')
    .map((segment) => {
      const start = firstFinite([segment.audioStartSec, segment.startSeconds, segment.startSec])
        ?? firstParsed([segment.audioStart, segment.start]);
      if (!Number.isFinite(start)) return null;

      const audioEnd = firstFinite([segment.audioEndSec]);
      const audioDuration = firstFinite([segment.audioDurationSec, segment.audioDuration]);
      const subtitleEnd = firstFinite([segment.endSeconds, segment.endSec])
        ?? firstParsed([segment.end]);
      const duration = firstFinite([segment.duration]);
      const hasAudio = Boolean(
        segment.audioFile ||
        segment.audioPath ||
        segment.audioUrl ||
        (Number.isFinite(audioDuration) && audioDuration > 0)
      );
      const end = audioEnd !== null && audioEnd > start
        ? audioEnd
        : (audioDuration !== null && audioDuration > 0
            ? start + audioDuration
            : (subtitleEnd !== null && subtitleEnd > start
                ? subtitleEnd
                : (duration !== null && duration > 0
                    ? start + duration
                    : (hasAudio ? start + 2.5 : null))));
      return Number.isFinite(end) && end > start ? { start, end } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map((interval) => ({
      start: Math.max(0, interval.start - paddingSeconds),
      end: interval.end + paddingSeconds,
    }));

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
