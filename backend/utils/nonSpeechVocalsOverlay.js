"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  isSegmentMuted,
  isSegmentSkipTts,
  getSegmentStartSec,
  getSegmentEndSec,
  getSegmentChineseText,
  getSegmentKhmerText,
} = require("../models/segmentModel");
const { shouldSkipNonSpeechTts, isPureDescriptiveSoundLabel } = require("./translationQuality");

const FADE_SEC = 0.04;
const SPOKEN_GUARD_SEC = 0.04;
const MIN_WINDOW_SEC = 0.08;
const MAX_FFMPEG_WINDOWS = 120;

function hasGeneratedKhmerAudio(seg) {
  return Boolean(seg && (seg.audioUrl || seg.audioPath || seg.audioFile));
}

function isPureNonSpeechSegment(seg) {
  if (!seg || typeof seg !== "object" || isSegmentMuted(seg)) return false;
  if (hasGeneratedKhmerAudio(seg)) return false;
  if (isSegmentSkipTts(seg)) return true;
  if (shouldSkipNonSpeechTts(seg)) return true;
  return isPureDescriptiveSoundLabel(getSegmentKhmerText(seg));
}

function isActiveSpokenSegment(seg) {
  if (!seg || typeof seg !== "object" || isSegmentMuted(seg) || isPureNonSpeechSegment(seg)) {
    return false;
  }
  return hasGeneratedKhmerAudio(seg) || Boolean(getSegmentKhmerText(seg)) || Boolean(getSegmentChineseText(seg));
}

function collectSpokenExclusions(segments) {
  const exclusions = [];
  for (const seg of segments) {
    if (!isActiveSpokenSegment(seg)) continue;
    const start = getSegmentStartSec(seg, NaN);
    const end = getSegmentEndSec(seg, NaN);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      exclusions.push({
        start: Math.max(0, start - SPOKEN_GUARD_SEC),
        end: end + SPOKEN_GUARD_SEC,
      });
    }
  }
  return exclusions;
}

function collectMutedClipExclusions(mutedClips) {
  const exclusions = [];
  for (const clip of mutedClips || []) {
    if (!clip || clip.autoMutedForDialogue) continue;
    const start = Number(clip.start ?? clip.startSec);
    const end = Number(clip.end ?? clip.endSec);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
      exclusions.push({ start: Math.max(0, start), end });
    }
  }
  return exclusions;
}

function normalizeExclusionRanges(segments = [], mutedClips = []) {
  const exclusions = [
    ...collectSpokenExclusions(segments),
    ...collectMutedClipExclusions(mutedClips),
  ];
  return mergeIntervals(exclusions, 0.01);
}

function mergeIntervals(intervals, mergeGapSec = 0.08) {
  if (!intervals.length) return [];
  const sorted = intervals
    .filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const cur of sorted) {
    const prev = merged[merged.length - 1];
    if (!prev || cur.start > prev.end + mergeGapSec) {
      merged.push({ start: cur.start, end: cur.end });
    } else {
      prev.end = Math.max(prev.end, cur.end);
    }
  }
  return merged;
}

function subtractExclusions(window, exclusions) {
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
  return parts.filter((part) => (part.end - part.start) >= MIN_WINDOW_SEC);
}

/**
 * Extract pure non-speech original-vocal windows (e.g. laughter, crying, gasps)
 * that never overlap spoken dialogue or manually muted video clips.
 */
function extractNonSpeechVocalWindows(segments = [], { mutedClips = [], maxWindows = MAX_FFMPEG_WINDOWS } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const raw = [];
  for (const seg of segments) {
    if (!isPureNonSpeechSegment(seg)) continue;
    const start = getSegmentStartSec(seg, NaN);
    const end = getSegmentEndSec(seg, NaN);
    if (Number.isFinite(start) && Number.isFinite(end) && end - start >= MIN_WINDOW_SEC) {
      raw.push({ start: Math.max(0, Number(start.toFixed(3))), end: Number(end.toFixed(3)) });
    }
  }
  if (!raw.length) return [];

  const mergedRaw = mergeIntervals(raw, 0.12);
  const exclusions = normalizeExclusionRanges(segments, mutedClips);
  const safeWindows = [];
  for (const win of mergedRaw) {
    const trimmed = subtractExclusions(win, exclusions);
    for (const part of trimmed) {
      safeWindows.push({
        start: Number(part.start.toFixed(3)),
        end: Number(part.end.toFixed(3)),
      });
    }
  }
  return safeWindows.slice(0, Math.max(1, maxWindows));
}

function resolveSiblingVocalsPath(separatedBgAudioPath) {
  if (!separatedBgAudioPath || typeof separatedBgAudioPath !== "string") return null;
  const candidate = path.join(path.dirname(separatedBgAudioPath), "vocals.wav");
  return fs.existsSync(candidate) ? candidate : null;
}

/**
 * Combine additive terms as a balanced binary tree so FFmpeg's expression parser
 * stays O(log N) deep even with 100+ non-speech/interjection windows.
 */
function buildBalancedSumExpr(terms) {
  if (terms.length === 1) return terms[0];
  const mid = Math.floor(terms.length / 2);
  const left = buildBalancedSumExpr(terms.slice(0, mid));
  const right = buildBalancedSumExpr(terms.slice(mid));
  return `(${left}+${right})`;
}

/**
 * Build a smooth FFmpeg volume expression that passes vocals.wav ONLY during
 * pure non-speech / universal interjection windows [start, end] with 40ms
 * fade-in/out ramps and 0 everywhere else.
 */
function buildNonSpeechVocalsGateFilter(windows = [], gain = 0.85) {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const safeGain = Number(Math.max(0, Math.min(1.5, Number(gain) || 0.85)).toFixed(3));
  if (safeGain <= 0.005) return null;

  const terms = windows.map(({ start, end }) => {
    const dur = end - start;
    const fade = Math.min(FADE_SEC, Number((dur * 0.25).toFixed(3)));
    const s = start.toFixed(3);
    const e = end.toFixed(3);
    if (fade < 0.008) {
      return `between(t,${s},${e})`;
    }
    const f = fade.toFixed(3);
    const fInEnd = (start + fade).toFixed(3);
    const fOutStart = (end - fade).toFixed(3);
    return `(between(t,${s},${fInEnd})*(t-${s})/${f}+between(t,${fInEnd},${fOutStart})+between(t,${fOutStart},${e})*(${e}-t)/${f})`;
  });

  const expr = `${safeGain}*min(1,${buildBalancedSumExpr(terms)})`;
  return `volume=eval=frame:volume='${expr}'`;
}

module.exports = {
  isPureNonSpeechSegment,
  extractNonSpeechVocalWindows,
  resolveSiblingVocalsPath,
  buildNonSpeechVocalsGateFilter,
};
