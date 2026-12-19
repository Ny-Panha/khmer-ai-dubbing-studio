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
const {
  getSegmentChineseText,
  getSegmentKhmerText,
  shouldSkipNonSpeechTts,
} = require("../utils/translationQuality");

const SELECTIVE_CLEAN_BGM_FILENAME = "selective_clean_bgm.wav";
const SELECTIVE_CLEAN_BGM_META_FILENAME = "selective_clean_bgm.meta.json";
const FULL_NO_VOCALS_FILENAME = "no_vocals_full.wav";
const SELECTIVE_CLEAN_BGM_VERSION = "v1_selective_40ms";

const DEFAULT_SELECTIVE_OPTIONS = Object.freeze({
  padBeforeMs: 40,
  padAfterMs: 60,
  mergeGapMs: 120,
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

/**
 * Extract spoken Chinese dialogue intervals from episode segments for Selective Clean BGM.
 *
 * Rules:
 * - Excludes muted segments, skipTts/skipped_non_speech/empty_text segments, and universal
 *   non-speech vocalizations (laughs, sighs, coughs, groans) via `shouldSkipNonSpeechTts`.
 * - Accepts segments with Chinese text OR Khmer text (works with both bilingual and Khmer-only CSV).
 * - Prefers original CSV/SRT subtitle timing (`sourceStartSec..sourceEndSec` or `startSec..endSec`)
 *   so the full original Chinese spoken window is cleaned even when Khmer TTS is shorter.
 */
function extractSelectiveDialogueIntervals(segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const raw = [];
  for (const seg of segments) {
    if (!seg || typeof seg !== "object") continue;
    if (seg.muted === true || seg.isMuted === true) continue;
    if (seg.keepOriginal === true) continue;
    if (seg.skipTts === true || seg.skipTTS === true) continue;
    const statusLower = String(seg.ttsStatus || seg.status || "").trim().toLowerCase();
    if (statusLower === "skipped_non_speech" || statusLower === "empty_text") continue;

    const zhText = String(
      getSegmentChineseText(seg) ||
      seg.textZh ||
      seg.chineseText ||
      seg.originalChineseText ||
      seg.chinese ||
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
    if (!zhText && !khText) continue;

    const skipCheckTarget =
      zhText && !getSegmentChineseText(seg)
        ? { ...seg, originalChineseText: zhText, khmerText: khText }
        : seg;
    if (shouldSkipNonSpeechTts(skipCheckTarget)) continue;

    // Prefer CSV/SRT source speech boundaries; fall back to timeline audio bounds for manual clips
    const start = firstValidTime(
      seg.sourceStartSec,
      seg.startSec,
      seg.startSeconds,
      seg.start,
      seg.audioStartSec
    );
    if (start === null) continue;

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

    if (end !== null && end > start) {
      raw.push({ start, end });
    }
  }
  return raw.sort((a, b) => a.start - b.start);
}

/**
 * Pad and merge nearby spoken dialogue intervals cleanly without swallowing SFX/music gaps.
 */
function mergeAndPadSelectiveIntervals(intervals = [], options = {}) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const padBeforeSec = Math.max(0, Number(options.padBeforeMs ?? DEFAULT_SELECTIVE_OPTIONS.padBeforeMs)) / 1000;
  const padAfterSec = Math.max(0, Number(options.padAfterMs ?? DEFAULT_SELECTIVE_OPTIONS.padAfterMs)) / 1000;
  const mergeGapSec = Math.max(0, Number(options.mergeGapMs ?? DEFAULT_SELECTIVE_OPTIONS.mergeGapMs)) / 1000;
  const maxDur = Number.isFinite(Number(options.durationSec)) && Number(options.durationSec) > 0
    ? Number(options.durationSec)
    : Infinity;

  const padded = [];
  for (const item of intervals) {
    const rawStart = firstValidTime(item?.start, item?.startSec, item?.startSeconds);
    const rawEnd = firstValidTime(item?.end, item?.endSec, item?.endSeconds);
    if (rawStart === null || rawEnd === null || rawEnd <= rawStart) continue;
    const s = Math.max(0, rawStart - padBeforeSec);
    const e = Math.min(maxDur, rawEnd + padAfterSec);
    if (e > s) padded.push({ start: s, end: e });
  }
  if (padded.length === 0) return [];

  padded.sort((a, b) => a.start - b.start);
  const merged = [padded[0]];
  for (let i = 1; i < padded.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = padded[i];
    if (cur.start - prev.end < mergeGapSec) {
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
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/**
 * Compile sorted non-overlapping time intervals into frame-exact fade-in / hold / fade-out descriptors.
 */
function compileSelectiveFrameRanges(mergedIntervals = [], { sampleRate = 44100, crossfadeMs = DEFAULT_SELECTIVE_OPTIONS.crossfadeMs } = {}) {
  const sr = Math.max(8000, Number(sampleRate) || 44100);
  const fadeFrames = Math.max(1, Math.round((sr * Math.max(0, Number(crossfadeMs) || 0)) / 1000));
  const halfFade = Math.floor(fadeFrames / 2);
  const compiled = [];

  for (const iv of mergedIntervals) {
    const startFrame = Math.max(0, Math.round(iv.start * sr));
    const endFrame = Math.max(startFrame + 1, Math.round(iv.end * sr));

    let fadeInStart = startFrame > 0 ? Math.max(0, startFrame - halfFade) : 0;
    let fadeInEnd = startFrame > 0 ? Math.min(endFrame, fadeInStart + fadeFrames) : 0;
    const fadeOutStart = Math.max(fadeInEnd, endFrame - halfFade);
    const fadeOutEnd = endFrame + (fadeFrames - halfFade);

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

/**
 * Pure PCM Int16LE mixer for one chunk of interleaved frames.
 * - Outside spoken intervals: copies original audio bit-for-bit.
 * - Inside spoken intervals: copies Demucs no_vocals bit-for-bit.
 * - Across 40ms edges: smooth raised-cosine crossfade.
 *
 * Returns updated rangeCursor for O(N) streaming across chunks.
 */
function mixSelectiveInt16Buffers(
  origBuf,
  nvBuf,
  outBuf,
  { frameOffset = 0, frameCount = 0, channels = 2, compiledRanges = [], rangeCursor = 0 } = {}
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
      for (let cur = f; cur < stopFrame; cur += 1) {
        const phase = (cur - range.fadeInStart) / span;
        const w = 0.5 - 0.5 * Math.cos(Math.PI * phase);
        const invW = 1.0 - w;
        const baseByte = (cur - chunkStart) * bytesPerFrame;
        for (let ch = 0; ch < channels; ch += 1) {
          const off = baseByte + ch * 2;
          const oVal = origBuf.readInt16LE(off);
          const nVal = nvBuf.readInt16LE(off);
          outBuf.writeInt16LE(clampInt16(Math.round(oVal * invW + nVal * w)), off);
        }
      }
      f = stopFrame;
      continue;
    }

    // 3. Pure spoken interior -> bit-exact NO_VOCALS
    if (f < range.fadeOutStart) {
      const stopFrame = Math.min(chunkEnd, range.fadeOutStart);
      const byteStart = (f - chunkStart) * bytesPerFrame;
      const byteEnd = (stopFrame - chunkStart) * bytesPerFrame;
      nvBuf.copy(outBuf, byteStart, byteStart, byteEnd);
      f = stopFrame;
      continue;
    }

    // 4. Fade-out ramp (no_vocals -> original via raised-cosine)
    if (f < range.fadeOutEnd) {
      const stopFrame = Math.min(chunkEnd, range.fadeOutEnd);
      const span = Math.max(1, range.fadeOutEnd - range.fadeOutStart);
      for (let cur = f; cur < stopFrame; cur += 1) {
        const phase = (cur - range.fadeOutStart) / span;
        const w = 0.5 + 0.5 * Math.cos(Math.PI * phase);
        const invW = 1.0 - w;
        const baseByte = (cur - chunkStart) * bytesPerFrame;
        for (let ch = 0; ch < channels; ch += 1) {
          const off = baseByte + ch * 2;
          const oVal = origBuf.readInt16LE(off);
          const nVal = nvBuf.readInt16LE(off);
          outBuf.writeInt16LE(clampInt16(Math.round(oVal * invW + nVal * w)), off);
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

async function extractOriginalAudioToWav(originalAudioPath, noVocalsPath, outputPath) {
  const { sampleRate, channels } = readWavHeaderInfo(noVocalsPath);
  const tmpPath = path.join(
    path.dirname(outputPath),
    `.tmp_original_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.wav`
  );
  const ffmpegBin = resolveFfmpegBinary();
  const proc = spawn(ffmpegBin, [
    "-y",
    "-i", originalAudioPath,
    "-map", "0:a:0",
    "-vn",
    "-ar", String(sampleRate),
    "-ac", String(channels),
    "-c:a", "pcm_s16le",
    "-f", "wav",
    tmpPath,
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });

  let stderr = "";
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    if (stderr.length > 16000) stderr = stderr.slice(-16000);
  });
  const exitCode = await new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("close", resolve);
  });

  if (exitCode !== 0 || !fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 44) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* preserve extraction failure */ }
    throw new Error(`FFmpeg failed extracting original audio for Smart Clean BGM (code ${exitCode}): ${stderr}`);
  }

  await replaceOutputWavSafely(tmpPath, outputPath);
  return { sampleRate, channels };
}

/**
 * Synthesize `selective_clean_bgm.wav` from original video audio + cached Demucs `no_vocals.wav`.
 *
 * Outside CSV/script spoken intervals -> 100% original audio (singing, SFX, laughter untouched).
 * Inside spoken intervals -> Demucs no_vocals with smooth ~40ms raised-cosine crossfade.
 */
async function synthesizeSelectiveCleanBgm({
  originalAudioPath,
  noVocalsPath,
  outputPath = null,
  speechIntervals = [],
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

  const mergedIntervals = mergeAndPadSelectiveIntervals(speechIntervals, {
    padBeforeMs,
    padAfterMs,
    mergeGapMs,
  });

  // With no dialogue intervals, Smart mode must retain the entire original mix.
  if (mergedIntervals.length === 0) {
    fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true });
    const origStat = fs.statSync(originalAudioPath);
    const nvStat = fs.statSync(noVocalsPath);
    const sourceStemFile = path.basename(noVocalsPath);
    const sourceStemKind = sourceStemFile === FULL_NO_VOCALS_FILENAME ? "no_vocals_full" : "legacy_no_vocals";
    const intervalsHash = computeSelectiveIntervalsHash([], {
      padBeforeMs,
      padAfterMs,
      mergeGapMs,
      crossfadeMs,
    });
    const { sampleRate, channels } = await extractOriginalAudioToWav(
      originalAudioPath,
      noVocalsPath,
      resolvedOutPath
    );
    const totalSeconds = Number(
      ((fs.statSync(resolvedOutPath).size - 44) / (sampleRate * channels * 2)).toFixed(2)
    );
    try {
      await fs.promises.writeFile(metaPath, JSON.stringify({
        version: SELECTIVE_CLEAN_BGM_VERSION,
        mode: "smart",
        sourceStemKind,
        sourceStemFile,
        intervalsHash,
        intervalCount: 0,
        spokenSeconds: 0,
        totalSeconds,
        padBeforeMs,
        padAfterMs,
        mergeGapMs,
        crossfadeMs,
        sampleRate,
        channels,
        sourceMtimeMs: Math.floor(origStat.mtimeMs),
        noVocalsMtimeMs: Math.floor(nvStat.mtimeMs),
        updatedAt: Date.now(),
      }, null, 2), "utf8");
    } catch {
      // Metadata is only used to verify cached Smart output.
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
      intervalCount: 0,
      spokenSeconds: 0,
      totalSeconds,
      intervalsHash,
      processingTimeSec: Math.round((Date.now() - startedAt) / 1000),
    };
  }

  const origStat = fs.statSync(originalAudioPath);
  const nvStat = fs.statSync(noVocalsPath);
  const sourceStemFile = path.basename(noVocalsPath);
  const sourceStemKind = sourceStemFile === FULL_NO_VOCALS_FILENAME ? "no_vocals_full" : "legacy_no_vocals";
  const intervalsHash = computeSelectiveIntervalsHash(mergedIntervals, {
    padBeforeMs,
    padAfterMs,
    mergeGapMs,
    crossfadeMs,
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
        totalSeconds: existingMeta.totalSeconds ?? 0,
        intervalsHash,
        processingTimeSec: 0,
      };
    }
  }

  const { sampleRate, channels } = readWavHeaderInfo(noVocalsPath);
  const bytesPerFrame = channels * 2;
  const chunkFrames = 65536;
  const chunkBytes = chunkFrames * bytesPerFrame;
  const compiledRanges = compileSelectiveFrameRanges(mergedIntervals, { sampleRate, crossfadeMs });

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
      mergedIntervals.reduce((acc, iv) => acc + Math.max(0, Math.min(totalSeconds, iv.end) - iv.start), 0).toFixed(2)
    );
    const processingTimeSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
    const meta = {
      version: SELECTIVE_CLEAN_BGM_VERSION,
      mode: "smart",
      sourceStemKind,
      sourceStemFile,
      intervalsHash,
      intervalCount: mergedIntervals.length,
      spokenSeconds,
      totalSeconds,
      padBeforeMs,
      padAfterMs,
      mergeGapMs,
      crossfadeMs,
      sampleRate,
      channels,
      sourceMtimeMs: Math.floor(origStat.mtimeMs),
      noVocalsMtimeMs: Math.floor(nvStat.mtimeMs),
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
      intervalCount: mergedIntervals.length,
      spokenSeconds,
      totalSeconds,
      intervalsHash,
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

module.exports = {
  SELECTIVE_CLEAN_BGM_FILENAME,
  SELECTIVE_CLEAN_BGM_META_FILENAME,
  FULL_NO_VOCALS_FILENAME,
  SELECTIVE_CLEAN_BGM_VERSION,
  LEGACY_SUBTITLE_HYBRID_STEM_WARNING,
  DEFAULT_SELECTIVE_OPTIONS,
  CLEAN_BGM_MODES,
  normalizeCleanBgmMode,
  extractSelectiveDialogueIntervals,
  mergeAndPadSelectiveIntervals,
  computeSelectiveIntervalsHash,
  compileSelectiveFrameRanges,
  mixSelectiveInt16Buffers,
  readWavHeaderInfo,
  buildWavHeaderBuffer,
  readSelectiveMeta,
  inspectCachedFullStem,
  resolveFullNoVocalsStemPath,
  synthesizeSelectiveCleanBgm,
};
