// Raise libuv threadpool before loading fs/http so /uploads Range streams never queue behind async FS/DNS ops
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = "16";
}
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), override: true });
require("dotenv").config({ path: path.join(__dirname, ".env"), override: true });
const dns = require("dns");
try {
  dns.setDefaultResultOrder("ipv4first");
} catch (_) {}

let isServerReady = false;

// Global process crash prevention handlers: fail-fast during startup, resilient once running
process.on("uncaughtException", (err) => {
  if (!isServerReady) {
    console.error("[CRITICAL] Startup Exception:", err);
    process.exit(1);
  } else {
    console.error("[Backend Guard] ⚠️ Caught uncaughtException (prevented server crash):", err?.stack || err?.message || err);
  }
});

process.on("unhandledRejection", (reason, promise) => {
  if (!isServerReady) {
    console.error("[CRITICAL] Startup Unhandled Rejection at:", promise, "reason:", reason);
    process.exit(1);
  } else {
    console.error("[Backend Guard] ⚠️ Caught unhandledRejection (prevented server crash):", reason?.stack || reason?.message || reason);
  }
});

const express = require("express");
const cors = require("cors");
const { uploadsDir, isSafeUploadPath, safeDecodeURI, resolveMediaFile } = require("./utils/pathUtils.js");
const { productionJobQueue } = require("./services/pipeline/productionJobQueue.js");
const { ensurePipelineWorkerRegistered } = require("./services/pipeline/jobWorker.js");

// Middlewares & Modular Route Handlers
const { registerLiveDotenvFiles } = require("./services/geminiKeyManager.js");
const { registerOpenAIDotenvFiles } = require("./services/openaiClientService.js");
const { killAllProcesses } = require("./utils/processRegistry.js");
const { shutdownPersistentWorker } = require("./services/pythonEdgeTts.js");
const { cancelAllBatchExportJobs } = require("./services/batchExportService.js");
const { validateJsonBodyEnvelope } = require("./middleware/validateRequest.js");
const { createRemoteVoiceGuard, isRemoteVoiceOnlyMode } = require("./middleware/remoteVoiceAuth.js");
const mediaStreamMiddleware = require("./middleware/mediaStream.js");
const systemRoutes = require("./routes/systemRoutes.js");
const scriptRoutes = require("./routes/scriptRoutes.js");
const audioRoutes = require("./routes/audioRoutes.js");
const videoRoutes = require("./routes/videoRoutes.js");
const jobRoutes = require("./routes/jobRoutes.js");
const seriesRoutes = require("./routes/seriesRoutes.js");
const downloadRoutes = require("./routes/downloadRoutes.js");
const srtTranslatorRoutes = require("./routes/srtTranslatorRoutes.js");
const { createVoiceJobRouter } = require("./routes/voiceJobRoutes.js");
const { defaultVoiceJobService } = require("./services/voiceJobService.js");

const app = express();
const PORT = process.env.PORT || 5000;
const { remoteVoiceGuard, requireVoiceJobsAuth } = createRemoteVoiceGuard();

// Scoped JSON body parsers: 1MB for remote voice jobs, 5MB standard, 50MB strictly for studio sync endpoints
const voiceJobJsonParser = express.json({ limit: "1mb" });
const standardJsonParser = express.json({ limit: "5mb" });
const highPayloadJsonParser = express.json({ limit: "50mb" });
const highPayloadUrlEncodedParser = express.urlencoded({ extended: true, limit: "50mb" });

// Enforce remote API-key auth & rate limits before /uploads and all /api routes (pure localhost unchanged)
app.use(remoteVoiceGuard);

// Handle upload CORS and preflights before the global CORS middleware.
app.use("/uploads", mediaStreamMiddleware);

// Enable CORS (localhost/127.0.0.1 by default; extend via ALLOWED_ORIGINS env var) & scoped JSON parsing
const configuredCorsOrigins = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
const LOCAL_DEV_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || LOCAL_DEV_ORIGIN_RE.test(origin) || configuredCorsOrigins.includes(origin) || configuredCorsOrigins.includes("*")) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  exposedHeaders: [
    "ETag",
    "Retry-After",
    "Content-Disposition",
    "X-SRT-Included-Count",
    "X-SRT-Skipped-Count",
    "X-SRT-Total-Cues",
    "X-SRT-Skipped-Episodes",
  ],
  maxAge: 86400,
}));
const HIGH_PAYLOAD_ROUTE_PREFIXES = [
  "/api/series",
  "/api/dubbing",
  "/api/srt-translator",
  "/api/generate-audio",
  "/api/sync-audio",
  "/api/render-video",
  "/api/render-batch",
];
app.use("/api/voice-jobs", voiceJobJsonParser);
app.use(HIGH_PAYLOAD_ROUTE_PREFIXES, highPayloadJsonParser, highPayloadUrlEncodedParser);
app.use(standardJsonParser);
app.use(express.urlencoded({ extended: true, limit: "5mb" }));
app.use(validateJsonBodyEnvelope);

// Modular API Routes
app.use("/api/voice-jobs", createVoiceJobRouter({ authMiddleware: requireVoiceJobsAuth }));
app.use("/api", systemRoutes);
app.use("/api", scriptRoutes);
app.use("/api", audioRoutes);
app.use(["/api", "/api/video"], videoRoutes);
app.use("/api/jobs", jobRoutes);
app.use("/api/series", seriesRoutes);
app.use("/api/download", downloadRoutes);
app.use("/api/srt-translator", srtTranslatorRoutes);

