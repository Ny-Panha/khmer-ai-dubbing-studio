const { spawn } = require("child_process");
const { registerProcess } = require("../../utils/processRegistry");
const path = require("path");
const fs = require("fs");
const { getSafeThreads, applyBelowNormalPriority } = require("../../utils/workerProcessUtils");
const { createAbortError } = require("../../utils/asyncSemaphore");
const { parseMp3DurationFast } = require("../../utils/mp3Duration");
const { parseTimeToSec, toSrtTime } = require("../../models/timestampUtils");
const { isSegmentMuted, resolveInnerThoughtEffectConfig } = require("../../models/segmentModel");
const {
  isPureNonSpeechForBgm,
  extractProtectedNonSpeechIntervals,
  extractSelectiveDialogueIntervals,
  mergeAndPadSelectiveIntervals,
} = require("../selectiveCleanBgmService");
const {
  FFMPEG_PATH,
  ffmpeg,
  getSafeCliPath,
  getMediaDuration,
  getMediaInfo,
} = require("./ffmpegProbeAndFrames");


const DEFAULT_AUTO_STRETCH_MAX_SPEED = 1.18;
const HARD_MAX_AUTO_STRETCH_SPEED = 1.20;
const HARD_MAX_AUTO_FIT_SPEED = 2.0;
const DEFAULT_LEAD_IN_CUSHION_SEC = 0.045;  // 45ms acoustic safety cushion protects Khmer aspirated consonants (ក ខ ច ឆ ត ថ ប ផ ស)
const DEFAULT_LEAD_OUT_CUSHION_SEC = 0.060; // 60ms trailing decay cushion protects final syllable & tail consonants
const MIN_ACOUSTIC_CUSHION_SEC = 0.035;     // 35ms hard floor so silence trimming never clips aspirated onsets/endings
const TTS_AUDIO_NORMALIZE_FILTER = "aresample=44100:async=1,aformat=sample_rates=44100:channel_layouts=stereo";
const KHMER_VOICE_LEVELING_FILTER = "loudnorm=I=-16:TP=-1.5:LRA=11";
const audioInputValidationCache = new Map();

function joinFilterParts(...parts) {
  return parts
    .flat()
    .filter((part) => typeof part === "string" && part.trim())
    .join(",");
}

function addAudioInput(command, filePath) {
  command.input(getSafeCliPath(filePath));
  // Explicit -f mp3 prevents FFmpeg 8+ Lavf63 from misdetecting valid MP3s as raw H.266 (vvc) video
  // which otherwise causes "Error binding filtergraph inputs/outputs: Invalid argument" on [idx:a].
  if (path.extname(String(filePath || "")).toLowerCase() === ".mp3") {
    command.inputFormat("mp3");
  }
  return command;
}

async function hasUsableAudioStream(filePath) {
  let stat;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return false;
    throw err;
  }
  if (!stat.isFile() || stat.size === 0) return false;

  const cacheKey = `${path.resolve(filePath)}:${stat.size}:${stat.mtimeMs}`;
  if (audioInputValidationCache.has(cacheKey)) return audioInputValidationCache.get(cacheKey);

  let isUsable = false;
  if (path.extname(String(filePath || "")).toLowerCase() === ".mp3") {
    const fastDur = parseMp3DurationFast(filePath);
    if (Number.isFinite(fastDur) && fastDur > 0) {
      isUsable = true;
    }
  }
  if (!isUsable) {
    const metadata = await getMediaInfo(filePath);
    isUsable = Array.isArray(metadata?.streams) &&
      metadata.streams.some((stream) => stream.codec_type === "audio");
  }
  if (audioInputValidationCache.size >= 1024) {
    audioInputValidationCache.delete(audioInputValidationCache.keys().next().value);
  }
  audioInputValidationCache.set(cacheKey, isUsable);
  return isUsable;
}

async function getFastAudioDuration(filePath) {
  if (path.extname(String(filePath || "")).toLowerCase() === ".mp3") {
    const fastDur = parseMp3DurationFast(filePath);
    if (Number.isFinite(fastDur) && fastDur > 0.05) return fastDur;
  }
  return getMediaDuration(filePath);
}

async function validateAudioSegments(segments) {
  const candidates = segments.filter((seg) => seg && !isSegmentMuted(seg));
  const valid = new Array(candidates.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const index = cursor++;
      const seg = candidates[index];
      try {
        valid[index] = seg.audioPath && await hasUsableAudioStream(seg.audioPath) ? seg : null;
        if (!valid[index]) {
          console.warn(`[FFmpegService] Skipping segment ${seg.id ?? seg.segmentId ?? index + 1}: no valid audio stream (${seg.audioPath || "missing audioPath"})`);
        }
      } catch (err) {
        valid[index] = null;
        const detail = String(err?.message || "unknown probe error").split(/\r?\n/).slice(-2).join(" ").slice(0, 240);
        console.warn(`[FFmpegService] Skipping segment ${seg.id ?? seg.segmentId ?? index + 1}: audio probe failed (${detail})`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, () => worker()));
  return valid.filter(Boolean);
}

function spawnFfmpeg(args, options = {}) {
  const child = spawn(FFMPEG_PATH, args, {
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    ...options,
  });
  applyBelowNormalPriority(child);
  registerProcess(child, { type: "ffmpeg", label: "audio-mix" });
  return child;
}

function buildAtempoFilter(speedFactor) {
  const filters = [];
  const parsedSpeed = Number(speedFactor);
  let remaining = Number.isFinite(parsedSpeed) && parsedSpeed > 0
    ? Math.max(0.25, Math.min(4.0, parsedSpeed))
    : 1.0;

  while (remaining > 2.0) {
    filters.push("atempo=2.0");
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    filters.push("atempo=0.5");
    remaining /= 0.5;
  }

  filters.push(`atempo=${remaining.toFixed(4)}`);
  return filters.join(",");
}

function atomicReplaceFile(srcPath, destPath) {
  try {
    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
    }
    fs.renameSync(srcPath, destPath);
  } catch (_) {
    try {
      fs.copyFileSync(srcPath, destPath);
    } finally {
      try { if (fs.existsSync(srcPath)) fs.unlinkSync(srcPath); } catch (_) {}
    }
  }
}

/**
 * Detect silence and speech boundaries in an audio file
 * @param {string} filePath
 * @param {string} [noiseThreshold="-50dB"]
 * @param {number} [minSilenceDuration=0.03]
 * @returns {Promise<{ totalDur: number, leadingSilence: number, tailSilence: number, hasSpeech: boolean }>}
 */
function detectSpeechBounds(filePath, noiseThreshold = "-50dB", minSilenceDuration = 0.03) {
  return new Promise((resolve) => {
    if (!filePath || !fs.existsSync(filePath)) {
      return resolve({ totalDur: 0, leadingSilence: 0, tailSilence: 0, hasSpeech: false });
    }
    const safePath = getSafeCliPath(filePath);
    const proc = spawnFfmpeg([
      "-i", safePath,
      "-af", `silencedetect=noise=${noiseThreshold}:d=${minSilenceDuration}`,
      "-f", "null", "-"
    ]);
    let stderr = "";
    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });
    proc.on("close", () => {
      const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):([0-9.]+)/);
      let totalDur = 0;
      if (durMatch) {
        totalDur = parseFloat(durMatch[1]) * 3600 + parseFloat(durMatch[2]) * 60 + parseFloat(durMatch[3]);
      }
      // Parse all silence events sequentially:
      const silenceBlocks = [];
      const lines = stderr.split('\n');
      let currentSilenceStart = null;

      for (const line of lines) {
        const startMatch = line.match(/silence_start:\s*([0-9.-]+)/);
        if (startMatch) {
          currentSilenceStart = parseFloat(startMatch[1]);
        }
        const endMatch = line.match(/silence_end:\s*([0-9.]+)\s*\|\s*silence_duration:\s*([0-9.]+)/);
        if (endMatch) {
          const end = parseFloat(endMatch[1]);
          const dur = parseFloat(endMatch[2]);
          const start = currentSilenceStart !== null ? currentSilenceStart : Math.max(0, end - dur);
          silenceBlocks.push({ start, end, dur });
          currentSilenceStart = null;
        }
      }

      // Leading silence ONLY if the silence block started at or near 0 (<= 0.05s)
      let leadingSilence = 0;
      if (silenceBlocks.length > 0 && silenceBlocks[0].start <= 0.05) {
        leadingSilence = silenceBlocks[0].end;
      }

      // Tail silence is the start of the last silence block if it ends near file duration
      let tailSilence = totalDur;
      if (silenceBlocks.length > 0) {
        const lastBlock = silenceBlocks[silenceBlocks.length - 1];
        if (lastBlock.end >= totalDur - 0.10 && lastBlock.start > leadingSilence) {
          tailSilence = lastBlock.start;
        }
      }

      // Internal dead-air silence gaps strictly inside speech boundaries (e.g. long mid-sentence TTS pauses)
      const internalSilences = silenceBlocks
        .filter((b) =>
          b.start > leadingSilence + 0.04 &&
          b.end < tailSilence - 0.04 &&
          b.dur >= 0.22
        )
        .map((b) => ({
          start: Number(b.start.toFixed(3)),
          end: Number(b.end.toFixed(3)),
          dur: Number(b.dur.toFixed(3)),
        }));

      resolve({
        totalDur: Number(totalDur.toFixed(3)),
        duration: Number(totalDur.toFixed(3)),
        leadingSilence: Number(leadingSilence.toFixed(3)),
        speechStart: Number(leadingSilence.toFixed(3)),
        tailSilence: Number(tailSilence.toFixed(3)),
        speechEnd: Number(tailSilence.toFixed(3)),
        internalSilences,
        hasSpeech: totalDur > 0 && (totalDur - leadingSilence) > 0.05,
      });
    });
    proc.on("error", () => {
      resolve({ totalDur: 0, duration: 0, leadingSilence: 0, speechStart: 0, tailSilence: 0, speechEnd: 0, internalSilences: [], hasSpeech: false });
    });
  });
}

/**
 * Strip dead leading & trailing Edge TTS padding silence from any generated TTS clip
 * while preserving a 45ms acoustic safety cushion (floor >= 35ms) for initial aspirated
 * Khmer consonants (ក ខ ច ឆ ត ថ ប ផ ស) and 60ms trailing decay, and normalizing to 44.1kHz stereo.
 */
