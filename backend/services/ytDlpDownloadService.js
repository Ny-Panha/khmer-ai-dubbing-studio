const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { spawn } = require("child_process");
const { v4: uuidv4 } = require("uuid");
const { uploadsDir, isSafeUploadPath } = require("../utils/pathUtils");
const { registerProcess, killProcessesByJob } = require("../utils/processRegistry");

const DEFAULT_DOWNLOAD_BASE_DIR = process.env.DOWNLOAD_BASE_DIR || "E:\\BiliBili";

const UNIFIED_VIDEO_FORMAT =
  "bv*[vcodec^=avc1][height<=1080]+ba/bv*[height<=1080]+ba/b[height<=1080]";

const SUB_LANG_MAP = Object.freeze({
  auto: "ai-zh,zh-Hans,zh-Hant,zh-CN,zh-TW,zh,en",
  zh: "ai-zh,zh-Hans,zh-Hant,zh-CN,zh-TW,zh",
  en: "en,en-US,en-GB",
});

const ALLOWED_COOKIE_BROWSERS = new Set(["chrome", "edge"]);
const MAX_JOB_LOGS = 200;
const MAX_STORED_JOBS = 25;

const downloadJobs = new Map();

function getDownloadBaseDir() {
  return path.resolve(DEFAULT_DOWNLOAD_BASE_DIR);
}

