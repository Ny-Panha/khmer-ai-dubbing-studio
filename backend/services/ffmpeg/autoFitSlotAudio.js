const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { execFile } = require("node:child_process");
const run = require("node:util").promisify(execFile);
const { FFMPEG_PATH } = require("./ffmpegProbeAndFrames");
const { isSegmentMuted, isSegmentSkipTts } = require("../../models/segmentModel");
const { parseTimeToSec } = require("../../models/timestampUtils");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");

const RATE = 48000;
const FRAME_BYTES = 4; // stereo, signed 16-bit PCM

function seconds(value) {
  return typeof value === "number" ? value : parseTimeToSec(value, NaN);
}

function hasSlotLockedVoice(segments) {
  return segments?.some(s => s?.autoFitStatus === "fit" || s?.autoFitStatus === "too_long" || s?.autoFitStatus === "review");
}

async function ffmpeg(args) {
  await run(FFMPEG_PATH, ["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y", ...args], { windowsHide: true });
}

async function decodeFrames(file, pcm, filters = []) {
  if (!file || !path.isAbsolute(file)) throw new Error("missing file");
  await ffmpeg(["-i", file, "-map", "0:a:0", ...(filters.length ? ["-af", filters.join(",")] : []),
    "-ac", "2", "-ar", String(RATE), "-f", "s16le", pcm]);
  const frames = (await fs.promises.stat(pcm)).size / FRAME_BYTES;
  if (!Number.isSafeInteger(frames) || !frames) throw new Error("empty stream");
  return frames;
}

async function decodedFileDuration(file) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), ".slot-probe-"));
  try {
    return await decodeFrames(file, path.join(dir, "cue.pcm")) / RATE;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// Measure the entire signal after applying the same tempo and effects used in the output.
// Only these exact samples can enter the master. Metadata durations never bound a decoder.
async function renderSlotAudio(segments, outputPath = null, { signal } = {}) {
  const { shouldApplyInnerThoughtEffectToSegment, buildInnerThoughtFilterParts } = require("./ffmpegAudioMixAndDucking");
  const dir = await fs.promises.mkdtemp(path.join(outputPath ? path.dirname(outputPath) : os.tmpdir(), ".slot-audio-"));
  const pcm = path.join(dir, "cue.pcm");
  const master = path.join(dir, "master.pcm");
  const rows = [];
  try {
    if (outputPath) await fs.promises.writeFile(master, "");
    const active = segments.map((seg, index) => {
      const slotStart = seconds(seg?.startSec ?? seg?.startSeconds ?? seg?.startTime ?? seg?.start);
      const slotEnd = seconds(seg?.endSec ?? seg?.endSeconds ?? seg?.endTime ?? seg?.end);
      return { seg, index, slotStart, slotEnd, start: seconds(seg?.audioStartSec ?? slotStart) };
    }).filter(({ seg }) => seg && !isSegmentMuted(seg) && !isSegmentSkipTts(seg) && !shouldSkipNonSpeechTts(seg))
      .sort((a, b) => a.start - b.start);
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
        row.frames = await decodeFrames(seg.audioPath, pcm, filters);
      } catch {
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
      if (outputPath && !row.reasons.length) {
        await pipeline(fs.createReadStream(pcm), fs.createWriteStream(master, { flags: "r+", start: offset * FRAME_BYTES }));
      }
    }
    const blocked = !rows.length || rows.some(row => row.reasons.length ||
      (outputPath && segments[row.index]?.slotPlacementBlocked));

    if (outputPath && !blocked) {
      const temp = path.join(dir, "verified" + path.extname(outputPath));
      await ffmpeg(["-f", "s16le", "-ar", String(RATE), "-ac", "2", "-i", master, temp]);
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
    const details = rows.filter(row => row.reasons.length || segments[row.index]?.slotPlacementBlocked).map(row => `#${row.id} ${row.reasons.join("+") || "placement_review"}`);
    throw new Error("Auto-Fit review required: " + (details.join(", ") || "no audible cues"));
  }
  return outputPath;
}

module.exports = { decodedFileDuration, renderSlotAudio, createSlotLockedMaster, hasSlotLockedVoice };
