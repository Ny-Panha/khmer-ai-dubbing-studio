const fs = require("fs");
const path = require("path");
const { resolveMediaFile } = require("../../utils/pathUtils");
const { measureQuietStemMakeupFilter } = require("../../services/ffmpegService");
const audioSeparationService = require("../../services/audioSeparationService");
const { getUploadsDir, configureLongRunningSocket, firstTruthy } = require("./audioHelpers");
const {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSubtitleSpeechIntervals,
  searchSeriesVideoFallback,
  readProvenanceJobId,
  persistCleanBgmMetadata,
} = require("./audioSeparationHelpers");

function extractVideoPathScope(rawVideoRef, seriesId = null, episodeId = null) {
  const raw = String(rawVideoRef || "").replace(/\\/g, "/");
  let decoded = raw;
  try {
    if (decoded.includes("%")) decoded = decodeURIComponent(decoded);
  } catch (_err) {
    // Keep undecoded path if malformed URI sequence
  }
  const epMatch = decoded.match(/(?:^|\/)projects\/([^/]+)\/episodes\/([^/]+)\//i);
  const projMatch = decoded.match(/(?:^|\/)projects\/([^/]+)\//i);
  return {
    seriesId: seriesId || epMatch?.[1] || projMatch?.[1] || null,
    episodeId: episodeId || epMatch?.[2] || null,
  };
}

function resolveSeparationVideoPath(rawVideoRef, scope = {}) {
  const resolvedScope = extractVideoPathScope(rawVideoRef, scope.seriesId, scope.episodeId);
  const direct = resolveMediaFile(rawVideoRef, resolvedScope);
  if (direct && fs.existsSync(direct)) return direct;
  return searchSeriesVideoFallback(rawVideoRef, resolvedScope.seriesId, resolvedScope.episodeId);
}

function findCachedSeparationCandidate(inputVideoPath, separationPreset, scope = {}) {
  const opts = {
    strict: Boolean(separationPreset),
    ...(scope.seriesId ? { seriesId: scope.seriesId } : {}),
    ...(scope.episodeId ? { episodeId: scope.episodeId } : {}),
  };
  if (typeof audioSeparationService.findAnyCachedSeparationDir === "function") {
    return audioSeparationService.findAnyCachedSeparationDir(inputVideoPath, separationPreset || null, opts);
  }
  return {
    cacheDir: audioSeparationService.getSeparationCacheDir(inputVideoPath, "htdemucs", opts),
    modelKey: "htdemucs",
    separationPreset: "turbo",
  };
}

async function handleSeparationStatus(req, res) {
  try {
    const { videoPath, videoFileName, videoId, seriesId, episodeId, separationPreset } = req.body;
    const rawVideoRef = firstTruthy(videoPath, videoId, videoFileName);
    if (!rawVideoRef) {
      return res.status(400).json({ success: false, error: "Missing video reference" });
    }
    const videoScope = extractVideoPathScope(rawVideoRef, seriesId, episodeId);
    const inputVideoPath = resolveSeparationVideoPath(rawVideoRef, videoScope);
    if (!inputVideoPath || !fs.existsSync(inputVideoPath)) {
      return res.json({ success: true, available: false, cached: false, inProgress: false });
    }

    const found = findCachedSeparationCandidate(inputVideoPath, separationPreset, videoScope);
    const noVocalsPath = path.join(found.cacheDir, "no_vocals.wav");
    const stemsValid = typeof audioSeparationService.validateDemucsStems === "function"
      ? audioSeparationService.validateDemucsStems(found.cacheDir)
      : fs.existsSync(noVocalsPath);

    if (!stemsValid || !fs.existsSync(noVocalsPath)) {
      return res.json({ success: true, available: false });
    }

    if (typeof audioSeparationService.ensureCachedStemSfxRescued === "function") {
      await audioSeparationService.ensureCachedStemSfxRescued(noVocalsPath, {
        sfxOnly: (found.separationPreset || separationPreset) === "fight_sfx",
      });
    }
    const stemMakeup = typeof measureQuietStemMakeupFilter === "function"
      ? await measureQuietStemMakeupFilter(noVocalsPath)
      : { gain: 1, boostDb: 0, meanDb: null, maxDb: null };
    const relPath = path.relative(getUploadsDir(), noVocalsPath).replace(/\\/g, "/");

    return res.json({
      success: true,
      available: true,
      noVocalsUrl: `/uploads/${relPath}`,
      noVocalsPath,
      model: found.modelKey,
      cacheModelKey: found.modelKey,
      separationPreset: firstTruthy(found.separationPreset, separationPreset, "turbo"),
      jobId: readProvenanceJobId(found.cacheDir),
      stemMakeupGain: stemMakeup.gain,
      stemMakeupBoostDb: stemMakeup.boostDb,
      stemMeanDb: stemMakeup.meanDb,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

function startKeepAliveStream(res) {
  res.status(200);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  res.write(" \n");

  let heartbeatTimer = null;
  const stopHeartbeat = () => {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };
  heartbeatTimer = setInterval(() => {
    if (res.writableEnded || res.destroyed) {
      stopHeartbeat();
      return;
    }
    try {
      res.write(" \n");
    } catch (_err) {
      stopHeartbeat();
    }
  }, 10000);
  res.on("close", stopHeartbeat);
  return stopHeartbeat;
}

function resolveRequestSpeechIntervals(reqBody, pSeriesId, pEpisodeId) {
  const requestIntervals = reqBody?.speechIntervals ?? reqBody?.subtitleIntervals ?? reqBody?.intervals;
  if (requestIntervals !== undefined) {
    return { ok: true, speechIntervals: normalizeSubtitleSpeechIntervals(requestIntervals) };
  }
  return { ok: true, speechIntervals: getEpisodeSubtitleSpeechIntervals(pSeriesId, pEpisodeId) };
}

function isBusySeparationError(err) {
  return err.statusCode === 409 || err.status === 409 || err.code === "DEMUCS_BUSY" || Boolean(err.isBusy);
}

function buildBusySeparationResponse() {
  const activeMedia = typeof audioSeparationService.getCurrentSeparationMedia === "function"
    ? audioSeparationService.getCurrentSeparationMedia()
    : null;
  return {
    success: false,
    busy: true,
    error: `Demucs AI កំពុងដំណើរការបំបែកសំឡេង (${activeMedia || "វីដេអូផ្សេង"})។ សូមរង់ចាំឱ្យចប់ជាមុនសិន ទើបអាចបំបែកភាគបន្ទាប់បាន។`,
  };
}

function validateAndFormatSeparationResult(sepRes, separationPreset, jobId) {
  const resolvedPreset = firstTruthy(sepRes.separationPreset, separationPreset, "turbo");
  if (separationPreset && resolvedPreset !== separationPreset) {
    throw new Error(`Separation preset mismatch: requested "${separationPreset}" but produced "${resolvedPreset}"`);
  }
  if (jobId && sepRes.jobId && String(sepRes.jobId) !== String(jobId)) {
    throw new Error(`Separation job provenance mismatch: expected "${jobId}" but got "${sepRes.jobId}"`);
  }
  const relPath = path.relative(getUploadsDir(), sepRes.noVocalsPath).replace(/\\/g, "/");
  return { resolvedPreset, noVocalsUrl: `/uploads/${relPath}` };
}

function sendSeparationErrorResponse(res, err, streamStarted) {
  if (!streamStarted && isBusySeparationError(err)) {
    return res.status(409).json({ success: false, busy: true, error: err.message });
  }
  console.error("[AudioSeparation] Error handling /api/audio/separate:", err);
  if (res.writableEnded || res.destroyed) return undefined;
  if (streamStarted) {
    return res.end(JSON.stringify({ success: false, busy: Boolean(err.isBusy || err.status === 409), error: err.message }));
  }
  return res.status(500).json({ success: false, error: err.message });
}

const ALLOWED_DEMUCS_MODELS = new Set(["htdemucs", "htdemucs_ft", "mdx_extra", "mdx_extra_q", "ffmpeg_fast"]);

function buildSeparationOptions(inputVideoPath, reqBody, speechIntervals) {
  const { seriesId, episodeId, separationPreset = "turbo", model, force = false, jobId = null } = reqBody;
  const opts = { audioPath: inputVideoPath, seriesId, episodeId, separationPreset, force: Boolean(force) };
  if (speechIntervals !== null && speechIntervals !== undefined) opts.speechIntervals = speechIntervals;
  if (jobId) opts.jobId = String(jobId);
  if (model && typeof model === "string" && ALLOWED_DEMUCS_MODELS.has(model.trim())) {
    opts.model = model.trim();
  }
  return opts;
}

function resolveSeparationSuccessPayload(sepRes, resolvedPreset, noVocalsUrl, fallbackJobId) {
  return {
    success: true,
    noVocalsUrl,
    noVocalsPath: sepRes.noVocalsPath,
    isCached: sepRes.isCached,
    model: sepRes.model,
    separationPreset: resolvedPreset,
    cacheModelKey: sepRes.cacheModelKey || null,
    jobId: firstTruthy(sepRes.jobId, fallbackJobId) || null,
    processingTimeSec: sepRes.processingTimeSec,
  };
}

function isSeparationServiceBusy() {
  return typeof audioSeparationService.isSeparationBusy === "function" && audioSeparationService.isSeparationBusy();
}

async function handleSeparateAudio(req, res) {
  configureLongRunningSocket(req, res);
  let stopHeartbeat = () => {};
  let streamStarted = false;

  try {
    const { videoPath, videoFileName, videoId, seriesId, episodeId, separationPreset = "turbo", jobId = null } = req.body;
    const rawVideoRef = firstTruthy(videoPath, videoId, videoFileName);
    const videoScope = extractVideoPathScope(rawVideoRef, seriesId, episodeId);
    const inputVideoPath = resolveSeparationVideoPath(rawVideoRef, videoScope);
    if (!inputVideoPath || !fs.existsSync(inputVideoPath)) {
      return res.status(404).json({ success: false, error: "Video file not found" });
    }

    const epMatch = inputVideoPath.match(/projects[/\\]([^/\\]+)[/\\]episodes[/\\]([^/\\]+)/);
    const pSeriesId = epMatch?.[1] || videoScope.seriesId;
    const pEpisodeId = epMatch?.[2] || videoScope.episodeId;
    let speechIntervals;
    try {
      speechIntervals = resolveRequestSpeechIntervals(req.body, pSeriesId, pEpisodeId).speechIntervals;
    } catch (intervalError) {
      return res.status(400).json({ success: false, error: intervalError.message });
    }

    if (isSeparationServiceBusy()) {
      return res.status(409).json(buildBusySeparationResponse());
    }

    stopHeartbeat = startKeepAliveStream(res);
    streamStarted = true;

    const sepOptions = buildSeparationOptions(inputVideoPath, req.body, speechIntervals);
    const sepRes = await audioSeparationService.separateAudio(sepOptions);
    stopHeartbeat();

    const { resolvedPreset, noVocalsUrl } = validateAndFormatSeparationResult(sepRes, separationPreset, jobId);
    await persistCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset, noVocalsUrl, sepRes, sepOptions.jobId);

    if (!res.writableEnded && !res.destroyed) {
      return res.end(JSON.stringify(resolveSeparationSuccessPayload(sepRes, resolvedPreset, noVocalsUrl, sepOptions.jobId)));
    }
  } catch (err) {
    stopHeartbeat();
    return sendSeparationErrorResponse(res, err, streamStarted);
  }
}

function resolveActiveMediaForProgress(progressData, scopedView) {
  if (scopedView) return progressData?.mediaBase || null;
  return typeof audioSeparationService.getCurrentSeparationMedia === "function"
    ? audioSeparationService.getCurrentSeparationMedia()
    : null;
}

function resolveNoVocalsUrlIfExists(noVocalsPath) {
  if (!noVocalsPath || !fs.existsSync(noVocalsPath)) return null;
  return `/uploads/${path.relative(getUploadsDir(), noVocalsPath).replace(/\\/g, "/")}`;
}

function resolveSeparationProgressPayload(progressData, scopedView) {
  const defaults = {
    progress: 0,
    status: "idle",
    queuePosition: 0,
    message: "",
    error: null,
    model: "htdemucs",
    separationPreset: "turbo",
    logs: [],
    noVocalsPath: null,
    seriesId: null,
    episodeId: null,
    jobId: null,
  };
  const data = { ...defaults, ...(progressData || {}) };
  const queueLength = typeof audioSeparationService.getSeparationQueueLength === "function"
    ? audioSeparationService.getSeparationQueueLength()
    : 0;
  return {
    success: true,
    progress: data.progress,
    status: data.status,
    queuePosition: data.queuePosition,
    queueLength,
    message: data.message,
    error: data.error,
    model: data.model,
    separationPreset: data.separationPreset,
    logs: data.logs,
    noVocalsUrl: resolveNoVocalsUrlIfExists(data.noVocalsPath),
    noVocalsPath: data.noVocalsPath,
    activeMedia: resolveActiveMediaForProgress(progressData, scopedView),
    seriesId: data.seriesId,
    episodeId: data.episodeId,
    jobId: data.jobId,
  };
}

function handleSeparationProgress(req, res) {
  try {
    const { videoPath, videoFileName, videoId, seriesId, episodeId, separationPreset, jobId } = req.query;
    const rawVideoRef = firstTruthy(videoPath, videoId, videoFileName);
    const progressData = audioSeparationService.getSeparationProgress(rawVideoRef, {
      seriesId,
      episodeId,
      ...(separationPreset ? { separationPreset: String(separationPreset) } : {}),
      ...(jobId ? { jobId: String(jobId) } : {}),
    });
    return res.json(resolveSeparationProgressPayload(progressData, Boolean(firstTruthy(rawVideoRef, seriesId, episodeId))));
  } catch (_err) {
    return res.json({ success: true, progress: 0, status: "idle", model: "htdemucs" });
  }
}

function handleSeparateKill(req, res) {
  try {
    const { videoPath, jobId, seriesId, episodeId } = req.body || {};
    const identifier = String(jobId || videoPath || "").trim();
    if (!identifier) {
      console.warn("[AudioSeparation] 🛑 Refusing empty separation-kill request: videoPath and jobId are both missing/empty");
      return res.status(400).json({ success: false, error: "Missing videoPath or jobId: refusing to kill separation without an exact identifier" });
    }
    const result = audioSeparationService.killSeparationJob(identifier, { seriesId, episodeId });
    return res.json({ success: result.success !== false, result });
  } catch (err) {
    console.error("[AudioSeparation] Failed to kill separation process:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

function registerAudioSeparationRoutes(router) {
  router.post("/audio/separation-status", handleSeparationStatus);
  router.post("/audio/separate", handleSeparateAudio);
  router.get("/audio/separation-progress", handleSeparationProgress);
  router.post("/audio/separate-kill", handleSeparateKill);
}

module.exports = {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSubtitleSpeechIntervals,
  registerAudioSeparationRoutes,
};
