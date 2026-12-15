const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { spawn } = require("child_process");
const { StringDecoder } = require("string_decoder");
const { v4: uuidv4 } = require("uuid");
const { uploadsDir, isSafeUploadPath } = require("../utils/pathUtils");
const { registerProcess, killProcessesByJob } = require("../utils/processRegistry");

const DEFAULT_DOWNLOAD_BASE_DIR = process.env.DOWNLOAD_BASE_DIR || "E:\\BiliBili";

const UNIFIED_VIDEO_FORMAT =
  "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best";

const CHINESE_SUB_LANGS = "ai-zh,zh.*,zh-Hans,zh-Hant";

const MAX_JOB_LOGS = 200;
const MAX_STORED_JOBS = 25;

const SUBTITLE_EXT_RE = /\.(?:vtt|srt|ass|ssa|ttml|srv\d|json3|lrc)$/i;
const AUDIO_EXT_RE = /\.(?:m4a|opus|aac|mp3|ogg|flac|wav)$/i;
const DOWNLOAD_PCT_LINE_RE = /^\[download\]\s+(\d+(?:\.\d+)?)%/i;

const downloadJobs = new Map();

function getDownloadBaseDir() {
  return path.resolve(DEFAULT_DOWNLOAD_BASE_DIR);
}

function getCookiesStorageDir() {
  const dir = path.resolve(__dirname, "..", ".runtime", "cookies");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // One-time migration from legacy web-accessible uploads/_cookies directory
  try {
    const legacyDir = path.join(uploadsDir, "_cookies");
    if (fs.existsSync(legacyDir)) {
      const legacyFiles = fs.readdirSync(legacyDir).filter((n) => n.toLowerCase().endsWith(".txt"));
      for (const name of legacyFiles) {
        const src = path.join(legacyDir, name);
        const dest = path.join(dir, path.basename(name));
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(src, dest);
        }
        try { fs.unlinkSync(src); } catch (_) {}
      }
    }
  } catch (_) {}
  return dir;
}

/**
 * Sanitize a target series folder name for Windows/POSIX filesystems (blocks traversal).
 */
