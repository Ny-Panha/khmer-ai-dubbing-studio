const fs = require("fs");
const { AUTOFIT_MAX_SPEED: MAX_NATURAL_SPEED } = require("../../utils/autoFitPlacement");
const { getGeminiClient } = require("../../services/geminiService");
const { autoShortenOverflowingSegments } = require("../../services/pipeline/stages/stage9_generateSegmentTTS");
const { ensureProjectDirs } = require("../../utils/pathUtils");
const {
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  updateEpisodeMetadataAsync,
  withSeriesMetadataLock,
} = require("../../services/episodeService");
const {
  autoFitProgressMap,
  autoFitAbortMap,
  publishAutoFitProgress,
} = require("./audioHelpers");
const { registerSegmentSpeedRoutes } = require("./audioSegmentSpeedRoutes");
const {
  createAllowedAutoFitAudioPathChecker,
  buildAutoFitWorkItems,
  probeAutoFitDurationsInParallel,
  findTooLongAutoFitItems,
  shortenTooLongAutoFitSegments,
  runTwoStageAutoFitPass,
} = require("./audioAutoFitHandler");
const {
  buildAutoFitMediaScope,
  persistAutoFitSegmentsLocked,
  resyncAutoFitMasterNarration,
  scheduleBackgroundAutoFitMasterNarration,
} = require("./audioAutoFitPersistence");

async function persistAutoFitRuntimeState(seriesId, episodeId, state) {
  if (!seriesId || !episodeId) return;
  try {
    await withSeriesMetadataLock(seriesId, () => updateEpisodeMetadataAsync(seriesId, episodeId, (latestEp) => {
      latestEp.autoFitRuntime = {
        status: state.status,
        progress: Number(state.progress) || 0,
        current: Number(state.current) || 0,
        total: Number(state.total) || 0,
        fittedCount: Number(state.fittedCount) || 0,
        message: state.message || "",
        updatedAt: Date.now(),
      };
      return true;
    }, { skipDiskHydration: true, skipNormalize: true }));
  } catch (error) {
    console.warn(`[Auto-Fit Speed] Could not persist runtime state: ${error.message}`);
  }
}

function getAutoFitRuntimeState(ep) {
  const state = ep?.autoFitRuntime;
  if (!state || !["running", "recovering", "completed", "cancelled", "error"].includes(state.status)) return null;
  return {
    status: state.status === "running" ? "recovering" : state.status,
    progress: Number(state.progress) || 0,
    current: Number(state.current) || 0,
    total: Number(state.total) || 0,
    fittedCount: Number(state.fittedCount) || 0,
    message: state.status === "running"
      ? "Auto-Fit ត្រូវបានផ្អាកដោយ backend restart — សូមដំណើរការ Auto-Fit ម្តងទៀត"
      : (state.message || ""),
    logs: [],
  };
}

function recordAutoFitCancellation(progressKey, seriesId, episodeId, processedCount, totalSegments, fittedCount) {
  autoFitAbortMap.delete(progressKey);
  const cancelLogs = autoFitProgressMap.get(progressKey)?.logs || [];
  cancelLogs.push({ time: new Date().toLocaleTimeString(), message: "🛑 បានបញ្ឈប់ Auto-Fit ដោយអ្នកប្រើប្រាស់" });
  const cancellationState = {
    status: "cancelled",
    progress: 0,
    current: processedCount,
    total: totalSegments,
    fittedCount,
    message: "🛑 បានបញ្ឈប់ Auto-Fit",
  };
  autoFitProgressMap.set(progressKey, {
    ...cancellationState,
    logs: cancelLogs,
  });
  void persistAutoFitRuntimeState(seriesId, episodeId, cancellationState);
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));
}

async function resolveAutoFitInput(seriesId, episodeId, clientSegments) {
  if (!seriesId) return { status: 400, error: "seriesId is required" };
  let ep = episodeId !== undefined && episodeId !== null
    ? await readEpisodeMetadataAsync(seriesId, episodeId, { skipDiskHydration: true })
    : null;
  if (!ep) {
    const manifest = await readSeriesManifestAsync(seriesId);
    if (!manifest) return { status: 404, error: `Series not found: ${seriesId}` };
    const matched = (manifest.episodes || []).find(
      (e) => String(e.id) === String(episodeId) || Number(e.episodeNumber) === Number(episodeId)
    );
    if (matched) {
      ep = (await readEpisodeMetadataAsync(seriesId, matched.id, { skipDiskHydration: true })) || matched;
    }
  }
  if (!ep) return { status: 404, error: `Episode not found: ${episodeId}` };

  const segments = Array.isArray(clientSegments) && clientSegments.length > 0
    ? clientSegments
    : (ep.scriptData?.segments || []);
  if (!Array.isArray(segments) || segments.length === 0) {
    return { status: 400, error: "No segments found to auto-fit" };
  }
  return { ep, segments };
}