async function trimTtsSilence(
  inputAudioPath,
  {
    leadInCushionSec = DEFAULT_LEAD_IN_CUSHION_SEC,
    leadOutCushionSec = DEFAULT_LEAD_OUT_CUSHION_SEC,
    microFadeMs = 8,
    noiseThreshold = "-45dB",
    natural1xOutPath = null,
    autoStretchTargetSec = 0,
    autoStretchMaxSpeed = 1.0,
  } = {}
) {
  if (!inputAudioPath || !fs.existsSync(inputAudioPath)) {
    throw new Error(`រកមិនឃើញ File សំឡេង TTS៖ ${inputAudioPath}`);
  }

  const safeLeadInCushion = Math.max(MIN_ACOUSTIC_CUSHION_SEC, Number(leadInCushionSec) || DEFAULT_LEAD_IN_CUSHION_SEC);
  const safeLeadOutCushion = Math.max(MIN_ACOUSTIC_CUSHION_SEC, Number(leadOutCushionSec) || DEFAULT_LEAD_OUT_CUSHION_SEC);

  const totalDur = parseMp3DurationFast(inputAudioPath) || (await getMediaDuration(inputAudioPath));
  if (!totalDur || totalDur <= 0.25) {
    return {
      outputPath: inputAudioPath,
      trimmed: false,
      combinedStretchApplied: false,
      trimmedLeadSec: 0,
      originalDuration: totalDur || 0,
      finalDuration: totalDur || 0,
      leadInSec: 0,
    };
  }

  const dir = path.dirname(inputAudioPath);
  const ext = path.extname(inputAudioPath);
  const base = path.basename(inputAudioPath, ext);
  const tempTrimPath = path.join(dir, `.tmp_trim_${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`);

  const fadeSec = (microFadeMs / 1000).toFixed(3);
  const thresholdStr = String(noiseThreshold || "-45dB");
  // Single-pass outer silence trim (preserves mid-sentence pauses + 45ms Khmer consonant cushion + 60ms trailing decay)
  const baseTrimFilter = `${TTS_AUDIO_NORMALIZE_FILTER},silenceremove=start_periods=1:start_duration=0:start_threshold=${thresholdStr}:start_silence=${safeLeadInCushion.toFixed(3)},areverse,silenceremove=start_periods=1:start_duration=0:start_threshold=${thresholdStr}:start_silence=${safeLeadOutCushion.toFixed(3)},areverse,afade=t=in:st=0:d=${fadeSec}`;

  // Estimate trimmed speech duration (Edge TTS pads ~0.85s outer silence) to decide single-pass combined atempo
  const estimatedTrimmedDur = Math.max(0.25, totalDur - 0.85);
  const wantCombinedStretch = Boolean(
    natural1xOutPath &&
    autoStretchTargetSec > 0 &&
    autoStretchMaxSpeed > 1.0 &&
    estimatedTrimmedDur / autoStretchTargetSec > 1.02
  );
  const combinedSpeed = wantCombinedStretch
    ? Number(Math.min(autoStretchMaxSpeed, estimatedTrimmedDur / autoStretchTargetSec).toFixed(3))
    : 1.0;
  const tempNatPath = wantCombinedStretch
    ? path.join(path.dirname(natural1xOutPath), `.tmp_nat_${base}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}${ext}`)
    : null;

  const trimOk = await new Promise((resolve) => {
    const trimArgs = wantCombinedStretch
      ? [
          "-y",
          "-threads", "1",
          "-i", getSafeCliPath(inputAudioPath),
          "-filter_complex", `[0:a]${baseTrimFilter},asplit=2[nat][pre];[pre]atempo=${combinedSpeed.toFixed(3)}[str]`,
          "-map", "[nat]", "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-q:a", "2", getSafeCliPath(tempNatPath),
          "-map", "[str]", "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-q:a", "2", getSafeCliPath(tempTrimPath),
        ]
      : [
          "-y",
          "-threads", "1",
          "-i", getSafeCliPath(inputAudioPath),
          "-af", baseTrimFilter,
          "-ar", "44100",
          "-ac", "2",
          "-c:a", "libmp3lame",
          "-q:a", "2",
          getSafeCliPath(tempTrimPath),
        ];
    const p = spawnFfmpeg(trimArgs, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    if (p.stderr) p.stderr.on("data", () => {});
    p.on("close", (code) => {
      try {
        const mainOk = code === 0 && fs.existsSync(tempTrimPath) && fs.statSync(tempTrimPath).size >= 250;
        const natOk = !wantCombinedStretch || (fs.existsSync(tempNatPath) && fs.statSync(tempNatPath).size >= 250);
        resolve(mainOk && natOk);
      } catch (_) {
        resolve(false);
      }
    });
    p.on("error", () => resolve(false));
  });

  if (!trimOk) {
    try { if (fs.existsSync(tempTrimPath)) fs.unlinkSync(tempTrimPath); } catch (_) {}
    try { if (tempNatPath && fs.existsSync(tempNatPath)) fs.unlinkSync(tempNatPath); } catch (_) {}
    return {
      outputPath: inputAudioPath,
      trimmed: false,
      combinedStretchApplied: false,
      trimmedLeadSec: 0,
      originalDuration: totalDur,
      finalDuration: totalDur,
      leadInSec: 0,
    };
  }

  atomicReplaceFile(tempTrimPath, inputAudioPath);
  if (wantCombinedStretch && tempNatPath) {
    atomicReplaceFile(tempNatPath, natural1xOutPath);
  }

  const finalDuration =
    parseMp3DurationFast(inputAudioPath) ||
    (await getMediaDuration(inputAudioPath)) ||
    (wantCombinedStretch ? Number((estimatedTrimmedDur / combinedSpeed).toFixed(3)) : estimatedTrimmedDur);
  const naturalDuration = wantCombinedStretch
    ? (parseMp3DurationFast(natural1xOutPath) || (await getMediaDuration(natural1xOutPath)) || estimatedTrimmedDur)
    : finalDuration;
  return {
    outputPath: inputAudioPath,
    trimmed: true,
    combinedStretchApplied: wantCombinedStretch,
    appliedSpeed: combinedSpeed,
    naturalDuration,
    trimmedLeadSec: Number(Math.max(0, totalDur - naturalDuration).toFixed(3)),
    originalDuration: totalDur,
    finalDuration,
    leadInSec: safeLeadInCushion,
  };
}

/**
 * Auto Time-Stretch TTS Audio to fit timeline segment duration cleanly without distortion:
 * - Hard-caps automatic tempo at <= 1.20x (default 1.18x) to prevent metallic artifacts on 24kHz Edge TTS MP3.
 * - Normalizes/resamples TTS audio to 44100Hz Stereo with aresample=async=1 BEFORE atempo.
 * - Guarantees a 45ms acoustic lead-in cushion (floor >= 35ms) and 60ms trailing cushion so initial
 *   aspirated Khmer consonants (ក ខ ច ឆ ត ថ ប ផ ស) and final syllables never clip.
 * - If natural leading silence <= 80ms, does NOT trim the start at all.
 */
async function autoStretchTtsAudio({
  inputAudioPath,
  targetDuration,
  maxSpeed = DEFAULT_AUTO_STRETCH_MAX_SPEED,
  hardMaxSpeed = HARD_MAX_AUTO_STRETCH_SPEED,
  minSpeed = 0.95,
  leadInCushionSec = DEFAULT_LEAD_IN_CUSHION_SEC,  // 45ms lead-in cushion protects Khmer aspirated consonants (ក ខ ច ឆ ត ថ ប ផ ស)
  leadOutCushionSec = DEFAULT_LEAD_OUT_CUSHION_SEC, // 60ms decay cushion protects final syllable and tail consonants
  microFadeMs = 8,           // 8ms micro-fade within silence cushion to eliminate boundary clicks
  allowSlowdown = false,     // Only allow stretching down if explicitly requested (e.g. for mouth sync, never when fitting slot)
  isPreTrimmed = false,
  currentDuration = null,
  compactInternalSilence = false, // Compact excessive mid-sentence pauses (>0.24s -> 0.10s) before atempo when overflowing
}) {
  if (!fs.existsSync(inputAudioPath)) {
    throw new Error(`រកមិនឃើញ File សំឡេង TTS៖ ${inputAudioPath}`);
  }

  const maxCap = Math.max(HARD_MAX_AUTO_STRETCH_SPEED, Math.min(4.0, Number(hardMaxSpeed) || HARD_MAX_AUTO_STRETCH_SPEED));
  const safeMaxSpeed = Math.min(maxCap, Math.max(1.0, Number(maxSpeed) || DEFAULT_AUTO_STRETCH_MAX_SPEED));
  const safeLeadInCushion = Math.max(MIN_ACOUSTIC_CUSHION_SEC, Number(leadInCushionSec) || DEFAULT_LEAD_IN_CUSHION_SEC);
  const safeLeadOutCushion = Math.max(MIN_ACOUSTIC_CUSHION_SEC, Number(leadOutCushionSec) || DEFAULT_LEAD_OUT_CUSHION_SEC);

  const dir = path.dirname(inputAudioPath);
  const ext = path.extname(inputAudioPath);
  const base = path.basename(inputAudioPath, ext);
  const trimmedPath = path.join(dir, `${base}_trimmed${ext}`);
  const stretchedPath = path.join(dir, `${base}_synced${ext}`);

  let activeSourcePath = inputAudioPath;
  let actualDuration;
  let leadingSilence = 0;
  let safeStart = 0;

  if (isPreTrimmed && typeof currentDuration === 'number' && currentDuration > 0) {
    actualDuration = currentDuration;
  } else {
    // 1. Measure natural speech boundaries (-46dB catches Edge TTS dead padding cleanly while keeping safety cushions)
    const bounds = await detectSpeechBounds(inputAudioPath, "-46dB", 0.02);
    const totalDur = bounds.totalDur || (await getMediaDuration(inputAudioPath));
    leadingSilence = bounds.leadingSilence || 0;

    // Determine safe trim boundaries that strictly PRESERVE speech onset (>= 35-50ms cushion):
    if (bounds.leadingSilence > 0.080) {
      safeStart = Math.max(0, parseFloat((bounds.leadingSilence - safeLeadInCushion).toFixed(3)));
    }

    // Trim trailing dead silence while keeping leadOutCushionSec of room decay
    let safeEnd = totalDur;
    if (bounds.tailSilence > 0 && totalDur - bounds.tailSilence > 0.14) {
      safeEnd = Math.min(totalDur, bounds.tailSilence + safeLeadOutCushion);
    }

    const baseTrimmedDur = Math.max(0, safeEnd - safeStart);
    const longInternalGaps = (compactInternalSilence && Number.isFinite(targetDuration) && targetDuration > 0.2 && baseTrimmedDur > targetDuration + 0.04)
      ? (bounds.internalSilences || []).filter((g) => g.start > safeStart + 0.08 && g.end < safeEnd - 0.08 && g.dur >= 0.24)
      : [];

    const needsTrim = safeStart > 0.02 || (safeEnd > 0 && safeEnd < totalDur - 0.05) || longInternalGaps.length > 0;

    if (needsTrim && safeEnd > safeStart + 0.2) {
      const fadeSec = (microFadeMs / 1000).toFixed(3);
      let trimArgs;

      if (longInternalGaps.length > 0) {
        // Keep natural 100ms breathing pause (50ms tail + 50ms onset) across each long dead pause
        // so overflowing sentences shrink cleanly BEFORE applying any tempo speed-up.
        const keepHalfPause = 0.05;
        const keepSpans = [];
        let cursor = safeStart;
        let remainingExcess = Math.max(0, baseTrimmedDur - targetDuration);

        for (const gap of longInternalGaps) {
          if (remainingExcess <= 0.02) break;
          const cutStart = Math.min(gap.end - keepHalfPause, gap.start + keepHalfPause);
          const cutEnd = Math.max(cutStart, gap.end - keepHalfPause);
          const removable = cutEnd - cutStart;
          if (removable < 0.08) continue;

          // Only trim the amount needed so short pauses stay natural if not strictly required
          const actualCut = Math.min(removable, remainingExcess);
          const mid = (cutStart + cutEnd) / 2;
          const trimFrom = Math.max(cursor + 0.04, mid - (actualCut / 2));
          const trimTo = Math.min(safeEnd - 0.04, mid + (actualCut / 2));
          if (trimTo - trimFrom >= 0.06) {
            keepSpans.push([cursor, trimFrom]);
            cursor = trimTo;
            remainingExcess -= (trimTo - trimFrom);
          }
        }
        if (safeEnd - cursor >= 0.04) {
          keepSpans.push([cursor, safeEnd]);
        }

        if (keepSpans.length >= 2) {
          const totalKeptDur = keepSpans.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
          const filterParts = [];
          const concatInputs = [];
          keepSpans.forEach(([s, e], idx) => {
            const spanDur = Math.max(0.02, e - s);
            const f = Math.min(0.008, spanDur / 4);
            const fadeInStr = idx > 0 ? `,afade=t=in:st=0:d=${f.toFixed(3)}` : `,afade=t=in:st=0:d=${fadeSec}`;
            const fadeOutStart = Math.max(0, spanDur - (idx < keepSpans.length - 1 ? f : (microFadeMs / 1000)));
            const fadeOutDur = idx < keepSpans.length - 1 ? f.toFixed(3) : fadeSec;
            filterParts.push(
              `[0:a]${TTS_AUDIO_NORMALIZE_FILTER},atrim=start=${s.toFixed(3)}:end=${e.toFixed(3)},asetpts=PTS-STARTPTS${fadeInStr},afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDur}[p${idx}]`
            );
            concatInputs.push(`[p${idx}]`);
          });
          filterParts.push(`${concatInputs.join('')}concat=n=${keepSpans.length}:v=0:a=1[outa]`);

          if (totalKeptDur > 0.15) {
            trimArgs = [
              "-y",
              "-i", getSafeCliPath(inputAudioPath),
              "-filter_complex", filterParts.join(';'),
              "-map", "[outa]",
              "-ar", "44100",
              "-ac", "2",
              "-c:a", "libmp3lame",
              "-q:a", "2",
              getSafeCliPath(trimmedPath),
            ];
          }
        }
      }

      if (!trimArgs) {
        trimArgs = [
          "-y",
          "-i", getSafeCliPath(inputAudioPath),
          "-af", `${TTS_AUDIO_NORMALIZE_FILTER},atrim=start=${safeStart.toFixed(3)}:end=${safeEnd.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeSec},afade=t=out:st=${Math.max(0, (safeEnd - safeStart) - (microFadeMs / 1000)).toFixed(3)}:d=${fadeSec}`,
          "-ar", "44100",
          "-ac", "2",
          "-c:a", "libmp3lame",
          "-q:a", "2",
          getSafeCliPath(trimmedPath),
        ];
      }

      await new Promise((resolve) => {
        const p = spawnFfmpeg(trimArgs);
        if (p.stderr) p.stderr.on("data", () => {});
        p.on("close", (code) => {
          if (code === 0 && fs.existsSync(trimmedPath)) {
            activeSourcePath = trimmedPath;
            resolve(true);
          } else {
            resolve(false);
          }
        });
        p.on("error", () => resolve(false));
      });
    }

    actualDuration = await getMediaDuration(activeSourcePath);
  }

  if (!actualDuration || !targetDuration || targetDuration <= 0.2) {
    if (activeSourcePath !== inputAudioPath && fs.existsSync(trimmedPath)) {
      atomicReplaceFile(trimmedPath, inputAudioPath);
    }
    const postTrimDur = (await getMediaDuration(inputAudioPath)) || actualDuration;
    return {
      outputPath: inputAudioPath,
      originalDuration: postTrimDur,
      finalDuration: postTrimDur,
      appliedSpeed: 1.0,
      leadInSec: Number((leadingSilence - safeStart).toFixed(3)),
      effectiveLeadInCushionSec: Number((leadingSilence - safeStart).toFixed(3)),
    };
  }

  // 2. Compute speed ratio to fit targetDuration (up to safeMaxSpeed)
  let appliedSpeed = 1.0;
  if (actualDuration > targetDuration) {
    const rawRatio = actualDuration / targetDuration;
    appliedSpeed = Math.min(rawRatio, safeMaxSpeed);
  } else if (allowSlowdown && actualDuration < targetDuration * 0.85) {
    const rawRatio = actualDuration / targetDuration;
    appliedSpeed = Math.max(rawRatio, minSpeed);
  }

  // Only bypass stretching if appliedSpeed is 1.0 and audio is fully within targetDuration
  if (Math.abs(appliedSpeed - 1.0) <= 0.005 && actualDuration <= targetDuration) {
    if (activeSourcePath !== inputAudioPath && fs.existsSync(trimmedPath)) {
      atomicReplaceFile(trimmedPath, inputAudioPath);
    }
    const postTrimDur = (await getMediaDuration(inputAudioPath)) || actualDuration;
    return {
      outputPath: inputAudioPath,
      originalDuration: postTrimDur,
      finalDuration: postTrimDur,
      appliedSpeed: 1.0,
      leadInSec: Number((leadingSilence - safeStart).toFixed(3)),
      effectiveLeadInCushionSec: Number((leadingSilence - safeStart).toFixed(3)),
    };
  }

  // 3. Resample/normalize to 44100Hz Stereo BEFORE applying FFmpeg atempo (crisp WSOLA time-stretching)
  const atempoFilter = buildAtempoFilter(appliedSpeed);

  await new Promise((resolve, reject) => {
    const stretchArgs = [
      "-y",
      "-i", getSafeCliPath(activeSourcePath),
      "-filter:a", `${TTS_AUDIO_NORMALIZE_FILTER},${atempoFilter}`,
      "-ar", "44100",
      "-ac", "2",
      "-c:a", "libmp3lame",
      "-q:a", "2",
      getSafeCliPath(stretchedPath),
    ];

    const proc = spawnFfmpeg(stretchArgs);
    let stderrTail = "";
    if (proc.stderr) {
      proc.stderr.on("data", (d) => {
        stderrTail = (stderrTail + d.toString("utf8")).slice(-1500);
      });
    }
    proc.on("close", (code) => {
      if (code === 0 && fs.existsSync(stretchedPath)) {
        resolve();
      } else {
        reject(new Error(`FFmpeg atempo failed (Code ${code})${stderrTail ? `: ${stderrTail.slice(-300)}` : ""}`));
      }
    });
    proc.on("error", reject);
  });

  atomicReplaceFile(stretchedPath, inputAudioPath);
  if (fs.existsSync(trimmedPath)) {
    try { fs.unlinkSync(trimmedPath); } catch (_) {}
  }

  const finalDuration = isPreTrimmed
    ? parseFloat((actualDuration / appliedSpeed).toFixed(3))
    : ((await getMediaDuration(inputAudioPath)) || parseFloat((actualDuration / appliedSpeed).toFixed(3)));

  console.log(
    `[FFmpegService] 🎚️ Auto-Stretch: ${actualDuration.toFixed(2)}s ➜ ${finalDuration.toFixed(2)}s (Target: ${targetDuration.toFixed(2)}s | Speed: ${appliedSpeed.toFixed(2)}x | Lead-in Cushion: ${((leadingSilence - safeStart) * 1000).toFixed(0)}ms)`
  );

  return {
    outputPath: inputAudioPath,
    originalDuration: actualDuration,
    finalDuration: finalDuration,
    appliedSpeed: Number(appliedSpeed.toFixed(2)),
    leadInSec: Number((leadingSilence - safeStart).toFixed(3)),
    effectiveLeadInCushionSec: Number(((leadingSilence - safeStart) / appliedSpeed).toFixed(3)),
  };
}

/**
 * Applies an EXACT mathematical audio speed multiplier via FFmpeg `atempo` (single pass on natural 1.0x TTS).
 * Guarantees measured output duration = inputDuration / speedFactor within <1% without Edge TTS prosody drift
 * and without stacking TTS rate + atempo.
 */
async function applyExactAudioSpeed(inputAudioPath, speedFactor = 1.0) {
  if (!inputAudioPath || !fs.existsSync(inputAudioPath)) {
    throw new Error(`Audio file not found for exact speed scaling: ${inputAudioPath}`);
  }
  const parsed = Number(speedFactor);
  const targetSpeed = Number.isFinite(parsed) ? Math.max(0.5, Math.min(4.0, parsed)) : 1.0;
  const originalDuration = await getMediaDuration(inputAudioPath);

  if (Math.abs(targetSpeed - 1.0) <= 0.001) {
    return {
      outputPath: inputAudioPath,
      originalDuration,
      finalDuration: originalDuration,
      appliedSpeed: 1.0,
    };
  }

  const ext = path.extname(inputAudioPath) || ".mp3";
  const baseName = path.basename(inputAudioPath, ext);
  const dirName = path.dirname(inputAudioPath);
  const rand = Math.random().toString(36).slice(2, 7);
  const scaledPath = path.join(dirName, `.tmp_speed_${baseName}_${Date.now()}_${rand}${ext}`);
  const atempoFilter = buildAtempoFilter(targetSpeed);

  await new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-i", getSafeCliPath(inputAudioPath),
      "-filter:a", `${TTS_AUDIO_NORMALIZE_FILTER},${atempoFilter}`,
      "-ar", "44100",
      "-ac", "2",
      "-c:a", "libmp3lame",
      "-q:a", "2",
      getSafeCliPath(scaledPath),
    ];
    const proc = spawnFfmpeg(args);
    let stderrTail = "";
    if (proc.stderr) {
      proc.stderr.on("data", (d) => {
        stderrTail = (stderrTail + d.toString("utf8")).slice(-1500);
      });
    }
    proc.on("close", (code) => {
      if (code === 0 && fs.existsSync(scaledPath)) {
        resolve();
      } else {
        try { if (fs.existsSync(scaledPath)) fs.unlinkSync(scaledPath); } catch (_) {}
        reject(new Error(`FFmpeg exact atempo (${targetSpeed}x) failed with code ${code}${stderrTail ? `: ${stderrTail.slice(-300)}` : ""}`));
      }
    });
    proc.on("error", reject);
  });

  try {
    fs.renameSync(scaledPath, inputAudioPath);
  } catch (_) {
    fs.copyFileSync(scaledPath, inputAudioPath);
    try { fs.unlinkSync(scaledPath); } catch (_) {}
  }

  const finalDuration = await getMediaDuration(inputAudioPath);
  console.log(
    `[FFmpegService] 🎚️ Exact Clip Speed: ${originalDuration.toFixed(3)}s ➜ ${finalDuration.toFixed(3)}s (atempo=${targetSpeed.toFixed(4)}x | expected=${(originalDuration / targetSpeed).toFixed(3)}s)`
  );

  return {
    outputPath: inputAudioPath,
    originalDuration,
    finalDuration,
    appliedSpeed: Number(targetSpeed.toFixed(4)),
  };
}