function sanitizeFolderName(rawName) {
  const trimmed = String(rawName || "").trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return "";
  if (/(?:^|[/\\])\.\.(?:[/\\]|$)/.test(trimmed)) return "";
  const cleaned = trimmed
    .replace(/[<>:"/\\|?*\0]/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._\s]+|[._\s]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "";
  return cleaned;
}

/**
 * Resolve and validate a Series Folder strictly inside baseDir (default: E:\BiliBili).
 */
function resolveSafeTargetFolder(folderName, baseDir = getDownloadBaseDir()) {
  const safeName = sanitizeFolderName(folderName);
  if (!safeName) {
    throw new Error("សូមជ្រើស ឬបញ្ចូលឈ្មោះ Series Folder គោលដៅ");
  }
  const resolvedBase = path.resolve(baseDir);
  const targetDir = path.resolve(resolvedBase, safeName);
  const rel = path.relative(resolvedBase, targetDir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw new Error("ឈ្មោះ Series Folder មិនត្រឹមត្រូវទេ");
  }
  return {
    folderName: safeName,
    targetDir,
    baseDir: resolvedBase,
  };
}

/**
 * List existing Series Folders inside E:\BiliBili (or custom baseDir).
 */
async function listDownloadSeriesFolders(baseDir = getDownloadBaseDir()) {
  const resolvedBase = path.resolve(baseDir);
  try {
    await fsp.mkdir(resolvedBase, { recursive: true });
  } catch (_) {}

  let entries = [];
  try {
    entries = await fsp.readdir(resolvedBase, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }

  const folders = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith(".") || ent.name.startsWith("_ytdlp_")) continue;
    const fullPath = path.join(resolvedBase, ent.name);
    let mp4Count = 0;
    let srtCount = 0;
    try {
      const files = await fsp.readdir(fullPath);
      for (const f of files) {
        const lower = f.toLowerCase();
        if (lower.endsWith(".mp4")) mp4Count += 1;
        else if (lower.endsWith(".srt")) srtCount += 1;
      }
    } catch (_) {}
    folders.push({
      name: ent.name,
      path: fullPath,
      mp4Count,
      srtCount,
    });
  }

  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return folders;
}

/**
 * Locate the default cookies.txt (checks E:\BiliBili\cookies.txt first, then uploaded _cookies/, backend/, root).
 */
function findDefaultCookiesFile({ baseDir = getDownloadBaseDir(), searchDirs = null } = {}) {
  const baseCookies = path.join(path.resolve(baseDir), "cookies.txt");
  if (fs.existsSync(baseCookies)) {
    return {
      cookieFilePath: baseCookies,
      fileName: "cookies.txt (E:\\BiliBili)",
    };
  }

  const cookiesDir = getCookiesStorageDir();
  const dirs = Array.isArray(searchDirs)
    ? searchDirs
    : [
        cookiesDir,
        path.join(__dirname, ".."),
        path.join(__dirname, "..", ".."),
      ];

  try {
    if (fs.existsSync(dirs[0])) {
      const uploaded = fs
        .readdirSync(dirs[0])
        .filter((name) => name.toLowerCase().endsWith(".txt"))
        .map((name) => {
          const fullPath = path.join(dirs[0], name);
          const stat = fs.statSync(fullPath);
          return { fullPath, name, mtimeMs: stat.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (uploaded.length > 0) {
        return {
          cookieFilePath: uploaded[0].fullPath,
          fileName: uploaded[0].name,
        };
      }
    }
  } catch (_) {}

  for (const dir of dirs.slice(1)) {
    const candidate = path.join(dir, "cookies.txt");
    if (fs.existsSync(candidate)) {
      return {
        cookieFilePath: candidate,
        fileName: "cookies.txt",
      };
    }
  }

  return { cookieFilePath: "", fileName: "" };
}

/**
 * Validate that a cookies.txt path is strictly inside trusted locations.
 */
function isSafeCookiesFilePath(candidatePath, baseDir = getDownloadBaseDir()) {
  const trimmed = String(candidatePath || "").trim();
  if (!trimmed) return false;
  if (path.extname(trimmed).toLowerCase() !== ".txt") return false;
  const resolved = path.resolve(trimmed);

  // 1. Uploaded cookies directory (backend/uploads/_cookies)
  if (isSafeUploadPath(resolved, getCookiesStorageDir())) return true;

  // 2. Explicit cookies.txt in baseDir, backend/, or workspace root
  const allowedExact = [
    path.resolve(baseDir, "cookies.txt"),
    path.resolve(__dirname, "..", "cookies.txt"),
    path.resolve(__dirname, "..", "..", "cookies.txt"),
  ];
  const normResolved = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return allowedExact.some((p) => (process.platform === "win32" ? p.toLowerCase() : p) === normResolved);
}

/**
 * Validate and normalize target URL (supports YouTube & BiliBili single video or playlist).
 * Rejects leading dashes to prevent yt-dlp argument injection.
 */
function validateDownloadUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return { valid: false, error: "សូមបញ្ចូល Link វីដេអូ (YouTube ឬ BiliBili)" };
  }
  if (trimmed.startsWith("-")) {
    return { valid: false, error: "Link មិនត្រឹមត្រូវទេ" };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "Link មិនត្រឹមត្រូវទេ (ត្រូវចាប់ផ្តើមដោយ http:// ឬ https://)" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, error: "អនុញ្ញាតតែ Link http:// ឬ https:// ប៉ុណ្ណោះ" };
  }
  const host = parsed.hostname.toLowerCase();
  const isYoutube =
    host === "youtube.com" ||
    host.endsWith(".youtube.com") ||
    host === "youtu.be" ||
    host.endsWith(".youtu.be");
  const isBilibili =
    host === "bilibili.com" ||
    host.endsWith(".bilibili.com") ||
    host === "b23.tv" ||
    host.endsWith(".b23.tv") ||
    host === "bilibili.tv" ||
    host.endsWith(".bilibili.tv");

  if (!isYoutube && !isBilibili) {
    return {
      valid: false,
      error: "គាំទ្រតែ Link YouTube និង BiliBili ប៉ុណ្ណោះ (youtube.com, youtu.be, bilibili.com, b23.tv)",
    };
  }
  return {
    valid: true,
    url: trimmed,
    platform: isBilibili ? "bilibili" : "youtube",
  };
}

function resolveYtDlpBinary() {
  const fromEnv = String(process.env.YTDLP_PATH || "").trim();
  if (fromEnv) return fromEnv;
  return "yt-dlp";
}

/**
 * Check whether yt-dlp is available on this machine.
 */
function checkYtDlpStatus() {
  const binary = resolveYtDlpBinary();
  const installHints = [
    "Windows (winget): winget install yt-dlp.yt-dlp",
    "Python (pip): pip install -U yt-dlp",
  ];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      const defaultCookie = findDefaultCookiesFile();
      const hasDefaultCookies = Boolean(defaultCookie.cookieFilePath);
      resolve({
        ...payload,
        baseDir: getDownloadBaseDir(),
        hasDefaultCookies,
        defaultCookieFilePath: null,
        defaultCookieFileName: hasDefaultCookies ? "cookies.txt" : null,
      });
    };

    let proc;
    try {
      proc = spawn(binary, ["--version"], {
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      return finish({
        installed: false,
        binaryPath: binary,
        version: null,
        error: err.message,
        installHints,
      });
    }

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch (_) {}
      finish({
        installed: false,
        binaryPath: binary,
        version: null,
        error: "yt-dlp --version timed out",
        installHints,
      });
    }, 5000);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      finish({
        installed: false,
        binaryPath: binary,
        version: null,
        error: err.code === "ENOENT" ? `រកមិនឃើញ "${binary}" ក្នុងម៉ាស៊ីនទេ` : err.message,
        installHints,
      });
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      const version = stdout.trim().split(/\r?\n/)[0] || null;
      if (code === 0 && version) {
        finish({
          installed: true,
          binaryPath: binary,
          version,
          error: null,
          installHints,
        });
      } else {
        finish({
          installed: false,
          binaryPath: binary,
          version: null,
          error: stderr.trim() || `yt-dlp exited with code ${code}`,
          installHints,
        });
      }
    });
  });
}

