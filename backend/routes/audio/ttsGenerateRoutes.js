const fs = require("fs");
const path = require("path");
const {
  sanitizeProjectName,
  sanitizeEpisodeId,
  ensureProjectDirs,
} = require("../../utils/pathUtils");
const {
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
  markNonSpeechSkipped,
  getTtsJobProgress,
  getEpisodeVoiceBankMirrorStatus,
  getVoiceBankMirrorQueueStats,
  prioritizeEpisodeVoiceBankMirrors,
  setBatchEpisodeConcurrencyTarget,
  cancelTtsJob,
  generateVoicePreview,
  normalizeEdgeError,
} = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync, readEpisodeMetadataAsync } = require("../../services/episodeService");
const {
  getUploadsDir,
  activeBatchStages,
  cachedEpisodeTotals,
  countUniqueSegmentMp3s,
  configureLongRunningSocket,
  extractSeriesEpisodeFromSegments,
  firstTruthy,
  getRawSegmentText,
} = require("./audioHelpers");
const { handleSingleSegmentTts } = require("./ttsSingleSegmentHandler");
const { handleBatchSegmentsTts } = require("./ttsBatchSegmentsHandler");

async function resolveCachedEpisodeTotal(cleanSeries, cleanEpisode, queryTotal) {
  const cacheKey = `${cleanSeries}_${cleanEpisode}`;
  const parsedQueryTotal = parseInt(queryTotal, 10);
  if (!isNaN(parsedQueryTotal) && parsedQueryTotal > 0) {
    cachedEpisodeTotals.set(cacheKey, { total: parsedQueryTotal, cachedAt: Date.now() });
    return parsedQueryTotal;
  }
  const cached = cachedEpisodeTotals.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < 30000) return cached.total;

  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    if (!fs.existsSync(metaPath)) return 0;
    const meta = JSON.parse(await fs.promises.readFile(metaPath, "utf8"));
    const ep = (meta.episodes || []).find((e) => String(e.id) === String(cleanEpisode));
    const total = ep?.scriptData?.segments?.length || ep?.scriptData?.totalSegments || 0;
    cachedEpisodeTotals.set(cacheKey, { total, cachedAt: Date.now() });
    return total;
  } catch (_err) {
    return 0;
  }
}

function buildActiveTtsProgressPayload(cleanSeries, cleanEpisode, total, activeJob, batchStage) {
  const job = activeJob || {};
  const stageObj = batchStage || {};
  const effTotal = firstTruthy(job.total, stageObj.total, total, 0);
  const base = { success: true, isRunning: true, isDone: false, total: effTotal, seriesId: cleanSeries, episodeId: cleanEpisode };
  if (stageObj.stage === "fitting") {
    return { ...base, current: effTotal, percent: 95, lastFile: null, stage: "fitting" };
  }
  if (stageObj.stage === "syncing" && !activeJob) {
    return { ...base, current: effTotal, percent: 98, lastFile: null, stage: "syncing" };
  }
  const rawCurrent = activeJob ? activeJob.completed : Number(stageObj.completed || 0);
  const current = effTotal > 0 ? Math.min(effTotal, rawCurrent) : rawCurrent;
  const percent = effTotal > 0 ? Math.min(99, Math.round((current / effTotal) * 100)) : 0;
  const rateLimitPauseUntil = Number(job.rateLimitPauseUntil || 0);
  const rateLimited = rateLimitPauseUntil > Date.now();
  return {
    ...base,
    current,
    percent,
    lastFile: job.lastFile || null,
    stage: firstTruthy(stageObj.stage, job.stage, "synthesizing"),
    provider: stageObj.provider || "local",
    ...(rateLimited ? {
      rateLimited: true,
      rateLimitStatus: job.rateLimitStatus || 429,
      rateLimitPauseUntil,
    } : {}),
  };
}

