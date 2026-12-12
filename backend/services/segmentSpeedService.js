const { spawn } = require("child_process");
const { registerProcess } = require("../utils/processRegistry");
const fs = require("fs");
const path = require("path");
const { FFMPEG_PATH, getSafeCliPath, getMediaDuration } = require("./ffmpeg/ffmpegProbeAndFrames");
const { applyBelowNormalPriority } = require("../utils/workerProcessUtils");

function buildAtempoFilter(speedFactor) {
  const filters = [];
  let remaining = speedFactor;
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

async function createExactAudioSpeedVariant(inputAudioPath, outputAudioPath, speedFactor) {
  if (!inputAudioPath || !fs.existsSync(inputAudioPath)) {
    throw new Error(`Audio file not found for exact speed scaling: ${inputAudioPath}`);
  }
  if (!outputAudioPath || path.resolve(inputAudioPath) === path.resolve(outputAudioPath)) {
    throw new Error("A distinct output path is required for an audio speed variant");
  }

  const parsedSpeed = Number(speedFactor);
  if (!Number.isFinite(parsedSpeed) || parsedSpeed < 0.25 || parsedSpeed > 4.0) {
    throw new Error(`Unsupported relative audio speed: ${speedFactor}`);
  }

  const originalDuration = await getMediaDuration(inputAudioPath);
  fs.mkdirSync(path.dirname(outputAudioPath), { recursive: true });
  const ext = path.extname(outputAudioPath) || ".mp3";
  const tempPath = path.join(
    path.dirname(outputAudioPath),
    `.tmp_speed_${path.basename(outputAudioPath, ext)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`
  );

  try {
    await new Promise((resolve, reject) => {
      const args = [
        "-y",
        "-i", getSafeCliPath(inputAudioPath),
        "-filter:a", `aresample=44100:async=1,aformat=sample_rates=44100:channel_layouts=stereo,${buildAtempoFilter(parsedSpeed)}`,
        "-ar", "44100",
        "-ac", "2",
        "-c:a", "libmp3lame",
        "-q:a", "2",
        getSafeCliPath(tempPath),
      ];
      const proc = spawn(FFMPEG_PATH, args, {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      applyBelowNormalPriority(proc);
      registerProcess(proc, { type: "ffmpeg", label: "segment-speed" });
      let stderrTail = "";
      if (proc.stderr) {
        proc.stderr.on("data", (chunk) => {
          stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1500);
        });
      }
      proc.once("error", reject);
      proc.once("close", (code) => {
        if (code === 0 && fs.existsSync(tempPath)) resolve();
        else reject(new Error(`FFmpeg exact atempo (${parsedSpeed}x) failed with code ${code}${stderrTail ? `: ${stderrTail.slice(-300)}` : ""}`));
      });
    });

    try {
      fs.renameSync(tempPath, outputAudioPath);
    } catch (_) {
      fs.copyFileSync(tempPath, outputAudioPath);
      fs.unlinkSync(tempPath);
    }

    const finalDuration = await getMediaDuration(outputAudioPath);
    if (!Number.isFinite(finalDuration) || finalDuration <= 0) {
      throw new Error(`FFmpeg produced an invalid audio speed variant: ${outputAudioPath}`);
    }
    return {
      outputPath: outputAudioPath,
      originalDuration,
      finalDuration,
      appliedSpeed: Number(parsedSpeed.toFixed(4)),
    };
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (_err) {
      // Best-effort temp cleanup
    }
  }
}

module.exports = { createExactAudioSpeedVariant };