/**
 * Resolve cookies strictly for BiliBili (YouTube never needs cookies).
 */
function resolveEffectiveCookieConfig({
  platform = "youtube",
  cookieFilePath = "",
  baseDir = getDownloadBaseDir(),
} = {}) {
  if (platform !== "bilibili") {
    return { mode: "none", cookieFilePath: "" };
  }
  const trimmedPath = String(cookieFilePath || "").trim();
  if (trimmedPath && isSafeCookiesFilePath(trimmedPath, baseDir) && fs.existsSync(trimmedPath)) {
    return { mode: "file", cookieFilePath: path.resolve(trimmedPath) };
  }
  const saved = findDefaultCookiesFile({ baseDir });
  if (saved.cookieFilePath && fs.existsSync(saved.cookieFilePath)) {
    return { mode: "file", cookieFilePath: saved.cookieFilePath };
  }
  return { mode: "none", cookieFilePath: "" };
}

/**
 * Build unified yt-dlp CLI arguments for 1080p MP4 + Chinese .srt subtitles.
 */
function buildYtDlpArgs({
  url,
  outputTemplate,
  cookieFilePath = "",
  platform = null,
  baseDir = getDownloadBaseDir(),
} = {}) {
  const args = [];
  const detectedPlatform = platform || validateDownloadUrl(url).platform || "youtube";
  const effectiveCookie = resolveEffectiveCookieConfig({
    platform: detectedPlatform,
    cookieFilePath,
    baseDir,
  });

  if (effectiveCookie.mode === "file" && effectiveCookie.cookieFilePath) {
    args.push("--cookies", effectiveCookie.cookieFilePath);
  }

  args.push(
    "-f",
    UNIFIED_VIDEO_FORMAT,
    "--merge-output-format",
    "mp4",
    "--remux-video",
    "mp4",
    "--write-subs",
    "--write-auto-subs",
    "--sub-langs",
    CHINESE_SUB_LANGS,
    "--convert-subs",
    "srt",
    "--windows-filenames",
    "--trim-filenames",
    "120",
    "--newline",
    "--no-warnings",
    "-o",
    outputTemplate,
    url
  );

  return args;
}

