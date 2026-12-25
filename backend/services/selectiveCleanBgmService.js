/**
 * DragonDub AI - Timestamp-Guided Selective Clean BGM Service
 *
 * Synthesizes `selective_clean_bgm.wav` in ~0.5–1.5s directly from:
 *   1) Original video audio (100% preserved outside Chinese spoken CSV/script intervals:
 *      singing, frog/comedy SFX, footsteps, laughter, coughs, sighs, action SFX)
 *   2) Cached Demucs `no_vocals` stem (applied ONLY inside spoken Chinese dialogue
 *      intervals with smooth ~40ms raised-cosine crossfades)
 *
 * Streams PCM chunks from FFmpeg pipes so RAM stays <10 MB even on 2-hour movies
 * and never hits Windows CLI filtergraph length limits.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, execSync } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
const { applyBelowNormalPriority } = require("../utils/workerProcessUtils");
const translationQuality = require("../utils/translationQuality");
const {
  getSegmentChineseText,
  getSegmentKhmerText,
  shouldSkipNonSpeechTts,
  isPureDescriptiveSoundLabel,
  isShortEnglishDialogueCue,
} = translationQuality;

const SELECTIVE_CLEAN_BGM_FILENAME = "selective_clean_bgm.wav";
const SELECTIVE_CLEAN_BGM_META_FILENAME = "selective_clean_bgm.meta.json";
const FULL_NO_VOCALS_FILENAME = "no_vocals_full.wav";
const SELECTIVE_CLEAN_BGM_VERSION = "v5_sfx_preserve_level_comp";

const DEFAULT_SELECTIVE_OPTIONS = Object.freeze({
  padBeforeMs: 0,
  padAfterMs: 0,
  mergeGapMs: 0,
  crossfadeMs: 40,
});

const CLEAN_BGM_MODES = Object.freeze(["smart", "full"]);

let cachedFfmpegBinary = null;

function resolveFfmpegBinary() {
  if (cachedFfmpegBinary) return cachedFfmpegBinary;
  try {
    const cmd = process.platform === "win32" ? "where ffmpeg" : "which ffmpeg";
    const sysPath = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split(/\r?\n/)[0]
      .trim();
    if (sysPath && fs.existsSync(sysPath)) {
      cachedFfmpegBinary = sysPath;
      return cachedFfmpegBinary;
    }
  } catch {
    // Fallback to bundled @ffmpeg-installer/ffmpeg binary
  }
  cachedFfmpegBinary = ffmpegInstaller?.path || "ffmpeg";
  return cachedFfmpegBinary;
}

function normalizeCleanBgmMode(rawMode, fallback = "smart") {
  const norm = String(rawMode || "").trim().toLowerCase();
  if (norm === "full" || norm === "all" || norm === "demucs_full") return "full";
  if (norm === "smart" || norm === "selective" || norm === "dialogue_only") return "smart";
  return fallback === "full" ? "full" : "smart";
}

function parseTimeValueToSec(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val !== "string") return null;
  const s = val.trim();
  if (!s) return null;
  const num = Number(s);
  if (Number.isFinite(num)) return num;
  // Support HH:MM:SS.mmm or MM:SS.mmm or HH:MM:SS,mmm
  const m = s.replace(",", ".").match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const total = h * 3600 + min * 60 + sec;
  return Number.isFinite(total) ? total : null;
}

function firstValidTime(...values) {
  for (const v of values) {
    const parsed = parseTimeValueToSec(v);
    if (parsed !== null && parsed >= 0) return parsed;
  }
  return null;
}

function extractSegmentTextFields(seg) {
  const zhText = String(
    getSegmentChineseText(seg) ||
    seg.textZh ||
    seg.chineseText ||
    seg.originalChineseText ||
    seg.chinese ||
    seg.sourceText ||
    seg.source ||
    ""
  ).trim();
  const khText = String(
    getSegmentKhmerText(seg) ||
    seg.textKh ||
    seg.khmerText ||
    seg.khmer ||
    seg.khmerTranslatedText ||
    seg.text ||
    ""
  ).trim();
  return { zhText, khText };
}

function extractSegmentTiming(seg) {
  // Prefer CSV/SRT source speech boundaries; fall back to timeline audio bounds for manual clips
  const start = firstValidTime(
    seg.sourceStartSec,
    seg.startSec,
    seg.startSeconds,
    seg.start,
    seg.audioStartSec
  );
  if (start === null) return null;

  const explicitEnd = firstValidTime(
    seg.sourceEndSec,
    seg.endSec,
    seg.endSeconds,
    seg.end,
    seg.audioEndSec
  );
  const dur = firstValidTime(seg.duration, seg.finalAudioDuration, seg.audioDurationSec, seg.audioDuration);
  const end = explicitEnd !== null && explicitEnd > start
    ? explicitEnd
    : (dur !== null && dur > 0 ? start + dur : null);

  if (end === null || end <= start) return null;
  return { start, end };
}

/**
 * Determine whether a segment is pure non-speech / laughter / interjection whose
 * original audio MUST be preserved intact in Smart Clean BGM and ducking.
 *
 * Explicit `keepOriginal === true` / `skipTts === true` / `skipTTS === true` is honored
 * even when `userAdded` or `manualTextOverridden` is set. Short English spoken words
 * (`Yeah`/`Yes`/`No`/`Okay`) remain spoken unless explicitly marked.
 */
function isPureNonSpeechForBgm(seg) {
  if (!seg || typeof seg !== "object") return false;
  if (seg.skipTts === true || seg.skipTTS === true || seg.keepOriginal === true) return true;
  const statusLower = String(seg.ttsStatus || seg.status || "").trim().toLowerCase();
  if (statusLower === "skipped_non_speech") return true;

  const { zhText, khText } = extractSegmentTextFields(seg);
  if (khText && isPureDescriptiveSoundLabel(khText)) return true;
  if (zhText && isShortEnglishDialogueCue(zhText)) return false;

  const skipCheckTarget =
    zhText && !getSegmentChineseText(seg)
      ? { ...seg, originalChineseText: zhText, khmerText: khText }
      : seg;
  return Boolean(shouldSkipNonSpeechTts(skipCheckTarget));
}

function normalizeProtectedIntervals(rawProtected = [], maxDur = Infinity) {
  if (!Array.isArray(rawProtected) || rawProtected.length === 0) return [];
  const items = [];
  for (const item of rawProtected) {
    let rawStart = null;
    let rawEnd = null;
    if (Array.isArray(item)) {
      rawStart = firstValidTime(item[0]);
      rawEnd = firstValidTime(item[1]);
    } else if (item && typeof item === "object") {
      rawStart = firstValidTime(item.start, item.startSec, item.startSeconds);
      rawEnd = firstValidTime(item.end, item.endSec, item.endSeconds);
    }
    if (rawStart === null || rawEnd === null || rawEnd <= rawStart) continue;
    const s = Math.max(0, rawStart);
    const e = Math.min(maxDur, rawEnd);
    if (e > s) items.push({ start: s, end: e });
  }
  if (items.length === 0) return [];
  items.sort((a, b) => a.start - b.start || a.end - b.end);
  // 0ms merge gap: only combine touching/overlapping protected ranges so dialogue between them is never merged
  const merged = [items[0]];
  for (let i = 1; i < items.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = items[i];
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Extract protected original-audio intervals (pure laughs/interjections/skipTts/keepOriginal
 * plus splittable leading/trailing vocalization spans inside mixed cues) WITHOUT mutating `segments`.
 */
function extractProtectedNonSpeechIntervals(segments = [], opts = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      protectedIntervals: [],
      dialogueSegmentsInfo: [],
      mixedCueCount: 0,
      mixedSplitCount: 0,
      mixedUnSplitCount: 0,
    };
  }

  const detectMixed = typeof translationQuality.detectMixedVocalizationCue === "function"
    ? translationQuality.detectMixedVocalizationCue
    : null;
  const splitMixed = typeof translationQuality.splitMixedVocalizationCue === "function"
    ? translationQuality.splitMixedVocalizationCue
    : null;
  const splitOpts = { minSpanSec: opts.minSpanSec ?? 0.35, ...opts };
  const allowMixedSplit = opts.splitMixed !== false;

  const rawProtected = [];
  const dialogueSegmentsInfo = [];
  let mixedCueCount = 0;
  let mixedSplitCount = 0;
  let mixedUnSplitCount = 0;

  for (let idx = 0; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (!seg || typeof seg !== "object") continue;
    if (seg.muted === true || seg.isMuted === true) continue;

    const statusLower = String(seg.ttsStatus || seg.status || "").trim().toLowerCase();
    if (statusLower === "empty_text") continue;

    const timing = extractSegmentTiming(seg);
    if (!timing) continue;

    if (isPureNonSpeechForBgm(seg)) {
      rawProtected.push({ start: timing.start, end: timing.end });
      continue;
    }

    const { zhText, khText } = extractSegmentTextFields(seg);
    if (!zhText && !khText) continue;

    const mixedSource = zhText || (
      !seg.khmerText && !seg.textKh && !seg.khmer && !seg.khmerTranslatedText
        ? String(seg.text || "").trim()
        : ""
    );

    if (detectMixed && splitMixed && mixedSource) {
      const mixedInfo = detectMixed(mixedSource);
      if (mixedInfo && mixedInfo.isMixed) {
        mixedCueCount += 1;
        if (allowMixedSplit) {
          const splitRes = splitMixed(mixedSource, timing.start, timing.end, splitOpts);
          const vStart = Number(splitRes?.vocalSpan?.startSec);
          const vEnd = Number(splitRes?.vocalSpan?.endSec);
          const dStart = Number(splitRes?.dialogueSpan?.startSec);
          const dEnd = Number(splitRes?.dialogueSpan?.endSec);
          if (
            splitRes &&
            splitRes.split === true &&
            Number.isFinite(vStart) && Number.isFinite(vEnd) && vEnd > vStart &&
            Number.isFinite(dStart) && Number.isFinite(dEnd) && dEnd > dStart
          ) {
            rawProtected.push({ start: Math.max(0, vStart), end: vEnd });
            dialogueSegmentsInfo.push({
              start: Math.max(0, dStart),
              end: dEnd,
              mixed: true,
              split: true,
              kind: splitRes.kind || mixedInfo.kind || null,
              vocalSpan: splitRes.vocalSpan,
              dialogueSpan: splitRes.dialogueSpan,
            });
            mixedSplitCount += 1;
            continue;
          }
          mixedUnSplitCount += 1;
          dialogueSegmentsInfo.push({
            start: timing.start,
            end: timing.end,
            mixed: true,
            split: false,
            kind: mixedInfo.kind || null,
            reason: splitRes?.reason || "unsplit",
          });
          continue;
        }
        mixedUnSplitCount += 1;
        dialogueSegmentsInfo.push({
          start: timing.start,
          end: timing.end,
          mixed: true,
          split: false,
          kind: mixedInfo.kind || null,
          reason: "split_disabled",
        });
        continue;
      }
    }

    dialogueSegmentsInfo.push({
      start: timing.start,
      end: timing.end,
      mixed: false,
      split: false,
    });
  }

  dialogueSegmentsInfo.sort((a, b) => a.start - b.start || a.end - b.end);
  return {
    protectedIntervals: normalizeProtectedIntervals(rawProtected),
    dialogueSegmentsInfo,
    mixedCueCount,
    mixedSplitCount,
    mixedUnSplitCount,
  };
}

/**
 * Extract spoken Chinese dialogue intervals from episode segments for Selective Clean BGM.
 *
 * Rules:
 * - Excludes muted segments, skipTts/keepOriginal/skipped_non_speech/empty_text segments, and universal
 *   non-speech vocalizations (laughs, sighs, coughs, groans) via `isPureNonSpeechForBgm`.
 * - Trims splittable leading/trailing mixed-cue vocalization spans without mutating `segments`.
 * - Accepts segments with Chinese text OR Khmer text (works with both bilingual and Khmer-only CSV).
 * - Prefers original CSV/SRT subtitle timing (`sourceStartSec..sourceEndSec` or `startSec..endSec`)
 *   so the full original Chinese spoken window is cleaned even when Khmer TTS is shorter.
 */