// ============================================================================
// ផ្នែកទី 3: KHMER .ASS SUBTITLE GENERATOR (UTF-8 BOM + NFC Shaping)
// ============================================================================

/**
 * Merges overlapping or nearby time intervals to prevent ducking chatter
 * and dramatically shorten the FFmpeg complex filter command line string on Windows.
 */
function mergeTimeIntervals(rawIntervals, mergeGap = 0.3) {
  if (!rawIntervals || rawIntervals.length === 0) return [];
  const sorted = rawIntervals
    .map((iv) => ({ start: Math.max(0, Number(iv.start)), end: Math.max(0, Number(iv.end)) }))
    .filter((iv) => iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  if (sorted.length === 0) return [];

  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start <= prev.end + mergeGap) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ start: curr.start, end: curr.end });
    }
  }
  return merged;
}

function resolveSpeechIntervals(segments = [], paddingSeconds = 0.12, mergeGapSeconds = 0.25, options = {}) {
  if (!Array.isArray(segments)) return [];
  const opts = (options && typeof options === "object") ? options : {};
  const padBefore = Number.isFinite(Number(opts.padBeforeSeconds))
    ? Math.max(0, Number(opts.padBeforeSeconds))
    : Math.max(0, Number(paddingSeconds) || 0);
  const padAfter = Number.isFinite(Number(opts.padAfterSeconds))
    ? Math.max(0, Number(opts.padAfterSeconds))
    : Math.max(0, Number(paddingSeconds) || 0);
  const safeMergeGap = Number.isFinite(Number(opts.mergeGapSeconds))
    ? Math.max(0, Number(opts.mergeGapSeconds))
    : Math.max(0, Number(mergeGapSeconds) || 0);
  const protectNonSpeech = opts.protectNonSpeech !== false;
  const autoProtected = protectNonSpeech
    ? extractProtectedNonSpeechIntervals(segments).protectedIntervals
    : [];
  const protectedIntervals = [
    ...(Array.isArray(opts.protectedIntervals) ? opts.protectedIntervals : []),
    ...autoProtected,
  ];
  const rawIntervals = [];

  const finiteTime = (values) => {
    for (const value of values) {
      if (typeof value === "number" && Number.isFinite(value)) return value;
    }
    return null;
  };
  const parsedTime = (values) => {
    for (const value of values) {
      if (value === undefined || value === null || value === "") continue;
      const parsed = parseTimeToSec(value, Number.NaN);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  };

  for (const segment of segments) {
    if (!segment || segment.isGap || segment.kind === "gap" || segment.type === "gap") continue;
    if (protectNonSpeech && isPureNonSpeechForBgm(segment)) continue;
    const start = finiteTime([
      segment.audioStartSec,
      segment.startSeconds,
      segment.startSec,
    ]) ?? parsedTime([segment.audioStart, segment.start]);
    if (!Number.isFinite(start)) continue;

    const audioEnd = finiteTime([segment.audioEndSec]);
    const audioDuration = finiteTime([segment.audioDurationSec, segment.audioDuration]);
    const subtitleEnd = finiteTime([segment.endSeconds, segment.endSec])
      ?? parsedTime([segment.end]);
    const duration = finiteTime([segment.duration]);
    const end = audioEnd !== null && audioEnd > start
      ? audioEnd
      : (audioDuration !== null && audioDuration > 0
          ? start + audioDuration
          : (subtitleEnd !== null && subtitleEnd > start
              ? subtitleEnd
              : (duration !== null && duration > 0 ? start + duration : null)));
    if (!Number.isFinite(end) || end <= start) continue;

    rawIntervals.push({ start: Math.max(0, start), end });
  }

  return mergeAndPadSelectiveIntervals(rawIntervals, {
    padBeforeMs: padBefore * 1000,
    padAfterMs: padAfter * 1000,
    mergeGapMs: safeMergeGap * 1000,
    crossfadeMs: 0,
    protectedIntervals,
  });
}

function buildSpeechActivityExpression(intervals, fadeSeconds = 0.1) {
  if (!Array.isArray(intervals) || intervals.length === 0) return "0";
  const safeFade = Number.isFinite(Number(fadeSeconds)) ? Math.max(0.01, Number(fadeSeconds)) : 0.1;
  const terms = intervals.filter((interval) => (
    Number.isFinite(Number(interval?.start)) &&
    Number.isFinite(Number(interval?.end)) &&
    Number(interval.end) > Number(interval.start)
  )).map((interval) => {
    const start = Number(interval.start);
    const end = Number(interval.end);
    const fade = Math.max(0.01, Math.min(safeFade, (end - start) / 2));
    const s = start.toFixed(3);
    const e = end.toFixed(3);
    const f = fade.toFixed(3);
    return `if(between(t,${s},${e}),min(1,min((t-${s})/${f},(${e}-t)/${f})),0)`;
  });
  return `min(1,${terms.join("+")})`;
}

function buildVoiceGatedBackgroundFilters({
  originalInput = "0:a:0",
  demucsInput = "2:a:0",
  intervals = [],
  originalGain = 1,
  demucsGain = 1,
  mutedIntervals = [],
  prefix = "voice_gate",
  fadeSeconds = 0.1,
} = {}) {
  const filters = [];
  const normalizeIntervals = (rawIntervals) => {
    const sorted = (Array.isArray(rawIntervals) ? rawIntervals : [])
      .map((interval) => ({ start: Number(interval?.start), end: Number(interval?.end) }))
      .filter((interval) => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const interval of sorted) {
      const previous = merged[merged.length - 1];
      if (previous && interval.start <= previous.end) {
        previous.end = Math.max(previous.end, interval.end);
      } else {
        merged.push(interval);
      }
    }
    return merged;
  };
  const speechIntervals = normalizeIntervals(intervals);
  const chunks = [];
  for (let i = 0; i < speechIntervals.length; i += 35) {
    chunks.push(speechIntervals.slice(i, i + 35));
  }
  const originalBase = `${prefix}_original_base`;
  filters.push(
    `[${originalInput}]${TTS_AUDIO_NORMALIZE_FILTER},volume=${Number(originalGain).toFixed(3)}[${originalBase}]`
  );

  let originalLabel = originalBase;
  for (let i = 0; i < chunks.length; i++) {
    const nextLabel = `${prefix}_original_${i}`;
    const activity = buildSpeechActivityExpression(chunks[i], fadeSeconds);
    filters.push(`[${originalLabel}]volume='1-(${activity})':eval=frame[${nextLabel}]`);
    originalLabel = nextLabel;
  }

  const muted = normalizeIntervals(mutedIntervals);
  for (let i = 0; i < muted.length; i += 35) {
    const chunk = muted.slice(i, i + 35);
    const condition = chunk.map((interval) =>
      `between(t,${interval.start.toFixed(3)},${interval.end.toFixed(3)})`
    ).join("+");
    const nextLabel = `${prefix}_original_muted_${i / 35}`;
    filters.push(`[${originalLabel}]volume='if(gt(${condition},0),0,1)':eval=frame[${nextLabel}]`);
    originalLabel = nextLabel;
  }

  const demucsGainValue = Math.max(0, Math.min(2, Number(demucsGain) || 0));
  let demucsLabel = `${prefix}_demucs_speech`;
  if (chunks.length === 0) {
    filters.push(
      `[${demucsInput}]${TTS_AUDIO_NORMALIZE_FILTER},volume=0[${demucsLabel}]`
    );
  } else {
    const gatedLabels = chunks.map((chunk, index) => {
      const label = `${prefix}_demucs_${index}`;
      const activity = buildSpeechActivityExpression(chunk, fadeSeconds);
      filters.push(
        `[${demucsInput}]${TTS_AUDIO_NORMALIZE_FILTER},volume='${demucsGainValue.toFixed(3)}*(${activity})':eval=frame[${label}]`
      );
      return `[${label}]`;
    });
    if (gatedLabels.length === 1) {
      demucsLabel = gatedLabels[0].slice(1, -1);
    } else {
      filters.push(
        `${gatedLabels.join("")}amix=inputs=${gatedLabels.length}:duration=first:normalize=0[${demucsLabel}]`
      );
    }
  }

  return { filters, originalLabel, demucsLabel };
}


function buildDynamicDuckingFilter(segments, bgDuckVolume = 0.40, bgNormalVolume = 1.0, videoClips = [], options = {}) {
  const MAX_TERMS_PER_VOLUME_EXPR = 35;
  const opts = (options && typeof options === "object") ? options : {};
  const isSmart = String(opts.cleanBgmMode || "").trim().toLowerCase() === "smart";
  const padBeforeSec = Number.isFinite(Number(opts.padBeforeSeconds))
    ? Math.max(0, Number(opts.padBeforeSeconds))
    : (isSmart ? 0 : 0.1);
  const padAfterSec = Number.isFinite(Number(opts.padAfterSeconds))
    ? Math.max(0, Number(opts.padAfterSeconds))
    : (isSmart ? 0 : 0.1);
  const mergeGapSec = Number.isFinite(Number(opts.mergeGapSeconds))
    ? Math.max(0, Number(opts.mergeGapSeconds))
    : (isSmart ? 0 : 0.3);
  const protectNonSpeech = opts.protectNonSpeech !== false;

  const mutedClipWindows = (Array.isArray(videoClips) ? videoClips : [])
    .filter((c) => c.isMuted)
    .map((c) => {
      const s = Math.max(0, Number(c.start || 0)).toFixed(2);
      const e = Math.max(0, Number(c.end || 0)).toFixed(2);
      return `between(t,${s},${e})`;
    });

  const hasMutedClips = mutedClipWindows.length > 0;
  const buildUnDuckedFilter = () => {
    if (hasMutedClips) {
      if (mutedClipWindows.length <= MAX_TERMS_PER_VOLUME_EXPR) {
        const mutedCondition = mutedClipWindows.join("+");
        return `volume='if(gt(${mutedCondition},0),0.0,${bgNormalVolume.toFixed(2)})':eval=frame`;
      }
      const filters = [`volume=${bgNormalVolume.toFixed(2)}`];
      for (let i = 0; i < mutedClipWindows.length; i += MAX_TERMS_PER_VOLUME_EXPR) {
        const cond = mutedClipWindows.slice(i, i + MAX_TERMS_PER_VOLUME_EXPR).join("+");
        filters.push(`volume='if(gt(${cond},0),0.0,1.0)':eval=frame`);
      }
      return filters.join(",");
    }
    return `volume=${bgNormalVolume.toFixed(2)}`;
  };

  if (!segments || segments.length === 0) {
    return buildUnDuckedFilter();
  }

  const autoProtected = protectNonSpeech
    ? extractProtectedNonSpeechIntervals(segments).protectedIntervals
    : [];
  const protectedIntervals = [
    ...(Array.isArray(opts.protectedIntervals) ? opts.protectedIntervals : []),
    ...autoProtected,
  ];
  const spokenSegments = protectNonSpeech
    ? segments.filter((seg) => seg && !isPureNonSpeechForBgm(seg))
    : segments;
  if (spokenSegments.length === 0) {
    return buildUnDuckedFilter();
  }

  const rawIntervals = isSmart ? extractSelectiveDialogueIntervals(spokenSegments) : spokenSegments.map((seg) => {
    const startSec = resolveSegmentStartSec(seg, 0);
    const isTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
    let duration = null;
    if (
      isTrimmed &&
      typeof seg.audioEndSec === "number" &&
      Number.isFinite(seg.audioEndSec) &&
      typeof seg.audioStartSec === "number" &&
      Number.isFinite(seg.audioStartSec) &&
      seg.audioEndSec > seg.audioStartSec
    ) {
      duration = Math.max(0.1, roundSec3(seg.audioEndSec - seg.audioStartSec));
    } else {
      // First POSITIVE finite duration wins: segmentModel defaults `finalAudioDuration: 0`,
      // which `??` would pick and then fall back to a 2.5s window that ducks adjacent laugh/SFX gaps.
      const candidate = resolveFirstPositiveDuration(
        seg.finalAudioDuration,
        seg.audioDurationSec,
        seg.audioDuration,
        seg.duration,
        typeof seg.audioEndSec === "number" && seg.audioEndSec > startSec
          ? seg.audioEndSec - startSec
          : undefined,
        typeof seg.endSeconds === "number" && seg.endSeconds > startSec
          ? seg.endSeconds - startSec
          : undefined
      );
      duration = candidate > 0 ? candidate : 2.5;
    }
    return {
      start: Math.max(0, startSec),
      end: startSec + duration,
    };
  });

  const hasProtected = protectedIntervals.length > 0;
  const mergedIntervals = mergeAndPadSelectiveIntervals(rawIntervals, {
    padBeforeMs: padBeforeSec * 1000,
    padAfterMs: padAfterSec * 1000,
    mergeGapMs: mergeGapSec * 1000,
    // 25ms protected frame guard (> 23.22ms 1024-sample PCM frame at 44.1kHz) prevents FFmpeg
    // `volume=...:eval=frame` boundary frames from ducking adjacent zero-gap protected laugh cues.
    crossfadeMs: hasProtected && !isSmart ? 50 : 0,
    protectedIntervals,
  });
  if (mergedIntervals.length === 0) {
    return buildUnDuckedFilter();
  }
  if (isSmart) {
    // Frame-based volume spills across short gaps. Evaluate half-open source windows per sample.
    const filters = [buildUnDuckedFilter()];
    const ratio = bgNormalVolume > 0 ? bgDuckVolume / bgNormalVolume : 0;
    for (let i = 0; i < mergedIntervals.length; i += MAX_TERMS_PER_VOLUME_EXPR) {
      const condition = mergedIntervals.slice(i, i + MAX_TERMS_PER_VOLUME_EXPR)
        .map(({ start, end }) => `gte(t,${start})*lt(t,${end})`).join("+");
      filters.push(`aeval='val(ch)*if(${condition},${ratio},1)':c=same`);
    }
    return filters.join(",");
  }
  const timePrecision = hasProtected ? 3 : 2;
  const timeWindows = mergedIntervals.map(
    (iv) => `between(t,${iv.start.toFixed(timePrecision)},${iv.end.toFixed(timePrecision)})`
  );

  // Fast single-filter path when expression fits comfortably inside FFmpeg eval parser stack
  if (timeWindows.length <= MAX_TERMS_PER_VOLUME_EXPR && mutedClipWindows.length <= MAX_TERMS_PER_VOLUME_EXPR) {
    const conditionExpr = timeWindows.join("+");
    if (hasMutedClips) {
      const mutedCondition = mutedClipWindows.join("+");
      return `volume='if(gt(${mutedCondition},0),0.0,if(gt(${conditionExpr},0),${bgDuckVolume.toFixed(2)},${bgNormalVolume.toFixed(2)}))':eval=frame`;
    }
    return `volume='if(gt(${conditionExpr},0),${bgDuckVolume.toFixed(2)},${bgNormalVolume.toFixed(2)})':eval=frame`;
  }

  // Chunked filter chain for long videos (100-500+ segments) to avoid FFmpeg eval memory exhaustion
  const filters = [`volume=${bgNormalVolume.toFixed(2)}`];
  const duckRatio = bgNormalVolume > 0 ? (bgDuckVolume / bgNormalVolume) : bgDuckVolume;
  for (let i = 0; i < timeWindows.length; i += MAX_TERMS_PER_VOLUME_EXPR) {
    const chunkCond = timeWindows.slice(i, i + MAX_TERMS_PER_VOLUME_EXPR).join("+");
    filters.push(`volume='if(gt(${chunkCond},0),${duckRatio.toFixed(4)},1.0)':eval=frame`);
  }
  for (let i = 0; i < mutedClipWindows.length; i += MAX_TERMS_PER_VOLUME_EXPR) {
    const mutedChunkCond = mutedClipWindows.slice(i, i + MAX_TERMS_PER_VOLUME_EXPR).join("+");
    filters.push(`volume='if(gt(${mutedChunkCond},0),0.0,1.0)':eval=frame`);
  }
  return filters.join(",");
}

/**
 * Suppress sustained melodic background music while keeping sharp action impacts/SFX
 * and applying a timing-locked +6% pitch shift to avoid audio fingerprinting.
 */
function buildFightSfxAudioFilter() {
  return [
    "aformat=sample_rates=44100:channel_layouts=stereo",
    "equalizer=f=900:t=q:w=1.1:g=-6",
    "equalizer=f=2400:t=q:w=1.1:g=-5",
    "compand=attacks=0.005:decays=0.14:points=-70/-70|-36/-40|-22/-22|0/-2",
    "asetrate=44100*1.06",
    "atempo=0.943396",
    "aresample=44100",
  ].join(",");
}

/**
 * Shared audio mixing policy used by both Proxy Preview and Final Export so
 * gain scaling, ducking ratios, Fight SFX activation, and clip-mute handling stay identical.
 *
 * Rule: Automatically muted dialogue clips (`c.isDialogue && c.isMuted`) mute ONLY the raw
 * original Chinese video track (`[0:a]`), NEVER separated Demucs BGM/SFX tracks.
 * Explicit user background mute (`bgVolume <= 0.005`, `youtubeSafeAudio`, or non-dialogue clip mute) is preserved.
 */
/**
 * Returns the first finite candidate > 0, or 0 when none qualifies.
 * Used instead of `??` so a stored `finalAudioDuration: 0` never masks a real duration.
 */
function resolveFirstPositiveDuration(...candidates) {
  for (const value of candidates) {
    if (value === null || value === undefined || value === "") continue;
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

function resolveAudioMixPolicy({
  bgVolume = 0.40,
  khmerVolume = 1.3,
  youtubeSafeAudio = false,
  fightSfxOnly = false,
  separationPreset = "turbo",
  cleanBgmMode = "full",
  isSeparatedStem = false,
  // True only when the BGM stem is genuinely `selective_clean_bgm.wav` (original audio outside
  // Chinese speech). Defaults to true for back-compat; callers pass false for no_vocals*.wav.
  isSelectiveStem = true,
  isCustomBgm = false,
  exactBgVolume = false,
  videoClips = [],
} = {}) {
  const rawBg = Number(bgVolume);
  const safeBgVol = Number.isFinite(rawBg) ? Math.max(0, Math.min(2.0, rawBg)) : 0.40;
  const normalizedPreset = String(separationPreset || "turbo").trim().toLowerCase();
  const effectiveFightSfxOnly = Boolean(
    !youtubeSafeAudio && !isCustomBgm && (fightSfxOnly || normalizedPreset === "fight_sfx")
  );
  const normalizedCleanBgmMode = (
    !effectiveFightSfxOnly &&
    String(cleanBgmMode || "full").trim().toLowerCase() === "smart"
  )
    ? "smart"
    : "full";
  const isSelectiveSmart = Boolean(
    normalizedCleanBgmMode === "smart" &&
    isSeparatedStem &&
    isSelectiveStem !== false &&
    !isCustomBgm &&
    !youtubeSafeAudio &&
    !effectiveFightSfxOnly
  );
  const effectiveBgDuck = safeBgVol <= 0.005
    ? 0
    : safeBgVol;
  // LOCKED Smart rule: outside Chinese speech the selective stem IS the original audio, so its gain
  // is ALWAYS max(1.0, slider) — never overridden by `exactBgVolume` and never muted by a 0% slider
  // (0% mutes only the speech windows via effectiveBgDuck). Full mode keeps its previous behavior.
  const effectiveBgNormal = isSelectiveSmart
    ? Math.min(2.0, Number(Math.max(1.0, safeBgVol).toFixed(3)))
    : (safeBgVol <= 0.005
        ? 0
        : (exactBgVolume
            ? safeBgVol
            : Math.min(2.0, Number((safeBgVol <= 0.05 ? safeBgVol : safeBgVol * 1.4).toFixed(3)))));
  const rawKhmer = Number(khmerVolume);
  const safeKhmerVol = Number.isFinite(rawKhmer) ? Math.max(0, Math.min(3.0, rawKhmer)) : 1.3;
  const clipsArr = Array.isArray(videoClips) ? videoClips : [];
  // On separated Demucs stems, auto-muted dialogue clips must NOT mute BGM/SFX;
  // explicit non-dialogue clip mutes and explicit user-toggled dialogue mutes (userMuted: true) apply.
  const effectiveMutedClips = isSeparatedStem && !isCustomBgm
    ? clipsArr.filter((c) => c && (c.isMuted || c.muted) && (!c.isDialogue || c.userMuted === true))
    : clipsArr;
  return {
    safeBgVol,
    effectiveBgDuck,
    effectiveBgNormal,
    safeKhmerVol,
    separationPreset: normalizedPreset,
    cleanBgmMode: normalizedCleanBgmMode,
    isSelectiveSmart,
    effectiveFightSfxOnly,
    effectiveMutedClips,
  };
}


function extractAudio(videoPath, outputAudioPath, options = {}) {
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted) {
      return reject(createAbortError("Audio extraction aborted"));
    }
    if (!fs.existsSync(videoPath)) {
      return reject(new Error(`Input video not found: ${videoPath}`));
    }

    const dir = path.dirname(outputAudioPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    let settled = false;
    let aborted = false;
    let command = ffmpeg(videoPath);

    // Fast input seek (-ss BEFORE -i) for instant seek on large videos (2GB+ / 3h+)
    if (typeof options.startSec === "number" && options.startSec > 0) {
      command = command.inputOptions([`-ss ${options.startSec}`]);
    }

    command = command
      .noVideo()
      .audioCodec("libmp3lame")
      .audioBitrate("64k")
      .audioChannels(1)
      .outputOptions(["-threads", "2"]);

    if (typeof options.durationSec === "number" && options.durationSec > 0) {
      command = command.setDuration(options.durationSec);
    }

    const onAbort = () => {
      aborted = true;
      try {
        command.kill("SIGTERM");
      } catch (_) {}
      if (!settled) {
        settled = true;
        reject(createAbortError("Audio extraction aborted"));
      }
    };

    if (options?.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanupSignal = () => {
      if (options?.signal) {
        try {
          options.signal.removeEventListener("abort", onAbort);
        } catch (_) {}
      }
    };

    command
      .output(outputAudioPath)
      .on("end", () => {
        cleanupSignal();
        if (settled) return;
        settled = true;
        if (aborted || options?.signal?.aborted) {
          return reject(createAbortError("Audio extraction aborted"));
        }
        resolve(outputAudioPath);
      })
      .on("error", (err) => {
        cleanupSignal();
        if (settled) return;
        settled = true;
        if (aborted || options?.signal?.aborted) {
          return reject(createAbortError("Audio extraction aborted"));
        }
        reject(err);
      })
      .run();
  });
}


function extractValidTimestamp(val) {
  if (val === null || val === undefined) return null;
  // 1. Direct number check
  if (typeof val === "number") {
    if (Number.isFinite(val) && val >= 0) {
      return val;
    }
    return null;
  }
  // 2. String representation check (timecode "00:01:23.456", "01:30", decimal string "14.25", "0")
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = parseTimeToSec(trimmed, null);
    if (parsed !== null && Number.isFinite(parsed) && parsed >= 0) {
      return parsed;
    }
    return null;
  }
  return null;
}

/**
 * Safely resolves a segment's start offset in seconds across compatible schema aliases (BUG-012.1).
 * Enforces unified candidate precedence for both Number and String representations:
 * 1. audioStartSec (highest precedence, audio override)
 * 2. startSec (standard pipeline segment offset)
 * 3. startSeconds (canonical timeline offset alias)
 * 4. seg.start (legacy string timecode or numeric string)
 * 5. fallback (defaulting to 0 for single clips, or idx * 4 for unanchored batches)
 * 
 * Strict numeric validation guarantees:
 * - Number.isFinite() rejects Infinity, -Infinity, NaN.
 * - Negative values (< 0) are rejected.
 * - 0 is preserved as a valid timeline offset.
 */
function resolveSegmentStartSec(seg, fallback = 0) {
  if (!seg) return fallback;

  // 1. audioStartSec (highest precedence, whether Number or String)
  const candidateAudioStart = extractValidTimestamp(seg.audioStartSec);
  if (candidateAudioStart !== null) {
    return candidateAudioStart;
  }

  // 2. startSec (standard pipeline offset, whether Number or String)
  const candidateStartSec = extractValidTimestamp(seg.startSec);
  if (candidateStartSec !== null) {
    return candidateStartSec;
  }

  // 3. startSeconds (canonical timeline offset alias, whether Number or String)
  const candidateStartSeconds = extractValidTimestamp(seg.startSeconds);
  if (candidateStartSeconds !== null) {
    return candidateStartSeconds;
  }

  // 4. seg.start (legacy timecode property)
  if (seg.start !== undefined && seg.start !== null) {
    const candidateStart = extractValidTimestamp(seg.start);
    if (candidateStart !== null) {
      return candidateStart;
    }
  }

  // 5. Fallback
  return fallback;
}

const CROSSFADE_MIN_OVERLAP_SEC = 0.015;
const CROSSFADE_MAX_DURATION_SEC = 0.35;
const CROSSFADE_MAX_CLIP_RATIO = 0.35;
const CROSSFADE_MIN_START_SEPARATION_SEC = 0.02;
const CROSSFADE_CURVE = "hsin";

function roundSec3(val) {
  return Math.round(val * 1000) / 1000;
}

/**
 * Compute adaptive crossfade fade duration strictly inside the overlap boundary,
 * capped to protect short spoken words and preserve intelligibility.
 */
function computeAdaptiveCrossfadeDuration(overlapSec, prevDurSec, nextDurSec) {
  if (!Number.isFinite(overlapSec) || overlapSec < CROSSFADE_MIN_OVERLAP_SEC) {
    return 0;
  }
  const caps = [overlapSec, CROSSFADE_MAX_DURATION_SEC];
  if (Number.isFinite(prevDurSec) && prevDurSec > 0) {
    caps.push(prevDurSec * CROSSFADE_MAX_CLIP_RATIO);
  }
  if (Number.isFinite(nextDurSec) && nextDurSec > 0) {
    caps.push(nextDurSec * CROSSFADE_MAX_CLIP_RATIO);
  }
  const dur = Math.min(...caps);
  if (!Number.isFinite(dur) || dur < CROSSFADE_MIN_OVERLAP_SEC) {
    return 0;
  }
  return roundSec3(dur);
}

/**
 * Two-pass chronological overlap detector for smooth automatic dialogue crossfades.
 * Works identically across same-lane and multi-lane dialogue transitions without
 * changing audio files, speed, pitch, or timeline positions.
 *
 * Returns an array aligned 1:1 with `segments`, where each entry is:
 * { fadeIn: { startSec, endSec, durSec } | null, fadeOut: { startSec, endSec, durSec, relStartSec } | null }
 */
function computeOverlapCrossfadePlan(segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return [];

  const items = segments.map((seg, origIdx) => {
    const startSec = Number.isFinite(Number(seg.startSec))
      ? Number(seg.startSec)
      : resolveSegmentStartSec(seg, origIdx * 4);
    const durSec = Number.isFinite(Number(seg.durSec)) && Number(seg.durSec) > 0
      ? Number(seg.durSec)
      : (Number.isFinite(Number(seg.finalAudioDuration)) && Number(seg.finalAudioDuration) > 0
        ? Number(seg.finalAudioDuration)
        : (Number.isFinite(Number(seg.audioDurationSec)) && Number(seg.audioDurationSec) > 0
          ? Number(seg.audioDurationSec)
          : (Number.isFinite(Number(seg.duration)) && Number(seg.duration) > 0 ? Number(seg.duration) : 0)));
    const endSec = Number.isFinite(Number(seg.endSec)) && Number(seg.endSec) > startSec
      ? Number(seg.endSec)
      : (startSec + durSec);
    return {
      origIdx,
      startSec,
      durSec: Math.max(0, endSec - startSec),
      endSec,
      fadeOut: null,
      fadeIn: null,
      audibleEndSec: endSec,
    };
  });

  const sorted = [...items].sort((a, b) => (a.startSec - b.startSec) || (a.origIdx - b.origIdx));

  // Pass 1: Outgoing fade-out for each clip overlapping an upcoming clip
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

    for (let j = i + 1; j < sorted.length; j++) {
      const next = sorted[j];
      if (next.startSec >= cur.endSec - CROSSFADE_MIN_OVERLAP_SEC) break;
      if (next.startSec - cur.startSec < CROSSFADE_MIN_START_SEPARATION_SEC) continue;
      if (next.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

      const overlapEnd = Math.min(cur.endSec, next.endSec);
      const overlapSec = overlapEnd - next.startSec;
      const fadeDur = computeAdaptiveCrossfadeDuration(overlapSec, cur.durSec, next.durSec);
      if (fadeDur >= CROSSFADE_MIN_OVERLAP_SEC) {
        const relStartSec = roundSec3(Math.max(0, next.startSec - cur.startSec));
        const endSec = roundSec3(next.startSec + fadeDur);
        cur.fadeOut = {
          startSec: roundSec3(next.startSec),
          endSec,
          durSec: fadeDur,
          relStartSec,
          targetOrigIdx: next.origIdx,
        };
        cur.audibleEndSec = Math.min(cur.endSec, endSec);
        break;
      }
    }
  }

  // Pass 2: Incoming fade-in matching any preceding clip still audible at cur.startSec
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

    let bestFadeInDur = 0;
    for (let p = i - 1; p >= 0; p--) {
      const prev = sorted[p];
      if (cur.startSec - prev.startSec < CROSSFADE_MIN_START_SEPARATION_SEC) continue;
      if (prev.audibleEndSec <= cur.startSec + CROSSFADE_MIN_OVERLAP_SEC) continue;

      let candidateDur = 0;
      if (prev.fadeOut && prev.fadeOut.targetOrigIdx === cur.origIdx) {
        candidateDur = prev.fadeOut.durSec;
      } else {
        const overlapEnd = Math.min(prev.audibleEndSec, cur.endSec);
        const overlapSec = overlapEnd - cur.startSec;
        candidateDur = computeAdaptiveCrossfadeDuration(overlapSec, prev.durSec, cur.durSec);
      }
      if (candidateDur > bestFadeInDur) {
        bestFadeInDur = candidateDur;
      }
    }

    if (bestFadeInDur >= CROSSFADE_MIN_OVERLAP_SEC) {
      // Ensure fade-in completes strictly before any outgoing fade-out starts on chained clips
      if (cur.fadeOut && bestFadeInDur > cur.fadeOut.relStartSec - 0.005) {
        bestFadeInDur = roundSec3(Math.max(0, cur.fadeOut.relStartSec - 0.005));
      }
      if (bestFadeInDur >= CROSSFADE_MIN_OVERLAP_SEC) {
        cur.fadeIn = {
          startSec: roundSec3(cur.startSec),
          endSec: roundSec3(cur.startSec + bestFadeInDur),
          durSec: bestFadeInDur,
        };
      }
    }
  }

  const plan = new Array(segments.length);
  for (const item of items) {
    plan[item.origIdx] = {
      fadeIn: item.fadeIn,
      fadeOut: item.fadeOut,
    };
  }
  return plan;
}