/**
 * Score Chinese subtitle language code so primary .srt sorts first.
 */
function scoreSubtitleLangCode(langCode) {
  const lang = String(langCode || "").trim().toLowerCase();
  if (lang === "zh-hans" || lang === "zh-cn") return 100;
  if (lang === "ai-zh") return 95;
  if (lang === "zh-hant" || lang === "zh-tw") return 92;
  if (lang === "zh" || lang.startsWith("zh")) return 90;
  return 20;
}

function appendJobLog(job, line) {
  const text = String(line || "").trim();
  if (!text) return;

  // Replace consecutive [download] XX.X% lines in place to prevent flooding the 200-line log buffer
  if (DOWNLOAD_PCT_LINE_RE.test(text) && job.logs.length > 0) {
    const last = job.logs[job.logs.length - 1];
    if (last && DOWNLOAD_PCT_LINE_RE.test(last.text)) {
      last.ts = Date.now();
      last.text = text;
      return;
    }
  }

  job.logs.push({
    ts: Date.now(),
    text,
  });
  if (job.logs.length > MAX_JOB_LOGS) {
    job.logs.splice(0, job.logs.length - MAX_JOB_LOGS);
  }
}

function detectStreamTypeFromDestination(destPath, currentStreamType) {
  const trimmed = String(destPath || "").trim();
  if (!trimmed) return currentStreamType || "video";
  if (SUBTITLE_EXT_RE.test(trimmed)) return "subtitle";
  if (AUDIO_EXT_RE.test(trimmed)) return "audio";
  // Separate yt-dlp video+audio webm/mp4 format suffixes (e.g. .f251.webm audio vs .f137.mp4 video)
  if (/\.f(?:140|139|141|249|250|251|256|258|327|328)\./i.test(trimmed)) return "audio";
  if (currentStreamType === "video" && /\.webm$/i.test(trimmed)) return "audio";
  return "video";
}