async function initAutoFitProgressState(progressKey, seriesId, episodeId, ep, totalSegments) {
  const runtimeState = {
    status: "running",
    progress: 5,
    current: 0,
    total: totalSegments,
    fittedCount: 0,
    message: `កំពុងវិភាគសំឡេង ${totalSegments} ឃ្លា...`,
  };
  autoFitProgressMap.set(progressKey, {
    ...runtimeState,
    logs: [{
      time: new Date().toLocaleTimeString(),
      message: `⚡ [EP${ep.episodeNumber || ep.id}] ចាប់ផ្តើមវិភាគសំឡេង 2-Stage Auto-Fit (${totalSegments} segments)...`,
    }],
  });
  await persistAutoFitRuntimeState(seriesId, episodeId, runtimeState);
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));
}

async function finalizeAutoFitSuccessResponse(params) {
  const { progressKey, seriesId, episodeId, ep, segments, updatedSegments, placementRes, syncedFullAudioUrl, cappedMaxSpeed } = params;
  const finalLogs = autoFitProgressMap.get(progressKey)?.logs || [];
  const realignSuffix = placementRes.realignedCount > 0 ? ` និងតម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  const bulletSuffix = placementRes.realignedCount > 0 ? ` • តម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  finalLogs.push({
    time: new Date().toLocaleTimeString(),
    message: `✅ Auto-Fit Speed ជោគជ័យ: បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា${realignSuffix} លើ VOICE 1 ដោយគ្មានការជាន់ពាក្យ ឬស៊ីដាច់ពាក្យ`,
  });

  const successState = {
    status: "completed",
    progress: 100,
    current: segments.length,
    total: segments.length,
    fittedCount: placementRes.fittedCount,
    message: `✅ Auto-Fit រួចរាល់: បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា${bulletSuffix}`,
  };
  autoFitProgressMap.set(progressKey, {
    ...successState,
    speedAdjustedCount: placementRes.speedAdjustedCount,
    rippledCount: placementRes.rippledCount,
    realignedCount: placementRes.realignedCount,
    message: successState.message,
    logs: finalLogs,
  });
  await persistAutoFitRuntimeState(seriesId, episodeId, successState);
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));

  const noOverlapNote = placementRes.realignedCount > 0 ? ` និងតម្រៀប ${placementRes.realignedCount} ឃ្លាលើ VOICE 1` : "";
  return {
    success: true,
    fittedCount: placementRes.fittedCount,
    speedAdjustedCount: placementRes.speedAdjustedCount,
    rippledCount: placementRes.rippledCount,
    realignedCount: placementRes.realignedCount,
    leftShiftedCount: placementRes.leftShiftedCount,
    rightNudgedCount: placementRes.rightNudgedCount,
    remainingOverlapsCount: placementRes.remainingOverlapsCount,
    fullAudioUrl: syncedFullAudioUrl || ep.fullAudioUrl || null,
    totalCount: segments.length,
    segments: updatedSegments,
    logs: finalLogs,
    message: `⚡ បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា (1.0x - ${cappedMaxSpeed.toFixed(2)}x)${noOverlapNote} មិនជាន់ពាក្យ មិនស៊ីដាច់ពាក្យ!`,
  };
}

function recordAutoFitFailure(progressKey, seriesId, episodeId, error) {
  const pEntryErr = autoFitProgressMap.get(progressKey);
  if (!pEntryErr) return;
  pEntryErr.status = "error";
  pEntryErr.error = error.message;
  pEntryErr.logs.push({ time: new Date().toLocaleTimeString(), message: `❌ បរាជ័យ: ${error.message}` });
  void persistAutoFitRuntimeState(seriesId, episodeId, {
    status: "error",
    progress: pEntryErr.progress,
    current: pEntryErr.current,
    total: pEntryErr.total,
    fittedCount: pEntryErr.fittedCount,
    message: error.message,
  });
  publishAutoFitProgress(seriesId, episodeId, pEntryErr);
}

function shouldResyncAutoFitMaster(ep, anyChanged) {
  if (anyChanged || ep.audioOutdated || ep.isAudioOutdated) return true;
  return !(ep.fullAudioUrl && ep.fullAudioPath && fs.existsSync(ep.fullAudioPath));
}

