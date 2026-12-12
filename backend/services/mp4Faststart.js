const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { registerProcess } = require("../utils/processRegistry");
const { FFMPEG_PATH } = require("./ffmpegService");

async function isMp4Faststart(filePath) {
  const file = await fs.promises.open(filePath, "r");
  try {
    const { size: fileSize } = await file.stat();
    let position = 0;
    let moovPosition = -1;
    let mdatPosition = -1;

    while (position + 8 <= fileSize) {
      const header = Buffer.alloc(16);
      const { bytesRead } = await file.read(header, 0, header.length, position);
      if (bytesRead < 8) return false;

      const atomSize32 = header.readUInt32BE(0);
      const atomType = header.toString("ascii", 4, 8);
      let atomSize = atomSize32;
      let headerSize = 8;
      if (atomSize32 === 1) {
        if (bytesRead < 16) return false;
        const extendedSize = header.readBigUInt64BE(8);
        if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) return false;
        atomSize = Number(extendedSize);
        headerSize = 16;
      } else if (atomSize32 === 0) {
        atomSize = fileSize - position;
      }

      if (atomSize < headerSize || position + atomSize > fileSize) return false;
      if (atomType === "moov") moovPosition = position;
      if (atomType === "mdat") mdatPosition = position;
      if (moovPosition >= 0 && mdatPosition >= 0) return moovPosition < mdatPosition;
      position += atomSize;
    }

    return moovPosition >= 0 && mdatPosition < 0;
  } finally {
    await file.close();
  }
}

function runFaststartRemux(filePath, outputPath, ffmpegPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      "-nostdin",
      "-hide_banner",
      "-loglevel", "error",
      "-i", filePath,
      "-map", "0",
      "-c", "copy",
      "-movflags", "+faststart",
      "-y", outputPath,
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    registerProcess(child, { type: "ffmpeg", label: "mp4-faststart" });

    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
    });
  });
}

async function ensureMp4Faststart(filePath, { ffmpegPath = FFMPEG_PATH } = {}) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath, path.extname(filePath))}.faststart-${process.pid}-${Date.now()}.mp4`
  );

  try {
    if (await isMp4Faststart(filePath)) return false;
    await runFaststartRemux(filePath, tempPath, ffmpegPath);
    await fs.promises.rename(tempPath, filePath);
    return true;
  } catch (error) {
    console.warn(`[Upload] MP4 faststart remux failed for ${filePath}; keeping original: ${error.message}`);
    return false;
  } finally {
    try { await fs.promises.unlink(tempPath); } catch (error) {
      if (error.code !== "ENOENT") console.warn(`[Upload] Could not remove faststart temp file ${tempPath}: ${error.message}`);
    }
  }
}

module.exports = { isMp4Faststart, ensureMp4Faststart };