function parseYtDlpProgressLine(line, job) {
  const itemMatch = line.match(/Downloading item\s+(\d+)\s+of\s+(\d+)/i);
  if (itemMatch) {
    job.currentItem = Number(itemMatch[1]) || 1;
    job.totalItems = Number(itemMatch[2]) || 1;
    job.currentStreamType = "unknown";
    job.itemProgress = 0;
  }

  if (/Writing video subtitles|Converting subtitles/i.test(line)) {
    job.currentStreamType = "subtitle";
    job.stage = "កំពុងទាញយក និងបំលែង Subtitle (.srt)...";
    return;
  }

  const destMatch = line.match(/^\[download\]\s+Destination:\s+(.+)$/i);
  if (destMatch) {
    job.currentStreamType = detectStreamTypeFromDestination(destMatch[1], job.currentStreamType);
    if (job.currentStreamType === "subtitle") {
      job.stage = "កំពុងទាញយក Subtitle (.srt)...";
    } else if (job.currentStreamType === "audio") {
      job.stage = "កំពុងទាញយកសំឡេង (Audio)...";
    } else {
      job.stage = "កំពុងទាញយកវីដេអូ 1080p...";
    }
    return;
  }

  const pctMatch = line.match(
    /^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*([^\s]+))?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/i
  );
  if (pctMatch) {
    const streamPct = Math.min(100, Math.max(0, Number(pctMatch[1]) || 0));
    const totalSize = pctMatch[2] || null;
    const speed = pctMatch[3] && pctMatch[3] !== "Unknown" ? pctMatch[3] : null;
    const eta = pctMatch[4] && pctMatch[4] !== "Unknown" ? pctMatch[4] : null;
    const streamType = job.currentStreamType || "video";

    // Map each stream to its own non-overlapping progress band within [0..90]
    let itemPct = 0;
    if (streamType === "subtitle") {
      itemPct = 1 + (streamPct / 100) * 4; // 1% -> 5%
    } else if (streamType === "audio") {
      itemPct = 78 + (streamPct / 100) * 10; // 78% -> 88%
    } else {
      itemPct = 5 + (streamPct / 100) * 73; // 5% -> 78%
    }

    const total = Math.max(1, Number(job.totalItems) || 1);
    const cur = Math.min(total, Math.max(1, Number(job.currentItem) || 1));
    const overallPct = (((cur - 1) + itemPct / 90) / total) * 90;
    job.progress = Math.max(job.progress || 1, Math.min(90, Math.round(overallPct)));

    if (streamType === "subtitle") {
      job.stage = `កំពុងទាញយក Subtitle (${Math.round(streamPct)}%)`;
    } else if (streamType === "audio") {
      job.stage = total > 1
        ? `កំពុងទាញយកសំឡេង ភាគ ${cur}/${total} (${Math.round(streamPct)}%)`
        : `កំពុងទាញយកសំឡេង (${Math.round(streamPct)}%)`;
    } else {
      job.stage = total > 1
        ? `កំពុងទាញយកវីដេអូ ភាគ ${cur}/${total} (${Math.round(streamPct)}%)`
        : `កំពុងទាញយកវីដេអូ (${Math.round(streamPct)}%)`;
    }

    job.transferStats = {
      pct: Math.round(streamPct * 10) / 10,
      totalSize,
      speed,
      eta,
      streamType,
    };
    return;
  }

  if (/\[Merger\]|Merging formats|\[VideoRemuxer\]|Remuxing video/i.test(line)) {
    job.currentStreamType = "merge";
    job.progress = Math.max(job.progress || 1, 90);
    job.stage = "កំពុងរួមបញ្ចូល Video + Audio (.mp4)...";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Async file move safe for large 2GB+ MP4s on Windows (retries EBUSY/EPERM before async copy fallback).
 */
async function moveFileSafe(srcPath, destPath) {
  try {
    await fsp.unlink(destPath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      // Ignore if busy; rename/copy below will handle or report
    }
  }

  const retryDelays = [250, 500, 1000];
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      await fsp.rename(srcPath, destPath);
      return;
    } catch (err) {
      if (err.code === "EXDEV") break;
      if ((err.code === "EBUSY" || err.code === "EPERM" || err.code === "EACCES") && attempt < retryDelays.length) {
        await sleep(retryDelays[attempt]);
        continue;
      }
      break;
    }
  }

  await fsp.copyFile(srcPath, destPath);
  await fsp.unlink(srcPath).catch(() => {});
}

/**
 * Move staged .mp4 + all matching Chinese .srt files into targetDir (keeps zh-Hans + zh-Hant intact).
 */
