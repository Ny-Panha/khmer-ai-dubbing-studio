const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { execFile, spawn } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { FFMPEG_PATH } = require("./ffmpegProbeAndFrames");
const { isSegmentMuted, isSegmentSkipTts } = require("../../models/segmentModel");
const { parseTimeToSec } = require("../../models/timestampUtils");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");

const RATE = 48000;
const FRAME_BYTES = 4; // stereo, signed 16-bit PCM
const MAX_CONCURRENT_SLOT_DECODES = 4;
const MAX_DECODED_FRAME_CACHE = 2000;

let activeSlotDecodes = 0;
const slotDecodeWaiters = [];
const rawDecodedFrameCache = new Map();

function isAbortSignal(signal) {
  return Boolean(signal && typeof signal.addEventListener === "function" && typeof signal.removeEventListener === "function");
}

function acquireSlotDecodeSlot(signal) {
  const realSignal = isAbortSignal(signal) ? signal : null;
  if (signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSlotDecodes = Math.max(0, activeSlotDecodes - 1);
      while (slotDecodeWaiters.length > 0 && activeSlotDecodes < MAX_CONCURRENT_SLOT_DECODES) {
        const next = slotDecodeWaiters.shift();
        if (next && !next.cancelled) {
          next.grant();
          break;
        }
      }
    };
  };
  if (activeSlotDecodes < MAX_CONCURRENT_SLOT_DECODES) {
    activeSlotDecodes += 1;
    return Promise.resolve(makeRelease());
  }
  return new Promise((resolve, reject) => {
    const entry = {
      cancelled: false,
      grant: () => {
        realSignal?.removeEventListener("abort", onAbort);
        activeSlotDecodes += 1;
        resolve(makeRelease());
      },
    };
    const onAbort = () => {
      entry.cancelled = true;
      const idx = slotDecodeWaiters.indexOf(entry);
      if (idx >= 0) slotDecodeWaiters.splice(idx, 1);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    realSignal?.addEventListener("abort", onAbort, { once: true });
    slotDecodeWaiters.push(entry);
  });
}

function seconds(value) {
  return typeof value === "number" ? value : parseTimeToSec(value, NaN);
}

function needsSlotReview(seg) {
  return seg?.slotPlacementBlocked || seg?.autoFitStatus === "too_long" || seg?.autoFitStatus === "review";
}

function hasSlotLockedVoice(segments) {
  return segments?.some(s => s?.autoFitStatus === "fit" || needsSlotReview(s));
}

async function ffmpeg(args, signal) {
  const release = await acquireSlotDecodeSlot(signal);
  try {
    const execOpts = { windowsHide: true };
    if (isAbortSignal(signal)) execOpts.signal = signal;
    await run(FFMPEG_PATH, ["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y", ...args], execOpts);
  } finally {
    release();
  }
}

async function decodeFramesToFile(file, pcm, filters = [], signal = null) {
  if (!file || !path.isAbsolute(file)) throw new Error("missing file");
  await ffmpeg(["-i", file, "-map", "0:a:0", ...(filters.length ? ["-af", filters.join(",")] : []),
    "-ac", "2", "-ar", String(RATE), "-f", "s16le", pcm], signal);
  const frames = (await fs.promises.stat(pcm)).size / FRAME_BYTES;
  if (!Number.isSafeInteger(frames) || !frames) throw new Error("empty stream");
  return frames;
}

// In-memory decoded PCM byte counter for measurement-only passes: zero temp files, zero disk I/O,
// exact identical sample count as decodeFramesToFile, bounded by process-wide concurrency cap.
async function countDecodedFrames(file, filters = [], signal = null) {
  if (!file || !path.isAbsolute(file)) throw new Error("missing file");
  const realSignal = isAbortSignal(signal) ? signal : null;
  let cacheKey = null;
  if (!filters.length) {
    const st = await fs.promises.stat(file);
    cacheKey = `${file}|${st.size}|${st.mtimeMs}`;
    const cached = rawDecodedFrameCache.get(cacheKey);
    if (cached > 0) return cached;
  }
  const release = await acquireSlotDecodeSlot(signal);
  try {
    const frames = await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        return reject(err);
      }
      const args = [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
        "-i", file, "-map", "0:a:0",
        ...(filters.length ? ["-af", filters.join(",")] : []),
        "-ac", "2", "-ar", String(RATE), "-f", "s16le", "pipe:1",
      ];
      const child = spawn(FFMPEG_PATH, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      let byteCount = 0;
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        realSignal?.removeEventListener("abort", onAbort);
        if (err) reject(err); else resolve(val);
      };
      const onAbort = () => {
        try { child.kill("SIGKILL"); } catch (_) {}
        const err = new Error("Aborted");
        err.name = "AbortError";
        done(err);
      };
      realSignal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk) => { byteCount += chunk.length; });
      child.stderr.resume();
      child.on("error", (err) => done(err));
      child.on("close", (code) => {
        if (code !== 0) return done(new Error(`ffmpeg exited with code ${code}`));
        const f = byteCount / FRAME_BYTES;
        if (!Number.isSafeInteger(f) || !f) return done(new Error("empty stream"));
        done(null, f);
      });
    });
    if (cacheKey) {
      if (rawDecodedFrameCache.size >= MAX_DECODED_FRAME_CACHE) {
        const firstKey = rawDecodedFrameCache.keys().next().value;
        if (firstKey !== undefined) rawDecodedFrameCache.delete(firstKey);
      }
      rawDecodedFrameCache.set(cacheKey, frames);
    }
    return frames;
  } finally {
    release();
  }
}