function redactSecretsFromMessage(rawMsg) {
  return String(rawMsg || "Internal Server Error")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z\-_]{20,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\bsk-[0-9A-Za-z\-_]{16,}\b/g, "[REDACTED_API_KEY]")
    .replace(/(Bearer\s+)[0-9A-Za-z\-._~+/]+=*/gi, "$1[REDACTED]");
}

// Global Error Handler
app.use((err, req, res, _next) => {
  console.error("[Global Error Caught]:", redactSecretsFromMessage(err?.message || err));
  if (!res.headersSent) {
    const rawStatus = Number(err?.status || err?.statusCode);
    const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    res.status(statusCode).json({ success: false, error: redactSecretsFromMessage(err?.message || "Internal Server Error") });
  }
});

// Start Server
let server = null;
let startupVoiceBankSyncScheduled = false;
if (require.main === module) {
  // Enable live .env key hot-reload (when GEMINI_API_KEY* is edited in .env while server runs)
  try {
    registerLiveDotenvFiles([
      path.join(__dirname, "..", ".env"),
      path.join(__dirname, ".env"),
    ]);
    registerOpenAIDotenvFiles([
      path.join(__dirname, "..", ".env"),
      path.join(__dirname, ".env"),
    ]);
  } catch (envSyncErr) {
    console.warn("[Server Startup] ⚠️ Live .env key sync setup warning:", envSyncErr.message);
  }

  // Startup Crash Recovery: Scan and recover any dangling/interrupted jobs
  try {
    console.log("[Server Startup] 🔍 Running dangling jobs crash recovery check...");
    const recoveryResult = productionJobQueue.recoverDanglingJobs({
      baseUploadsDir: uploadsDir,
    });
    console.log(
      `[Server Startup] ✅ Crash recovery complete: ${recoveryResult.recoveredCount} recovered to queue, ${recoveryResult.failedCount} marked failed, ${recoveryResult.untouchedCount} untouched (Total: ${recoveryResult.totalScanned}).`
    );
  } catch (recErr) {
    console.warn("[Server Startup] ⚠️ Crash recovery warning:", recErr.message);
  }

  // Startup Demucs Cleanup: Non-blocking sweep for orphaned Python demucs workers left by a previous crash/restart
  // (skipped in REMOTE_VOICE_ONLY mode where Demucs is not installed/used)
  if (!isRemoteVoiceOnlyMode()) {
    try {
      const audioSeparationService = require("./services/audioSeparationService");
      if (typeof audioSeparationService.killAllDemucsSystemProcessesAsync === "function") {
        audioSeparationService.killAllDemucsSystemProcessesAsync().catch(() => {});
      } else {
        audioSeparationService.killAllDemucsSystemProcesses();
      }
    } catch (_) {}
  }

  // Register canonical pipeline worker BEFORE listening so queued/recovered jobs start cleanly in worker slots
  ensurePipelineWorkerRegistered(productionJobQueue);

  const HOST = process.env.HOST || "127.0.0.1";
  const startListen = (retries = 5) => {
    server = app.listen(PORT, HOST, () => {
      isServerReady = true;
      console.log(`🚀 Khmer AI Dubbing Backend running on http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`);
      if (!startupVoiceBankSyncScheduled &&
          !isRemoteVoiceOnlyMode() &&
          process.env.NODE_ENV !== "test" &&
          !process.env.NODE_TEST_CONTEXT) {
        startupVoiceBankSyncScheduled = true;
        setTimeout(() => {
          Promise.resolve()
            .then(() => require("./services/ttsVoiceBankStartupSync").runStartupVoiceBankSync())
            .catch((error) => {
              console.error(`[VoiceBank] startup sync failed: ${error.stack || error.message}`);
            });
        }, 1500);
      }
    });
    server.requestTimeout = 0;
    server.setTimeout(0);
    server.keepAliveTimeout = 1800000;
    server.headersTimeout = 1800000;

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && retries > 0) {
        console.warn(`[Server] Port ${PORT} busy (EADDRINUSE), retrying in 500ms (${retries} retries left)...`);
        setTimeout(() => {
          startListen(retries - 1);
        }, 500);
      } else {
        console.error("[CRITICAL] Server listen error:", err);
      }
    });
  };

  startListen();

  let isShuttingDown = false;
  const handleShutdown = () => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    try {
      cancelAllBatchExportJobs();
    } catch (_) {}

    try {
      defaultVoiceJobService.shutdown();
    } catch (_) {}

    try {
      shutdownPersistentWorker();
    } catch (_) {}

    try {
      killAllProcesses();
    } catch (_) {}

    try {
      const { closeAllSeriesListWatchers } = require("./services/seriesListCache.js");
      closeAllSeriesListWatchers();
    } catch (_) {}

    if (typeof jobRoutes.closeAllJobStreams === "function") {
      jobRoutes.closeAllJobStreams();
    }

    if (server) {
      const forceExitTimer = setTimeout(() => {
        process.exit(0);
      }, 300);

      server.close(() => {
        clearTimeout(forceExitTimer);
        process.exit(0);
      });
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
    } else {
      process.exit(0);
    }
  };
  process.on("SIGINT", handleShutdown);
  process.on("SIGTERM", handleShutdown);
}

module.exports = { app, server, isSafeUploadPath, safeDecodeURI, resolveMediaFile };