async function finalizeStagedDownloadsToFolder({
  stagingDir,
  targetDir,
  onLog = () => {},
} = {}) {
  await fsp.mkdir(targetDir, { recursive: true });
  const entries = await fsp.readdir(stagingDir);
  const mp4Files = entries
    .filter((name) => name.toLowerCase().endsWith(".mp4"))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  const results = [];

  for (let i = 0; i < mp4Files.length; i++) {
    const mp4Name = mp4Files[i];
    const baseName = mp4Name.slice(0, -4);
    const stagedVideoPath = path.join(stagingDir, mp4Name);

    // 1. Move .mp4 into target Series Folder
    const finalVideoPath = path.join(targetDir, mp4Name);
    await moveFileSafe(stagedVideoPath, finalVideoPath);

    // 2. Find and move ALL matching .srt files (e.g. .zh-Hans.srt, .zh-Hant.srt, .ai-zh.srt)
    const prefix = `${baseName}.`;
    const matchingSrts = entries
      .filter((name) => {
        if (!name.toLowerCase().endsWith(".srt")) return false;
        return name === `${baseName}.srt` || name.startsWith(prefix);
      })
      .map((name) => {
        const langCode = name === `${baseName}.srt` ? "" : name.slice(prefix.length, -4);
        return { name, langCode, score: scoreSubtitleLangCode(langCode) };
      })
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

    const movedSrts = [];
    for (const srt of matchingSrts) {
      const srcSrtPath = path.join(stagingDir, srt.name);
      if (!fs.existsSync(srcSrtPath)) continue;
      const destSrtPath = path.join(targetDir, srt.name);
      await moveFileSafe(srcSrtPath, destSrtPath);
      movedSrts.push({
        fileName: srt.name,
        path: destSrtPath,
        langCode: srt.langCode || null,
      });
    }

    if (movedSrts.length > 0) {
      const srtNames = movedSrts.map((s) => s.fileName).join(", ");
      onLog(`✅ ${mp4Name} + ${movedSrts.length} .srt (${srtNames})`);
    } else {
      onLog(`ℹ️ ${mp4Name} រួចរាល់ (គ្មាន .srt subtitle ភាសាចិន)`);
    }

    const stat = await fsp.stat(finalVideoPath);
    const primarySrt = movedSrts[0] || null;
    results.push({
      id: `${i + 1}_${baseName}`,
      title: baseName,
      videoFile: mp4Name,
      videoPath: finalVideoPath,
      hasVideo: true,
      hasSrt: movedSrts.length > 0,
      srtFile: primarySrt ? primarySrt.fileName : null,
      srtPath: primarySrt ? primarySrt.path : null,
      srtLangCode: primarySrt ? primarySrt.langCode : null,
      srtFiles: movedSrts.map((s) => s.fileName),
      size: `${(stat.size / (1024 * 1024)).toFixed(1)} MB`,
      sizeBytes: stat.size,
    });
  }

  return results;
}

function pruneOldJobs() {
  while (downloadJobs.size > MAX_STORED_JOBS) {
    const oldestKey = downloadJobs.keys().next().value;
    const oldest = downloadJobs.get(oldestKey);
    if (oldest && oldest.status === "running") break;
    downloadJobs.delete(oldestKey);
  }
}

function serializeJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    cancelling: Boolean(job.cancelled && job.status === "running"),
    stage: job.stage,
    progress: job.progress,
    transferStats: job.transferStats || null,
    url: job.url,
    platform: job.platform,
    folderName: job.folderName,
    targetDir: job.targetDir,
    currentItem: job.currentItem,
    totalItems: job.totalItems,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    results: job.results,
    logs: job.logs,
  };
}

function createLineBufferHandler(onLine) {
  const decoder = new StringDecoder("utf8");
  let remainder = "";
  return {
    push(chunk) {
      remainder += decoder.write(chunk);
      const parts = remainder.split(/\r?\n/);
      remainder = parts.pop() || "";
      for (const rawLine of parts) {
        const line = rawLine.trim();
        if (line) onLine(line);
      }
    },
    flush() {
      const tail = (remainder + decoder.end()).trim();
      remainder = "";
      if (tail) onLine(tail);
    },
  };
}