async function handleTtsProgress(req, res) {
  try {
    const { seriesId, episodeId, total: queryTotal } = req.query;
    if (!seriesId || !episodeId) {
      return res.json({ success: true, isRunning: false, current: 0, total: 0, percent: 0 });
    }
    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const total = await resolveCachedEpisodeTotal(cleanSeries, cleanEpisode, queryTotal);

    const activeJob = getTtsJobProgress(cleanSeries, cleanEpisode);
    const batchStage = activeBatchStages.get(`${cleanSeries}:${cleanEpisode}`);
    if (activeJob || batchStage) {
      return res.json(buildActiveTtsProgressPayload(cleanSeries, cleanEpisode, total, activeJob, batchStage));
    }

    const epAudioDir = path.join(getUploadsDir(), "projects", cleanSeries, "episodes", cleanEpisode, "audio");
    let current = 0;
    let lastFile = null;
    let isDone = false;

    if (fs.existsSync(epAudioDir)) {
      try {
        const dirEntries = await fs.promises.readdir(epAudioDir);
        const mp3s = dirEntries.filter((f) => f.endsWith(".mp3") && !f.includes("narration") && !f.startsWith(".tmp"));
        const uniqueCount = countUniqueSegmentMp3s(mp3s);
        current = total > 0 ? Math.min(total, uniqueCount) : uniqueCount;
        if (mp3s.length > 0) lastFile = mp3s[mp3s.length - 1];
        isDone = dirEntries.includes(`${cleanEpisode}_narration_khmer.mp3`);
      } catch (_err) {
        // Unreadable dir falls back to 0 progress
      }
    }

    const stored = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true, skipNormalize: true });
    if (stored?.scriptData?.autoFitVersion === "decoded_slots_v1") {
      isDone = Boolean(stored.fullAudioUrl && stored.scriptData.autoFitted && !stored.audioOutdated);
      if (!isDone && stored.autoFitRuntime?.reviewNeeded) {
        const reviewCues = Array.isArray(stored.autoFitRuntime.reviewCues) ? stored.autoFitRuntime.reviewCues : [];
        const cueSummary = reviewCues.slice(0, 6).map((c) => `#${c.id} ${(c.reasons || []).join("+")}`).join(", ");
        return res.json({
          success: true,
          isRunning: false,
          isDone: false,
          isFailed: true,
          reviewNeeded: true,
          stage: "review",
          status: "error",
          message: cueSummary ? `Voice needs review: ${cueSummary}` : "Voice placement requires review",
          current,
          total,
          tooLongCount: Number(stored.autoFitRuntime.tooLongCount || 0),
          reviewCues,
        });
      }
    }
    const percent = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
    return res.json({
      success: true,
      isRunning: false,
      isDone,
      current,
      total,
      percent: isDone ? 100 : percent,
      lastFile,
      stage: isDone ? "completed" : (current > 0 ? "idle" : "starting"),
      seriesId: cleanSeries,
      episodeId: cleanEpisode,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
}

function handleTtsKill(req, res) {
  try {
    const { seriesId, episodeId, all } = req.body || {};
    const cleanSeries = seriesId ? sanitizeProjectName(seriesId) : null;
    const cleanEpisode = episodeId ? sanitizeEpisodeId(episodeId) : null;
    const key = all ? "all" : ((cleanSeries && cleanEpisode) ? `${cleanSeries}:${cleanEpisode}` : (cleanSeries || null));
    if (!key) {
      return res.status(400).json({ success: false, error: "Missing TTS cancellation scope" });
    }
    require("./generateEpisodeVoice").cancelEpisodeVoice(key);
    return res.json({ success: true, result: cancelTtsJob(key) });
  } catch (err) {
    console.error("[TTS Kill] Error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

function buildEarlyEmptyTextError(segment) {
  const earlyRawText = getRawSegmentText(segment);
  const earlyTextToSpeak = typeof earlyRawText === "string" ? cleanTextForTts(earlyRawText) : "";
  if (earlyTextToSpeak && !isPlaceholderOrEmptyTtsText(earlyRawText)) return null;

  const segNum = segment.index || segment.id || "";
  const isPlaceholder = earlyTextToSpeak === "សន្ទនា";
  if (isPlaceholder) {
    return segNum
      ? `Segment #${segNum} មានតែពាក្យជំនួស "សន្ទនា" (មិនទាន់បកប្រែពិតប្រាកដទេ) — សូមបកប្រែឡើងវិញសិន`
      : 'មានតែពាក្យជំនួស "សន្ទនា" (មិនទាន់បកប្រែពិតប្រាកដទេ) — សូមបកប្រែឡើងវិញសិន';
  }
  return segNum
    ? `Segment #${segNum} គ្មានអត្ថបទខ្មែរទេ — សូមបកប្រែ ឬវាយអត្ថបទសិន`
    : "គ្មានអត្ថបទខ្មែរទេ — សូមបកប្រែ ឬវាយអត្ថបទសិន";
}

async function handleSkippedNonSpeechSegment(segment, dirCtx, res) {
  const skipped = markNonSpeechSkipped(segment);
  const { isEpisode, cleanSeries, cleanEpisode } = dirCtx;
  if (isEpisode && cleanSeries && cleanEpisode) {
    await withSeriesMetadataLock(cleanSeries, () => updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (ep) => {
      const stored = ep?.scriptData?.segments;
      if (!Array.isArray(stored)) return false;
      const idx = stored.findIndex((s) => String(s.id) === String(segment.id));
      if (idx < 0 || !shouldSkipNonSpeechTts(stored[idx])) return false;
      stored[idx] = markNonSpeechSkipped(stored[idx]);
      ep.scriptData.updatedAt = Date.now();
      ep.audioOutdated = true;
      ep.fullAudioUrl = null;
      ep.fullAudioPath = null;
      ep.masterAudioSignature = null;
      ep.renderedVideo = null;
      return true;
    }, { skipDiskHydration: true, skipNormalize: true }));
  }
  return res.json({ success: true, skippedNonSpeech: true, segment: skipped, fullAudioUrl: null });
}

function sendRateLimitOrBusyError(res, upstream) {
  const retryAfterSec = upstream.retryAfterSec || 2;
  const statusCode = Number(upstream.status) || (upstream.code === "TTS_RATE_LIMIT" ? 429 : 503);
  res.set("Retry-After", String(retryAfterSec));
  const message = upstream.code === "TTS_RATE_LIMIT"
    ? `Microsoft Edge TTS កំណត់ចំនួន Request — សូមសាកម្ដងទៀតក្រោយ ${retryAfterSec} វិនាទី`
    : `កំពុងបង្កើតសំឡេងឃ្លាផ្សេង — សូមសាកម្ដងទៀតក្រោយ ${retryAfterSec} វិនាទី`;
  return res.status(statusCode).json({ success: false, code: upstream.code, retryAfterSec, error: message });
}

function sendNormalizedUpstreamTtsError(res, upstream) {
  const code = upstream?.code;
  if (code === "TTS_RATE_LIMIT" || code === "TTS_BUSY") {
    return sendRateLimitOrBusyError(res, upstream);
  }
  if (code === "TTS_EMPTY_STREAM") {
    res.set("Retry-After", "2");
    return res.status(503).json({
      success: false,
      code,
      retryAfterSec: 2,
      error: "Microsoft Edge TTS បានផ្ដាច់ការតភ្ជាប់ (1006) — សូមសាកឃ្លានេះម្ដងទៀត",
    });
  }
  if (code === "TTS_TIMEOUT") {
    return res.status(504).json({ success: false, code, error: "សេវាបង្កើតសំឡេងឆ្លើយតបយឺត — សូមសាកឃ្លានេះម្ដងទៀត" });
  }
  return null;
}

function handleTtsRouteError(err, req, res) {
  console.error("TTS Error:", err);
  if (req.aborted || res.destroyed || res.headersSent || res.writableEnded || err?.code === "TTS_CANCELLED") {
    return;
  }
  const errMsg = err?.message || String(err || "TTS generation failed");
  const knownCodes = ["TTS_RATE_LIMIT", "TTS_BUSY", "TTS_TIMEOUT", "TTS_EMPTY_STREAM"];
  const upstream = knownCodes.includes(err?.code) ? err : normalizeEdgeError(err);

  if (err?.status === 409 || err?.statusCode === 409) {
    return res.status(409).json({
      success: false,
      code: err.code || "EPISODE_CHANGED_DURING_VOICE",
      error: errMsg,
    });
  }
  const handled = sendNormalizedUpstreamTtsError(res, upstream);
  if (handled) return handled;
  if (errMsg.includes("Empty text") || errMsg.includes("ទទេ")) {
    return res.status(400).json({ success: false, error: errMsg, message: errMsg });
  }
  return res.status(500).json({ success: false, error: errMsg });
}

function isNonEmptyParam(val) {
  return val !== undefined && val !== null && val !== "";
}

function parseGenerateAudioRequest(body) {
  const {
    segment,
    segments: inputSegments,
    voiceId: rawBodyVoiceId,
    speed: rawBodySpeed,
    rate: rawBodyRate,
    userCustomSpeed: rawBodyUserCustomSpeed,
    autoStretch = true,
    maxSpeed = 1.18,
    speakerMap = {},
    projectName,
    videoId,
    forceRegen = false,
    seriesId,
    episodeId,
  } = body;

  const hasBodySpeed = isNonEmptyParam(rawBodySpeed);
  const hasBodyRate = isNonEmptyParam(rawBodyRate);
  const speed = hasBodySpeed ? rawBodySpeed : (hasBodyRate ? rawBodyRate : "normal");
  const { extractedSeries, extractedEpisode } = extractSeriesEpisodeFromSegments(segment, inputSegments);
  const rawEpisodeId = firstTruthy(episodeId, segment?.episodeId, extractedEpisode) || null;
  const rawSeriesId = firstTruthy(seriesId, segment?.seriesId, extractedSeries) || null;
  const videoFallback = videoId ? path.basename(videoId, path.extname(videoId)).replace(/_source$/, "") : null;
  const rawProjectName = firstTruthy(projectName, segment?.projectName, videoFallback, extractedSeries, "drama_project");

  return {
    segment, inputSegments, rawBodyVoiceId, speed, rawBodySpeed, rawBodyRate, rawBodyUserCustomSpeed,
    hasBodySpeed, hasBodyRate, autoStretch, maxSpeed, speakerMap, forceRegen,
    rawProjectName, rawEpisodeId, rawSeriesId,
  };
}

async function handleGenerateAudio(req, res) {
  configureLongRunningSocket(req, res);
  try {
    const parsed = parseGenerateAudioRequest(req.body);
    const { segment, inputSegments } = parsed;

    if (segment && typeof segment === "object" && !shouldSkipNonSpeechTts(segment)) {
      const emptyMsg = buildEarlyEmptyTextError(segment);
      if (emptyMsg) {
        console.warn(`[TTS 400 Guard] ${emptyMsg}`);
        return res.status(400).json({ success: false, error: emptyMsg, message: emptyMsg });
      }
    }

    const dirCtx = ensureProjectDirs(parsed.rawProjectName, parsed.rawEpisodeId, parsed.rawSeriesId);

    if (segment && shouldSkipNonSpeechTts(segment)) {
      return await handleSkippedNonSpeechSegment(segment, dirCtx, res);
    }
    if (segment && typeof segment === "object") {
      return await handleSingleSegmentTts(req, res, { ...parsed, dirCtx });
    }
    if (Array.isArray(inputSegments) && inputSegments.length > 0) {
      return await handleBatchSegmentsTts(req, res, { ...parsed, dirCtx });
    }

    return res.status(400).json({ success: false, error: "សូមបញ្ជូន segment ឬ segments!" });
  } catch (err) {
    return handleTtsRouteError(err, req, res);
  }
}

async function handleTtsMirrorStatus(req, res) {
  try {
    const { seriesId, episodeId } = req.query;
    if (!seriesId || !episodeId) {
      return res.json({
        success: true,
        ...getVoiceBankMirrorQueueStats(),
      });
    }
    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const ep = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true });
    const segments = ep?.scriptData?.segments || ep?.scriptSegments || [];
    if (req.query.prioritize !== "false" && segments.length > 0) {
      try {
        prioritizeEpisodeVoiceBankMirrors(segments);
      } catch (_err) {
        // Non-fatal prioritization guard
      }
    }
    const status = getEpisodeVoiceBankMirrorStatus(segments);
    return res.json({
      success: true,
      seriesId: cleanSeries,
      episodeId: cleanEpisode,
      ...status,
    });
  } catch (err) {
    console.error("[VoiceBank] Mirror status error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

function registerTtsGenerateRoutes(router) {
  router.post(["/preview-voice", "/tts/preview"], async (req, res) => {
    try {
      const { voiceId = "km-KH-PisethNeural", text = "" } = req.body;
      const preview = await generateVoicePreview(voiceId, text, getUploadsDir());
      res.json({ success: true, ...preview });
    } catch (err) {
      console.error("Preview Voice Error:", err);
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get("/tts/progress", handleTtsProgress);
  router.get("/tts/mirror-status", handleTtsMirrorStatus);
  router.post("/tts/mirror-prioritize", async (req, res) => {
    try {
      const seriesId = req.body?.seriesId || req.query?.seriesId;
      const episodeId = req.body?.episodeId || req.query?.episodeId;
      if (!seriesId || !episodeId) {
        return res.status(400).json({ success: false, error: "seriesId and episodeId are required" });
      }
      const cleanSeries = sanitizeProjectName(seriesId);
      const cleanEpisode = sanitizeEpisodeId(episodeId);
      const ep = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true });
      const segments = ep?.scriptData?.segments || ep?.scriptSegments || [];
      const result = prioritizeEpisodeVoiceBankMirrors(segments);
      return res.json({ success: true, seriesId: cleanSeries, episodeId: cleanEpisode, ...result });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  router.post("/tts/concurrency", (req, res) => {
    const requested = Number(req.body?.episodeConcurrency);
    if (!Number.isFinite(requested) || requested < 1) {
      return res.status(400).json({ success: false, error: "Invalid episodeConcurrency" });
    }
    const stats = setBatchEpisodeConcurrencyTarget(requested);
    return res.json({ success: true, episodeConcurrency: Math.min(6, Math.floor(requested)), ...stats });
  });
  router.post("/tts/kill", handleTtsKill);
  router.post("/generate-audio", handleGenerateAudio);
}

module.exports = {
  registerTtsGenerateRoutes,
};