function getCookiesStorageDir() {
  const dir = path.join(uploadsDir, "_cookies");
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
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
  // 1. Check E:\BiliBili\cookies.txt first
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

  // 2. Check uploaded cookies folder (pick newest .txt)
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

  // 3. Fallback: backend/cookies.txt or workspace root cookies.txt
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

function resolveSubLangsArg(subLangMode = "auto") {
  const key = String(subLangMode || "auto").trim().toLowerCase();
  return SUB_LANG_MAP[key] || SUB_LANG_MAP.auto;
}

function resolveYtDlpBinary(customBinaryPath = "") {
  const custom = String(customBinaryPath || "").trim();
  if (custom) return custom;
  const fromEnv = String(process.env.YTDLP_PATH || "").trim();
  if (fromEnv) return fromEnv;
  return "yt-dlp";
}

/**
 * Check whether yt-dlp is available on this machine (or at customBinaryPath).
 */
function checkYtDlpStatus({ customBinaryPath = "" } = {}) {
  const binary = resolveYtDlpBinary(customBinaryPath);
  const installHints = [
    "Windows (winget): winget install yt-dlp.yt-dlp",
    "Python (pip): pip install -U yt-dlp",
    "ឬដាក់ path ទៅកាន់ yt-dlp.exe ក្នុងប្រអប់ Binary Path",
  ];

  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      const defaultCookie = findDefaultCookiesFile();
      resolve({
        ...payload,
        baseDir: getDownloadBaseDir(),
        defaultCookieFilePath: defaultCookie.cookieFilePath || null,
        defaultCookieFileName: defaultCookie.fileName || null,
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

function resolveEffectiveCookieConfig({
  platform = "youtube",
  cookieMode = "auto",
  cookieBrowser = "chrome",
  cookieFilePath = "",
} = {}) {
  const mode = String(cookieMode || "auto").trim().toLowerCase();
  const trimmedPath = String(cookieFilePath || "").trim();

  if (mode === "auto") {
    if (platform === "bilibili") {
      if (trimmedPath && fs.existsSync(trimmedPath)) {
        return { mode: "file", cookieBrowser: "", cookieFilePath: trimmedPath };
      }
      const saved = findDefaultCookiesFile();
      if (saved.cookieFilePath && fs.existsSync(saved.cookieFilePath)) {
        return { mode: "file", cookieBrowser: "", cookieFilePath: saved.cookieFilePath };
      }
    }
    return { mode: "none", cookieBrowser: "", cookieFilePath: "" };
  }

  if (mode === "browser") {
    return { mode: "browser", cookieBrowser: String(cookieBrowser || "chrome").trim().toLowerCase(), cookieFilePath: "" };
  }

  if (mode === "file") {
    const candidate = trimmedPath && fs.existsSync(trimmedPath)
      ? trimmedPath
      : findDefaultCookiesFile().cookieFilePath;
    return { mode: "file", cookieBrowser: "", cookieFilePath: candidate || "" };
  }

  return { mode: "none", cookieBrowser: "", cookieFilePath: "" };
}

/**
 * Build unified yt-dlp CLI arguments for both YouTube and BiliBili.
 * Only attaches --cookies when the file actually exists on disk.
 */
function buildYtDlpArgs({
  url,
  outputTemplate,
  subLangMode = "auto",
  cookieMode = "auto",
  cookieBrowser = "chrome",
  cookieFilePath = "",
  platform = null,
} = {}) {
  const args = [];
  const detectedPlatform = platform || validateDownloadUrl(url).platform || "youtube";
  const effectiveCookie = resolveEffectiveCookieConfig({
    platform: detectedPlatform,
    cookieMode,
    cookieBrowser,
    cookieFilePath,
  });

  if (effectiveCookie.mode === "browser") {
    if (ALLOWED_COOKIE_BROWSERS.has(effectiveCookie.cookieBrowser)) {
      args.push("--cookies-from-browser", effectiveCookie.cookieBrowser);
    }
  } else if (effectiveCookie.mode === "file") {
    if (effectiveCookie.cookieFilePath && fs.existsSync(effectiveCookie.cookieFilePath)) {
      args.push("--cookies", effectiveCookie.cookieFilePath);
    }
  }

  args.push(
    "-f",
    UNIFIED_VIDEO_FORMAT,
    "--merge-output-format",
    "mp4",
    "--write-subs",
    "--write-auto-subs",
    "--sub-langs",
    resolveSubLangsArg(subLangMode),
    "--convert-subs",
    "srt",
    "--newline",
    "--no-warnings",
    "-o",
    outputTemplate,
    url
  );

  return args;
}

/**
 * Score subtitle language code based on user's preferred subLangMode.
 * Higher score wins when multiple .srt files exist for the same video.
 */
function scoreSubtitleLangCode(langCode, subLangMode = "auto") {
  const lang = String(langCode || "").trim().toLowerCase();
  const mode = String(subLangMode || "auto").trim().toLowerCase();

  if (mode === "en") {
    if (lang === "en" || lang === "en-us" || lang === "en-gb") return 100;
    if (lang.startsWith("en")) return 90;
    if (lang === "ai-zh" || lang.startsWith("zh")) return 40;
    return 10;
  }

  // Default ('auto' or 'zh'): prefer Chinese (zh-Hans, ai-zh, zh.*) over English
  if (lang === "zh-hans" || lang === "zh-cn") return 100;
  if (lang === "ai-zh") return 95;
  if (lang === "zh" || lang === "zh-hant" || lang === "zh-tw" || lang.startsWith("zh")) return 90;
  if (lang === "en" || lang.startsWith("en")) return 50;
  return 20;
}

/**
 * Auto-rename language-tagged .srt (e.g. "ep1.zh-Hans.srt" or "ep1.ai-zh.srt")
 * to match the video basename directly ("ep1.srt") in the same folder.
 */
async function autoRenameSubtitlesForVideo(dirPath, videoBaseName, subLangMode = "auto") {
  const entries = await fsp.readdir(dirPath);
  const directSrtName = `${videoBaseName}.srt`;
  const prefix = `${videoBaseName}.`;

  const candidates = [];
  for (const name of entries) {
    if (!name.toLowerCase().endsWith(".srt")) continue;
    if (name === directSrtName) {
      candidates.push({ name, langCode: "", score: 200 });
      continue;
    }
    if (name.startsWith(prefix)) {
      const langCode = name.slice(prefix.length, -4);
      if (langCode && !langCode.includes(path.sep)) {
        candidates.push({
          name,
          langCode,
          score: scoreSubtitleLangCode(langCode, subLangMode),
        });
      }
    }
  }

  if (candidates.length === 0) {
    return { found: false, srtPath: null, originalName: null, langCode: null };
  }

  candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const winner = candidates[0];
  const targetPath = path.join(dirPath, directSrtName);
  const sourcePath = path.join(dirPath, winner.name);

  if (winner.name !== directSrtName) {
    if (fs.existsSync(targetPath)) {
      await fsp.unlink(targetPath);
    }
    await fsp.rename(sourcePath, targetPath);
  }

  // Clean up any extra lower-priority language .srt files for this video in staging
  for (const other of candidates.slice(1)) {
    if (other.name !== directSrtName) {
      const otherPath = path.join(dirPath, other.name);
      try {
        await fsp.unlink(otherPath);
      } catch (_) {}
    }
  }

  return {
    found: true,
    srtPath: targetPath,
    originalName: winner.name,
    langCode: winner.langCode || null,
  };
}

function appendJobLog(job, line) {
  const text = String(line || "").trim();
  if (!text) return;
  job.logs.push({
    ts: Date.now(),
    text,
  });
  if (job.logs.length > MAX_JOB_LOGS) {
    job.logs.splice(0, job.logs.length - MAX_JOB_LOGS);
  }
}

function parseYtDlpProgressLine(line, job) {
  const itemMatch = line.match(/Downloading item\s+(\d+)\s+of\s+(\d+)/i);
  if (itemMatch) {
    job.currentItem = Number(itemMatch[1]) || 1;
    job.totalItems = Number(itemMatch[2]) || 1;
  }

  const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
  if (pctMatch) {
    const itemPct = Math.min(100, Math.max(0, Number(pctMatch[1]) || 0));
    const total = Math.max(1, Number(job.totalItems) || 1);
    const cur = Math.min(total, Math.max(1, Number(job.currentItem) || 1));
    const overallPct = (((cur - 1) + itemPct / 100) / total) * 90;
    job.progress = Math.max(job.progress, Math.min(90, Math.round(overallPct)));
    job.stage = total > 1
      ? `កំពុងទាញយកភាគ ${cur}/${total} (${Math.round(itemPct)}%)`
      : `កំពុងទាញយក (${Math.round(itemPct)}%)`;
    return;
  }

  if (/\[Merger\]|Merging formats/i.test(line)) {
    job.stage = "កំពុងរួមបញ្ចូល Video + Audio (.mp4)...";
  } else if (/Writing video subtitles|Converting subtitles/i.test(line)) {
    job.stage = "កំពុងទាញយក និងបំលែង Subtitle (.srt)...";
  }
}

function moveFileSafe(srcPath, destPath) {
  try {
    if (fs.existsSync(destPath)) {
      fs.unlinkSync(destPath);
    }
    fs.renameSync(srcPath, destPath);
  } catch {
    fs.copyFileSync(srcPath, destPath);
    try {
      fs.unlinkSync(srcPath);
    } catch (_) {}
  }
}

/**
 * Move staged .mp4 + auto-renamed .srt files into targetDir (e.g. E:\BiliBili\<SeriesFolder>\).
 */
async function finalizeStagedDownloadsToFolder({
  stagingDir,
  targetDir,
  subLangMode = "auto",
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

    // 1. Auto-rename matching language-coded .srt -> <baseName>.srt
    const srtResult = await autoRenameSubtitlesForVideo(stagingDir, baseName, subLangMode);

    // 2. Move .mp4 into target Series Folder (E:\BiliBili\<SeriesFolder>\<baseName>.mp4)
    const finalVideoPath = path.join(targetDir, mp4Name);
    moveFileSafe(stagedVideoPath, finalVideoPath);

    // 3. Move auto-renamed .srt alongside .mp4 (E:\BiliBili\<SeriesFolder>\<baseName>.srt)
    let finalSrtPath = null;
    const targetSrtName = `${baseName}.srt`;
    if (srtResult.found && srtResult.srtPath && fs.existsSync(srtResult.srtPath)) {
      finalSrtPath = path.join(targetDir, targetSrtName);
      moveFileSafe(srtResult.srtPath, finalSrtPath);
      onLog(`✅ ${mp4Name} + ${targetSrtName} (Auto-renamed ពី ${srtResult.originalName})`);
    } else {
      onLog(`ℹ️ ${mp4Name} រួចរាល់ (គ្មាន .srt subtitle)`);
    }

    const stat = fs.statSync(finalVideoPath);
    results.push({
      id: `${i + 1}_${baseName}`,
      title: baseName,
      videoFile: mp4Name,
      videoPath: finalVideoPath,
      hasVideo: true,
      hasSrt: Boolean(finalSrtPath),
      srtFile: finalSrtPath ? targetSrtName : null,
      srtPath: finalSrtPath,
      srtOriginalName: srtResult.originalName || null,
      srtLangCode: srtResult.langCode || null,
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
    stage: job.stage,
    progress: job.progress,
    url: job.url,
    platform: job.platform,
    folderName: job.folderName,
    targetDir: job.targetDir,
    subLangMode: job.subLangMode,
    cookieMode: job.cookieMode,
    currentItem: job.currentItem,
    totalItems: job.totalItems,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    results: job.results,
    logs: job.logs,
  };
}

async function startDownloadJob({
  url,
  folderName = "",
  seriesId = "",
  newSeriesTitle = "",
  subLangMode = "auto",
  cookieMode = "auto",
  cookieBrowser = "chrome",
  cookieFilePath = "",
  customBinaryPath = "",
} = {}) {
  const urlCheck = validateDownloadUrl(url);
  if (!urlCheck.valid) {
    throw new Error(urlCheck.error);
  }

  const ytStatus = await checkYtDlpStatus({ customBinaryPath });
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

  const normalizedCookieMode = String(cookieMode || "auto").trim().toLowerCase();
  const effectiveCookie = resolveEffectiveCookieConfig({
    platform: urlCheck.platform,
    cookieMode: normalizedCookieMode,
    cookieBrowser,
    cookieFilePath,
  });

  const outputTemplate = path.join(stagingDir, "%(title)s.%(ext)s");
  const args = buildYtDlpArgs({
    url: urlCheck.url,
    outputTemplate,
    subLangMode,
    cookieMode: effectiveCookie.mode,
    cookieBrowser: effectiveCookie.cookieBrowser,
    cookieFilePath: effectiveCookie.cookieFilePath,
    platform: urlCheck.platform,
  });

  const job = {
    id: jobId,
    status: "running",
    stage: "កំពុងចាប់ផ្តើម yt-dlp...",
    progress: 1,
    url: urlCheck.url,
    platform: urlCheck.platform,
    folderName: resolvedFolder.folderName,
    targetDir: resolvedFolder.targetDir,
    subLangMode: String(subLangMode || "auto").toLowerCase(),
    cookieMode: normalizedCookieMode,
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

  appendJobLog(job, `🚀 ចាប់ផ្តើមទាញយក (${urlCheck.platform.toUpperCase()}) → ${resolvedFolder.targetDir}`);
  if (effectiveCookie.mode === "browser") {
    appendJobLog(job, `🍪 ប្រើ Cookies ពី Browser: ${effectiveCookie.cookieBrowser}`);
  } else if (effectiveCookie.mode === "file" && effectiveCookie.cookieFilePath) {
    appendJobLog(job, `🍪 ប្រើ Cookies file អូតូ: ${effectiveCookie.cookieFilePath}`);
  } else if (urlCheck.platform === "bilibili") {
    appendJobLog(job, `ℹ️ BiliBili មិនទាន់មាន cookies.txt — បន្តទាញយកធម្មតា`);
  } else {
    appendJobLog(job, `✨ YouTube Auto Mode (មិនត្រូវការ Cookies)`);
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

  const handleOutputChunk = (chunk) => {
    const lines = chunk.toString("utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      parseYtDlpProgressLine(line, job);
      appendJobLog(job, line);
    }
  };

  proc.stdout.on("data", handleOutputChunk);
  proc.stderr.on("data", handleOutputChunk);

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
      if (/DPAPI/i.test(lastErrLine)) {
        job.error = "Chrome/Edge លើ Windows ជាប់ DPAPI encryption — សូមជ្រើស Auto (YouTube) ឬ Upload cookies.txt (BiliBili) ជំនួសវិញ";
        appendJobLog(job, `💡 ${job.error}`);
      } else {
        job.error = lastErrLine;
      }
      job.stage = "ទាញយកបរាជ័យ";
      job.finishedAt = Date.now();
      appendJobLog(job, `❌ yt-dlp បញ្ចប់ដោយកូដកំហុស ${code}`);
      await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return;
    }

    try {
      job.stage = "កំពុងរៀបចំចូល Folder និង Auto-rename .srt...";
      job.progress = 92;
      const saved = await finalizeStagedDownloadsToFolder({
        stagingDir,
        targetDir: resolvedFolder.targetDir,
        subLangMode: job.subLangMode,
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
        const srtCount = saved.filter((r) => r.hasSrt).length;
        job.stage = `រួចរាល់! រក្សាទុកក្នុង ${resolvedFolder.targetDir} (${saved.length} .mp4 • ${srtCount} .srt)`;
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
  if (job.status === "running") {
    job.cancelled = true;
    killProcessesByJob(job.id);
    job.status = "cancelled";
    job.stage = "កំពុងបញ្ឈប់...";
    job.finishedAt = Date.now();
  }
  return serializeJob(job);
}

function isSafeCookiesFilePath(candidatePath) {
  if (!candidatePath) return false;
  return isSafeUploadPath(candidatePath, uploadsDir);
}

module.exports = {
  DEFAULT_DOWNLOAD_BASE_DIR,
  UNIFIED_VIDEO_FORMAT,
  SUB_LANG_MAP,
  getDownloadBaseDir,
  getCookiesStorageDir,
  sanitizeFolderName,
  resolveSafeTargetFolder,
  listDownloadSeriesFolders,
  findDefaultCookiesFile,
  resolveEffectiveCookieConfig,
  validateDownloadUrl,
  resolveSubLangsArg,
  resolveYtDlpBinary,
  checkYtDlpStatus,
  buildYtDlpArgs,
  scoreSubtitleLangCode,
  autoRenameSubtitlesForVideo,
  finalizeStagedDownloadsToFolder,
  startDownloadJob,
  getDownloadJob,
  listDownloadJobs,
  cancelDownloadJob,
  isSafeCookiesFilePath,
};