async function startDownloadJob({
  url,
  folderName = "",
  seriesId = "",
  newSeriesTitle = "",
  cookieFilePath = "",
} = {}) {
  const urlCheck = validateDownloadUrl(url);
  if (!urlCheck.valid) {
    throw new Error(urlCheck.error);
  }

  const ytStatus = await checkYtDlpStatus();
  if (!ytStatus.installed) {
    const err = new Error(
      `មិនទាន់មាន yt-dlp ក្នុងម៉ាស៊ីនទេ (${ytStatus.error || "not found"})។ សូមដំឡើងដោយប្រើ: winget install yt-dlp.yt-dlp ឬ pip install -U yt-dlp`
    );
    err.code = "YTDLP_NOT_FOUND";
    err.installHints = ytStatus.installHints;
    throw err;
  }

  const requestedFolder = String(newSeriesTitle || folderName || seriesId || "").trim();
  const resolvedFolder = resolveSafeTargetFolder(requestedFolder);
  await fsp.mkdir(resolvedFolder.targetDir, { recursive: true });

  const jobId = `dl_${Date.now()}_${uuidv4().slice(0, 8)}`;
  const stagingDir = path.join(resolvedFolder.targetDir, `_ytdlp_tmp_${jobId}`);
  await fsp.mkdir(stagingDir, { recursive: true });

  const effectiveCookie = resolveEffectiveCookieConfig({
    platform: urlCheck.platform,
    cookieFilePath,
    baseDir: resolvedFolder.baseDir,
  });

  const outputTemplate = path.join(stagingDir, "%(title)s [%(id)s].%(ext)s");
  const args = buildYtDlpArgs({
    url: urlCheck.url,
    outputTemplate,
    cookieFilePath: effectiveCookie.cookieFilePath,
    platform: urlCheck.platform,
    baseDir: resolvedFolder.baseDir,
  });

  const job = {
    id: jobId,
    status: "running",
    stage: "កំពុងចាប់ផ្តើម yt-dlp...",
    progress: 1,
    currentStreamType: "unknown",
    transferStats: null,
    url: urlCheck.url,
    platform: urlCheck.platform,
    folderName: resolvedFolder.folderName,
    targetDir: resolvedFolder.targetDir,
    currentItem: 1,
    totalItems: 1,
    startedAt: Date.now(),
    finishedAt: null,
    error: null,
    results: [],
    logs: [],
    stagingDir,
    cancelled: false,
  };

  downloadJobs.set(jobId, job);
  pruneOldJobs();

  appendJobLog(job, `🚀 ចាប់ផ្តើមទាញយក 1080p MP4 + .srt ចិន (${urlCheck.platform.toUpperCase()}) → ${resolvedFolder.targetDir}`);
  if (effectiveCookie.mode === "file" && effectiveCookie.cookieFilePath) {
    appendJobLog(job, `🍪 BiliBili cookies: ${path.basename(effectiveCookie.cookieFilePath)}`);
  }

  const proc = spawn(ytStatus.binaryPath, args, {
    shell: false,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUTF8: "1",
    },
  });

  registerProcess(proc, {
    type: "yt-dlp",
    jobId,
    label: `yt-dlp:${resolvedFolder.folderName}`,
  });

  const onLine = (line) => {
    parseYtDlpProgressLine(line, job);
    appendJobLog(job, line);
  };
  const stdoutHandler = createLineBufferHandler(onLine);
  const stderrHandler = createLineBufferHandler(onLine);

  proc.stdout.on("data", (chunk) => stdoutHandler.push(chunk));
  proc.stderr.on("data", (chunk) => stderrHandler.push(chunk));

  proc.on("error", async (err) => {
    if (job.cancelled) return;
    job.status = "failed";
    job.error = err.message || "yt-dlp process error";
    job.stage = "បរាជ័យ";
    job.finishedAt = Date.now();
    appendJobLog(job, `❌ Error: ${job.error}`);
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  });

  proc.on("close", async (code) => {
    stdoutHandler.flush();
    stderrHandler.flush();

    if (job.cancelled) {
      job.status = "cancelled";
      job.stage = "បានបញ្ឈប់ (Cancelled)";
      job.finishedAt = Date.now();
      appendJobLog(job, "🛑 ការទាញយកត្រូវបានបញ្ឈប់ដោយអ្នកប្រើប្រាស់");
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return;
    }

    if (code !== 0) {
      job.status = "failed";
      const lastErrLine =
        [...job.logs].reverse().find((l) => /error:/i.test(l.text))?.text ||
        `yt-dlp exited with code ${code}`;
      job.error = lastErrLine;
      job.stage = "ទាញយកបរាជ័យ";
      job.finishedAt = Date.now();
      appendJobLog(job, `❌ yt-dlp បញ្ចប់ដោយកូដកំហុស ${code}`);
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return;
    }

    try {
      job.stage = "កំពុងរក្សាទុកចូល Folder...";
      job.progress = 92;
      const saved = await finalizeStagedDownloadsToFolder({
        stagingDir,
        targetDir: resolvedFolder.targetDir,
        onLog: (msg) => appendJobLog(job, msg),
      });

      if (saved.length === 0) {
        job.status = "failed";
        job.error = "yt-dlp បញ្ចប់ ប៉ុន្តែរកមិនឃើញ file .mp4 ដែលបានទាញយកទេ";
        job.stage = "រកមិនឃើញ file .mp4";
      } else {
        job.results = saved;
        job.progress = 100;
        job.status = "completed";
        const totalSrts = saved.reduce((sum, r) => sum + (r.srtFiles?.length || 0), 0);
        job.stage = `រួចរាល់! រក្សាទុកក្នុង ${resolvedFolder.targetDir} (${saved.length} .mp4 • ${totalSrts} .srt)`;
        appendJobLog(job, `🎉 ${job.stage}`);
      }
    } catch (importErr) {
      job.status = "failed";
      job.error = importErr.message || "មិនអាចរក្សាទុកវីដេអូទៅក្នុង Folder បានទេ";
      job.stage = "បរាជ័យពេលរៀបចំ Folder";
      appendJobLog(job, `❌ Save error: ${job.error}`);
    } finally {
      job.finishedAt = Date.now();
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  return serializeJob(job);
}

function getDownloadJob(jobId) {
  return serializeJob(downloadJobs.get(String(jobId || "")));
}

function listDownloadJobs() {
  return Array.from(downloadJobs.values())
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(serializeJob);
}

function cancelDownloadJob(jobId) {
  const job = downloadJobs.get(String(jobId || ""));
  if (!job) return null;
  if (job.status === "running" && !job.cancelled) {
    job.cancelled = true;
    job.stage = "កំពុងបញ្ឈប់...";
    killProcessesByJob(job.id);
  }
  return serializeJob(job);
}

module.exports = {
  DEFAULT_DOWNLOAD_BASE_DIR,
  UNIFIED_VIDEO_FORMAT,
  CHINESE_SUB_LANGS,
  getDownloadBaseDir,
  getCookiesStorageDir,
  sanitizeFolderName,
  resolveSafeTargetFolder,
  listDownloadSeriesFolders,
  findDefaultCookiesFile,
  isSafeCookiesFilePath,
  resolveEffectiveCookieConfig,
  validateDownloadUrl,
  resolveYtDlpBinary,
  checkYtDlpStatus,
  buildYtDlpArgs,
  scoreSubtitleLangCode,
  appendJobLog,
  parseYtDlpProgressLine,
  createLineBufferHandler,
  moveFileSafe,
  finalizeStagedDownloadsToFolder,
  startDownloadJob,
  getDownloadJob,
  listDownloadJobs,
  cancelDownloadJob,
};