/**
 * Build FFmpeg audio filter chain for a single narration segment in the master mix.
 * - Applies smooth adaptive half-sine (curve=hsin) crossfade (afade=t=in / afade=t=out)
 *   strictly within overlapping dialogue boundaries across both same-lane and multi-lane clips.
 * - Preserves source files and voice identity while applying requested relative speed at assembly time.
 */
function resolveSegmentRelativeAtempoFactor(seg) {
  const parseNumericSpeed = (val) => {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
    const s = String(val ?? "").trim().toLowerCase();
    if (!s || s === "normal") return 1.0;
    if (s === "fast") return 1.25;
    if (s === "slow") return 0.75;
    const n = Number(s.replace(/x$/i, ""));
    return Number.isFinite(n) && n > 0 ? n : 1.0;
  };
  const fileSpeed = parseNumericSpeed(seg?.audioFileSpeed ?? 1.0);
  const rawSpeed = seg?.speed;
  const isDefaultSpeed = rawSpeed === undefined || rawSpeed === null || rawSpeed === "" ||
    rawSpeed === "normal" || rawSpeed === "default" ||
    (Number.isFinite(Number(rawSpeed)) && Math.abs(Number(rawSpeed) - 1) <= 0.005);
  const hasBakedSpeed = isDefaultSpeed && !seg?.userCustomSpeed && !seg?.speedPending && (
    seg?.autoFitted ||
    seg?.autoStretched ||
    parseNumericSpeed(seg?.appliedSpeed ?? seg?.audioFileSpeed ?? 1.0) > 1.001
  );
  const requestedSpeed = hasBakedSpeed
    ? fileSpeed
    : parseNumericSpeed(seg?.speed ?? seg?.appliedSpeed ?? 1.0);
  const ratio = requestedSpeed / fileSpeed;
  if (!Number.isFinite(ratio) || ratio <= 0) return 1.0;
  return Math.min(4.0, Math.max(0.25, ratio));
}