function resolveEpisodeTotalDuration(reqBody, ep) {
  const candidates = [
    reqBody?.totalDuration,
    ep.duration,
    ep.videoDuration,
    ep.videoMetadata?.duration,
    ep.video?.duration,
  ];
  for (const cand of candidates) {
    const num = Number(cand);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

async function persistAndSyncAutoFitResult({
  reqBody,
  ep,
  seriesId,
  episodeId,
  placementRes,
  targetSet,
  fitTs,
  progressKey,
  abortState = null,
}) {
  if (abortState?.aborted) {
    return { updatedSegments: placementRes.segments, syncedFullAudioUrl: null, masterSyncPending: false, aborted: true };
  }
  const anyChanged = placementRes.changedCount > 0 || placementRes.fittedCount > 0 || placementRes.realignedCount > 0;
  const needsMasterResync = shouldResyncAutoFitMaster(ep, anyChanged);
  const runMasterSyncBlocking = reqBody?.syncMasterBlocking === true ||
    (reqBody?.syncMasterBlocking !== false && placementRes.segments.length <= 15);
  let syncedFullAudioUrl = null;
  let syncedFullAudioPath = null;
  let masterSyncPending = false;

  if (needsMasterResync && !runMasterSyncBlocking && !abortState?.aborted) {
    const scheduled = scheduleBackgroundAutoFitMasterNarration(seriesId, episodeId, placementRes.segments, fitTs, progressKey);
    syncedFullAudioUrl = scheduled.fullAudioUrl;
    syncedFullAudioPath = scheduled.fullAudioPath || null;
    masterSyncPending = Boolean(scheduled.backgroundPending);
  }

  const updatedSegments = await persistAutoFitSegmentsLocked(seriesId, episodeId, placementRes.segments, anyChanged, {
    targetSet,
    fullAudioUrl: syncedFullAudioUrl,
    fullAudioPath: syncedFullAudioPath,
    clearAudioOutdated: Boolean(needsMasterResync && syncedFullAudioUrl),
    abortState,
  });

  if (needsMasterResync && runMasterSyncBlocking && !abortState?.aborted) {
    syncedFullAudioUrl = await resyncAutoFitMasterNarration(seriesId, episodeId, updatedSegments, fitTs, progressKey);
  }
  return { updatedSegments, syncedFullAudioUrl, masterSyncPending, aborted: Boolean(abortState?.aborted) };
}

async function handleAutoFitSpeed(req, res) {
  const { seriesId, episodeId, maxSpeed = MAX_NATURAL_SPEED, targetSegmentIds = null, segments: clientSegments = null } = req.body;
  const cappedMaxSpeed = Math.min(MAX_NATURAL_SPEED, Math.max(1.0, Number(maxSpeed) || MAX_NATURAL_SPEED));
  const progressKey = `${seriesId}:${episodeId}`;
  const abortState = { aborted: false };
  const onResClose = () => {
    if (!res.writableEnded) {
      abortState.aborted = true;
    }
  };
  if (typeof res.on === "function") {
    res.on("close", onResClose);
  }

  try {
    const resolved = await resolveAutoFitInput(seriesId, episodeId, clientSegments);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });
    const { ep, segments } = resolved;

    await initAutoFitProgressState(progressKey, seriesId, episodeId, ep, segments.length);
    const targetSet = Array.isArray(targetSegmentIds) && targetSegmentIds.length > 0 ? new Set(targetSegmentIds.map(String)) : null;
    autoFitAbortMap.set(progressKey, abortState);

    const fitTs = Date.now();
    const resolvedEpisodeId = ep.id || episodeId;
    const mediaScope = buildAutoFitMediaScope(seriesId, resolvedEpisodeId);
    const isAllowedAutoFitAudioPath = createAllowedAutoFitAudioPathChecker(seriesId, resolvedEpisodeId);
    const workItems = buildAutoFitWorkItems([...segments], targetSet, isAllowedAutoFitAudioPath, mediaScope);

    const probedMap = await probeAutoFitDurationsInParallel(workItems, abortState, isAllowedAutoFitAudioPath, mediaScope);
    if (abortState.aborted) {
      recordAutoFitCancellation(progressKey, seriesId, episodeId, probedMap.size, segments.length, 0);
      return res.writableEnded || res.destroyed
        ? undefined
        : res.status(499).json({ success: false, cancelled: true, error: "Cancelled by user" });
    }

    const fitSegments = [...segments];
    const tooLongItems = findTooLongAutoFitItems(workItems, probedMap, cappedMaxSpeed);
    if (tooLongItems.length > 0) {
      let aiClient = null;
      try { aiClient = getGeminiClient(); } catch (_e) { aiClient = null; }
      const paths = ensureProjectDirs(seriesId, resolvedEpisodeId, seriesId);
      const regenerated = await shortenTooLongAutoFitSegments(fitSegments, tooLongItems, probedMap, {
        shortenFn: autoShortenOverflowingSegments,
        aiClient,
        audioDir: paths?.audioDir,
        cap: cappedMaxSpeed,
        ttsOptions: { seriesId, episodeId: resolvedEpisodeId, autoShortenTimeoutMs: 20000 },
      });
      if (regenerated.length > 0) {
        const redo = buildAutoFitWorkItems(fitSegments, new Set(regenerated.map((i) => String(fitSegments[i].id ?? i))), isAllowedAutoFitAudioPath, mediaScope);
        const reProbed = await probeAutoFitDurationsInParallel(redo, abortState, isAllowedAutoFitAudioPath, mediaScope);
        for (const [k, v] of reProbed) probedMap.set(k, v);
      }
    }

    const placementRes = runTwoStageAutoFitPass(fitSegments, probedMap, {
      cappedMaxSpeed,
      targetSet,
      fitTs,
      progressKey,
      seriesId,
      episodeId,
      totalDuration: resolveEpisodeTotalDuration(req.body, ep),
    });
    const { updatedSegments, syncedFullAudioUrl, masterSyncPending, aborted } = await persistAndSyncAutoFitResult({
      reqBody: req.body,
      ep,
      seriesId,
      episodeId,
      placementRes,
      targetSet,
      fitTs,
      progressKey,
      abortState,
    });
    if (aborted || abortState.aborted) {
      recordAutoFitCancellation(progressKey, seriesId, episodeId, segments.length, segments.length, placementRes.fittedCount);
      return res.writableEnded || res.destroyed
        ? undefined
        : res.status(499).json({ success: false, cancelled: true, error: "Cancelled by user" });
    }

    return res.json({
      ...(await finalizeAutoFitSuccessResponse({
        progressKey, seriesId, episodeId, ep, segments, updatedSegments, placementRes, syncedFullAudioUrl, cappedMaxSpeed,
      })),
      masterSyncPending,
    });
  } catch (error) {
    console.error("[Auto-Fit Speed] Error:", error);
    recordAutoFitFailure(progressKey, seriesId, episodeId, error);
    return res.writableEnded || res.destroyed
      ? undefined
      : res.status(500).json({ success: false, error: error.message || "Failed to auto-fit speed" });
  } finally {
    if (typeof res.removeListener === "function") {
      res.removeListener("close", onResClose);
    }
    if (autoFitAbortMap.get(progressKey) === abortState) {
      autoFitAbortMap.delete(progressKey);
    }
  }
}