function extractSelectiveDialogueIntervals(segments = [], opts = {}) {
  const { dialogueSegmentsInfo } = extractProtectedNonSpeechIntervals(segments, opts);
  return dialogueSegmentsInfo.map(({ start, end }) => ({ start, end }));
}

function subtractCutBlocksFromInterval(interval, cutBlocks) {
  let parts = [{ start: interval.start, end: interval.end }];
  for (const cut of cutBlocks) {
    const next = [];
    for (const part of parts) {
      if (cut.end <= part.start || cut.start >= part.end) {
        next.push(part);
        continue;
      }
      if (cut.start > part.start) {
        next.push({ start: part.start, end: cut.start });
      }
      if (cut.end < part.end) {
        next.push({ start: cut.end, end: part.end });
      }
    }
    parts = next;
    if (parts.length === 0) break;
  }
  return parts;
}

/**
 * Pad and merge nearby spoken dialogue intervals cleanly without swallowing SFX/music gaps
 * or bleeding into any protected non-speech/laugh interval (including the centered half-fade).
 *
 * Accepts either `(intervals, options)` or `(intervals, totalDurationSec, options)`.
 */
function mergeAndPadSelectiveIntervals(intervals = [], optionsOrDuration = {}, maybeOptions = null) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const options = typeof optionsOrDuration === "number"
    ? { ...(maybeOptions && typeof maybeOptions === "object" ? maybeOptions : {}), durationSec: optionsOrDuration }
    : (optionsOrDuration && typeof optionsOrDuration === "object" ? optionsOrDuration : {});
  const padBeforeSec = Math.max(0, Number(options.padBeforeMs ?? DEFAULT_SELECTIVE_OPTIONS.padBeforeMs)) / 1000;
  const padAfterSec = Math.max(0, Number(options.padAfterMs ?? DEFAULT_SELECTIVE_OPTIONS.padAfterMs)) / 1000;
  const mergeGapSec = Math.max(0, Number(options.mergeGapMs ?? DEFAULT_SELECTIVE_OPTIONS.mergeGapMs)) / 1000;
  const crossfadeMs = Math.max(0, Number(options.crossfadeMs ?? DEFAULT_SELECTIVE_OPTIONS.crossfadeMs));
  const halfFadeSec = (padBeforeSec || padAfterSec) ? crossfadeMs / 2000 : 0;
  const maxDur = Number.isFinite(Number(options.durationSec)) && Number(options.durationSec) > 0
    ? Number(options.durationSec)
    : Infinity;

  const protectedBlocks = normalizeProtectedIntervals(options.protectedIntervals || [], maxDur);
  const rawValid = [];
  for (const item of intervals) {
    const rawStart = firstValidTime(item?.start, item?.startSec, item?.startSeconds);
    const rawEnd = firstValidTime(item?.end, item?.endSec, item?.endSeconds);
    if (rawStart === null || rawEnd === null || rawEnd <= rawStart) continue;
    const s = Math.max(0, rawStart);
    const e = Math.min(maxDur, rawEnd);
    if (e > s) rawValid.push({ start: s, end: e });
  }
  if (rawValid.length === 0) return [];

  // Preserve exact existing behavior when no protected intervals are supplied
  if (protectedBlocks.length === 0) {
    const padded = [];
    for (const iv of rawValid) {
      const s = Math.max(0, iv.start - padBeforeSec);
      const e = Math.min(maxDur, iv.end + padAfterSec);
      if (e > s) padded.push({ start: s, end: e });
    }
    if (padded.length === 0) return [];
    padded.sort((a, b) => a.start - b.start);
    const merged = [padded[0]];
    for (let i = 1; i < padded.length; i += 1) {
      const prev = merged[merged.length - 1];
      const cur = padded[i];
      if (cur.start - prev.end <= mergeGapSec) {
        prev.end = Math.max(prev.end, cur.end);
      } else {
        merged.push({ start: cur.start, end: cur.end });
      }
    }
    return merged;
  }

  // Step 1: Trim any raw speech interval against protected ranges BEFORE padding so a
  // leading/trailing protected span (e.g. split mixed-cue laugh) never leaves a phantom
  // padding sliver on the outer side of the laugh.
  const preTrimmed = [];
  for (const iv of rawValid) {
    for (const part of subtractCutBlocksFromInterval(iv, protectedBlocks)) {
      if (part.end > part.start) preTrimmed.push(part);
    }
  }
  if (preTrimmed.length === 0) return [];

  // Step 2: Pad surviving speech pieces and subtract protected ranges expanded by halfFadeSec
  // so raised-cosine crossfades finish strictly inside the speech side (0 samples lost inside laughs).
  const cutBlocks = normalizeProtectedIntervals(
    protectedBlocks.map((p) => ({
      start: Math.max(0, p.start - halfFadeSec),
      end: Math.min(maxDur, p.end + halfFadeSec),
    })),
    maxDur
  );

  const subtracted = [];
  for (const iv of preTrimmed) {
    const paddedIv = {
      start: Math.max(0, iv.start - padBeforeSec),
      end: Math.min(maxDur, iv.end + padAfterSec),
    };
    if (paddedIv.end <= paddedIv.start) continue;
    for (const part of subtractCutBlocksFromInterval(paddedIv, cutBlocks)) {
      if (part.end > part.start) subtracted.push(part);
    }
  }
  if (subtracted.length === 0) return [];

  subtracted.sort((a, b) => a.start - b.start || a.end - b.end);
  const hasProtectedInSpan = (spanStart, spanEnd) =>
    protectedBlocks.some((p) => p.end > spanStart && p.start < spanEnd);

  const merged = [subtracted[0]];
  for (let i = 1; i < subtracted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = subtracted[i];
    const gap = cur.start - prev.end;
    const bridgeStart = prev.end;
    const bridgeEnd = cur.start;
    const blockedByProtected = bridgeEnd > bridgeStart
      ? hasProtectedInSpan(bridgeStart, bridgeEnd)
      : false;
    if (gap <= mergeGapSec && !blockedByProtected) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function computeSelectiveIntervalsHash(mergedIntervals = [], options = {}) {
  const payload = {
    version: SELECTIVE_CLEAN_BGM_VERSION,
    padBeforeMs: Number(options.padBeforeMs ?? DEFAULT_SELECTIVE_OPTIONS.padBeforeMs),
    padAfterMs: Number(options.padAfterMs ?? DEFAULT_SELECTIVE_OPTIONS.padAfterMs),
    mergeGapMs: Number(options.mergeGapMs ?? DEFAULT_SELECTIVE_OPTIONS.mergeGapMs),
    crossfadeMs: Number(options.crossfadeMs ?? DEFAULT_SELECTIVE_OPTIONS.crossfadeMs),
    intervals: (mergedIntervals || []).map((iv) => [
      Math.round(iv.start * 1000),
      Math.round(iv.end * 1000),
    ]),
  };
  const protectedBlocks = normalizeProtectedIntervals(options.protectedIntervals || []);
  if (protectedBlocks.length > 0) {
    payload.protectedIntervals = protectedBlocks.map((iv) => [
      Math.round(iv.start * 1000),
      Math.round(iv.end * 1000),
    ]);
  }
  const mixedCueCount = Number(options.mixedCueCount || 0);
  if (mixedCueCount > 0) {
    payload.mixedCueCount = mixedCueCount;
  }
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Compile sorted non-overlapping time intervals into frame-exact fade-in / hold / fade-out descriptors.
 * When `protectedIntervals` are provided, frame boundaries are strictly clamped outside every protected
 * frame window so floating-point rounding or odd fade lengths can never modify a single protected sample.
 */
function compileSelectiveFrameRanges(
  mergedIntervals = [],
  {
    sampleRate = 44100,
    crossfadeMs = DEFAULT_SELECTIVE_OPTIONS.crossfadeMs,
    protectedIntervals = [],
  } = {}
) {
  const sr = Math.max(8000, Number(sampleRate) || 44100);
  const fadeFrames = Math.max(1, Math.round((sr * Math.max(0, Number(crossfadeMs) || 0)) / 1000));

  const protectedFrameBlocks = normalizeProtectedIntervals(protectedIntervals || []).map((p) => ({
    startFrame: Math.max(0, Math.floor(p.start * sr)),
    endFrame: Math.max(0, Math.ceil(p.end * sr)),
  }));
  const compiled = [];

  for (const iv of mergedIntervals) {
    const startFrame = Math.max(0, Math.round(iv.start * sr));
    const endFrame = Math.max(startFrame + 1, Math.round(iv.end * sr));

    let fadeInStart = startFrame;
    let fadeInEnd = Math.min(startFrame + fadeFrames, Math.floor((startFrame + endFrame) / 2));
    let fadeOutStart = Math.max(fadeInEnd, endFrame - fadeFrames);
    let fadeOutEnd = endFrame;

    if (protectedFrameBlocks.length > 0) {
      let skipRange = false;
      for (const p of protectedFrameBlocks) {
        if (p.endFrame <= fadeInStart || p.startFrame >= fadeOutEnd) continue;
        // Completely inside protected block
        if (p.startFrame <= fadeInStart && p.endFrame >= fadeOutEnd) {
          skipRange = true;
          break;
        }
        // Protected block sits immediately before / overlaps start edge
        if (p.startFrame <= fadeInStart && p.endFrame < fadeOutEnd) {
          fadeInStart = p.endFrame;
          fadeInEnd = Math.max(fadeInStart, fadeInEnd);
        } else if (p.startFrame > fadeInStart && p.endFrame >= fadeOutEnd) {
          // Protected block sits immediately after / overlaps end edge
          fadeOutEnd = p.startFrame;
          fadeOutStart = Math.min(fadeOutStart, fadeOutEnd);
        } else {
          // Safety clamp if protected block sits near edge
          fadeOutEnd = Math.min(fadeOutEnd, p.startFrame);
          fadeOutStart = Math.min(fadeOutStart, fadeOutEnd);
        }
      }
      if (skipRange || fadeOutEnd <= fadeInStart) continue;
      fadeInEnd = Math.min(fadeInEnd, fadeOutEnd);
      fadeOutStart = Math.max(fadeInEnd, Math.min(fadeOutStart, fadeOutEnd));
    }

    if (compiled.length > 0) {
      const prev = compiled[compiled.length - 1];
      if (fadeInStart < prev.fadeOutEnd) {
        // Guard against any custom mergeGapMs < crossfadeMs overlap
        const mid = Math.floor((prev.fadeOutStart + fadeInEnd) / 2);
        prev.fadeOutEnd = Math.max(prev.fadeOutStart, mid);
        fadeInStart = prev.fadeOutEnd;
        fadeInEnd = Math.max(fadeInStart, fadeInEnd);
      }
    }

    compiled.push({
      startFrame,
      endFrame,
      fadeInStart,
      fadeInEnd,
      fadeOutStart,
      fadeOutEnd,
    });
  }
  return compiled;
}

function clampInt16(val) {
  if (val > 32767) return 32767;
  if (val < -32768) return -32768;
  return val;
}

function softLimitInt16(val) {
  const absVal = Math.abs(val);
  const knee = 28000;
  if (absVal <= knee) return clampInt16(Math.round(val));
  const headroom = 32200 - knee;
  const excess = (absVal - knee) / headroom;
  const limited = knee + headroom * Math.tanh(excess);
  return clampInt16(Math.round(val < 0 ? -limited : limited));
}

function sampleSfxGainAtFrame(frameIdx, sfxGainFrames, sfxGainFrameLen) {
  if (!sfxGainFrames || sfxGainFrames.length === 0 || !sfxGainFrameLen || sfxGainFrameLen <= 0) {
    return 1.0;
  }
  const pos = frameIdx / sfxGainFrameLen;
  const idx0 = Math.floor(pos);
  if (idx0 < 0) return sfxGainFrames[0] || 1.0;
  if (idx0 >= sfxGainFrames.length - 1) return sfxGainFrames[sfxGainFrames.length - 1] || 1.0;
  const frac = pos - idx0;
  const g0 = sfxGainFrames[idx0] || 1.0;
  const g1 = sfxGainFrames[idx0 + 1] || 1.0;
  return g0 + (g1 - g0) * frac;
}

function hasActiveSfxGainInRange(startFrame, endFrame, sfxGainFrames, sfxGainFrameLen) {
  if (!sfxGainFrames || sfxGainFrames.length === 0 || !sfxGainFrameLen || sfxGainFrameLen <= 0) {
    return false;
  }
  const i0 = Math.max(0, Math.floor(startFrame / sfxGainFrameLen));
  const i1 = Math.min(sfxGainFrames.length - 1, Math.ceil(endFrame / sfxGainFrameLen));
  for (let i = i0; i <= i1; i += 1) {
    if (sfxGainFrames[i] > 1.001) return true;
  }
  return false;
}

/**
 * Pure PCM Int16LE mixer for one chunk of interleaved frames.
 * - Outside spoken intervals: copies original audio bit-for-bit.
 * - Inside spoken intervals: copies Demucs no_vocals bit-for-bit (or applies smooth capped
 *   stem level-loss compensation gain on verified SFX frames when `sfxGainFrames` is provided).
 * - Across 40ms edges: smooth raised-cosine crossfade.
 *
 * Returns updated rangeCursor for O(N) streaming across chunks.
 */
function mixSelectiveInt16Buffers(
  origBuf,
  nvBuf,
  outBuf,
  {
    frameOffset = 0,
    frameCount = 0,
    channels = 2,
    compiledRanges = [],
    rangeCursor = 0,
    sfxGainFrames = null,
    sfxGainFrameLen = 0,
  } = {}
) {
  const bytesPerFrame = channels * 2;
  const totalFrames = Math.min(
    frameCount,
    Math.floor(origBuf.length / bytesPerFrame),
    Math.floor(nvBuf.length / bytesPerFrame),
    Math.floor(outBuf.length / bytesPerFrame)
  );
  if (totalFrames <= 0) return rangeCursor;

  const chunkStart = frameOffset;
  const chunkEnd = frameOffset + totalFrames;
  let cursor = rangeCursor;

  while (cursor < compiledRanges.length && compiledRanges[cursor].fadeOutEnd <= chunkStart) {
    cursor += 1;
  }

  let f = chunkStart;
  while (f < chunkEnd) {
    const range = cursor < compiledRanges.length ? compiledRanges[cursor] : null;

    // 1. Completely outside (before next spoken range or after last range) -> bit-exact ORIGINAL
    if (!range || f < range.fadeInStart) {
      const stopFrame = range ? Math.min(chunkEnd, range.fadeInStart) : chunkEnd;
      const byteStart = (f - chunkStart) * bytesPerFrame;
      const byteEnd = (stopFrame - chunkStart) * bytesPerFrame;
      origBuf.copy(outBuf, byteStart, byteStart, byteEnd);
      f = stopFrame;
      continue;
    }

    // 2. Fade-in ramp (original -> no_vocals via raised-cosine)
    if (f < range.fadeInEnd) {
      const stopFrame = Math.min(chunkEnd, range.fadeInEnd);
      const span = Math.max(1, range.fadeInEnd - range.fadeInStart);
      const useSfxGain = hasActiveSfxGainInRange(f, stopFrame, sfxGainFrames, sfxGainFrameLen);
      for (let cur = f; cur < stopFrame; cur += 1) {
        const phase = (cur - range.fadeInStart) / span;
        const w = 0.5 - 0.5 * Math.cos(Math.PI * phase);
        const invW = 1.0 - w;
        const sfxG = useSfxGain ? sampleSfxGainAtFrame(cur, sfxGainFrames, sfxGainFrameLen) : 1.0;
        const baseByte = (cur - chunkStart) * bytesPerFrame;
        for (let ch = 0; ch < channels; ch += 1) {
          const off = baseByte + ch * 2;
          const oVal = origBuf.readInt16LE(off);
          const nVal = nvBuf.readInt16LE(off) * sfxG;
          const mixed = oVal * invW + nVal * w;
          outBuf.writeInt16LE(sfxG > 1.001 ? softLimitInt16(mixed) : clampInt16(Math.round(mixed)), off);
        }
      }
      f = stopFrame;
      continue;
    }

    // 3. Pure spoken interior -> bit-exact NO_VOCALS (or smooth capped SFX level compensation)
    if (f < range.fadeOutStart) {
      const stopFrame = Math.min(chunkEnd, range.fadeOutStart);
      if (hasActiveSfxGainInRange(f, stopFrame, sfxGainFrames, sfxGainFrameLen)) {
        for (let cur = f; cur < stopFrame; cur += 1) {
          const sfxG = sampleSfxGainAtFrame(cur, sfxGainFrames, sfxGainFrameLen);
          const baseByte = (cur - chunkStart) * bytesPerFrame;
          if (sfxG <= 1.001) {
            for (let ch = 0; ch < channels; ch += 1) {
              const off = baseByte + ch * 2;
              outBuf.writeInt16LE(nvBuf.readInt16LE(off), off);
            }
          } else {
            for (let ch = 0; ch < channels; ch += 1) {
              const off = baseByte + ch * 2;
              outBuf.writeInt16LE(softLimitInt16(nvBuf.readInt16LE(off) * sfxG), off);
            }
          }
        }
      } else {
        const byteStart = (f - chunkStart) * bytesPerFrame;
        const byteEnd = (stopFrame - chunkStart) * bytesPerFrame;
        nvBuf.copy(outBuf, byteStart, byteStart, byteEnd);
      }
      f = stopFrame;
      continue;
    }

    // 4. Fade-out ramp (no_vocals -> original via raised-cosine)
    if (f < range.fadeOutEnd) {
      const stopFrame = Math.min(chunkEnd, range.fadeOutEnd);
      const span = Math.max(1, range.fadeOutEnd - range.fadeOutStart);
      const useSfxGain = hasActiveSfxGainInRange(f, stopFrame, sfxGainFrames, sfxGainFrameLen);
      for (let cur = f; cur < stopFrame; cur += 1) {
        const phase = (cur - range.fadeOutStart) / span;
        const w = 0.5 + 0.5 * Math.cos(Math.PI * phase);
        const invW = 1.0 - w;
        const sfxG = useSfxGain ? sampleSfxGainAtFrame(cur, sfxGainFrames, sfxGainFrameLen) : 1.0;
        const baseByte = (cur - chunkStart) * bytesPerFrame;
        for (let ch = 0; ch < channels; ch += 1) {
          const off = baseByte + ch * 2;
          const oVal = origBuf.readInt16LE(off);
          const nVal = nvBuf.readInt16LE(off) * sfxG;
          const mixed = oVal * invW + nVal * w;
          outBuf.writeInt16LE(sfxG > 1.001 ? softLimitInt16(mixed) : clampInt16(Math.round(mixed)), off);
        }
      }
      f = stopFrame;
      if (f >= range.fadeOutEnd) cursor += 1;
      continue;
    }

    cursor += 1;
  }

  return cursor;
}

function readWavHeaderInfo(wavPath) {
  const fallback = { sampleRate: 44100, channels: 2 };
  let fd = null;
  try {
    fd = fs.openSync(wavPath, "r");
    const header = Buffer.alloc(128);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    if (bytesRead < 36) return fallback;
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
      return fallback;
    }
    let offset = 12;
    while (offset + 8 <= bytesRead) {
      const chunkId = header.toString("ascii", offset, offset + 4);
      const chunkSize = header.readUInt32LE(offset + 4);
      if (chunkId === "fmt " && offset + 24 <= bytesRead) {
        const channels = header.readUInt16LE(offset + 10);
        const sampleRate = header.readUInt32LE(offset + 12);
        return {
          sampleRate: sampleRate >= 8000 && sampleRate <= 192000 ? sampleRate : 44100,
          channels: channels >= 1 && channels <= 2 ? channels : 2,
        };
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function buildWavHeaderBuffer({ dataByteLength = 0, sampleRate = 44100, channels = 2, bitsPerSample = 16 } = {}) {
  const header = Buffer.alloc(44);
  const safeDataLen = Math.min(0xffffffff - 36, Math.max(0, Number(dataByteLength) || 0));
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + safeDataLen, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(safeDataLen, 40);
  return header;
}

function createBufferedByteReader(stream) {
  let chunks = [];
  let bufferedBytes = 0;
  let ended = false;
  let streamError = null;
  let waiter = null;

  const wake = () => {
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve();
    }
  };

  stream.on("data", (chunk) => {
    chunks.push(chunk);
    bufferedBytes += chunk.length;
    if (bufferedBytes >= 512 * 1024) {
      stream.pause();
    }
    wake();
  });
  stream.on("end", () => {
    ended = true;
    wake();
  });
  stream.on("error", (err) => {
    streamError = err;
    ended = true;
    wake();
  });

  return {
    async readUpTo(targetBytes) {
      while (bufferedBytes < targetBytes && !ended) {
        if (stream.isPaused()) stream.resume();
        await new Promise((resolve) => {
          waiter = resolve;
        });
      }
      if (streamError) throw streamError;
      if (bufferedBytes === 0) return Buffer.alloc(0);

      const take = Math.min(targetBytes, bufferedBytes);
      const out = Buffer.allocUnsafe(take);
      let written = 0;
      while (written < take && chunks.length > 0) {
        const head = chunks[0];
        const needed = take - written;
        if (head.length <= needed) {
          head.copy(out, written);
          written += head.length;
          chunks.shift();
        } else {
          head.copy(out, written, 0, needed);
          chunks[0] = head.subarray(needed);
          written += needed;
        }
      }
      bufferedBytes -= written;
      if (bufferedBytes < 256 * 1024 && !ended && stream.isPaused()) {
        stream.resume();
      }
      return out;
    },
  };
}

function spawnPcmDecoder(ffmpegBin, inputPath, { sampleRate, channels }) {
  const proc = spawn(
    ffmpegBin,
    [
      "-hide_banner",
      "-loglevel", "error",
      "-threads", "2",
      "-i", inputPath,
      "-vn",
      "-ac", String(channels),
      "-ar", String(sampleRate),
      "-f", "s16le",
      "pipe:1",
    ],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
  );
  applyBelowNormalPriority(proc);
  let stderr = "";
  proc.stderr.on("data", (d) => {
    if (stderr.length < 4096) stderr += d.toString("utf8");
  });
  const exitPromise = new Promise((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stderr }));
  });
  return { proc, exitPromise };
}

function readSelectiveMeta(metaPath) {
  try {
    if (!fs.existsSync(metaPath)) return null;
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function deserializeCompactIntervals(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  return normalizeProtectedIntervals(raw);
}

function serializeCompactIntervals(intervals = []) {
  return normalizeProtectedIntervals(intervals).map((iv) => [
    Number(iv.start.toFixed(3)),
    Number(iv.end.toFixed(3)),
  ]);
}

/**
 * Read preserved fight/SFX intervals from `selective_clean_bgm.meta.json` beside a
 * Smart selective Clean BGM file so Preview, Proxy Preview, and Export share the
 * exact same unducked SFX windows inside speech intervals.
 */
function readSelectiveSfxPreserveIntervals(bgmAudioPathOrDir) {
  if (!bgmAudioPathOrDir || typeof bgmAudioPathOrDir !== "string") return [];
  try {
    const cleanPath = bgmAudioPathOrDir.split("?")[0].split("#")[0];
    let metaPath = null;
    if (path.basename(cleanPath).toLowerCase() === SELECTIVE_CLEAN_BGM_META_FILENAME) {
      metaPath = cleanPath;
    } else if (path.basename(cleanPath).toLowerCase() === SELECTIVE_CLEAN_BGM_FILENAME) {
      metaPath = path.join(path.dirname(cleanPath), SELECTIVE_CLEAN_BGM_META_FILENAME);
    } else if (fs.existsSync(cleanPath) && fs.statSync(cleanPath).isDirectory()) {
      metaPath = path.join(cleanPath, SELECTIVE_CLEAN_BGM_META_FILENAME);
    } else {
      return [];
    }
    const meta = readSelectiveMeta(metaPath);
    if (!meta || !Array.isArray(meta.sfxPreserveIntervals)) return [];
    return deserializeCompactIntervals(meta.sfxPreserveIntervals);
  } catch {
    return [];
  }
}

function computeNumericMedian(values) {
  if (!values || values.length === 0) return -90;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function extractBooleanMaskIntervals(mask, { frameSec = 0.02, minFrames = 2, mergeGapFrames = 0 } = {}) {
  if (!mask || mask.length === 0) return [];
  const raw = [];
  let startIdx = -1;
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i]) {
      if (startIdx === -1) startIdx = i;
    } else if (startIdx !== -1) {
      if (i - startIdx >= minFrames) {
        raw.push({ start: startIdx, end: i });
      }
      startIdx = -1;
    }
  }
  if (startIdx !== -1 && mask.length - startIdx >= minFrames) {
    raw.push({ start: startIdx, end: mask.length });
  }
  if (raw.length === 0) return [];
  const merged = [raw[0]];
  for (let i = 1; i < raw.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = raw[i];
    if (cur.start - prev.end <= mergeGapFrames) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged.map((r) => ({
    start: Number((r.start * frameSec).toFixed(3)),
    end: Number((r.end * frameSec).toFixed(3)),
  }));
}

const FFT_SIZE = 512;
const FFT_HALF = FFT_SIZE >> 1;
const FFT_HANN = (() => {
  const w = new Float32Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i += 1) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
  }
  return w;
})();
const FFT_BIT_REV = (() => {
  const rev = new Uint16Array(FFT_SIZE);
  const bits = 9; // log2(512)
  for (let i = 0; i < FFT_SIZE; i += 1) {
    let x = i;
    let r = 0;
    for (let b = 0; b < bits; b += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  return rev;
})();
const FFT_COS = (() => {
  const c = new Float32Array(FFT_HALF);
  for (let i = 0; i < FFT_HALF; i += 1) c[i] = Math.cos((-2 * Math.PI * i) / FFT_SIZE);
  return c;
})();
const FFT_SIN = (() => {
  const s = new Float32Array(FFT_HALF);
  for (let i = 0; i < FFT_HALF; i += 1) s[i] = Math.sin((-2 * Math.PI * i) / FFT_SIZE);
  return s;
})();

function runRadix2Fft512(re, im) {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = FFT_BIT_REV[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let i = 0; i < FFT_SIZE; i += size) {
      for (let j = 0; j < half; j += 1) {
        const twIdx = j * step;
        const wr = FFT_COS[twIdx];
        const wi = FFT_SIN[twIdx];
        const k = i + j;
        const l = k + half;
        const tr = wr * re[l] - wi * im[l];
        const ti = wr * im[l] + wi * re[l];
        re[l] = re[k] - tr;
        im[l] = im[k] - ti;
        re[k] += tr;
        im[k] += ti;
      }
    }
  }
}

const MAX_SFX_COMP_GAIN_DB = 9.0;

/**
 * Pure frame-level analyzer for fight/footstep/gunshot/whoosh/impact SFX inside subtitle speech intervals.
 *
 * Separates two cases inside each speech interval:
 * 1) `unspokenSfxIntervals`: sub-windows (>=40ms) where `vocals.wav` has NO active speech
 *    (<= -38 dB across +/-40ms guard) while SFX/footstep/hit is active (>= -48 dB RMS or
 *    >= -36 dB peak, and >= +8 dB above vocals). Kept 100% bit-exact original AND unducked.
 * 2) `fightSfxIntervals`: sub-windows where separated `no_vocals_full.wav` carries fight,
 *    footstep, gunshot, whoosh, or transient SFX detected by combined energy + crest/peak +
 *    positive spectral flux above the speech-interval steady OST median, while rejecting
 *    phase-locked vocal bleed (`nvVocSpCoh > 0.30` during speech-dominant frames).
 *    Uses `no_vocals_full.wav` (Chinese speech stays closed), plays at 100% level (gain 1.0,
 *    unducked), and computes smooth peak-safe stem level-loss compensation (`sfxCompGainLinear`,
 *    capped <= +9 dB) toward original level while proving zero Chinese speech leak.
 */
function detectSpeechIntervalSfxFromFrames({
  nvRmsDb = [],
  nvPeakDb = [],
  vocRmsDb = null,
  origRmsDb = null,
  nvFluxDb = null,
  nvNormFlux = null,
  nvVocSpCoh = null,
  speechIntervals = [],
  frameSec = 0.02,
} = {}) {
  const nFrames = Math.min(nvRmsDb.length, nvPeakDb.length);
  if (nFrames === 0 || !Array.isArray(speechIntervals) || speechIntervals.length === 0) {
    return {
      unspokenSfxIntervals: [],
      fightSfxIntervals: [],
      sfxPreserveIntervals: [],
      sfxCompGainLinear: null,
      sfxCompFrameSec: frameSec,
      maxSfxCompGainDb: 0,
      avgSfxCompGainDb: 0,
      maxPreservedSpeechCoh: 0,
      speechNvMedianDb: -90,
      sfxRmsThreshDb: -45,
    };
  }

  const spMask = new Uint8Array(nFrames);
  for (const iv of speechIntervals) {
    const s = Math.max(0, Math.floor(Number(iv.start) / frameSec));
    const e = Math.min(nFrames, Math.ceil(Number(iv.end) / frameSec));
    for (let i = s; i < e; i += 1) spMask[i] = 1;
  }

  const spNvVals = [];
  const hasFlux = Boolean(nvFluxDb && nvNormFlux && nvFluxDb.length >= nFrames && nvNormFlux.length >= nFrames);
  const spFluxVals = [];
  for (let i = 0; i < nFrames; i += 1) {
    if (spMask[i]) {
      spNvVals.push(nvRmsDb[i]);
      if (hasFlux) spFluxVals.push(nvFluxDb[i]);
    }
  }
  if (spNvVals.length === 0) {
    return {
      unspokenSfxIntervals: [],
      fightSfxIntervals: [],
      sfxPreserveIntervals: [],
      sfxCompGainLinear: null,
      sfxCompFrameSec: frameSec,
      maxSfxCompGainDb: 0,
      avgSfxCompGainDb: 0,
      maxPreservedSpeechCoh: 0,
      speechNvMedianDb: -90,
      sfxRmsThreshDb: -45,
    };
  }

  const speechNvMedianDb = Number(computeNumericMedian(spNvVals).toFixed(1));
  const speechFluxMedianDb = hasFlux ? computeNumericMedian(spFluxVals) : -90;

  // Lower adaptive thresholds so soft footsteps, gunshots, cloth rustles, and whooshes count
  // while steady constant OST/music stays ducked under speech.
  const rmsThresh = Math.max(-45.0, speechNvMedianDb + 10.0);
  const peakThresh = Math.max(-34.0, speechNvMedianDb + 14.0);
  const softRmsFloor = Math.max(-48.0, speechNvMedianDb + 6.0);
  const crestPeakThresh = Math.max(-35.0, speechNvMedianDb + 12.0);
  const fluxRmsFloor = Math.max(-50.0, speechNvMedianDb + 1.5);
  const fluxPeakFloor = Math.max(-36.0, speechNvMedianDb + 6.0);
  const fluxDbThresh = Math.max(-54.0, speechFluxMedianDb + 9.0);
  const tailRmsFloor = Math.max(-48.0, speechNvMedianDb + 7.0);
  const tailPeakFloor = Math.max(-35.0, speechNvMedianDb + 12.0);
  const sharpSinglePeakThresh = Math.max(-26.0, speechNvMedianDb + 18.0);

  const hasVocals = Boolean(vocRmsDb && vocRmsDb.length >= nFrames);
  const hasOrig = Boolean(origRmsDb && origRmsDb.length >= nFrames);
  const hasSpCoh = Boolean(nvVocSpCoh && nvVocSpCoh.length >= nFrames);

  // 1. Unspoken SFX inside speech intervals (vocals <= -38 dB with +/-40ms guard)
  const unspokenMask = new Uint8Array(nFrames);
  if (hasVocals) {
    const vocActiveGuarded = new Uint8Array(nFrames);
    for (let i = 0; i < nFrames; i += 1) {
      if (vocRmsDb[i] > -38.0) {
        const lo = Math.max(0, i - 2);
        const hi = Math.min(nFrames - 1, i + 2);
        for (let j = lo; j <= hi; j += 1) vocActiveGuarded[j] = 1;
      }
    }
    for (let i = 0; i < nFrames; i += 1) {
      if (
        spMask[i] &&
        !vocActiveGuarded[i] &&
        (nvRmsDb[i] >= -48.0 || nvPeakDb[i] >= -36.0) &&
        (nvRmsDb[i] - vocRmsDb[i]) >= 8.0
      ) {
        unspokenMask[i] = 1;
      }
    }
  }

  // Anti-vocal-bleed guard: reject frames where speech-dominant vocals correlate positively
  // with no_vocals_full across the 250-3800 Hz speech band.
  const vocalBleedMask = new Uint8Array(nFrames);
  if (hasVocals && hasSpCoh) {
    for (let i = 0; i < nFrames; i += 1) {
      if (
        spMask[i] &&
        vocRmsDb[i] > -35.0 &&
        (vocRmsDb[i] - nvRmsDb[i]) > 12.0 &&
        nvVocSpCoh[i] > 0.30
      ) {
        vocalBleedMask[i] = 1;
      }
    }
  }

  // 2. Broadened simultaneous SFX detection inside active speech (energy + transient + spectral flux)
  const rawFightMask = new Uint8Array(nFrames);
  for (let i = 0; i < nFrames; i += 1) {
    if (!spMask[i] || vocalBleedMask[i]) continue;
    const rms = nvRmsDb[i];
    const pk = nvPeakDb[i];
    const crest = pk - rms;
    const isRmsBurst = rms >= rmsThresh;
    const isPeakBurst = pk >= peakThresh && rms >= softRmsFloor;
    const isSharpTransient = crest >= 9.0 && rms >= softRmsFloor && pk >= crestPeakThresh;
    const isSpectralFluxSfx = hasFlux &&
      nvNormFlux[i] >= 0.36 &&
      nvFluxDb[i] >= fluxDbThresh &&
      rms >= fluxRmsFloor &&
      pk >= fluxPeakFloor;
    if (isRmsBurst || isPeakBurst || isSharpTransient || isSpectralFluxSfx) {
      rawFightMask[i] = 1;
    }
  }

  const confirmedFightMask = new Uint8Array(nFrames);
  for (let i = 0; i < nFrames; i += 1) {
    if (!spMask[i] || vocalBleedMask[i]) continue;
    let neighbors = 0;
    const lo = Math.max(0, i - 1);
    const hi = Math.min(nFrames - 1, i + 1);
    for (let j = lo; j <= hi; j += 1) neighbors += rawFightMask[j];
    const isStrongImpulse = rawFightMask[i] && (
      nvPeakDb[i] >= sharpSinglePeakThresh ||
      (hasFlux && nvNormFlux[i] >= 0.50 && nvPeakDb[i] >= crestPeakThresh)
    );
    if (neighbors >= 2 || isStrongImpulse) {
      confirmedFightMask[i] = 1;
    }
  }

  // Grow onset and decay tails through contiguous audible SFX frames so footsteps/whooshes don't chop
  const grownMask = new Uint8Array(confirmedFightMask);
  for (let i = 1; i < nFrames; i += 1) {
    if (
      spMask[i] &&
      !vocalBleedMask[i] &&
      grownMask[i - 1] &&
      (nvRmsDb[i] >= tailRmsFloor || nvPeakDb[i] >= tailPeakFloor)
    ) {
      grownMask[i] = 1;
    }
  }
  for (let i = nFrames - 2; i >= 0; i -= 1) {
    if (
      spMask[i] &&
      !vocalBleedMask[i] &&
      grownMask[i + 1] &&
      (nvRmsDb[i] >= tailRmsFloor || nvPeakDb[i] >= tailPeakFloor)
    ) {
      grownMask[i] = 1;
    }
  }

  // Pad +/-40ms (+/-2 frames) inside speech intervals so hit onset & tail stay 100% intact
  const fightMask = new Uint8Array(nFrames);
  for (let i = 0; i < nFrames; i += 1) {
    if (!grownMask[i]) continue;
    const lo = Math.max(0, i - 2);
    const hi = Math.min(nFrames - 1, i + 2);
    for (let j = lo; j <= hi; j += 1) {
      if (spMask[j] && !vocalBleedMask[j]) fightMask[j] = 1;
    }
  }

  // 3. Capped stem level-loss compensation on verified simultaneous SFX frames
  // Restrict to `grownMask` (actual SFX frames, not quiet +/-40ms padding frames) so pure-speech edges get 0 dB gain.
  const rawGainDb = new Float32Array(nFrames);
  let maxPreservedSpeechCoh = 0;
  if (hasOrig) {
    for (let i = 0; i < nFrames; i += 1) {
      if (!grownMask[i] || unspokenMask[i] || vocalBleedMask[i]) continue;
      const nvRms = nvRmsDb[i];
      const origRms = origRmsDb[i];
      const gap = origRms - nvRms;
      const isSpeechDom = hasVocals && vocRmsDb[i] > -35.0 && (vocRmsDb[i] - nvRms) >= 6.0;
      const leakCoh = (hasSpCoh && isSpeechDom) ? Math.max(0, nvVocSpCoh[i]) : 0;
      if (leakCoh > maxPreservedSpeechCoh) maxPreservedSpeechCoh = leakCoh;
      if (gap <= 4.0 || nvRms >= -18.0) continue;
      const cohFactor = leakCoh <= 0.15 ? 1.0 : Math.max(0, 1.0 - (leakCoh - 0.15) / 0.15);
      if (cohFactor <= 0.01) continue;
      const targetBoost = Math.min(MAX_SFX_COMP_GAIN_DB, Math.max(0, (gap - 4.0) * 0.75));
      const maxByTarget = Math.max(0, Math.min(origRms - 2.5, -15.0) - nvRms);
      const maxByPeak = Math.max(0, -2.0 - nvPeakDb[i]);
      const quietCap = (hasVocals && nvRms < -42.0 && vocRmsDb[i] > -22.0) ? 6.5 : MAX_SFX_COMP_GAIN_DB;
      rawGainDb[i] = Math.max(0, Math.min(targetBoost, maxByTarget, maxByPeak, quietCap) * cohFactor);
    }
  }

  // Smooth attack/release gain envelope (never bleeds into unspoken or pure-speech frames)
  const sfxCompGainLinear = new Float32Array(nFrames);
  let prevDb = 0;
  let maxCompDb = 0;
  let sumCompDb = 0;
  let compFrameCount = 0;
  for (let i = 0; i < nFrames; i += 1) {
    const targetDb = (grownMask[i] && !unspokenMask[i] && !vocalBleedMask[i]) ? rawGainDb[i] : 0;
    const alpha = targetDb > prevDb ? 0.70 : 0.35;
    let smoothed = prevDb + alpha * (targetDb - prevDb);
    if (!fightMask[i] || unspokenMask[i] || vocalBleedMask[i] || smoothed < 0.05) {
      smoothed = 0;
    }
    prevDb = smoothed;
    if (smoothed > 0.05) {
      if (smoothed > maxCompDb) maxCompDb = smoothed;
      sumCompDb += smoothed;
      compFrameCount += 1;
      sfxCompGainLinear[i] = Math.pow(10, smoothed / 20);
    } else {
      sfxCompGainLinear[i] = 1.0;
    }
  }

  const clampToSpeechBounds = (intervals) => {
    const out = [];
    for (const item of intervals) {
      for (const sp of speechIntervals) {
        const s = Math.max(item.start, sp.start);
        const e = Math.min(item.end, sp.end);
        if (e - s >= frameSec * 1.5) {
          out.push({ start: Number(s.toFixed(3)), end: Number(e.toFixed(3)) });
        }
      }
    }
    return normalizeProtectedIntervals(out);
  };

  const unspokenSfxIntervals = clampToSpeechBounds(
    extractBooleanMaskIntervals(unspokenMask, { frameSec, minFrames: 2, mergeGapFrames: 2 })
  );
  const fightSfxIntervals = clampToSpeechBounds(
    extractBooleanMaskIntervals(fightMask, { frameSec, minFrames: 2, mergeGapFrames: 6 })
  );
  const sfxPreserveIntervals = normalizeProtectedIntervals([
    ...unspokenSfxIntervals,
    ...fightSfxIntervals,
  ]);

  return {
    unspokenSfxIntervals,
    fightSfxIntervals,
    sfxPreserveIntervals,
    sfxCompGainLinear: compFrameCount > 0 ? sfxCompGainLinear : null,
    sfxCompFrameSec: frameSec,
    maxSfxCompGainDb: Number(maxCompDb.toFixed(2)),
    avgSfxCompGainDb: compFrameCount > 0 ? Number((sumCompDb / compFrameCount).toFixed(2)) : 0,
    maxPreservedSpeechCoh: Number(maxPreservedSpeechCoh.toFixed(3)),
    speechNvMedianDb,
    sfxRmsThreshDb: Number(rmsThresh.toFixed(1)),
  };
}

/**
 * Stream-analyze separated `no_vocals_full.wav` (plus optional sibling `vocals.wav` and
 * `originalAudioPath`) in 20ms PCM frames to locate unspoken SFX, simultaneous fight/footstep/
 * gunshot/whoosh SFX (via energy + transient + spectral flux), and peak-safe stem level
 * compensation gated by 100ms speech-band vocals coherence.
 */
async function analyzeStemSfxInsideSpeech({
  noVocalsPath,
  vocalsPath = null,
  originalAudioPath = null,
  speechIntervals = [],
  sampleRate = 44100,
  channels = 2,
  frameMs = 20,
} = {}) {
  const empty = {
    unspokenSfxIntervals: [],
    fightSfxIntervals: [],
    sfxPreserveIntervals: [],
    sfxCompGainLinear: null,
    sfxCompFrameSec: frameMs / 1000,
    sfxCompFrameLen: Math.max(160, Math.round((sampleRate * frameMs) / 1000)),
    maxSfxCompGainDb: 0,
    avgSfxCompGainDb: 0,
    maxPreservedSpeechCoh: 0,
    speechNvMedianDb: -90,
    sfxRmsThreshDb: -45,
  };
  if (!noVocalsPath || !fs.existsSync(noVocalsPath) || !Array.isArray(speechIntervals) || speechIntervals.length === 0) {
    return empty;
  }

  const hasVocals = Boolean(vocalsPath && fs.existsSync(vocalsPath) && fs.statSync(vocalsPath).size > 44);
  const hasOriginal = Boolean(originalAudioPath && fs.existsSync(originalAudioPath));
  const frameFrames = Math.max(160, Math.round((sampleRate * frameMs) / 1000));
  const frameSec = frameFrames / sampleRate;
  const bytesPerFrame = channels * 2;
  const frameBytes = frameFrames * bytesPerFrame;
  const batchBytes = frameBytes * 50; // ~1s per read

  const ffmpegBin = resolveFfmpegBinary();
  const nvDec = spawnPcmDecoder(ffmpegBin, noVocalsPath, { sampleRate, channels });
  const nvReader = createBufferedByteReader(nvDec.proc.stdout);
  const vocDec = hasVocals ? spawnPcmDecoder(ffmpegBin, vocalsPath, { sampleRate, channels }) : null;
  const vocReader = vocDec ? createBufferedByteReader(vocDec.proc.stdout) : null;
  const origDec = hasOriginal ? spawnPcmDecoder(ffmpegBin, originalAudioPath, { sampleRate, channels }) : null;
  const origReader = origDec ? createBufferedByteReader(origDec.proc.stdout) : null;

  const nvRmsDb = [];
  const nvPeakDb = [];
  const vocRmsDb = hasVocals ? [] : null;
  const origRmsDb = hasOriginal ? [] : null;
  const nvFluxDb = [];
  const nvNormFlux = [];
  const spDotArr = hasVocals ? [] : null;
  const spNvEArr = hasVocals ? [] : null;
  const spVocEArr = hasVocals ? [] : null;

  const INV_32768 = 1 / 32768;
  const nvMonoBuf = new Float32Array(frameFrames);
  const vocMonoBuf = hasVocals ? new Float32Array(frameFrames) : null;
  const fftRe = new Float32Array(FFT_SIZE);
  const fftIm = new Float32Array(FFT_SIZE);
  const vocRe = hasVocals ? new Float32Array(FFT_SIZE) : null;
  const vocIm = hasVocals ? new Float32Array(FFT_SIZE) : null;
  const curMag = new Float32Array(FFT_HALF + 1);
  const prevMag = new Float32Array(FFT_HALF + 1);
  let hasPrevMag = false;
  const fftCopyCount = Math.min(frameFrames, FFT_SIZE);
  const fftSrcOffset = Math.max(0, Math.floor((frameFrames - fftCopyCount) / 2));
  const spBinLo = Math.max(1, Math.ceil((250 * FFT_SIZE) / sampleRate));
  const spBinHi = Math.min(FFT_HALF, Math.floor((3800 * FFT_SIZE) / sampleRate));

  try {
    while (true) {
      const [nvBuf, vocBuf, origBuf] = await Promise.all([
        nvReader.readUpTo(batchBytes),
        vocReader ? vocReader.readUpTo(batchBytes) : Promise.resolve(null),
        origReader ? origReader.readUpTo(batchBytes) : Promise.resolve(null),
      ]);
      const fullFrames = Math.floor(nvBuf.length / frameBytes);
      if (fullFrames === 0) break;

      for (let f = 0; f < fullFrames; f += 1) {
        const base = f * frameBytes;
        let sumSq = 0;
        let peak = 0;
        let vocSumSq = 0;
        let origSumSq = 0;
        const hasVocSlice = Boolean(vocBuf && base + frameBytes <= vocBuf.length);
        const hasOrigSlice = Boolean(origBuf && base + frameBytes <= origBuf.length);
        for (let s = 0; s < frameFrames; s += 1) {
          const off = base + s * bytesPerFrame;
          let nvMono = 0;
          let vocMono = 0;
          let origMono = 0;
          for (let ch = 0; ch < channels; ch += 1) {
            nvMono += nvBuf.readInt16LE(off + ch * 2);
            if (hasVocSlice) vocMono += vocBuf.readInt16LE(off + ch * 2);
            if (hasOrigSlice) origMono += origBuf.readInt16LE(off + ch * 2);
          }
          nvMono = (nvMono / channels) * INV_32768;
          nvMonoBuf[s] = nvMono;
          const absNv = Math.abs(nvMono);
          if (absNv > peak) peak = absNv;
          sumSq += nvMono * nvMono;
          if (hasVocSlice) {
            vocMono = (vocMono / channels) * INV_32768;
            vocMonoBuf[s] = vocMono;
            vocSumSq += vocMono * vocMono;
          } else if (vocMonoBuf) {
            vocMonoBuf[s] = 0;
          }
          if (hasOrigSlice) {
            origMono = (origMono / channels) * INV_32768;
            origSumSq += origMono * origMono;
          }
        }
        const rms = Math.sqrt(sumSq / frameFrames);
        nvRmsDb.push(20 * Math.log10(Math.max(rms, 1e-9)));
        nvPeakDb.push(20 * Math.log10(Math.max(peak, 1e-9)));
        if (vocRmsDb) {
          const vRms = hasVocSlice ? Math.sqrt(vocSumSq / frameFrames) : 0;
          vocRmsDb.push(20 * Math.log10(Math.max(vRms, 1e-9)));
        }
        if (origRmsDb) {
          const oRms = hasOrigSlice ? Math.sqrt(origSumSq / frameFrames) : rms;
          origRmsDb.push(20 * Math.log10(Math.max(oRms, 1e-9)));
        }

        // 512-pt Hann FFT for positive spectral flux and speech-band vocals coherence
        fftRe.fill(0);
        fftIm.fill(0);
        for (let k = 0; k < fftCopyCount; k += 1) {
          fftRe[k] = nvMonoBuf[fftSrcOffset + k] * FFT_HANN[k];
        }
        runRadix2Fft512(fftRe, fftIm);

        let fluxSq = 0;
        let fluxL1 = 0;
        let magL1 = 0;
        for (let k = 0; k <= FFT_HALF; k += 1) {
          const m = Math.hypot(fftRe[k], fftIm[k]);
          curMag[k] = m;
          magL1 += m;
          if (hasPrevMag) {
            const d = m - prevMag[k];
            if (d > 0) {
              fluxSq += d * d;
              fluxL1 += d;
            }
          }
          prevMag[k] = m;
        }
        if (hasPrevMag) {
          const flRms = Math.sqrt(fluxSq / (FFT_HALF + 1)) / FFT_SIZE;
          nvFluxDb.push(20 * Math.log10(Math.max(flRms, 1e-9)));
          nvNormFlux.push(fluxL1 / (magL1 + 1e-6));
        } else {
          nvFluxDb.push(-90);
          nvNormFlux.push(0);
          hasPrevMag = true;
        }

        if (hasVocals && vocRe && vocIm && spDotArr && spNvEArr && spVocEArr) {
          if (hasVocSlice) {
            vocRe.fill(0);
            vocIm.fill(0);
            for (let k = 0; k < fftCopyCount; k += 1) {
              vocRe[k] = vocMonoBuf[fftSrcOffset + k] * FFT_HANN[k];
            }
            runRadix2Fft512(vocRe, vocIm);
            let dot = 0;
            let eNv = 0;
            let eVoc = 0;
            for (let k = spBinLo; k <= spBinHi; k += 1) {
              dot += fftRe[k] * vocRe[k] + fftIm[k] * vocIm[k];
              eNv += fftRe[k] * fftRe[k] + fftIm[k] * fftIm[k];
              eVoc += vocRe[k] * vocRe[k] + vocIm[k] * vocIm[k];
            }
            spDotArr.push(dot);
            spNvEArr.push(eNv);
            spVocEArr.push(eVoc);
          } else {
            spDotArr.push(0);
            spNvEArr.push(0);
            spVocEArr.push(0);
          }
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    if (vocDec && !vocDec.proc.killed) {
      try { vocDec.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    if (origDec && !origDec.proc.killed) {
      try { origDec.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    await nvDec.exitPromise.catch(() => null);
    if (vocDec) await vocDec.exitPromise.catch(() => null);
    if (origDec) await origDec.exitPromise.catch(() => null);

    // 5-frame (100ms) pooled speech-band coherence between no_vocals_full and vocals
    let nvVocSpCoh = null;
    if (spDotArr && spDotArr.length === nvRmsDb.length) {
      const nf = spDotArr.length;
      nvVocSpCoh = new Float32Array(nf);
      for (let i = 0; i < nf; i += 1) {
        const lo = Math.max(0, i - 2);
        const hi = Math.min(nf - 1, i + 2);
        let d = 0;
        let en = 0;
        let ev = 0;
        for (let j = lo; j <= hi; j += 1) {
          d += spDotArr[j];
          en += spNvEArr[j];
          ev += spVocEArr[j];
        }
        nvVocSpCoh[i] = d / (Math.sqrt(en * ev) + 1e-12);
      }
    }

    const detected = detectSpeechIntervalSfxFromFrames({
      nvRmsDb,
      nvPeakDb,
      vocRmsDb,
      origRmsDb,
      nvFluxDb,
      nvNormFlux,
      nvVocSpCoh,
      speechIntervals,
      frameSec,
    });
    return {
      ...detected,
      sfxCompFrameLen: frameFrames,
    };
  } catch {
    if (!nvDec.proc.killed) {
      try { nvDec.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    if (vocDec && !vocDec.proc.killed) {
      try { vocDec.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    if (origDec && !origDec.proc.killed) {
      try { origDec.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    return empty;
  }
}

const LEGACY_SUBTITLE_HYBRID_STEM_WARNING =
  "Cache ចាស់គ្មាន no_vocals_full.wav (no_vocals.wav អាចជា subtitle-hybrid មានសំឡេងចិនលាយ) — ត្រូវរត់ Demucs ឡើងវិញ ១ ដងដើម្បីបង្កើត pure full stem។";

/**
 * Inspect a Demucs separation cache directory to distinguish a true pure full stem
 * (`no_vocals_full.wav`) from a legacy `no_vocals.wav` stem (which may be subtitle-hybrid).
 * NEVER labels a legacy `no_vocals.wav` file as `no_vocals_full`.
 */
function inspectCachedFullStem(cacheDir, fallbackNoVocalsPath = null) {
  if (cacheDir) {
    const pureFull = path.join(cacheDir, FULL_NO_VOCALS_FILENAME);
    try {
      if (fs.existsSync(pureFull) && fs.statSync(pureFull).size > 44) {
        return {
          pureFullStemPath: pureFull,
          legacyStemPath: null,
          hasPureFullStem: true,
          isLegacyStem: false,
          isLegacySubtitleHybrid: false,
          stemKind: "no_vocals_full",
          warning: null,
        };
      }
    } catch {
      // ignore stat errors
    }
  }

  let legacyStemPath = null;
  if (cacheDir) {
    const standardNv = path.join(cacheDir, "no_vocals.wav");
    try {
      if (fs.existsSync(standardNv) && fs.statSync(standardNv).size > 44) {
        legacyStemPath = standardNv;
      }
    } catch {
      // ignore
    }
  }
  if (!legacyStemPath && fallbackNoVocalsPath) {
    try {
      if (fs.existsSync(fallbackNoVocalsPath) && fs.statSync(fallbackNoVocalsPath).size > 44) {
        if (path.basename(fallbackNoVocalsPath) === FULL_NO_VOCALS_FILENAME) {
          return {
            pureFullStemPath: fallbackNoVocalsPath,
            legacyStemPath: null,
            hasPureFullStem: true,
            isLegacyStem: false,
            isLegacySubtitleHybrid: false,
            stemKind: "no_vocals_full",
            warning: null,
          };
        }
        legacyStemPath = fallbackNoVocalsPath;
      }
    } catch {
      // ignore
    }
  }

  let isLegacySubtitleHybrid = Boolean(legacyStemPath);
  if (cacheDir && legacyStemPath) {
    try {
      const provPath = path.join(cacheDir, "provenance.json");
      if (fs.existsSync(provPath)) {
        const prov = JSON.parse(fs.readFileSync(provPath, "utf8"));
        const ver = String(prov?.audioProcessingVersion || "").toLowerCase();
        const modelKey = String(prov?.cacheModelKey || "").toLowerCase();
        if (ver.includes("subtitle_hybrid") || modelKey.includes("subtitle_hybrid")) {
          isLegacySubtitleHybrid = true;
        }
      }
    } catch {
      // keep conservative warning when no_vocals_full.wav is absent
    }
  }

  return {
    pureFullStemPath: null,
    legacyStemPath,
    hasPureFullStem: false,
    isLegacyStem: Boolean(legacyStemPath),
    isLegacySubtitleHybrid,
    stemKind: legacyStemPath ? "legacy_no_vocals" : null,
    warning: legacyStemPath ? LEGACY_SUBTITLE_HYBRID_STEM_WARNING : null,
  };
}

/**
 * Resolve ONLY a verified pure full stem (`no_vocals_full.wav`).
 * Returns `null` when only a legacy `no_vocals.wav` exists — never aliases legacy stems as `no_vocals_full`.
 */
function resolveFullNoVocalsStemPath(cacheDir) {
  return inspectCachedFullStem(cacheDir).pureFullStemPath;
}

/**
 * Atomically replace destination WAV with Windows EPERM/EBUSY retry + in-place copy fallback.
 */
async function replaceOutputWavSafely(tmpPath, destPath) {
  const retryDelaysMs = [80, 160, 240, 320, 400];
  let lastErr = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      fs.renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const isLockErr = err?.code === "EPERM" || err?.code === "EBUSY" || err?.code === "EACCES";
      if (!isLockErr || attempt === retryDelaysMs.length) break;
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
  const isLockErr = lastErr?.code === "EPERM" || lastErr?.code === "EBUSY" || lastErr?.code === "EACCES";
  if (isLockErr) {
    fs.copyFileSync(tmpPath, destPath);
    try {
      fs.unlinkSync(tmpPath);
    } catch (_) {}
    return;
  }
  throw lastErr;
}

function isSelectiveCacheUpToDate(cacheDir, originalAudioPath, stemPath, speechIntervals = [], options = {}) {
  const selectivePath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME);
  const metaPath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_META_FILENAME);
  if (!fs.existsSync(selectivePath)) return false;
  const meta = readSelectiveMeta(metaPath);
  if (!meta || meta.version !== SELECTIVE_CLEAN_BGM_VERSION) return false;
  const expectedStemKind = path.basename(stemPath) === FULL_NO_VOCALS_FILENAME ? "no_vocals_full" : "legacy_no_vocals";
  if ((meta.sourceStemKind || "legacy_no_vocals") !== expectedStemKind) return false;
  try {
    const padBeforeMs = options.padBeforeMs ?? DEFAULT_SELECTIVE_OPTIONS.padBeforeMs;
    const padAfterMs = options.padAfterMs ?? DEFAULT_SELECTIVE_OPTIONS.padAfterMs;
    const mergeGapMs = options.mergeGapMs ?? DEFAULT_SELECTIVE_OPTIONS.mergeGapMs;
    const crossfadeMs = options.crossfadeMs ?? DEFAULT_SELECTIVE_OPTIONS.crossfadeMs;
    const protectedBlocks = normalizeProtectedIntervals(options.protectedIntervals || []);
    const merged = mergeAndPadSelectiveIntervals(speechIntervals, {
      padBeforeMs,
      padAfterMs,
      mergeGapMs,
      crossfadeMs,
      protectedIntervals: protectedBlocks,
    });
    if (merged.length === 0 && protectedBlocks.length === 0) return false;
    const expectedHash = computeSelectiveIntervalsHash(merged, {
      padBeforeMs,
      padAfterMs,
      mergeGapMs,
      crossfadeMs,
      protectedIntervals: protectedBlocks,
      mixedCueCount: Number(options.mixedCueCount || 0),
    });
    const origMtime = Math.floor(fs.statSync(originalAudioPath).mtimeMs);
    const stemMtime = Math.floor(fs.statSync(stemPath).mtimeMs);
    const siblingVocalsPath = path.join(path.dirname(stemPath), "vocals.wav");
    const vocalsMtime = (fs.existsSync(siblingVocalsPath) && fs.statSync(siblingVocalsPath).size > 44)
      ? Math.floor(fs.statSync(siblingVocalsPath).mtimeMs)
      : null;
    return (
      meta.intervalsHash === expectedHash &&
      meta.sourceMtimeMs === origMtime &&
      meta.noVocalsMtimeMs === stemMtime &&
      (meta.vocalsMtimeMs ?? null) === vocalsMtime &&
      fs.statSync(selectivePath).size > 44
    );
  } catch {
    return false;
  }
}

/**
 * Synthesize `selective_clean_bgm.wav` from original video audio + cached Demucs `no_vocals.wav`.
 *
 * Outside CSV/script spoken intervals -> 100% original audio (singing, SFX, laughter untouched).
 * Inside protected non-speech intervals -> 100% bit-exact original audio (crossfades end strictly outside).
 * Inside spoken intervals -> Demucs no_vocals with smooth ~40ms raised-cosine crossfade.
 */
async function synthesizeSelectiveCleanBgm({
  originalAudioPath,
  noVocalsPath,
  vocalsPath = null,
  outputPath = null,
  speechIntervals = [],
  protectedIntervals = [],
  mixedCueCount = 0,
  mixedSplitCount = 0,
  mixedUnSplitCount = 0,
  analyzeSfx = true,
  force = false,
  padBeforeMs = DEFAULT_SELECTIVE_OPTIONS.padBeforeMs,
  padAfterMs = DEFAULT_SELECTIVE_OPTIONS.padAfterMs,
  mergeGapMs = DEFAULT_SELECTIVE_OPTIONS.mergeGapMs,
  crossfadeMs = DEFAULT_SELECTIVE_OPTIONS.crossfadeMs,
} = {}) {
  const startedAt = Date.now();
  if (!originalAudioPath || !fs.existsSync(originalAudioPath)) {
    throw new Error(`Original audio/video not found for selective Clean BGM: ${originalAudioPath}`);
  }
  if (!noVocalsPath || !fs.existsSync(noVocalsPath)) {
    throw new Error(`Demucs no_vocals.wav not found for selective Clean BGM: ${noVocalsPath}`);
  }

  const cacheDir = path.dirname(outputPath || noVocalsPath);
  const resolvedOutPath = outputPath || path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME);
  const metaPath = path.join(path.dirname(resolvedOutPath), SELECTIVE_CLEAN_BGM_META_FILENAME);

  const normalizedProtected = normalizeProtectedIntervals(protectedIntervals || []);
  const protectedDurationSec = Number(
    normalizedProtected.reduce((acc, iv) => acc + Math.max(0, iv.end - iv.start), 0).toFixed(2)
  );
  const mergedIntervals = mergeAndPadSelectiveIntervals(speechIntervals, {
    padBeforeMs,
    padAfterMs,
    mergeGapMs,
    crossfadeMs,
    protectedIntervals: normalizedProtected,
  });

  // Only fall back to full Demucs stem when BOTH dialogue AND protected intervals are empty
  // (e.g. unscripted episode). All-laugh episodes keep 100% original audio in Smart mode!
  if (mergedIntervals.length === 0 && normalizedProtected.length === 0) {
    return {
      outputPath: noVocalsPath,
      metaPath: null,
      mode: "full",
      selectiveApplied: false,
      fallbackToFull: true,
      isCached: true,
      intervalCount: 0,
      spokenSeconds: 0,
      protectedIntervalCount: 0,
      protectedDurationSec: 0,
      mixedCueCount: Number(mixedCueCount || 0),
      mixedSplitCount: Number(mixedSplitCount || 0),
      mixedUnSplitCount: Number(mixedUnSplitCount || 0),
      processingTimeSec: 0,
    };
  }

  const origStat = fs.statSync(originalAudioPath);
  const nvStat = fs.statSync(noVocalsPath);
  const resolvedVocalsPath = vocalsPath || path.join(path.dirname(noVocalsPath), "vocals.wav");
  const hasSiblingVocals = Boolean(
    resolvedVocalsPath &&
    fs.existsSync(resolvedVocalsPath) &&
    fs.statSync(resolvedVocalsPath).size > 44
  );
  const vocalsMtimeMs = hasSiblingVocals ? Math.floor(fs.statSync(resolvedVocalsPath).mtimeMs) : null;
  const sourceStemFile = path.basename(noVocalsPath);
  const sourceStemKind = sourceStemFile === FULL_NO_VOCALS_FILENAME ? "no_vocals_full" : "legacy_no_vocals";
  const safeMixedCueCount = Number(mixedCueCount || 0);
  const safeMixedSplitCount = Number(mixedSplitCount || 0);
  const safeMixedUnSplitCount = Number(mixedUnSplitCount || 0);
  const intervalsHash = computeSelectiveIntervalsHash(mergedIntervals, {
    padBeforeMs,
    padAfterMs,
    mergeGapMs,
    crossfadeMs,
    protectedIntervals: normalizedProtected,
    mixedCueCount: safeMixedCueCount,
  });

  if (!force && fs.existsSync(resolvedOutPath)) {
    const existingMeta = readSelectiveMeta(metaPath);
    const metaStemKind = existingMeta?.sourceStemKind || "legacy_no_vocals";
    if (
      existingMeta &&
      existingMeta.version === SELECTIVE_CLEAN_BGM_VERSION &&
      existingMeta.intervalsHash === intervalsHash &&
      existingMeta.sourceMtimeMs === Math.floor(origStat.mtimeMs) &&
      existingMeta.noVocalsMtimeMs === Math.floor(nvStat.mtimeMs) &&
      (existingMeta.vocalsMtimeMs ?? null) === vocalsMtimeMs &&
      metaStemKind === sourceStemKind &&
      fs.statSync(resolvedOutPath).size > 44
    ) {
      return {
        outputPath: resolvedOutPath,
        metaPath,
        mode: "smart",
        selectiveApplied: true,
        fallbackToFull: false,
        isCached: true,
        sourceStemKind,
        sourceStemFile,
        intervalCount: existingMeta.intervalCount ?? mergedIntervals.length,
        spokenSeconds: existingMeta.spokenSeconds ?? 0,
        protectedIntervalCount: existingMeta.protectedIntervalCount ?? normalizedProtected.length,
        protectedDurationSec: existingMeta.protectedDurationSec ?? protectedDurationSec,
        unspokenSfxIntervals: deserializeCompactIntervals(existingMeta.unspokenSfxIntervals),
        fightSfxIntervals: deserializeCompactIntervals(existingMeta.fightSfxIntervals),
        sfxPreserveIntervals: deserializeCompactIntervals(existingMeta.sfxPreserveIntervals),
        unspokenSfxCount: existingMeta.unspokenSfxCount ?? 0,
        fightSfxCount: existingMeta.fightSfxCount ?? 0,
        sfxPreserveDurationSec: existingMeta.sfxPreserveDurationSec ?? 0,
        maxSfxCompGainDb: existingMeta.maxSfxCompGainDb ?? 0,
        avgSfxCompGainDb: existingMeta.avgSfxCompGainDb ?? 0,
        maxPreservedSpeechCoh: existingMeta.maxPreservedSpeechCoh ?? 0,
        speechNvMedianDb: existingMeta.speechNvMedianDb ?? null,
        mixedCueCount: existingMeta.mixedCueCount ?? safeMixedCueCount,
        mixedSplitCount: existingMeta.mixedSplitCount ?? safeMixedSplitCount,
        mixedUnSplitCount: existingMeta.mixedUnSplitCount ?? safeMixedUnSplitCount,
        totalSeconds: existingMeta.totalSeconds ?? 0,
        intervalsHash,
        version: existingMeta.version,
        updatedAt: existingMeta.updatedAt ?? null,
        processingTimeSec: 0,
      };
    }
  }

  const { sampleRate, channels } = readWavHeaderInfo(noVocalsPath);
  const bytesPerFrame = channels * 2;
  const chunkFrames = 65536;
  const chunkBytes = chunkFrames * bytesPerFrame;

  const sfxAnalysis = (analyzeSfx !== false && mergedIntervals.length > 0)
    ? await analyzeStemSfxInsideSpeech({
        noVocalsPath,
        vocalsPath: hasSiblingVocals ? resolvedVocalsPath : null,
        originalAudioPath,
        speechIntervals: mergedIntervals,
        sampleRate,
        channels,
      })
    : {
        unspokenSfxIntervals: [],
        fightSfxIntervals: [],
        sfxPreserveIntervals: [],
        sfxCompGainLinear: null,
        sfxCompFrameLen: 0,
        maxSfxCompGainDb: 0,
        avgSfxCompGainDb: 0,
        maxPreservedSpeechCoh: 0,
        speechNvMedianDb: null,
        sfxRmsThreshDb: null,
      };

  const cutProtected = sfxAnalysis.unspokenSfxIntervals.length > 0
    ? normalizeProtectedIntervals([...normalizedProtected, ...sfxAnalysis.unspokenSfxIntervals])
    : normalizedProtected;
  const effectiveCutIntervals = sfxAnalysis.unspokenSfxIntervals.length > 0
    ? mergeAndPadSelectiveIntervals(mergedIntervals, {
        padBeforeMs: 0,
        padAfterMs: 0,
        mergeGapMs: 0,
        crossfadeMs,
        protectedIntervals: cutProtected,
      })
    : mergedIntervals;
  const compiledRanges = compileSelectiveFrameRanges(effectiveCutIntervals, {
    sampleRate,
    crossfadeMs,
    protectedIntervals: cutProtected,
  });

  const ffmpegBin = resolveFfmpegBinary();
  const tmpWavPath = path.join(
    path.dirname(resolvedOutPath),
    `.tmp_selective_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`
  );

  const origDecoder = spawnPcmDecoder(ffmpegBin, originalAudioPath, { sampleRate, channels });
  const nvDecoder = spawnPcmDecoder(ffmpegBin, noVocalsPath, { sampleRate, channels });
  const origReader = createBufferedByteReader(origDecoder.proc.stdout);
  const nvReader = createBufferedByteReader(nvDecoder.proc.stdout);

  let outHandle = null;
  let totalFramesWritten = 0;

  try {
    await fs.promises.mkdir(path.dirname(resolvedOutPath), { recursive: true });
    outHandle = await fs.promises.open(tmpWavPath, "w");
    const placeholderHeader = buildWavHeaderBuffer({ dataByteLength: 0, sampleRate, channels });
    await outHandle.write(placeholderHeader, 0, placeholderHeader.length, 0);

    const mixOutBuf = Buffer.allocUnsafe(chunkBytes);
    const writeBatchBytes = Math.max(chunkBytes * 4, 1024 * 1024);
    const writeBatchBuf = Buffer.allocUnsafe(writeBatchBytes);
    let writeBatchLen = 0;
    let rangeCursor = 0;
    let writeOffset = placeholderHeader.length;

    const flushWriteBatch = async () => {
      if (writeBatchLen <= 0) return;
      await outHandle.write(writeBatchBuf, 0, writeBatchLen, writeOffset);
      writeOffset += writeBatchLen;
      writeBatchLen = 0;
      // Yield once per 1 MB flush so /uploads/* video Range streams never stall behind PCM mixing
      await new Promise((resolve) => setImmediate(resolve));
    };

    while (true) {
      const [origRaw, nvRaw] = await Promise.all([
        origReader.readUpTo(chunkBytes),
        nvReader.readUpTo(chunkBytes),
      ]);

      const nvFrames = Math.floor(nvRaw.length / bytesPerFrame);
      if (nvFrames === 0) break;

      const alignedBytes = nvFrames * bytesPerFrame;
      let origAligned = origRaw;
      if (origRaw.length < alignedBytes) {
        // If container audio ends a few samples before Demucs WAV, pad tail with nvRaw seamlessly
        origAligned = Buffer.allocUnsafe(alignedBytes);
        if (origRaw.length > 0) origRaw.copy(origAligned, 0, 0, origRaw.length);
        nvRaw.copy(origAligned, origRaw.length, origRaw.length, alignedBytes);
      } else if (origRaw.length > alignedBytes) {
        origAligned = origRaw.subarray(0, alignedBytes);
      }

      const nvAligned = nvRaw.length === alignedBytes ? nvRaw : nvRaw.subarray(0, alignedBytes);
      rangeCursor = mixSelectiveInt16Buffers(origAligned, nvAligned, mixOutBuf, {
        frameOffset: totalFramesWritten,
        frameCount: nvFrames,
        channels,
        compiledRanges,
        rangeCursor,
        sfxGainFrames: sfxAnalysis.sfxCompGainLinear || null,
        sfxGainFrameLen: sfxAnalysis.sfxCompFrameLen || 0,
      });

      if (alignedBytes > writeBatchBytes) {
        await flushWriteBatch();
        await outHandle.write(mixOutBuf, 0, alignedBytes, writeOffset);
        writeOffset += alignedBytes;
      } else {
        if (writeBatchLen + alignedBytes > writeBatchBytes) {
          await flushWriteBatch();
        }
        mixOutBuf.copy(writeBatchBuf, writeBatchLen, 0, alignedBytes);
        writeBatchLen += alignedBytes;
      }
      totalFramesWritten += nvFrames;
    }

    await flushWriteBatch();

    // Terminate original decoder cleanly if it still has trailing frames beyond nv length
    if (!origDecoder.proc.killed) {
      try { origDecoder.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    const nvExit = await nvDecoder.exitPromise;
    await origDecoder.exitPromise.catch(() => null);

    if (nvExit.code !== 0 && totalFramesWritten === 0) {
      throw new Error(`FFmpeg failed decoding no_vocals.wav (code ${nvExit.code}): ${nvExit.stderr}`);
    }
    if (totalFramesWritten === 0) {
      throw new Error("Selective Clean BGM produced 0 audio frames");
    }

    const dataByteLength = totalFramesWritten * bytesPerFrame;
    const finalHeader = buildWavHeaderBuffer({ dataByteLength, sampleRate, channels });
    await outHandle.write(finalHeader, 0, finalHeader.length, 0);
    await outHandle.close();
    outHandle = null;

    await replaceOutputWavSafely(tmpWavPath, resolvedOutPath);

    const totalSeconds = Number((totalFramesWritten / sampleRate).toFixed(2));
    const spokenSeconds = Number(
      effectiveCutIntervals.reduce((acc, iv) => acc + Math.max(0, Math.min(totalSeconds, iv.end) - iv.start), 0).toFixed(2)
    );
    const sfxPreserveDurationSec = Number(
      sfxAnalysis.sfxPreserveIntervals.reduce((acc, iv) => acc + Math.max(0, Math.min(totalSeconds, iv.end) - iv.start), 0).toFixed(2)
    );
    const processingTimeSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const meta = {
      version: SELECTIVE_CLEAN_BGM_VERSION,
      mode: "smart",
      sourceStemKind,
      sourceStemFile,
      intervalsHash,
      intervalCount: effectiveCutIntervals.length,
      spokenSeconds,
      protectedIntervalCount: normalizedProtected.length,
      protectedDurationSec,
      unspokenSfxIntervals: serializeCompactIntervals(sfxAnalysis.unspokenSfxIntervals),
      fightSfxIntervals: serializeCompactIntervals(sfxAnalysis.fightSfxIntervals),
      sfxPreserveIntervals: serializeCompactIntervals(sfxAnalysis.sfxPreserveIntervals),
      unspokenSfxCount: sfxAnalysis.unspokenSfxIntervals.length,
      fightSfxCount: sfxAnalysis.fightSfxIntervals.length,
      sfxPreserveDurationSec,
      maxSfxCompGainDb: sfxAnalysis.maxSfxCompGainDb || 0,
      avgSfxCompGainDb: sfxAnalysis.avgSfxCompGainDb || 0,
      maxPreservedSpeechCoh: sfxAnalysis.maxPreservedSpeechCoh || 0,
      speechNvMedianDb: sfxAnalysis.speechNvMedianDb,
      mixedCueCount: safeMixedCueCount,
      mixedSplitCount: safeMixedSplitCount,
      mixedUnSplitCount: safeMixedUnSplitCount,
      totalSeconds,
      padBeforeMs,
      padAfterMs,
      mergeGapMs,
      crossfadeMs,
      sampleRate,
      channels,
      sourceMtimeMs: Math.floor(origStat.mtimeMs),
      noVocalsMtimeMs: Math.floor(nvStat.mtimeMs),
      vocalsMtimeMs,
      updatedAt: Date.now(),
    };
    try {
      await fs.promises.writeFile(metaPath, JSON.stringify(meta, null, 2), "utf8");
    } catch {
      // Non-fatal metadata cache write failure
    }

    return {
      outputPath: resolvedOutPath,
      metaPath,
      mode: "smart",
      selectiveApplied: true,
      fallbackToFull: false,
      isCached: false,
      sourceStemKind,
      sourceStemFile,
      intervalCount: effectiveCutIntervals.length,
      spokenSeconds,
      protectedIntervalCount: normalizedProtected.length,
      protectedDurationSec,
      unspokenSfxIntervals: sfxAnalysis.unspokenSfxIntervals,
      fightSfxIntervals: sfxAnalysis.fightSfxIntervals,
      sfxPreserveIntervals: sfxAnalysis.sfxPreserveIntervals,
      unspokenSfxCount: sfxAnalysis.unspokenSfxIntervals.length,
      fightSfxCount: sfxAnalysis.fightSfxIntervals.length,
      sfxPreserveDurationSec,
      maxSfxCompGainDb: sfxAnalysis.maxSfxCompGainDb || 0,
      avgSfxCompGainDb: sfxAnalysis.avgSfxCompGainDb || 0,
      maxPreservedSpeechCoh: sfxAnalysis.maxPreservedSpeechCoh || 0,
      speechNvMedianDb: sfxAnalysis.speechNvMedianDb,
      mixedCueCount: safeMixedCueCount,
      mixedSplitCount: safeMixedSplitCount,
      mixedUnSplitCount: safeMixedUnSplitCount,
      totalSeconds,
      intervalsHash,
      version: SELECTIVE_CLEAN_BGM_VERSION,
      updatedAt: meta.updatedAt,
      processingTimeSec,
    };
  } catch (err) {
    if (outHandle !== null) {
      try { await outHandle.close(); } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmpWavPath)) fs.unlinkSync(tmpWavPath); } catch { /* ignore */ }
    if (!origDecoder.proc.killed) {
      try { origDecoder.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    if (!nvDecoder.proc.killed) {
      try { nvDecoder.proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
    throw err;
  }
}

/**
 * Ensure an existing episode's Smart `selective_clean_bgm.wav` is automatically upgraded
 * to the current `SELECTIVE_CLEAN_BGM_VERSION` WITHOUT rerunning Demucs whenever a pure
 * `no_vocals_full.wav` stem exists on disk. Used uniformly by status load, Proxy Preview,
 * and Final Export so stale v3/v4 selective files never play.
 */
async function ensureSelectiveCleanBgmUpToDate({
  originalAudioPath,
  bgmAudioPath,
  segments = null,
  speechIntervals = null,
  protectedIntervals = null,
  mixedCueCount = 0,
  mixedSplitCount = 0,
  mixedUnSplitCount = 0,
  cleanBgmMode = "smart",
} = {}) {
  const normalizedMode = normalizeCleanBgmMode(cleanBgmMode, "smart");
  if (
    normalizedMode !== "smart" ||
    !originalAudioPath ||
    !fs.existsSync(originalAudioPath) ||
    !bgmAudioPath ||
    !fs.existsSync(bgmAudioPath)
  ) {
    return {
      path: bgmAudioPath,
      refreshed: false,
      upToDate: false,
      meta: null,
      sfxPreserveIntervals: readSelectiveSfxPreserveIntervals(bgmAudioPath),
    };
  }

  const cacheDir = path.dirname(bgmAudioPath);
  const stemInfo = inspectCachedFullStem(cacheDir);
  if (!stemInfo.hasPureFullStem || !stemInfo.pureFullStemPath) {
    return {
      path: bgmAudioPath,
      refreshed: false,
      upToDate: false,
      meta: null,
      sfxPreserveIntervals: readSelectiveSfxPreserveIntervals(bgmAudioPath),
    };
  }

  let resolvedSpeech = Array.isArray(speechIntervals) ? speechIntervals : null;
  let resolvedProtected = Array.isArray(protectedIntervals) ? protectedIntervals : null;
  let resolvedMixed = Number(mixedCueCount || 0);
  let resolvedMixedSplit = Number(mixedSplitCount || 0);
  let resolvedMixedUnSplit = Number(mixedUnSplitCount || 0);

  if ((!resolvedSpeech || !resolvedProtected) && Array.isArray(segments) && segments.length > 0) {
    const bundle = extractProtectedNonSpeechIntervals(segments);
    if (!resolvedSpeech) resolvedSpeech = bundle.dialogueSegmentsInfo;
    if (!resolvedProtected) resolvedProtected = bundle.protectedIntervals;
    resolvedMixed = bundle.mixedCueCount || 0;
    resolvedMixedSplit = bundle.mixedSplitCount || 0;
    resolvedMixedUnSplit = bundle.mixedUnSplitCount || 0;
  }
  resolvedSpeech = Array.isArray(resolvedSpeech) ? resolvedSpeech : [];
  resolvedProtected = Array.isArray(resolvedProtected) ? resolvedProtected : [];

  const selectivePath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME);
  const metaPath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_META_FILENAME);

  if (resolvedSpeech.length === 0 && resolvedProtected.length === 0) {
    return {
      path: bgmAudioPath,
      refreshed: false,
      upToDate: false,
      meta: readSelectiveMeta(metaPath),
      sfxPreserveIntervals: readSelectiveSfxPreserveIntervals(selectivePath),
    };
  }

  const upToDate = isSelectiveCacheUpToDate(
    cacheDir,
    originalAudioPath,
    stemInfo.pureFullStemPath,
    resolvedSpeech,
    {
      protectedIntervals: resolvedProtected,
      mixedCueCount: resolvedMixed,
    }
  );
  if (upToDate && fs.existsSync(selectivePath)) {
    const meta = readSelectiveMeta(metaPath);
    return {
      path: selectivePath,
      refreshed: false,
      upToDate: true,
      meta,
      sfxPreserveIntervals: deserializeCompactIntervals(meta?.sfxPreserveIntervals),
    };
  }

  const synth = await synthesizeSelectiveCleanBgm({
    originalAudioPath,
    noVocalsPath: stemInfo.pureFullStemPath,
    outputPath: selectivePath,
    speechIntervals: resolvedSpeech,
    protectedIntervals: resolvedProtected,
    mixedCueCount: resolvedMixed,
    mixedSplitCount: resolvedMixedSplit,
    mixedUnSplitCount: resolvedMixedUnSplit,
  });
  const finalPath = synth?.selectiveApplied && fs.existsSync(selectivePath)
    ? selectivePath
    : bgmAudioPath;
  const meta = readSelectiveMeta(metaPath);
  return {
    path: finalPath,
    refreshed: Boolean(synth?.selectiveApplied && !synth?.isCached),
    upToDate: Boolean(synth?.selectiveApplied),
    meta,
    sfxPreserveIntervals: Array.isArray(synth?.sfxPreserveIntervals)
      ? synth.sfxPreserveIntervals
      : deserializeCompactIntervals(meta?.sfxPreserveIntervals),
  };
}

module.exports = {
  SELECTIVE_CLEAN_BGM_FILENAME,
  SELECTIVE_CLEAN_BGM_META_FILENAME,
  FULL_NO_VOCALS_FILENAME,
  SELECTIVE_CLEAN_BGM_VERSION,
  LEGACY_SUBTITLE_HYBRID_STEM_WARNING,
  DEFAULT_SELECTIVE_OPTIONS,
  CLEAN_BGM_MODES,
  normalizeCleanBgmMode,
  isPureNonSpeechForBgm,
  normalizeProtectedIntervals,
  extractProtectedNonSpeechIntervals,
  extractSelectiveDialogueIntervals,
  mergeAndPadSelectiveIntervals,
  computeSelectiveIntervalsHash,
  compileSelectiveFrameRanges,
  mixSelectiveInt16Buffers,
  readWavHeaderInfo,
  buildWavHeaderBuffer,
  readSelectiveMeta,
  readSelectiveSfxPreserveIntervals,
  detectSpeechIntervalSfxFromFrames,
  analyzeStemSfxInsideSpeech,
  isSelectiveCacheUpToDate,
  inspectCachedFullStem,
  resolveFullNoVocalsStemPath,
  synthesizeSelectiveCleanBgm,
  ensureSelectiveCleanBgmUpToDate,
};