function isPreBakedThoughtAudioPath(audioPathOrRef) {
  if (!audioPathOrRef) return false;
  return /_thought_/i.test(String(audioPathOrRef).split("?")[0]);
}

function shouldApplyInnerThoughtEffectToSegment(seg) {
  if (!seg || typeof seg !== "object") return false;
  const isThought = seg.deliveryType === "inner_thought" || seg.audioEffect === "inner_thought_reverb";
  if (!isThought) return false;
  const ref = seg.audioPath || seg.audioFile || seg.audioUrl || "";
  if (!isPreBakedThoughtAudioPath(ref)) return true;
  const cfg = resolveInnerThoughtEffectConfig(seg.effectConfig || {});
  const expectedEffectKey = `${seg.audioEffect || "inner_thought_reverb"}_v2_${cfg.inGain}_${cfg.outGain}_${cfg.delays}_${cfg.decays}`;
  return seg.effectConfigKey !== expectedEffectKey;
}

function buildInnerThoughtFilterParts(seg = {}) {
  const resolvedConfig = resolveInnerThoughtEffectConfig(seg?.effectConfig || {});
  const { inGain, outGain, delays, decays } = resolvedConfig;
  const echoFilter = `aecho=${inGain}:${outGain}:${delays}:${decays}`;
  return [
    "apad=pad_dur=0.14",
    "highpass=f=220",
    "lowpass=f=5400",
    echoFilter,
    "volume=1.30",
    "alimiter=limit=0.92:attack=5:release=50",
  ];
}

function resolveSegmentTimelineEndBoundSec(seg, startSec = 0, nextSpokenSegStart = null) {
  if (!seg || typeof seg !== "object") return null;
  const s = Number.isFinite(Number(startSec)) ? Number(startSec) : 0;
  const pickFuture = (val) => {
    const num = Number(val);
    return Number.isFinite(num) && num > s + 0.05 ? num : null;
  };
  const renderedEnd = pickFuture(seg.renderedEnd);
  const endSec = pickFuture(seg.endSec);
  const audioEndSec = pickFuture(seg.audioEndSec);
  const nextStart = pickFuture(nextSpokenSegStart);

  let bound = null;
  if (renderedEnd !== null) {
    bound = renderedEnd;
  } else if (seg.userTrimmed) {
    bound = audioEndSec ?? endSec;
  } else if (audioEndSec !== null && endSec !== null && audioEndSec > endSec + 0.02) {
    const collidesWithNext = nextStart !== null && audioEndSec > nextStart - 0.01;
    bound = (collidesWithNext || seg.audioOverrun)
      ? Math.min(endSec, audioEndSec)
      : audioEndSec;
  } else {
    bound = audioEndSec ?? endSec;
  }

  if (nextStart !== null) {
    bound = bound !== null ? Math.min(bound, nextStart) : nextStart;
  }
  return bound;
}