async function decodedFileDuration(file, signal = null) {
  return (await countDecodedFrames(file, [], signal)) / RATE;
}

// Measure the entire signal after applying the same tempo and effects used in the output.
// Only these exact samples can enter the master. Metadata durations never bound a decoder.
async function renderSlotAudio(segments, outputPath = null, { signal } = {}) {
  const { shouldApplyInnerThoughtEffectToSegment, buildInnerThoughtFilterParts } = require("./ffmpegAudioMixAndDucking");
  const active = segments.map((seg, index) => {
    const slotStart = seconds(seg?.startSec ?? seg?.startSeconds ?? seg?.startTime ?? seg?.start);
    const slotEnd = seconds(seg?.endSec ?? seg?.endSeconds ?? seg?.endTime ?? seg?.end);
    return { seg, index, slotStart, slotEnd, start: seconds(seg?.audioStartSec ?? slotStart) };
  }).filter(({ seg }) => seg && !isSegmentMuted(seg) && !isSegmentSkipTts(seg) && !shouldSkipNonSpeechTts(seg))
    .sort((a, b) => a.start - b.start);

  // Fast measurement-only path (outputPath === null): zero temp dir / disk PCM writes + bounded parallel decodes.
  if (!outputPath) {
    const entries = active.map(({ seg, index, start, slotStart, slotEnd }) => {
      const speed = Number(seg.speed ?? seg.appliedSpeed ?? 1);
      const fileSpeed = Number(seg.audioFileSpeed ?? 1);
      const row = { id: seg.id ?? seg.segmentId ?? index + 1, index, slotStart, slotEnd, start, speed, fileSpeed, reasons: [] };
      let shouldDecode = true;
      let filters = [];
      if (![start, slotStart, slotEnd].every(Number.isFinite) || start < 0 || slotStart < 0 || slotEnd <= slotStart) {
        row.reasons.push("invalid_slot");
        shouldDecode = false;
      } else if (!(speed > 0 && speed <= 1.25 && fileSpeed > 0 && Number.isFinite(fileSpeed))) {
        row.reasons.push("invalid_speed");
        shouldDecode = false;
      } else {
        if (seg._failed || seg.audioOutdated || ["error", "failed", "outdated"].includes(seg.ttsStatus)) row.reasons.push("tts_failed");
        if (seg.userShifted && Number(seg.trackRow) > 0) row.reasons.push("manual_track_requires_review");
        if (Math.abs(start - slotStart) > 1e-9) row.reasons.push("start_mismatch");
        if (seg.userTrimmed || Number(seg.audioOffset || 0) !== 0) row.reasons.push("manual_trim_requires_review");
        if (speed !== fileSpeed) filters.push(`atempo=${speed / fileSpeed}`);
        if (shouldApplyInnerThoughtEffectToSegment(seg)) filters.push(...buildInnerThoughtFilterParts(seg));
      }
      return { seg, row, shouldDecode, filters };
    });

    const decodeTargets = entries.filter((e) => e.shouldDecode);
    let cursor = 0;
    const workers = Math.min(MAX_CONCURRENT_SLOT_DECODES, decodeTargets.length);
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < decodeTargets.length) {
          signal?.throwIfAborted();
          const entry = decodeTargets[cursor++];
          try {
            entry.row.frames = await countDecodedFrames(entry.seg.audioPath, entry.filters, signal);
          } catch (err) {
            if (signal?.aborted || err?.name === "AbortError") throw err;
            entry.row.reasons.push("unmeasured_audio");
          }
        }
      })
    );

    const rows = [];
    let furthestEnd = 0;
    for (const { row } of entries) {
      rows.push(row);
      if (!row.frames) continue;
      const offset = Math.round(row.start * RATE);
      const end = offset + row.frames;
      row.end = end / RATE;
      row.duration = row.frames / RATE;
      if (offset < Math.ceil(row.slotStart * RATE - 1e-7)) row.reasons.push("before_slot");
      if (end > Math.floor(row.slotEnd * RATE + 1e-7)) row.reasons.push("past_slot");
      row.overlapSec = Math.max(0, Math.min(end, furthestEnd) - offset) / RATE;
      if (row.overlapSec > 0) row.reasons.push("overlap");
      furthestEnd = Math.max(furthestEnd, end);
    }
    const blocked = !rows.length || rows.some(row => row.reasons.length);
    return { rows, blocked };
  }

  const dir = await fs.promises.mkdtemp(path.join(path.dirname(outputPath), ".slot-audio-"));
  const pcm = path.join(dir, "cue.pcm");
  const master = path.join(dir, "master.pcm");
  const rows = [];
  try {
    await fs.promises.writeFile(master, "");
    let furthestEnd = 0;
    for (const { seg, index, start, slotStart, slotEnd } of active) {
      signal?.throwIfAborted();
      const speed = Number(seg.speed ?? seg.appliedSpeed ?? 1);
      const fileSpeed = Number(seg.audioFileSpeed ?? 1);
      const row = { id: seg.id ?? seg.segmentId ?? index + 1, index, slotStart, slotEnd, start, speed, fileSpeed, reasons: [] };
      rows.push(row);
      if (![start, slotStart, slotEnd].every(Number.isFinite) || start < 0 || slotStart < 0 || slotEnd <= slotStart) {
        row.reasons.push("invalid_slot");
        continue;
      }
      if (!(speed > 0 && speed <= 1.25 && fileSpeed > 0 && Number.isFinite(fileSpeed))) {
        row.reasons.push("invalid_speed");
        continue;
      }
      if (seg._failed || seg.audioOutdated || ["error", "failed", "outdated"].includes(seg.ttsStatus)) row.reasons.push("tts_failed");
      if (seg.userShifted && Number(seg.trackRow) > 0) row.reasons.push("manual_track_requires_review");
      if (Math.abs(start - slotStart) > 1e-9) row.reasons.push("start_mismatch");
      if (seg.userTrimmed || Number(seg.audioOffset || 0) !== 0) row.reasons.push("manual_trim_requires_review");
      const filters = [];
      if (speed !== fileSpeed) filters.push(`atempo=${speed / fileSpeed}`);
      if (shouldApplyInnerThoughtEffectToSegment(seg)) filters.push(...buildInnerThoughtFilterParts(seg));
      try {
        row.frames = await decodeFramesToFile(seg.audioPath, pcm, filters, signal);
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") throw err;
        row.reasons.push("unmeasured_audio");
        continue;
      }
      const offset = Math.round(start * RATE);
      const end = offset + row.frames;
      row.end = end / RATE;
      row.duration = row.frames / RATE;
      if (offset < Math.ceil(slotStart * RATE - 1e-7)) row.reasons.push("before_slot");
      if (end > Math.floor(slotEnd * RATE + 1e-7)) row.reasons.push("past_slot");
      row.overlapSec = Math.max(0, Math.min(end, furthestEnd) - offset) / RATE;
      if (row.overlapSec > 0) row.reasons.push("overlap");
      furthestEnd = Math.max(furthestEnd, end);
      if (needsSlotReview(seg) && !row.reasons.length) row.reasons.push("placement_review");
      if (!row.reasons.length) {
        await pipeline(fs.createReadStream(pcm), fs.createWriteStream(master, { flags: "r+", start: offset * FRAME_BYTES }));
      }
    }
    const blocked = !rows.length || rows.some(row => row.reasons.length);

    if (!blocked) {
      const temp = path.join(dir, "verified" + path.extname(outputPath));
      await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "2", "-i", master, temp], signal);
      signal?.throwIfAborted();
      await fs.promises.rename(temp, outputPath);
    }
    return { rows, blocked };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function createSlotLockedMaster(segments, outputPath, options) {
  const { rows, blocked } = await renderSlotAudio(segments, outputPath, options);
  if (blocked) {
    const details = rows.filter(row => row.reasons.length).map(row => `#${row.id} ${row.reasons.join("+")}`);
    throw new Error("Auto-Fit review required: " + (details.join(", ") || "no audible cues"));
  }
  return outputPath;
}

module.exports = { decodedFileDuration, renderSlotAudio, createSlotLockedMaster, hasSlotLockedVoice };