async function handleAutoFitProgress(req, res) {
  try {
    const { seriesId, episodeId } = req.query;
    const progressKey = `${seriesId}:${episodeId}`;
    let entry = autoFitProgressMap.get(progressKey);
    if (!entry && seriesId && episodeId) {
      const ep = await readEpisodeMetadataAsync(seriesId, episodeId, { skipDiskHydration: true });
      const persisted = getAutoFitRuntimeState(ep);
      if (persisted) {
        entry = persisted;
        autoFitProgressMap.set(progressKey, entry);
      }
    }
    entry ||= {
      status: "idle",
      progress: 0,
      current: 0,
      total: 0,
      fittedCount: 0,
      message: "",
      logs: [],
    };
    return res.json({ success: true, ...entry });
  } catch (_err) {
    return res.json({ success: true, status: "idle", progress: 0, logs: [] });
  }
}

function handleAutoFitKill(req, res) {
  try {
    const { seriesId, episodeId } = req.body || {};
    let cancelled = 0;
    if (seriesId && episodeId) {
      const st = autoFitAbortMap.get(`${seriesId}:${episodeId}`);
      if (st) {
        st.aborted = true;
        cancelled++;
      }
    } else if (seriesId) {
      for (const [k, st] of autoFitAbortMap.entries()) {
        if (k.startsWith(`${seriesId}:`)) {
          st.aborted = true;
          cancelled++;
        }
      }
    }
    return res.json({ success: true, cancelled });
  } catch (_err) {
    return res.json({ success: true, cancelled: 0 });
  }
}

function registerAudioSpeedAndAutoFitRoutes(router) {
  registerSegmentSpeedRoutes(router);
  router.post(["/audio/autofit-speed", "/autofit-speed"], handleAutoFitSpeed);
  router.get(["/audio/autofit-progress", "/autofit-progress"], handleAutoFitProgress);
  router.post(["/audio/autofit-kill", "/autofit-kill"], handleAutoFitKill);
}

module.exports = {
  registerAudioSpeedAndAutoFitRoutes,
};