function buildNextSpokenSegmentStartByIndex(segments = []) {
  const nextMap = new Map();
  if (!Array.isArray(segments) || segments.length === 0) return nextMap;
  const entries = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || isSegmentMuted(seg)) continue;
    const startSec = resolveSegmentStartSec(seg, i * 4);
    const trackRow = typeof seg.trackRow === "number" && Number.isFinite(seg.trackRow) ? seg.trackRow : 0;
    entries.push({ idx: i, seg, startSec, trackRow });
  }
  entries.sort((a, b) => (a.startSec - b.startSec) || (a.idx - b.idx));
  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i];
    for (let j = i + 1; j < entries.length; j++) {
      const next = entries[j];
      if (next.startSec <= cur.startSec + 0.05) continue;
      if (next.seg.userShifted && next.trackRow !== cur.trackRow) continue;
      nextMap.set(cur.idx, next.startSec);
      break;
    }
  }
  return nextMap;
}

function resolveSegmentUnclampedDurationSec(seg) {
  if (!seg || typeof seg !== "object") return null;
  const candidates = [
    seg._naturalAudioDur,
    seg.finalAudioDuration,
    seg.audioDurationSec,
    seg.audioDuration,
    seg.originalAudioDuration,
    seg.rawAudioDur,
  ];
  for (const cand of candidates) {
    const num = Number(cand);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function isStaleReplacedAudioFileMetadata(seg, realProbedFileDur) {
  if (!seg || typeof seg !== "object") return false;
  const realDur = Number(realProbedFileDur);
  const metaFileDur = Number(seg.audioFileDurationSec);
  return (
    Number.isFinite(realDur) &&
    realDur > 0.05 &&
    Number.isFinite(metaFileDur) &&
    metaFileDur > realDur + 0.25
  );
}

function resolveEffectiveSegmentAudioOffset(seg, realProbedFileDur = null) {
  const rawOffset = Number.isFinite(Number(seg?.audioOffset)) ? Number(seg.audioOffset) : 0;
  if (rawOffset <= 0) return 0;
  const realDur = (Number.isFinite(Number(realProbedFileDur)) && Number(realProbedFileDur) > 0.05)
    ? Number(realProbedFileDur)
    : ((Number.isFinite(Number(seg?._probedFileDur)) && Number(seg._probedFileDur) > 0.05)
      ? Number(seg._probedFileDur)
      : null);
  if (realDur !== null) {
    if (rawOffset >= realDur) return 0;
    if (isStaleReplacedAudioFileMetadata(seg, realDur)) return 0;
    return rawOffset;
  }
  const metaFileDur = (Number.isFinite(Number(seg?.audioFileDurationSec)) && Number(seg.audioFileDurationSec) > 0.05)
    ? Number(seg.audioFileDurationSec)
    : null;
  if (metaFileDur !== null && rawOffset >= metaFileDur) return 0;
  return rawOffset;
}

function buildSegmentMixFilterChain(seg, nextOverlap = null, startMs = 0, prevOverlap = null) {
  const rawDur = Number.isFinite(seg.durSec) && seg.durSec > 0 ? seg.durSec : null;
  const startSecVal = Number.isFinite(Number(seg.startSec)) ? Number(seg.startSec) : resolveSegmentStartSec(seg, 0);
  const boundEnd = resolveSegmentTimelineEndBoundSec(seg, startSecVal);
  const boundDur = boundEnd !== null ? roundSec3(Math.max(0.05, boundEnd - startSecVal)) : null;
  const unclampedMetaDur = resolveSegmentUnclampedDurationSec(seg);
  const isImplicitEndClamped = Boolean(
    boundDur !== null &&
    (
      seg._endBoundClamped ||
      (Number.isFinite(unclampedMetaDur) && unclampedMetaDur > boundDur + 0.015) ||
      (Number.isFinite(rawDur) && rawDur > boundDur + 0.015)
    )
  );
  const probedFileDur = (Number.isFinite(Number(seg._probedFileDur)) && Number(seg._probedFileDur) > 0.05)
    ? Number(seg._probedFileDur)
    : null;
  const staleMeta = isStaleReplacedAudioFileMetadata(seg, probedFileDur);
  const audioOffset = resolveEffectiveSegmentAudioOffset(seg, probedFileDur);
  const relSpeed = resolveSegmentRelativeAtempoFactor(seg);
  const baseDur = (boundDur !== null && (!rawDur || rawDur > boundDur))
    ? boundDur
    : rawDur;
  const maxStalePlayableDur = (staleMeta && probedFileDur !== null)
    ? roundSec3(Math.max(0.05, probedFileDur / relSpeed))
    : null;
  const dur = (maxStalePlayableDur !== null && (!baseDur || baseDur > maxStalePlayableDur))
    ? maxStalePlayableDur
    : baseDur;
  const delayMs = Number.isFinite(Number(startMs)) ? Math.max(0, Math.round(Number(startMs))) : 0;

  const filters = [];
  if (dur > 0 && (seg.audioTrimmed || seg.userTrimmed || audioOffset > 0 || isImplicitEndClamped)) {
    const sourceDur = Math.abs(relSpeed - 1.0) > 0.005 ? roundSec3(dur * relSpeed) : dur;
    if (Number.isFinite(sourceDur) && sourceDur > 0) {
      filters.push(`atrim=start=${audioOffset}:duration=${sourceDur}`, "asetpts=PTS-STARTPTS");
    }
  }
  if (Math.abs(relSpeed - 1.0) > 0.005) {
    filters.push(buildAtempoFilter(relSpeed));
  }
  if (shouldApplyInnerThoughtEffectToSegment(seg)) {
    filters.push(...buildInnerThoughtFilterParts(seg));
  }

  // Use precomputed crossfade plan when provided, or derive directly from prevOverlap/nextOverlap
  let fadeIn = seg.crossfadePlan?.fadeIn || null;
  let fadeOut = seg.crossfadePlan?.fadeOut || null;

  if (!seg.crossfadePlan) {
    const segStart = Number.isFinite(Number(seg.startSec)) ? Number(seg.startSec) : 0;
    const segDur = dur && dur > 0 ? dur : 0;
    const segEnd = segStart + segDur;

    if (nextOverlap && segDur > CROSSFADE_MIN_OVERLAP_SEC) {
      const nextStart = Number.isFinite(Number(nextOverlap.startSec))
        ? Number(nextOverlap.startSec)
        : resolveSegmentStartSec(nextOverlap, segStart);
      if (nextStart - segStart >= CROSSFADE_MIN_START_SEPARATION_SEC && nextStart < segEnd - CROSSFADE_MIN_OVERLAP_SEC) {
        const nextDur = Number.isFinite(Number(nextOverlap.durSec)) && Number(nextOverlap.durSec) > 0
          ? Number(nextOverlap.durSec)
          : (Number.isFinite(Number(nextOverlap.finalAudioDuration)) && Number(nextOverlap.finalAudioDuration) > 0
            ? Number(nextOverlap.finalAudioDuration)
            : (Number.isFinite(Number(nextOverlap.audioDurationSec)) && Number(nextOverlap.audioDurationSec) > 0
              ? Number(nextOverlap.audioDurationSec)
              : null));
        const overlapEnd = nextDur ? Math.min(segEnd, nextStart + nextDur) : segEnd;
        const overlapSec = overlapEnd - nextStart;
        const fadeDur = computeAdaptiveCrossfadeDuration(overlapSec, segDur, nextDur);
        if (fadeDur >= CROSSFADE_MIN_OVERLAP_SEC) {
          fadeOut = {
            relStartSec: roundSec3(Math.max(0, nextStart - segStart)),
            durSec: fadeDur,
          };
        }
      }
    }

    if (prevOverlap && segDur > CROSSFADE_MIN_OVERLAP_SEC) {
      const prevStart = Number.isFinite(Number(prevOverlap.startSec))
        ? Number(prevOverlap.startSec)
        : resolveSegmentStartSec(prevOverlap, 0);
      const prevDur = Number.isFinite(Number(prevOverlap.durSec)) && Number(prevOverlap.durSec) > 0
        ? Number(prevOverlap.durSec)
        : (Number.isFinite(Number(prevOverlap.finalAudioDuration)) && Number(prevOverlap.finalAudioDuration) > 0
          ? Number(prevOverlap.finalAudioDuration)
          : (Number.isFinite(Number(prevOverlap.audioDurationSec)) && Number(prevOverlap.audioDurationSec) > 0
            ? Number(prevOverlap.audioDurationSec)
            : 0));
      const prevEnd = Number.isFinite(Number(prevOverlap.endSec)) ? Number(prevOverlap.endSec) : (prevStart + prevDur);
      if (segStart - prevStart >= CROSSFADE_MIN_START_SEPARATION_SEC && prevEnd > segStart + CROSSFADE_MIN_OVERLAP_SEC) {
        const overlapEnd = Math.min(prevEnd, segEnd);
        const overlapSec = overlapEnd - segStart;
        let fadeDur = computeAdaptiveCrossfadeDuration(overlapSec, prevDur, segDur);
        if (fadeOut && fadeDur > fadeOut.relStartSec - 0.005) {
          fadeDur = roundSec3(Math.max(0, fadeOut.relStartSec - 0.005));
        }
        if (fadeDur >= CROSSFADE_MIN_OVERLAP_SEC) {
          fadeIn = { durSec: fadeDur };
        }
      }
    }
  }

  const fadeInDur = Number(fadeIn?.durSec);
  if (
    Number.isFinite(fadeInDur) &&
    fadeInDur >= CROSSFADE_MIN_OVERLAP_SEC &&
    (!dur || fadeInDur <= dur)
  ) {
    filters.push(`afade=t=in:st=0:d=${fadeInDur.toFixed(3)}:curve=${CROSSFADE_CURVE}`);
  }
  const fadeOutStart = Number(fadeOut?.relStartSec);
  const requestedFadeOutDur = Number(fadeOut?.durSec);
  const fadeOutDur = dur && Number.isFinite(fadeOutStart)
    ? Math.min(requestedFadeOutDur, dur - fadeOutStart)
    : requestedFadeOutDur;
  if (
    Number.isFinite(fadeOutStart) &&
    fadeOutStart >= 0 &&
    Number.isFinite(fadeOutDur) &&
    fadeOutDur >= CROSSFADE_MIN_OVERLAP_SEC &&
    (!dur || fadeOutStart < dur)
  ) {
    filters.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutDur.toFixed(3)}:curve=${CROSSFADE_CURVE}`);
  } else if (isImplicitEndClamped && dur && dur > 0.04) {
    const clampFadeStart = Math.max(0, roundSec3(dur - 0.015));
    filters.push(`afade=t=out:st=${clampFadeStart.toFixed(3)}:d=0.015:curve=${CROSSFADE_CURVE}`);
  }

  filters.push(`adelay=${delayMs}|${delayMs}`);
  return joinFilterParts(filters);
}

async function createSynchronizedNarrationAudio(segments, outputAudioPath, options = {}) {
  if (!segments || segments.length === 0) {
    throw new Error("No segments provided for synchronization");
  }
  const { hasSlotLockedVoice, createSlotLockedMaster } = require("./autoFitSlotAudio");
  if (hasSlotLockedVoice(segments)) return createSlotLockedMaster(segments, outputAudioPath, options);
  const validSegs = await validateAudioSegments(segments);
  if (validSegs.length === 0) {
    throw new Error("No valid audio files found for segments");
  }
  const outDir = path.dirname(outputAudioPath);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }
  const outputIsWav = path.extname(String(outputAudioPath || "")).toLowerCase() === ".wav";
  const tempOutputPath = path.join(
    outDir,
    `.tmp_sync_${Date.now()}_${Math.random().toString(36).substring(2, 7)}${outputIsWav ? ".wav" : ".mp3"}`
  );
  const safeTempPath = getSafeCliPath(tempOutputPath);

    const finalizeAtomicSwap = () => {
      try {
        if (fs.existsSync(tempOutputPath)) {
          if (fs.existsSync(outputAudioPath)) {
            try { fs.unlinkSync(outputAudioPath); } catch (_) {}
          }
          fs.renameSync(tempOutputPath, outputAudioPath);
        }
      } catch (_swapErr) {
        try {
          fs.copyFileSync(tempOutputPath, outputAudioPath);
          fs.unlinkSync(tempOutputPath);
        } catch (_) {}
      }
    };

    if (validSegs.length === 1) {
      const secVal = resolveSegmentStartSec(validSegs[0], 0);
      const startMs = Number.isFinite(secVal) ? Math.max(0, Math.round(secVal * 1000)) : 0;
      const seg0 = validSegs[0];
      const rawOffset = Number.isFinite(seg0.audioOffset) ? seg0.audioOffset : 0;
      const isTrimmed0 = Boolean(seg0.audioTrimmed || seg0.userTrimmed);
      let dur = Number.isFinite(seg0.audioDurationSec) && seg0.audioDurationSec > 0
        ? seg0.audioDurationSec
        : (Number.isFinite(seg0.durSec) && seg0.durSec > 0 ? seg0.durSec : null);
      if (isTrimmed0 && typeof seg0.audioEndSec === "number" && typeof seg0.audioStartSec === "number" && seg0.audioEndSec > seg0.audioStartSec) {
        dur = Math.max(0.1, parseFloat((seg0.audioEndSec - seg0.audioStartSec).toFixed(3)));
      }
      const relSpeed0 = resolveSegmentRelativeAtempoFactor(seg0);
      const boundEnd0 = resolveSegmentTimelineEndBoundSec(seg0, secVal);
      const boundDur0 = boundEnd0 !== null ? roundSec3(Math.max(0.05, boundEnd0 - secVal)) : null;
      let probedNaturalDur0 = resolveSegmentUnclampedDurationSec(seg0);
      let realFileDur0 = null;
      const hasMetaFileDur0 = Number.isFinite(Number(seg0.audioFileDurationSec)) && Number(seg0.audioFileDurationSec) > 0.05;
      if (((boundDur0 !== null && !isTrimmed0) || rawOffset > 0 || hasMetaFileDur0) && validSegs[0].audioPath) {
        try {
          const probedDur0 = await getFastAudioDuration(validSegs[0].audioPath);
          if (Number.isFinite(probedDur0) && probedDur0 > 0.05) {
            realFileDur0 = probedDur0;
            const staleMeta0 = isStaleReplacedAudioFileMetadata(seg0, probedDur0);
            const effOff0 = resolveEffectiveSegmentAudioOffset(seg0, probedDur0);
            if (!isTrimmed0 || staleMeta0) {
              probedNaturalDur0 = roundSec3(Math.max(0.05, (probedDur0 - effOff0) / relSpeed0));
            }
            if (staleMeta0 && (!dur || dur > probedNaturalDur0)) {
              dur = probedNaturalDur0;
            }
          }
        } catch (_) {}
      }
      const isImplicitEndClamped0 = Boolean(
        boundDur0 !== null &&
        ((Number.isFinite(probedNaturalDur0) && probedNaturalDur0 > boundDur0 + 0.015) ||
         (Number.isFinite(dur) && dur > boundDur0 + 0.015))
      );
      if (boundDur0 !== null && (!dur || dur > boundDur0)) {
        dur = boundDur0;
      }
      const audioOffset = resolveEffectiveSegmentAudioOffset(seg0, realFileDur0);
      const filters = [TTS_AUDIO_NORMALIZE_FILTER, KHMER_VOICE_LEVELING_FILTER];
      if (dur > 0 && (seg0.audioTrimmed || seg0.userTrimmed || audioOffset > 0 || isImplicitEndClamped0)) {
        const sourceDur0 = Math.abs(relSpeed0 - 1.0) > 0.005 ? roundSec3(dur * relSpeed0) : dur;
        if (Number.isFinite(sourceDur0) && sourceDur0 > 0) {
          filters.push(`atrim=start=${audioOffset}:duration=${sourceDur0}`, "asetpts=PTS-STARTPTS");
        }
      }
      if (Math.abs(relSpeed0 - 1.0) > 0.005) {
        filters.push(buildAtempoFilter(relSpeed0));
      }
      if (isImplicitEndClamped0 && dur > 0.04) {
        filters.push(`afade=t=out:st=${Math.max(0, roundSec3(dur - 0.015)).toFixed(3)}:d=0.015:curve=${CROSSFADE_CURVE}`);
      }
      if (shouldApplyInnerThoughtEffectToSegment(seg0)) {
        filters.push(...buildInnerThoughtFilterParts(seg0));
      }
      filters.push("alimiter=limit=0.95");
      if (startMs > 0) filters.push(`adelay=${startMs}|${startMs}`);
      const filterGraph = joinFilterParts(filters);
      return await new Promise((resolve, reject) => {
        const singleCmd = addAudioInput(ffmpeg(), validSegs[0].audioPath)
          .audioFilters([filterGraph])
          .audioFrequency(44100)
          .audioChannels(2);
        if (outputIsWav) {
          singleCmd.outputOptions(["-c:a", "pcm_s16le", "-f", "wav"]);
        } else {
          singleCmd.audioCodec("libmp3lame").audioBitrate("192k");
        }
        singleCmd
          .output(safeTempPath)
          .on("end", () => {
            finalizeAtomicSwap();
            resolve(outputAudioPath);
          })
          .on("error", (err) => {
            console.error(`[FFmpegService] Single-segment filtergraph failed: ${filterGraph}`);
            if (fs.existsSync(tempOutputPath)) {
              try { fs.unlinkSync(tempOutputPath); } catch (_) {}
            }
            reject(err);
          })
          .run();
      });
    }

    // Helper: Re-verify segment audio file right before spawning FFmpeg.
    // If a concurrent single-segment voice switch deleted & replaced the old MP3 while earlier
    // batches were running, transparently pick up the replacement MP3 for that segment (or skip
    // cleanly if still mid-TTS) so /api/sync-audio never crashes with HTTP 500 ENOENT.
    const resolveLiveSegmentAudioPath = (seg) => {
      if (!seg || !seg.audioPath) return null;
      if (fs.existsSync(seg.audioPath)) return seg.audioPath;
      try {
        const dir = path.dirname(seg.audioPath);
        const base = path.basename(seg.audioPath);
        const prefixMatch = base.match(/^(.+?_seg_[^_]+_)/i);
        if (prefixMatch && fs.existsSync(dir)) {
          const prefix = prefixMatch[1];
          const candidates = fs.readdirSync(dir)
            .filter((f) => f.startsWith(prefix) && f.endsWith(".mp3") && !f.startsWith(".tmp_"))
            .map((f) => {
              const full = path.join(dir, f);
              let mtimeMs = 0;
              try { mtimeMs = fs.statSync(full).mtimeMs; } catch (_) {}
              return { full, mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
          if (candidates.length > 0 && fs.existsSync(candidates[0].full)) {
            return candidates[0].full;
          }
        }
      } catch (_) {}
      return null;
    };

    // Helper: Resolve actual segment audio durations & precompute smooth overlap crossfade plan across ALL segments
    // (including across batch boundaries) so export audio matches Web Audio Live Preview seamlessly.
    const prepareSegmentsWithCrossfade = async (segs) => {
      const preTimed = segs.map((seg, idx) => ({
        ...seg,
        startSec: resolveSegmentStartSec(seg, idx * 4),
        audioStartSec: resolveSegmentStartSec(seg, idx * 4),
      }));
      const nextSpokenStarts = buildNextSpokenSegmentStartByIndex(preTimed);
      const prepared = preTimed.map((seg, idx) => {
        const secVal = seg.startSec;
        const isTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
        let dur = null;
        if (isTrimmed && typeof seg.audioEndSec === "number" && typeof seg.audioStartSec === "number" && seg.audioEndSec > seg.audioStartSec) {
          dur = Math.max(0.1, parseFloat((seg.audioEndSec - seg.audioStartSec).toFixed(3)));
        } else if (typeof seg.finalAudioDuration === "number" && Number.isFinite(seg.finalAudioDuration) && seg.finalAudioDuration > 0) {
          dur = seg.finalAudioDuration;
        } else if (typeof seg.audioDurationSec === "number" && Number.isFinite(seg.audioDurationSec) && seg.audioDurationSec > 0) {
          dur = seg.audioDurationSec;
        } else if (typeof seg.audioDuration === "number" && Number.isFinite(seg.audioDuration) && seg.audioDuration > 0) {
          dur = seg.audioDuration;
        } else if (typeof seg.duration === "number" && Number.isFinite(seg.duration) && seg.duration > 0) {
          dur = seg.duration;
        }
        const rawSlotBound = resolveSegmentTimelineEndBoundSec(seg, secVal);
        const boundEnd = rawSlotBound !== null
          ? resolveSegmentTimelineEndBoundSec(seg, secVal, nextSpokenStarts.get(idx) ?? null)
          : null;
        return {
          ...seg,
          startSec: secVal,
          durSec: dur || 3.0,
          _hasMetaDur: dur !== null,
          _isTrimmed: isTrimmed,
          _boundEnd: boundEnd,
          _naturalAudioDur: dur,
          _endBoundClamped: false,
        };
      });

      // Probe real media duration for untrimmed segments missing duration, within 0.6s of a neighbor,
      // or carrying an explicit timeline bound (catches overrun MP3s that exceed slot endSec).
      const byStart = prepared
        .map((item, idx) => ({ item, idx }))
        .sort((a, b) => (a.item.startSec - b.item.startSec) || (a.idx - b.idx));
      const probeIndices = new Set();
      for (let i = 0; i < byStart.length; i++) {
        const cur = byStart[i];
        if (cur.item._isTrimmed) {
          const rawOff = Number(cur.item.audioOffset);
          const hasMetaFileDur = Number.isFinite(Number(cur.item.audioFileDurationSec)) && Number(cur.item.audioFileDurationSec) > 0.05;
          if ((Number.isFinite(rawOff) && rawOff > 0) || hasMetaFileDur) {
            probeIndices.add(cur.idx);
          }
          continue;
        }
        if (!cur.item._hasMetaDur || cur.item._boundEnd !== null) {
          probeIndices.add(cur.idx);
        }
        if (i + 1 < byStart.length) {
          const next = byStart[i + 1];
          if (cur.item.startSec + cur.item.durSec + 0.6 > next.item.startSec) {
            probeIndices.add(cur.idx);
            if (!next.item._isTrimmed) probeIndices.add(next.idx);
          }
        }
      }

      const toProbe = Array.from(probeIndices);
      const PROBE_CONCURRENCY = 6;
      for (let p = 0; p < toProbe.length; p += PROBE_CONCURRENCY) {
        const slice = toProbe.slice(p, p + PROBE_CONCURRENCY);
        await Promise.all(slice.map(async (segIdx) => {
          const item = prepared[segIdx];
          const livePath = resolveLiveSegmentAudioPath(item);
          if (!livePath) return;
          try {
            const probed = await getFastAudioDuration(livePath);
            if (Number.isFinite(probed) && probed > 0.05) {
              item._probedFileDur = probed;
              const staleMeta = isStaleReplacedAudioFileMetadata(item, probed);
              const effectiveOffset = resolveEffectiveSegmentAudioOffset(item, probed);
              const relSpeed = resolveSegmentRelativeAtempoFactor(item);
              const probedPlayable = roundSec3(Math.max(0.05, (probed - effectiveOffset) / relSpeed));
              if (!item._isTrimmed) {
                if (staleMeta) {
                  item.audioOffset = 0;
                }
                item._naturalAudioDur = probedPlayable;
                item.durSec = probedPlayable;
              } else if (staleMeta) {
                item.audioOffset = 0;
                item._naturalAudioDur = probedPlayable;
                if (!Number.isFinite(item.durSec) || item.durSec > probedPlayable) {
                  item.durSec = probedPlayable;
                }
              }
            }
          } catch (_) {}
        }));
      }

      prepared.forEach((item) => {
        if (item._boundEnd !== null) {
          const boundDur = roundSec3(Math.max(0.05, item._boundEnd - item.startSec));
          const naturalDur = item._naturalAudioDur || item.durSec;
          if (Number.isFinite(naturalDur) && naturalDur > boundDur + 0.015) {
            item._endBoundClamped = true;
            item.durSec = boundDur;
          } else if (item.durSec > boundDur) {
            item.durSec = boundDur;
          }
          // Ensure buildSegmentMixFilterChain's own resolveSegmentTimelineEndBoundSec sees the exact clamped bound
          if (!item.renderedEnd || Number(item.renderedEnd) > item._boundEnd) {
            item.renderedEnd = item._boundEnd;
          }
        }
        item.endSec = roundSec3(item.startSec + item.durSec);
      });

      const crossfadePlans = computeOverlapCrossfadePlan(prepared);
      prepared.forEach((item, idx) => {
        item.crossfadePlan = crossfadePlans[idx] || { fadeIn: null, fadeOut: null };
      });
      return prepared;
    };

    // Helper: Mix a single batch of up to 40 segments safely (resilient to concurrent voice-switch file swaps)
    const mixBatch = (segs, outPath, isWav = false, allowRetry = true) => {
      return new Promise((resBatch, rejBatch) => {
        try {
          const liveSegs = [];
          for (const seg of segs) {
            const livePath = resolveLiveSegmentAudioPath(seg);
            if (livePath) {
              liveSegs.push(livePath === seg.audioPath ? seg : { ...seg, audioPath: livePath });
            }
          }
          if (liveSegs.length === 0) {
            return resBatch(null);
          }

          const command = ffmpeg();
          const filterParts = [];
          const mixInputs = [];

          liveSegs.forEach((seg, idx) => {
            addAudioInput(command, seg.audioPath);
            const startMs = Number.isFinite(Number(seg.startSec))
              ? Math.max(0, Math.round(Number(seg.startSec) * 1000))
              : 0;
            const filterChain = buildSegmentMixFilterChain(seg, null, startMs, null);
            filterParts.push(`[${idx}:a]${joinFilterParts(TTS_AUDIO_NORMALIZE_FILTER, KHMER_VOICE_LEVELING_FILTER, filterChain)}[a${idx}]`);
            mixInputs.push(`[a${idx}]`);
          });

          const N = liveSegs.length;
          const mixFilter = N === 1
            ? `${mixInputs[0]}anull[outa]`
            : `${mixInputs.join("")}amix=inputs=${N}:duration=longest:normalize=0:dropout_transition=2147483647,alimiter=limit=0.95[outa]`;
          const filterStr = [...filterParts, mixFilter].filter(Boolean).join(";");
          command.complexFilter(filterStr);

          const mixThreads = String(getSafeThreads());
          if (isWav) {
            command.outputOptions(["-map [outa]", "-threads", mixThreads, "-ar 44100", "-ac 2", "-c:a pcm_s16le", "-f wav"]);
          } else {
            command.outputOptions(["-map [outa]", "-threads", mixThreads, "-ar 44100", "-ac 2", "-q:a 2"]);
            command.audioCodec("libmp3lame");
          }

          command.on("start", function () { applyBelowNormalPriority(this.ffmpegProc); })
            .output(getSafeCliPath(outPath))
            .on("end", () => resBatch(outPath))
            .on("error", (err) => {
              console.error(`[FFmpegService] Audio batch filtergraph failed: ${filterStr}`);
              const msg = String(err?.message || "");
              if (allowRetry && /No such file or directory|Error opening input/i.test(msg)) {
                console.warn(`[FFmpegService] ⚠️ Concurrent audio file swap detected during sync batch — retrying batch with live files...`);
                return mixBatch(segs, outPath, isWav, false).then(resBatch).catch(rejBatch);
              }
              return rejBatch(err);
            })
            .run();
        } catch (spawnErr) {
          rejBatch(spawnErr);
        }
      });
    };

    const BATCH_SIZE = 40;
    try {
      const preparedAllSegs = await prepareSegmentsWithCrossfade(validSegs);

      if (preparedAllSegs.length <= BATCH_SIZE) {
        // Direct Single Pass
        const singleOut = await mixBatch(preparedAllSegs, tempOutputPath, outputIsWav);
        if (!singleOut) {
          throw new Error("No valid audio files remained during synchronization");
        }
        finalizeAtomicSwap();
        console.log(`[FFmpegService] 🎙️ Master Narration បាន Sync រួចរាល់ (${preparedAllSegs.length} segments | Smooth Crossfade active)`);
        return outputAudioPath;
      }

      // Hierarchical Batching (Prevents Windows ENAMETOOLONG CLI Limit for hundreds of clips)
      console.log(`[FFmpegService] 🎙️ Hierarchical Audio Sync: Dividing ${preparedAllSegs.length} segments into batches of ${BATCH_SIZE}...`);
      const intermediateChunkPaths = [];

      try {
        for (let b = 0; b < preparedAllSegs.length; b += BATCH_SIZE) {
          const batchNum = Math.floor(b / BATCH_SIZE) + 1;
          const batchSegs = preparedAllSegs.slice(b, b + BATCH_SIZE);
          const batchWavPath = path.join(outDir, `.tmp_sync_batch_${Date.now()}_${batchNum}.wav`);
          const builtChunk = await mixBatch(batchSegs, batchWavPath, true, true);
          if (builtChunk) {
            intermediateChunkPaths.push(builtChunk);
          }
        }

        if (intermediateChunkPaths.length === 0) {
          throw new Error("No valid audio batches remained during synchronization");
        }

        // Final mix of intermediate batch WAVs into single 44.1kHz stereo MP3
        await new Promise((resFinal, rejFinal) => {
          try {
            const finalCmd = ffmpeg();
            const normParts = [];
            const normLabels = [];
            intermediateChunkPaths.forEach((p, bIdx) => {
              finalCmd.input(getSafeCliPath(p));
              normParts.push(`[${bIdx}:a]${TTS_AUDIO_NORMALIZE_FILTER}[b${bIdx}]`);
              normLabels.push(`[b${bIdx}]`);
            });
            const M = intermediateChunkPaths.length;
            const mixOutput = M === 1
              ? `${normLabels[0]}anull[outa]`
              : `${normLabels.join("")}amix=inputs=${M}:duration=longest:normalize=0:dropout_transition=2147483647,alimiter=limit=0.95[outa]`;
            const mixFilter = [...normParts, mixOutput].filter(Boolean).join(";");
            finalCmd.complexFilter(mixFilter);
            const finalMixThreads = String(getSafeThreads());
            if (outputIsWav) {
              finalCmd.outputOptions(["-map [outa]", "-threads", finalMixThreads, "-ar 44100", "-ac 2", "-c:a pcm_s16le", "-f wav"]);
            } else {
              finalCmd.outputOptions(["-map [outa]", "-threads", finalMixThreads, "-ar 44100", "-ac 2", "-q:a 2"]);
              finalCmd.audioCodec("libmp3lame");
            }
            finalCmd
              .output(safeTempPath)
              .on("start", function () {
                applyBelowNormalPriority(this.ffmpegProc);
                registerProcess(this.ffmpegProc, { type: "ffmpeg", label: "audio-sync-final" });
              })
              .on("end", () => resFinal())
              .on("error", (err) => {
                console.error(`[FFmpegService] Final narration filtergraph failed: ${mixFilter}`);
                rejFinal(err);
              })
              .run();
          } catch (fErr) {
            rejFinal(fErr);
          }
        });
      } finally {
        // Always clean up intermediate WAV files even if a batch or final mix fails
        for (const cp of intermediateChunkPaths) {
          try { if (fs.existsSync(cp)) fs.unlinkSync(cp); } catch (_) {}
        }
      }

      finalizeAtomicSwap();
      console.log(`[FFmpegService] 🎙️ Master Narration បាន Sync រួចរាល់ (${validSegs.length} segments via ${intermediateChunkPaths.length} batches)`);
      if (options && options.jobId) {
        try {
          const { saveCheckpoint } = require("../pipeline/checkpointManager");
          saveCheckpoint({
            jobId: options.jobId,
            seriesId: options.seriesId || "series_default",
            episodeId: options.episodeId || "ep_1",
            stage: "master_narration_audio",
            stageIndex: 9.5,
            stageStatus: "completed",
            data: {
              outputAudioPath,
              segmentCount: validSegs.length,
            },
            baseUploadsDir: options.baseUploadsDir || null,
          });
        } catch (_) {}
      }
      return outputAudioPath;
    } catch (err) {
      if (fs.existsSync(tempOutputPath)) {
        try { fs.unlinkSync(tempOutputPath); } catch (_) {}
      }
      console.error(`[FFmpegService] ❌ createSynchronizedNarrationAudio error:`, err.message);
      throw new Error(`FFmpeg Audio Sync Error: ${err.message}`);
    }
}


/**
 * Apply subtle, cinematic inner-thought audio effect (aecho reverb) for internal monologue.
 * Intimate, clear speech with dreamy psychoacoustic reflection.
 *
 * @param {Object} options
 * @param {string} options.inputAudioPath - Path to clean speech source file
 * @param {string} options.outputPath - Destination path for effected file
 * @param {Object} [options.effectConfig={}] - Configurable parameters (inGain, outGain, delays, decays)
 * @returns {Promise<{ outputPath: string, duration: number, sizeBytes: number, effect: string, effectConfig: object }>}
 */
async function applyInnerThoughtAudioEffect({
  inputAudioPath,
  outputPath,
  effectConfig = {},
}) {
  if (!fs.existsSync(inputAudioPath)) {
    throw new Error(`រកមិនឃើញ File សំឡេងដើម៖ ${inputAudioPath}`);
  }

  const resolvedConfig = resolveInnerThoughtEffectConfig(effectConfig);
  // Warm internal-monologue EQ + tail headroom + multi-tap reverb + safety limiter (prevents clipping & muddiness)
  const thoughtFilterChain = [
    TTS_AUDIO_NORMALIZE_FILTER,
    ...buildInnerThoughtFilterParts({ effectConfig: resolvedConfig }),
  ].join(",");
  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  // Safe atomic write strategy: write to unique temp file first
  const tempPath = path.join(
    outDir,
    `temp_effect_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.mp3`
  );

  const safeInput = getSafeCliPath(inputAudioPath);
  const safeTemp = getSafeCliPath(tempPath);

  await new Promise((resolve, reject) => {
    const proc = spawnFfmpeg([
      "-y",
      "-i", safeInput,
      "-af", thoughtFilterChain,
      "-ar", "44100",
      "-ac", "2",
      "-c:a", "libmp3lame",
      "-q:a", "2",
      safeTemp,
    ]);

    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("close", (code) => {
      if (code === 0 && fs.existsSync(tempPath) && fs.statSync(tempPath).size > 200) {
        resolve();
      } else {
        if (fs.existsSync(tempPath)) {
          try { fs.unlinkSync(tempPath); } catch (_) {}
        }
        reject(new Error(`FFmpeg aecho failed with exit code ${code}: ${stderr.slice(-300)}`));
      }
    });
    proc.on("error", (err) => {
      if (fs.existsSync(tempPath)) {
        try { fs.unlinkSync(tempPath); } catch (_) {}
      }
      reject(err);
    });
  });

  // Verify resulting audio duration
  const duration = await getMediaDuration(tempPath);
  if (!duration || duration <= 0) {
    if (fs.existsSync(tempPath)) {
      try { fs.unlinkSync(tempPath); } catch (_) {}
    }
    throw new Error("Effected audio duration probe failed");
  }

  // Atomically replace destination
  try {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
    fs.renameSync(tempPath, outputPath);
  } catch (_renameErr) {
    fs.copyFileSync(tempPath, outputPath);
    try { fs.unlinkSync(tempPath); } catch (_) {}
  }

  const sizeBytes = fs.statSync(outputPath).size;
  return {
    outputPath,
    duration,
    sizeBytes,
    effect: "inner_thought_reverb",
    effectConfig: resolvedConfig,
  };
}

const quietStemMakeupCache = new Map();

/**
 * Measure quiet Demucs BGM stems and build a bounded makeup + peak-safe limiter filter
 * so ultra-quiet background stems (e.g. -45dB to -55dB Donghua ambience) stay audible
 * alongside Khmer TTS without clipping loud transient SFX.
 */
function measureQuietStemMakeupFilter(stemPath, options = {}) {
  return new Promise((resolve) => {
    if (!stemPath || !fs.existsSync(stemPath)) {
      return resolve({ gain: 1, boostDb: 0, filter: "", meanDb: null, maxDb: null });
    }
    let statKey = stemPath;
    try {
      const st = fs.statSync(stemPath);
      statKey = `${stemPath}:${st.size}:${st.mtimeMs}`;
      const cached = quietStemMakeupCache.get(statKey);
      if (cached) return resolve(cached);
    } catch (_) {}

    const targetMeanDb = Number.isFinite(Number(options.targetMeanDb)) ? Number(options.targetMeanDb) : -30;
    const minActiveMeanDb = Number.isFinite(Number(options.minActiveMeanDb)) ? Number(options.minActiveMeanDb) : -72;
    const triggerMeanDb = Number.isFinite(Number(options.triggerMeanDb)) ? Number(options.triggerMeanDb) : -34;
    const maxBoostDb = Number.isFinite(Number(options.maxBoostDb)) ? Number(options.maxBoostDb) : 18;

    const safePath = getSafeCliPath(stemPath);
    const proc = spawnFfmpeg(
      ["-nostdin", "-hide_banner", "-i", safePath, "-vn", "-t", "90", "-af", "volumedetect", "-f", "null", "-"],
      { windowsHide: true }
    );
    let stderr = "";
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("error", () => resolve({ gain: 1, boostDb: 0, filter: "", meanDb: null, maxDb: null }));
    proc.on("close", () => {
      const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
      const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/i);
      const meanDb = meanMatch ? parseFloat(meanMatch[1]) : null;
      const maxDb = maxMatch ? parseFloat(maxMatch[1]) : null;
      let result = { gain: 1, boostDb: 0, filter: "", meanDb, maxDb };
      const hasFullScaleActivePeaks = Number.isFinite(maxDb) && maxDb >= -15;
      if (!hasFullScaleActivePeaks && Number.isFinite(meanDb) && meanDb > minActiveMeanDb && meanDb < triggerMeanDb) {
        const boostDb = Math.min(maxBoostDb, Math.max(0, targetMeanDb - meanDb));
        if (boostDb > 0.5) {
          const gain = Number((10 ** (boostDb / 20)).toFixed(2));
          result = {
            gain,
            boostDb: Number(boostDb.toFixed(1)),
            meanDb,
            maxDb,
            filter: `volume=${gain}:eval=once,alimiter=limit=0.89:attack=5:release=50:level=disabled,`,
          };
        }
      }
      if (quietStemMakeupCache.size >= 64) {
        quietStemMakeupCache.delete(quietStemMakeupCache.keys().next().value);
      }
      quietStemMakeupCache.set(statKey, result);
      resolve(result);
    });
  });
}




module.exports = {
  DEFAULT_AUTO_STRETCH_MAX_SPEED,
  HARD_MAX_AUTO_STRETCH_SPEED,
  HARD_MAX_AUTO_FIT_SPEED,
  DEFAULT_LEAD_IN_CUSHION_SEC,
  DEFAULT_LEAD_OUT_CUSHION_SEC,
  MIN_ACOUSTIC_CUSHION_SEC,
  TTS_AUDIO_NORMALIZE_FILTER,
  KHMER_VOICE_LEVELING_FILTER,
  parseTimeToSec,
  toSrtTime,
  buildAtempoFilter,
  detectSpeechBounds,
  trimTtsSilence,
  autoStretchTtsAudio,
  applyExactAudioSpeed,
  applyInnerThoughtAudioEffect,
  isPreBakedThoughtAudioPath,
  shouldApplyInnerThoughtEffectToSegment,
  buildInnerThoughtFilterParts,
  resolveSegmentTimelineEndBoundSec,
  buildNextSpokenSegmentStartByIndex,
  resolveSegmentUnclampedDurationSec,
  mergeTimeIntervals,
  buildDynamicDuckingFilter,
  resolveSpeechIntervals,
  buildSpeechActivityExpression,
  buildVoiceGatedBackgroundFilters,
  buildFightSfxAudioFilter,
  resolveAudioMixPolicy,
  resolveFirstPositiveDuration,
  resolveSegmentRelativeAtempoFactor,
  measureQuietStemMakeupFilter,
  extractAudio,
  extractValidTimestamp,
  resolveSegmentStartSec,
  computeAdaptiveCrossfadeDuration,
  computeOverlapCrossfadePlan,
  isStaleReplacedAudioFileMetadata,
  resolveEffectiveSegmentAudioOffset,
  buildSegmentMixFilterChain,
  createSynchronizedNarrationAudio,
};
