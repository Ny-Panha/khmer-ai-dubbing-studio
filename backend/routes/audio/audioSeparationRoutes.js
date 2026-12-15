const fs = require("fs");
const path = require("path");
const { resolveMediaFile } = require("../../utils/pathUtils");
const { measureQuietStemMakeupFilter } = require("../../services/ffmpegService");
const audioSeparationService = require("../../services/audioSeparationService");
const {
  SELECTIVE_CLEAN_BGM_FILENAME,
  SELECTIVE_CLEAN_BGM_META_FILENAME,
  SELECTIVE_CLEAN_BGM_VERSION,
  normalizeCleanBgmMode,
  mergeAndPadSelectiveIntervals,
  computeSelectiveIntervalsHash,
  readSelectiveMeta,
  resolveFullNoVocalsStemPath,
  synthesizeSelectiveCleanBgm,
} = require("../../services/selectiveCleanBgmService");
const { getUploadsDir, configureLongRunningSocket, firstTruthy } = require("./audioHelpers");
const {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSubtitleSpeechIntervals,
  getEpisodeCleanBgmMode,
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
    const { videoPath, videoFileName, videoId, seriesId, episodeId, separationPreset, cleanBgmMode } = req.body;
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
    const baseNoVocalsPath = path.join(found.cacheDir, "no_vocals.wav");
    const stemsValid = typeof audioSeparationService.validateDemucsStems === "function"
      ? audioSeparationService.validateDemucsStems(found.cacheDir)
      : fs.existsSync(baseNoVocalsPath);

    if (!stemsValid || !fs.existsSync(baseNoVocalsPath)) {
      return res.json({ success: true, available: false });
    }

    const effectivePreset = firstTruthy(found.separationPreset, separationPreset, "turbo");
    if (typeof audioSeparationService.ensureCachedStemSfxRescued === "function") {
      await audioSeparationService.ensureCachedStemSfxRescued(baseNoVocalsPath, {
        sfxOnly: effectivePreset === "fight_sfx",
      });
    }

    const persistedMode = getEpisodeCleanBgmMode(videoScope.seriesId, videoScope.episodeId, effectivePreset);
    const desiredMode = effectivePreset === "fight_sfx"
      ? "full"
      : normalizeCleanBgmMode(cleanBgmMode || persistedMode || "smart", "smart");
    const selectivePath = path.join(found.cacheDir, SELECTIVE_CLEAN_BGM_FILENAME);
    const fullStemPath = resolveFullNoVocalsStemPath(found.cacheDir, baseNoVocalsPath);
    const hasSelectiveBgm = fs.existsSync(selectivePath) && fs.statSync(selectivePath).size > 44;

    let activeBgmPath = baseNoVocalsPath;
    let activeMode = "full";
    if (desiredMode === "smart" && hasSelectiveBgm) {
      activeBgmPath = selectivePath;
      activeMode = "smart";
    } else if (desiredMode === "full" && fullStemPath) {
      activeBgmPath = fullStemPath;
      activeMode = "full";
    }

    const stemMakeup = typeof measureQuietStemMakeupFilter === "function"
      ? await measureQuietStemMakeupFilter(activeBgmPath)
      : { gain: 1, boostDb: 0, meanDb: null, maxDb: null };
    const relPath = path.relative(getUploadsDir(), activeBgmPath).replace(/\\/g, "/");

    return res.json({
      success: true,
      available: true,
      noVocalsUrl: `/uploads/${relPath}`,
      noVocalsPath: activeBgmPath,
      model: found.modelKey,
      cacheModelKey: found.modelKey,
      separationPreset: effectivePreset,
      cleanBgmMode: activeMode,
      hasSelectiveBgm,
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

function formatUploadMediaUrl(filePath, { cacheBust = false } = {}) {
  const relPath = path.relative(getUploadsDir(), filePath).replace(/\\/g, "/");
  return cacheBust ? `/uploads/${relPath}?t=${Date.now()}` : `/uploads/${relPath}`;
}

function isSelectiveCacheUpToDate(cacheDir, inputVideoPath, stemPath, speechIntervals) {
  const selectivePath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME);
  const metaPath = path.join(cacheDir, SELECTIVE_CLEAN_BGM_META_FILENAME);
  if (!fs.existsSync(selectivePath)) return false;
  const meta = readSelectiveMeta(metaPath);
  if (!meta || meta.version !== SELECTIVE_CLEAN_BGM_VERSION) return false;
  try {
    const merged = mergeAndPadSelectiveIntervals(speechIntervals);
    if (merged.length === 0) return false;
    const expectedHash = computeSelectiveIntervalsHash(merged);
    const origMtime = Math.floor(fs.statSync(inputVideoPath).mtimeMs);
    const stemMtime = Math.floor(fs.statSync(stemPath).mtimeMs);
    return (
      meta.intervalsHash === expectedHash &&
      meta.sourceMtimeMs === origMtime &&
      meta.noVocalsMtimeMs === stemMtime &&
      fs.statSync(selectivePath).size > 44
    );
  } catch {
    return false;
  }
}

async function applyCleanBgmModePostProcess({
  inputVideoPath,
  sepRes,
  resolvedPreset,
  requestedMode,
  speechIntervals,
  forceRemix = false,
}) {
  const baseNoVocalsPath = sepRes.noVocalsPath;
  const cacheDir = path.dirname(baseNoVocalsPath);
  const fullStemPath = resolveFullNoVocalsStemPath(cacheDir, baseNoVocalsPath) || baseNoVocalsPath;

  if (resolvedPreset === "fight_sfx" || requestedMode === "full") {
    return {
      finalPath: fullStemPath,
      cleanBgmMode: "full",
      selectiveApplied: false,
      intervalCount: 0,
      spokenSeconds: 0,
      remixTimeSec: 0,
      cacheBust: fullStemPath !== baseNoVocalsPath,
    };
  }

  if (!Array.isArray(speechIntervals) || speechIntervals.length === 0) {
    return {
      finalPath: baseNoVocalsPath,
      cleanBgmMode: "full",
      selectiveApplied: false,
      intervalCount: 0,
      spokenSeconds: 0,
      remixTimeSec: 0,
      cacheBust: false,
    };
  }

  const selectiveRes = await synthesizeSelectiveCleanBgm({
    originalAudioPath: inputVideoPath,
    noVocalsPath: fullStemPath,
    outputPath: path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME),
    speechIntervals,
    force: Boolean(forceRemix),
  });

  return {
    finalPath: selectiveRes.outputPath,
    cleanBgmMode: selectiveRes.mode,
    selectiveApplied: Boolean(selectiveRes.selectiveApplied),
    intervalCount: selectiveRes.intervalCount || 0,
    spokenSeconds: selectiveRes.spokenSeconds || 0,
    remixTimeSec: selectiveRes.processingTimeSec || 0,
    cacheBust: Boolean(selectiveRes.selectiveApplied),
  };
}

function resolveSeparationSuccessPayload(sepRes, resolvedPreset, noVocalsUrl, fallbackJobId, extra = {}) {
  return {
    success: true,
    noVocalsUrl,
    noVocalsPath: extra.finalPath || sepRes.noVocalsPath,
    isCached: sepRes.isCached,
    model: sepRes.model,
    separationPreset: resolvedPreset,
    cacheModelKey: sepRes.cacheModelKey || null,
    jobId: firstTruthy(sepRes.jobId, fallbackJobId) || null,
    processingTimeSec: extra.processingTimeSec ?? sepRes.processingTimeSec,
    cleanBgmMode: extra.cleanBgmMode || "full",
    selectiveApplied: Boolean(extra.selectiveApplied),
    intervalCount: extra.intervalCount || 0,
    spokenSeconds: extra.spokenSeconds || 0,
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
    const {
      videoPath,
      videoFileName,
      videoId,
      seriesId,
      episodeId,
      separationPreset = "turbo",
      cleanBgmMode: rawCleanBgmMode = "smart",
      force = false,
      forceDemucs = false,
      remixOnly = false,
      jobId = null,
    } = req.body;
    const rawVideoRef = firstTruthy(videoPath, videoId, videoFileName);
    const videoScope = extractVideoPathScope(rawVideoRef, seriesId, episodeId);
    const inputVideoPath = resolveSeparationVideoPath(rawVideoRef, videoScope);
    if (!inputVideoPath || !fs.existsSync(inputVideoPath)) {
      return res.status(404).json({ success: false, error: "Video file not found" });
    }

    const epMatch = inputVideoPath.match(/projects[/\\]([^/\\]+)[/\\]episodes[/\\]([^/\\]+)/);
    const pSeriesId = epMatch?.[1] || videoScope.seriesId;
    const pEpisodeId = epMatch?.[2] || videoScope.episodeId;
    const requestedMode = separationPreset === "fight_sfx"
      ? "full"
      : normalizeCleanBgmMode(rawCleanBgmMode, "smart");

    let speechIntervals;
    try {
      speechIntervals = resolveRequestSpeechIntervals(req.body, pSeriesId, pEpisodeId).speechIntervals;
    } catch (intervalError) {
      return res.status(400).json({ success: false, error: intervalError.message });
    }

    // Fast 1-2s selective/full remix path when Demucs stems are already cached on disk
    if (!forceDemucs && separationPreset !== "fight_sfx") {
      const cachedCandidate = findCachedSeparationCandidate(inputVideoPath, separationPreset, videoScope);
      const cachedValid = cachedCandidate?.cacheDir && (
        typeof audioSeparationService.validateDemucsStems === "function"
          ? audioSeparationService.validateDemucsStems(cachedCandidate.cacheDir)
          : fs.existsSync(path.join(cachedCandidate.cacheDir, "no_vocals.wav"))
      );
      if (cachedValid) {
        const stemPath = resolveFullNoVocalsStemPath(cachedCandidate.cacheDir);
        const persistedMode = getEpisodeCleanBgmMode(pSeriesId, pEpisodeId, separationPreset);
        const hasIntervals = Array.isArray(speechIntervals) && speechIntervals.length > 0;
        const canServeFastRemix = Boolean(
          stemPath && (
            !force ||
            remixOnly ||
            (requestedMode === "smart" && hasIntervals && !isSelectiveCacheUpToDate(cachedCandidate.cacheDir, inputVideoPath, stemPath, speechIntervals)) ||
            (requestedMode === "full" && persistedMode !== "full" && fs.existsSync(path.join(cachedCandidate.cacheDir, "no_vocals_full.wav")))
          )
        );
        if (canServeFastRemix) {
          const fakeSepRes = {
            noVocalsPath: path.join(cachedCandidate.cacheDir, "no_vocals.wav"),
            isCached: true,
            model: cachedCandidate.modelKey || "htdemucs",
            cacheModelKey: cachedCandidate.modelKey || null,
            separationPreset: firstTruthy(cachedCandidate.separationPreset, separationPreset, "turbo"),
            jobId: jobId || readProvenanceJobId(cachedCandidate.cacheDir),
            processingTimeSec: 0,
          };
          const post = await applyCleanBgmModePostProcess({
            inputVideoPath,
            sepRes: fakeSepRes,
            resolvedPreset: fakeSepRes.separationPreset,
            requestedMode,
            speechIntervals,
            forceRemix: Boolean(force || remixOnly),
          });
          const finalUrl = formatUploadMediaUrl(post.finalPath, { cacheBust: post.cacheBust || Boolean(force) });
          await persistCleanBgmMetadata(
            pSeriesId,
            pEpisodeId,
            fakeSepRes.separationPreset,
            finalUrl,
            { ...fakeSepRes, noVocalsPath: post.finalPath },
            fakeSepRes.jobId,
            post
          );
          return res.json(
            resolveSeparationSuccessPayload(fakeSepRes, fakeSepRes.separationPreset, finalUrl, fakeSepRes.jobId, {
              ...post,
              processingTimeSec: post.remixTimeSec,
            })
          );
        }
      }
    }

    if (isSeparationServiceBusy()) {
      return res.status(409).json(buildBusySeparationResponse());
    }

    stopHeartbeat = startKeepAliveStream(res);
    streamStarted = true;

    const sepOptions = buildSeparationOptions(inputVideoPath, req.body, speechIntervals);
    const sepRes = await audioSeparationService.separateAudio(sepOptions);
    stopHeartbeat();

    const { resolvedPreset } = validateAndFormatSeparationResult(sepRes, separationPreset, jobId);
    const post = await applyCleanBgmModePostProcess({
      inputVideoPath,
      sepRes,
      resolvedPreset,
      requestedMode,
      speechIntervals,
      forceRemix: Boolean(force),
    });
    const noVocalsUrl = formatUploadMediaUrl(post.finalPath, { cacheBust: post.cacheBust });
    const persistedSepRes = { ...sepRes, noVocalsPath: post.finalPath };
    await persistCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset, noVocalsUrl, persistedSepRes, sepOptions.jobId, post);

    if (!res.writableEnded && !res.destroyed) {
      return res.end(
        JSON.stringify(
          resolveSeparationSuccessPayload(persistedSepRes, resolvedPreset, noVocalsUrl, sepOptions.jobId, {
            ...post,
            processingTimeSec: Number(((sepRes.processingTimeSec || 0) + (post.remixTimeSec || 0)).toFixed(2)),
          })
        )
      );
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
