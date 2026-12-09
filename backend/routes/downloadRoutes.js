const express = require("express");
const path = require("path");
const multer = require("multer");
const { v4: uuidv4 } = require("uuid");
const {
  getDownloadBaseDir,
  getCookiesStorageDir,
  listDownloadSeriesFolders,
  checkYtDlpStatus,
  startDownloadJob,
  getDownloadJob,
  listDownloadJobs,
  cancelDownloadJob,
} = require("../services/ytDlpDownloadService");

const router = express.Router();

const cookiesStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, getCookiesStorageDir()),
  filename: (_req, _file, cb) => {
    cb(null, `cookies_${Date.now()}_${uuidv4().slice(0, 8)}.txt`);
  },
});

const uploadCookies = multer({
  storage: cookiesStorage,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2MB max for cookies.txt
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    if (ext === ".txt") {
      cb(null, true);
    } else {
      cb(new Error("អនុញ្ញាតតែ file .txt ប៉ុណ្ណោះ (cookies.txt)"));
    }
  },
});

/**
 * GET /api/download/status
 * Check whether yt-dlp is installed on the machine (or at custom binaryPath)
 */
router.get("/status", async (req, res) => {
  try {
    const customBinaryPath = typeof req.query.binaryPath === "string" ? req.query.binaryPath : "";
    const status = await checkYtDlpStatus({ customBinaryPath });
    res.set("Cache-Control", "no-store").json({
      success: true,
      ...status,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/download/folders
 * List Series Folders inside E:\BiliBili (or DOWNLOAD_BASE_DIR)
 */
router.get("/folders", async (_req, res) => {
  try {
    const baseDir = getDownloadBaseDir();
    const folders = await listDownloadSeriesFolders(baseDir);
    res.set("Cache-Control", "no-store").json({
      success: true,
      baseDir,
      folders,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/download/cookies
 * Upload a cookies.txt file for BiliBili 1080p / AI subtitle access
 */
router.post("/cookies", (req, res) => {
  uploadCookies.single("cookies")(req, res, (err) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (err) {
      return res.status(400).json({ success: false, error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: "សូមជ្រើស file cookies.txt" });
    }
    res.json({
      success: true,
      cookieFilePath: req.file.path,
      fileName: req.file.originalname || path.basename(req.file.path),
      sizeBytes: req.file.size,
    });
  });
});

/**
 * POST /api/download/start
 * Start a yt-dlp download job into a target existing or newly-created Series Folder
 */
router.post("/start", async (req, res) => {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const job = await startDownloadJob({
      url: body.url,
      folderName: body.folderName || "",
      seriesId: body.seriesId || "",
      newSeriesTitle: body.newSeriesTitle || "",
      subLangMode: body.subLangMode || "auto",
      cookieMode: body.cookieMode || "auto",
      cookieBrowser: body.cookieBrowser || "chrome",
      cookieFilePath: body.cookieFilePath || "",
      customBinaryPath: body.customBinaryPath || "",
    });
    res.status(202).json({
      success: true,
      job,
    });
  } catch (err) {
    const statusCode = err.code === "YTDLP_NOT_FOUND" ? 424 : 400;
    res.status(statusCode).json({
      success: false,
      error: err.message || "មិនអាចចាប់ផ្តើមទាញយកបានទេ",
      code: err.code || null,
      installHints: err.installHints || null,
    });
  }
});

/**
 * GET /api/download/jobs
 * List recent download jobs
 */
router.get("/jobs", (_req, res) => {
  res.set("Cache-Control", "no-store").json({
    success: true,
    jobs: listDownloadJobs(),
  });
});

/**
 * GET /api/download/jobs/:jobId
 * Poll live progress, status logs, and imported video/srt results for a job
 */
router.get("/jobs/:jobId", (req, res) => {
  const job = getDownloadJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: "រកមិនឃើញ Download Job នេះទេ" });
  }
  res.set("Cache-Control", "no-store").json({
    success: true,
    job,
  });
});

/**
 * POST /api/download/jobs/:jobId/cancel
 * Cancel an active download job
 */
router.post("/jobs/:jobId/cancel", (req, res) => {
  const job = cancelDownloadJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ success: false, error: "រកមិនឃើញ Download Job នេះទេ" });
  }
  res.json({
    success: true,
    job,
  });
});

module.exports = router;
