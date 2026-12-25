const fs = require("fs");
const path = require("path");
const { resolveMediaFile } = require("../../utils/pathUtils");
const { measureQuietStemMakeupFilter } = require("../../services/ffmpegService");
const audioSeparationService = require("../../services/audioSeparationService");
const {
  SELECTIVE_CLEAN_BGM_FILENAME,
  SELECTIVE_CLEAN_BGM_META_FILENAME,
  SELECTIVE_CLEAN_BGM_VERSION,
  LEGACY_SUBTITLE_HYBRID_STEM_WARNING,
  normalizeCleanBgmMode,
  normalizeProtectedIntervals,
  readSelectiveMeta,
  readSelectiveSfxPreserveIntervals,
  isSelectiveCacheUpToDate,
  inspectCachedFullStem,
  synthesizeSelectiveCleanBgm,
} = require("../../services/selectiveCleanBgmService");
const { getUploadsDir, configureLongRunningSocket, firstTruthy } = require("./audioHelpers");
const {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSelectiveIntervalData,
  getEpisodeSubtitleSpeechIntervals,
  getEpisodeCleanBgmMode,
  searchSeriesVideoFallback,
  readProvenanceJobId,
  persistCleanBgmMetadata,
  clearCleanBgmMetadata,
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
    const stemInfo = inspectCachedFullStem(found.cacheDir, baseNoVocalsPath);
    let hasSelectiveArtifact = fs.existsSync(selectivePath) && fs.statSync(selectivePath).size > 44;
    let selectiveMeta = hasSelectiveArtifact
      ? readSelectiveMeta(path.join(found.cacheDir, SELECTIVE_CLEAN_BGM_META_FILENAME))
      : null;
    let intervalBundle = {
      speechIntervals: [],
      protectedIntervals: [],
      mixedCueCount: 0,
      mixedSplitCount: 0,
      mixedUnSplitCount: 0,
    };
    try {
      intervalBundle = resolveRequestSpeechIntervals(req.body, videoScope.seriesId, videoScope.episodeId);
    } catch (_intervalError) {
      intervalBundle = {
        speechIntervals: [],
        protectedIntervals: [],
        mixedCueCount: 0,
        mixedSplitCount: 0,
        mixedUnSplitCount: 0,
      };
    }
    const speechIntervals = intervalBundle.speechIntervals || [];
    const protectedIntervals = intervalBundle.protectedIntervals || [];
    const selectiveStemPath = stemInfo.hasPureFullStem ? stemInfo.pureFullStemPath : baseNoVocalsPath;
    let hasSelectiveBgm = hasSelectiveArtifact && stemInfo.hasPureFullStem && isSelectiveCacheUpToDate(
      found.cacheDir,
      inputVideoPath,
      selectiveStemPath,
      speechIntervals,
      {
        protectedIntervals,
        mixedCueCount: intervalBundle.mixedCueCount || 0,
      }
    );
    let sfxRefreshed = false;
    if (
      desiredMode === "smart" &&
      stemInfo.hasPureFullStem &&
      !hasSelectiveBgm &&
      (speechIntervals.length > 0 || protectedIntervals.length > 0)
    ) {
      try {
        const autoSynth = await synthesizeSelectiveCleanBgm({
          originalAudioPath: inputVideoPath,
          noVocalsPath: stemInfo.pureFullStemPath,
          outputPath: selectivePath,
          speechIntervals,
          protectedIntervals,
          mixedCueCount: intervalBundle.mixedCueCount || 0,
          mixedSplitCount: intervalBundle.mixedSplitCount || 0,
          mixedUnSplitCount: intervalBundle.mixedUnSplitCount || 0,
        });
        if (autoSynth?.selectiveApplied && fs.existsSync(selectivePath)) {
          hasSelectiveArtifact = true;
          hasSelectiveBgm = true;
          sfxRefreshed = !autoSynth.isCached;
          selectiveMeta = readSelectiveMeta(path.join(found.cacheDir, SELECTIVE_CLEAN_BGM_META_FILENAME));
        }
      } catch (_autoSynthErr) {
        // Keep smartNeedsSynthesis flag accurate if automatic refresh fails
      }
    }
    const smartNeedsSynthesis = Boolean(desiredMode === "smart" && stemInfo.hasPureFullStem && !hasSelectiveBgm);

    let activeBgmPath = stemInfo.hasPureFullStem ? stemInfo.pureFullStemPath : baseNoVocalsPath;
    let activeMode = "full";
    let selectiveApplied = false;
    if (desiredMode === "smart" && hasSelectiveBgm) {
      activeBgmPath = selectivePath;
      activeMode = "smart";
      selectiveApplied = true;
    } else if (desiredMode === "full") {
      // Use genuine no_vocals_full.wav when available; otherwise serve legacy no_vocals.wav with explicit legacy flags
      activeBgmPath = stemInfo.hasPureFullStem ? stemInfo.pureFullStemPath : baseNoVocalsPath;
      activeMode = "full";
      selectiveApplied = false;
    }

    const selectiveBuiltFromPure = Boolean(
      hasSelectiveBgm && selectiveMeta?.sourceStemKind === "no_vocals_full"
    );
    const isLegacyStem = effectivePreset === "fight_sfx"
      ? false
      : (!stemInfo.hasPureFullStem || (selectiveApplied && !selectiveBuiltFromPure));
    const legacyStemWarning = isLegacyStem
      ? (stemInfo.warning || LEGACY_SUBTITLE_HYBRID_STEM_WARNING)
      : null;
    if (isLegacyStem) {
      console.warn(
        `[AudioSeparation] ⚠️ separation-status legacy cache (${videoScope.seriesId || "unknown"}/${videoScope.episodeId || "unknown"}, preset=${effectivePreset}): no_vocals_full.wav missing — existing no_vocals.wav may be subtitle-hybrid.`
      );
    }

    const stemMakeup = typeof measureQuietStemMakeupFilter === "function"
      ? await measureQuietStemMakeupFilter(activeBgmPath)
      : { gain: 1, boostDb: 0, meanDb: null, maxDb: null };
    const relPath = path.relative(getUploadsDir(), activeBgmPath).replace(/\\/g, "/");

    const sfxPreserveIntervals = hasSelectiveBgm
      ? readSelectiveSfxPreserveIntervals(selectivePath)
      : [];
    const selectiveVersion = hasSelectiveBgm
      ? (selectiveMeta?.version || SELECTIVE_CLEAN_BGM_VERSION)
      : null;
    const selectiveUpdatedAt = hasSelectiveBgm
      ? (Number(selectiveMeta?.updatedAt) || (fs.existsSync(selectivePath) ? Math.floor(fs.statSync(selectivePath).mtimeMs) : null))
      : null;

    return res.json({
      success: true,
      available: true,
      noVocalsUrl: `/uploads/${relPath}`,
      noVocalsPath: activeBgmPath,
      model: found.modelKey,
      cacheModelKey: found.modelKey,
      separationPreset: effectivePreset,
      cleanBgmMode: activeMode,
      selectiveApplied,
      hasSelectiveBgm,
      smartNeedsSynthesis,
      sfxRefreshed,
      selectiveVersion,
      selectiveUpdatedAt,
      sfxPreserveIntervals,
      unspokenSfxCount: Number(hasSelectiveBgm ? (selectiveMeta?.unspokenSfxCount ?? 0) : 0),
      fightSfxCount: Number(hasSelectiveBgm ? (selectiveMeta?.fightSfxCount ?? 0) : 0),
      sfxPreserveDurationSec: Number(hasSelectiveBgm ? (selectiveMeta?.sfxPreserveDurationSec ?? 0) : 0),
      maxSfxCompGainDb: Number(hasSelectiveBgm ? (selectiveMeta?.maxSfxCompGainDb ?? 0) : 0),
      avgSfxCompGainDb: Number(hasSelectiveBgm ? (selectiveMeta?.avgSfxCompGainDb ?? 0) : 0),
      protectedIntervalCount: Number(hasSelectiveBgm ? (selectiveMeta?.protectedIntervalCount ?? protectedIntervals.length) : protectedIntervals.length),
      mixedCueCount: Number(hasSelectiveBgm ? (selectiveMeta?.mixedCueCount ?? intervalBundle.mixedCueCount) : intervalBundle.mixedCueCount),
      mixedSplitCount: Number(hasSelectiveBgm ? (selectiveMeta?.mixedSplitCount ?? intervalBundle.mixedSplitCount) : intervalBundle.mixedSplitCount),
      mixedUnSplitCount: Number(hasSelectiveBgm ? (selectiveMeta?.mixedUnSplitCount ?? intervalBundle.mixedUnSplitCount) : intervalBundle.mixedUnSplitCount),
      hasPureFullStem: stemInfo.hasPureFullStem,
      isLegacyStem,
      needsDemucsRerun: isLegacyStem,
      sourceStemKind: stemInfo.stemKind,
      legacyStemWarning,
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
  const episodeData = getEpisodeSelectiveIntervalData(pSeriesId, pEpisodeId);
  const requestIntervals = reqBody?.speechIntervals ?? reqBody?.subtitleIntervals ?? reqBody?.intervals;
  const requestProtected = reqBody?.protectedIntervals;
  const hasExplicitProtected = requestProtected !== undefined;
  const protectedIntervals = hasExplicitProtected
    ? normalizeProtectedIntervals(normalizeSubtitleSpeechIntervals(requestProtected))
    : (episodeData.protectedIntervals || []);

  if (requestIntervals !== undefined) {
    return {
      ok: true,
      speechIntervals: normalizeSubtitleSpeechIntervals(requestIntervals),
      protectedIntervals,
      mixedCueCount: episodeData.mixedCueCount || 0,
      mixedSplitCount: episodeData.mixedSplitCount || 0,
      mixedUnSplitCount: episodeData.mixedUnSplitCount || 0,
    };
  }
  return {
    ok: true,
    speechIntervals: episodeData.speechIntervals,
    protectedIntervals,
    mixedCueCount: episodeData.mixedCueCount || 0,
    mixedSplitCount: episodeData.mixedSplitCount || 0,
    mixedUnSplitCount: episodeData.mixedUnSplitCount || 0,
  };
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

async function applyCleanBgmModePostProcess({
  inputVideoPath,
  sepRes,
  resolvedPreset,
  requestedMode,
  speechIntervals,
  protectedIntervals = [],
  mixedCueCount = 0,
  mixedSplitCount = 0,
  mixedUnSplitCount = 0,
  forceRemix = false,
}) {
  const baseNoVocalsPath = sepRes.noVocalsPath;
  const cacheDir = path.dirname(baseNoVocalsPath);
  const stemInfo = inspectCachedFullStem(cacheDir, baseNoVocalsPath);
  const effectiveStemPath = stemInfo.hasPureFullStem ? stemInfo.pureFullStemPath : baseNoVocalsPath;

  if (resolvedPreset === "fight_sfx" || requestedMode === "full") {
    const isLegacyFull = resolvedPreset !== "fight_sfx" && !stemInfo.hasPureFullStem;
    return {
      finalPath: resolvedPreset === "fight_sfx" ? baseNoVocalsPath : effectiveStemPath,
      cleanBgmMode: "full",
      selectiveApplied: false,
      hasPureFullStem: stemInfo.hasPureFullStem,
      isLegacyStem: isLegacyFull,
      sourceStemKind: stemInfo.stemKind,
      legacyStemWarning: isLegacyFull ? (stemInfo.warning || LEGACY_SUBTITLE_HYBRID_STEM_WARNING) : null,
      intervalCount: 0,
      spokenSeconds: 0,
      protectedIntervalCount: 0,
      protectedDurationSec: 0,
      mixedCueCount: Number(mixedCueCount || 0),
      mixedSplitCount: Number(mixedSplitCount || 0),
      mixedUnSplitCount: Number(mixedUnSplitCount || 0),
      remixTimeSec: 0,
      cacheBust: stemInfo.hasPureFullStem && effectiveStemPath !== baseNoVocalsPath,
    };
  }

  const hasSpeech = Array.isArray(speechIntervals) && speechIntervals.length > 0;
  const hasProtected = Array.isArray(protectedIntervals) && protectedIntervals.length > 0;
  if (!hasSpeech && !hasProtected) {
    return {
      finalPath: effectiveStemPath,
      cleanBgmMode: "full",
      selectiveApplied: false,
      fallbackToFull: true,
      hasPureFullStem: stemInfo.hasPureFullStem,
      isLegacyStem: !stemInfo.hasPureFullStem,
      sourceStemKind: stemInfo.stemKind,
      legacyStemWarning: !stemInfo.hasPureFullStem ? (stemInfo.warning || LEGACY_SUBTITLE_HYBRID_STEM_WARNING) : null,
      intervalCount: 0,
      spokenSeconds: 0,
      protectedIntervalCount: 0,
      protectedDurationSec: 0,
      mixedCueCount: Number(mixedCueCount || 0),
      mixedSplitCount: Number(mixedSplitCount || 0),
      mixedUnSplitCount: Number(mixedUnSplitCount || 0),
      remixTimeSec: 0,
      cacheBust: false,
    };
  }

  const selectiveRes = await synthesizeSelectiveCleanBgm({
    originalAudioPath: inputVideoPath,
    noVocalsPath: effectiveStemPath,
    outputPath: path.join(cacheDir, SELECTIVE_CLEAN_BGM_FILENAME),
    speechIntervals: hasSpeech ? speechIntervals : [],
    protectedIntervals: hasProtected ? protectedIntervals : [],
    mixedCueCount,
    mixedSplitCount,
    mixedUnSplitCount,
    force: Boolean(forceRemix),
  });

  return {
    finalPath: selectiveRes.outputPath,
    cleanBgmMode: selectiveRes.mode,
    selectiveApplied: Boolean(selectiveRes.selectiveApplied),
    fallbackToFull: Boolean(selectiveRes.fallbackToFull),
    hasPureFullStem: stemInfo.hasPureFullStem,
    isLegacyStem: !stemInfo.hasPureFullStem,
    sourceStemKind: selectiveRes.sourceStemKind || stemInfo.stemKind,
    legacyStemWarning: !stemInfo.hasPureFullStem ? (stemInfo.warning || LEGACY_SUBTITLE_HYBRID_STEM_WARNING) : null,
    intervalCount: selectiveRes.intervalCount || 0,
    spokenSeconds: selectiveRes.spokenSeconds || 0,
    protectedIntervalCount: selectiveRes.protectedIntervalCount || 0,
    protectedDurationSec: selectiveRes.protectedDurationSec || 0,
    sfxPreserveIntervals: Array.isArray(selectiveRes.sfxPreserveIntervals) ? selectiveRes.sfxPreserveIntervals : [],
    unspokenSfxCount: selectiveRes.unspokenSfxCount || 0,
    fightSfxCount: selectiveRes.fightSfxCount || 0,
    sfxPreserveDurationSec: selectiveRes.sfxPreserveDurationSec || 0,
    mixedCueCount: selectiveRes.mixedCueCount || 0,
    mixedSplitCount: selectiveRes.mixedSplitCount || 0,
    mixedUnSplitCount: selectiveRes.mixedUnSplitCount || 0,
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
    engine: sepRes.engine || "local",
    executionTarget: "local",
    model: sepRes.model,
    separationPreset: resolvedPreset,
    cacheModelKey: sepRes.cacheModelKey || null,
    jobId: firstTruthy(sepRes.jobId, fallbackJobId) || null,
    processingTimeSec: extra.processingTimeSec ?? sepRes.processingTimeSec,
    cleanBgmMode: extra.cleanBgmMode || "full",
    selectiveApplied: Boolean(extra.selectiveApplied),
    fallbackToFull: Boolean(extra.fallbackToFull),
    hasPureFullStem: extra.hasPureFullStem !== undefined ? Boolean(extra.hasPureFullStem) : undefined,
    isLegacyStem: Boolean(extra.isLegacyStem),
    sourceStemKind: extra.sourceStemKind || null,
    legacyStemRerunTriggered: Boolean(extra.legacyStemRerunTriggered),
    legacyStemWarning: extra.legacyStemWarning || null,
    intervalCount: extra.intervalCount || 0,
    spokenSeconds: extra.spokenSeconds || 0,
    protectedIntervalCount: extra.protectedIntervalCount || 0,
    protectedDurationSec: extra.protectedDurationSec || 0,
    sfxPreserveIntervals: Array.isArray(extra.sfxPreserveIntervals) ? extra.sfxPreserveIntervals : [],
    unspokenSfxCount: extra.unspokenSfxCount || 0,
    fightSfxCount: extra.fightSfxCount || 0,
    sfxPreserveDurationSec: extra.sfxPreserveDurationSec || 0,
    mixedCueCount: extra.mixedCueCount || 0,
    mixedSplitCount: extra.mixedSplitCount || 0,
    mixedUnSplitCount: extra.mixedUnSplitCount || 0,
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

    let intervalBundle;
    try {
      intervalBundle = resolveRequestSpeechIntervals(req.body, pSeriesId, pEpisodeId);
    } catch (intervalError) {
      return res.status(400).json({ success: false, error: intervalError.message });
    }
    const {
      speechIntervals,
      protectedIntervals,
      mixedCueCount,
      mixedSplitCount,
      mixedUnSplitCount,
    } = intervalBundle;

    // Explicit force rerun ("Again / ធ្វើឡើងវិញ") must bypass fast-remix cache reuse unless remixOnly=true.
    const forceFullRerun = Boolean(forceDemucs || (force && !remixOnly));

    // Fast 1-2s selective/full remix path when Demucs stems are already cached on disk.
    // STRICT GUARD: When Smart mode is requested and only legacy `no_vocals.wav` exists (no `no_vocals_full.wav`),
    // log a clear warning and force ONE Demucs re-run to build a pure `no_vocals_full.wav` stem instead of
    // silently treating legacy subtitle-hybrid `no_vocals.wav` as a pure full stem.
    let legacyStemRerunTriggered = false;
    let legacyStemWarningForResponse = null;
    if (!forceFullRerun && separationPreset !== "fight_sfx") {
      const cachedCandidate = findCachedSeparationCandidate(inputVideoPath, separationPreset, videoScope);
      const cachedValid = cachedCandidate?.cacheDir && (
        typeof audioSeparationService.validateDemucsStems === "function"
          ? audioSeparationService.validateDemucsStems(cachedCandidate.cacheDir)
          : fs.existsSync(path.join(cachedCandidate.cacheDir, "no_vocals.wav"))
      );
      if (cachedValid) {
        const stemInfo = inspectCachedFullStem(cachedCandidate.cacheDir);
        const persistedMode = getEpisodeCleanBgmMode(pSeriesId, pEpisodeId, separationPreset);
        const hasIntervals = Array.isArray(speechIntervals) && speechIntervals.length > 0;
        const hasProtected = Array.isArray(protectedIntervals) && protectedIntervals.length > 0;
        const hasAnySelectiveIntervals = hasIntervals || hasProtected;

        if (requestedMode === "smart" && !stemInfo.hasPureFullStem) {
          legacyStemRerunTriggered = true;
          legacyStemWarningForResponse = stemInfo.warning || LEGACY_SUBTITLE_HYBRID_STEM_WARNING;
          console.warn(
            `[AudioSeparation] ⚠️ Legacy cache detected for ${pSeriesId || "unknown"}/${pEpisodeId || "unknown"} (${cachedCandidate.cacheDir}): no_vocals_full.wav is missing (no_vocals.wav may be subtitle-hybrid). Forcing one Demucs re-run to build pure no_vocals_full.wav before Smart selective mix.`
          );
        } else {
          const stemPath = stemInfo.hasPureFullStem
            ? stemInfo.pureFullStemPath
            : stemInfo.legacyStemPath;
          const canServeFastRemix = Boolean(
            stemPath && (
              (requestedMode === "smart" && stemInfo.hasPureFullStem && (
                !force ||
                remixOnly ||
                persistedMode !== "smart" ||
                (hasAnySelectiveIntervals && !isSelectiveCacheUpToDate(
                  cachedCandidate.cacheDir,
                  inputVideoPath,
                  stemPath,
                  speechIntervals || [],
                  { protectedIntervals, mixedCueCount }
                ))
              )) ||
              (requestedMode === "full" && (
                !force ||
                remixOnly ||
                (persistedMode !== "full" && stemInfo.hasPureFullStem)
              ))
            )
          );
          if (canServeFastRemix) {
            if (requestedMode === "full" && !stemInfo.hasPureFullStem) {
              console.warn(
                `[AudioSeparation] ⚠️ Serving legacy no_vocals.wav for Full mode on ${pSeriesId || "unknown"}/${pEpisodeId || "unknown"} (no_vocals_full.wav missing; run Force Demucs to upgrade).`
              );
            }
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
              protectedIntervals,
              mixedCueCount,
              mixedSplitCount,
              mixedUnSplitCount,
              forceRemix: Boolean(force || remixOnly),
            });
            const finalUrl = formatUploadMediaUrl(post.finalPath, { cacheBust: true });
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
    }

    if (isSeparationServiceBusy()) {
      return res.status(409).json(buildBusySeparationResponse());
    }

    if (forceFullRerun) {
      try {
        const staleCandidate = findCachedSeparationCandidate(inputVideoPath, separationPreset, videoScope);
        if (staleCandidate?.cacheDir && fs.existsSync(staleCandidate.cacheDir)) {
          for (const staleName of [
            "vocals.wav",
            "no_vocals.wav",
            "no_vocals_full.wav",
            SELECTIVE_CLEAN_BGM_FILENAME,
            SELECTIVE_CLEAN_BGM_META_FILENAME,
            "provenance.json",
            ".sfx_rescued_v1",
            ".sfx_rescued_v2",
            ".sfx_rescued_v3",
            ".sfx_rescued_v4",
          ]) {
            const p = path.join(staleCandidate.cacheDir, staleName);
            if (fs.existsSync(p)) {
              try { fs.unlinkSync(p); } catch (_unlinkErr) {}
            }
          }
        }
      } catch (_clearCacheErr) {}
      try {
        await clearCleanBgmMetadata(pSeriesId, pEpisodeId, separationPreset);
      } catch (_clearMetaErr) {}
    }

    stopHeartbeat = startKeepAliveStream(res);
    streamStarted = true;

    const sepOptions = buildSeparationOptions(inputVideoPath, req.body, speechIntervals);
    if (legacyStemRerunTriggered || forceFullRerun) {
      sepOptions.force = true;
    }
    const sepRes = await audioSeparationService.separateAudio(sepOptions);
    stopHeartbeat();

    const { resolvedPreset } = validateAndFormatSeparationResult(sepRes, separationPreset, jobId);
    const post = await applyCleanBgmModePostProcess({
      inputVideoPath,
      sepRes,
      resolvedPreset,
      requestedMode,
      speechIntervals,
      protectedIntervals,
      mixedCueCount,
      mixedSplitCount,
      mixedUnSplitCount,
      forceRemix: Boolean(force || legacyStemRerunTriggered),
    });
    const noVocalsUrl = formatUploadMediaUrl(post.finalPath, { cacheBust: true });
    const persistedSepRes = { ...sepRes, noVocalsPath: post.finalPath };
    const finalPostMeta = {
      ...post,
      legacyStemRerunTriggered,
      legacyStemWarning: post.legacyStemWarning || (legacyStemRerunTriggered ? legacyStemWarningForResponse : null),
    };
    await persistCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset, noVocalsUrl, persistedSepRes, sepOptions.jobId, finalPostMeta);
    if (typeof audioSeparationService.updateSeparationProgressResult === "function") {
      audioSeparationService.updateSeparationProgressResult(inputVideoPath, {
        seriesId: pSeriesId,
        episodeId: pEpisodeId,
        jobId: firstTruthy(sepRes.jobId, sepOptions.jobId),
        separationPreset: resolvedPreset,
        noVocalsPath: post.finalPath,
        cleanBgmMode: post.cleanBgmMode,
        selectiveApplied: Boolean(post.selectiveApplied),
        hasPureFullStem: Boolean(post.hasPureFullStem),
        isLegacyStem: Boolean(post.isLegacyStem),
        legacyStemWarning: finalPostMeta.legacyStemWarning,
      });
    }

    if (!res.writableEnded && !res.destroyed) {
      return res.end(
        JSON.stringify(
          resolveSeparationSuccessPayload(persistedSepRes, resolvedPreset, noVocalsUrl, sepOptions.jobId, {
            ...finalPostMeta,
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
    executionTarget: data.executionTarget || null,
    logs: data.logs,
    noVocalsUrl: resolveNoVocalsUrlIfExists(data.noVocalsPath),
    noVocalsPath: data.noVocalsPath,
    cleanBgmMode: data.cleanBgmMode || null,
    selectiveApplied: Boolean(data.selectiveApplied),
    hasPureFullStem: data.hasPureFullStem !== undefined ? Boolean(data.hasPureFullStem) : undefined,
    isLegacyStem: Boolean(data.isLegacyStem),
    legacyStemWarning: data.legacyStemWarning || null,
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
  buildSeparationOptions,
  registerAudioSeparationRoutes,
};
