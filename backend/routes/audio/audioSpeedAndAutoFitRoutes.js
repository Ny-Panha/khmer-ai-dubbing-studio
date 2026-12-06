const fs = require("fs");
const { resolveAutoFitNoOverlapPlacement } = require("../../utils/autoFitPlacement");
const { getSeriesMetadata } = require("../../services/episodeService");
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
  runAutoFitStretchWorkers,
} = require("./audioAutoFitHandler");
const {
  appendAutoFitProgressLog,
  persistAutoFitSegmentsLocked,
  resyncAutoFitMasterNarration,
} = require("./audioAutoFitPersistence");

function recordAutoFitCancellation(progressKey, seriesId, episodeId, processedCount, totalSegments, fittedCount) {
  autoFitAbortMap.delete(progressKey);
  const cancelLogs = autoFitProgressMap.get(progressKey)?.logs || [];
  cancelLogs.push({ time: new Date().toLocaleTimeString(), message: "🛑 បានបញ្ឈប់ Auto-Fit ដោយអ្នកប្រើប្រាស់" });
  autoFitProgressMap.set(progressKey, {
    status: "cancelled",
    progress: 0,
    current: processedCount,
    total: totalSegments,
    fittedCount,
    message: "🛑 បានបញ្ឈប់ Auto-Fit",
    logs: cancelLogs,
  });
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));
}

function runZeroOverlapPlacementPass(updatedSegments, targetSet, progressKey, seriesId, episodeId) {
  const emptyPlacement = {
    segments: updatedSegments,
    realignedCount: 0,
    leftShiftedCount: 0,
    rightNudgedCount: 0,
    resolvedOverlapsCount: 0,
    remainingOverlapsCount: 0,
  };
  if (targetSet || updatedSegments.length <= 1) return emptyPlacement;

  const placementRes = resolveAutoFitNoOverlapPlacement(updatedSegments, {
    minGapSec: 0.05,
    maxLeftShiftSec: 0.85,
    maxRightShiftSec: 0.45,
  });
  if (placementRes.realignedCount > 0) {
    appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
      progress: 86,
      logMessage: `🎯 Zero-Overlap: តម្រៀប ${placementRes.realignedCount} ឃ្លា (ទាញចូលចន្លោះទំនេរ ${placementRes.leftShiftedCount}, រំកិលស្តាំ ${placementRes.rightNudgedCount}) មិនឱ្យជាន់គ្នាលើ VOICE 1`,
    });
  }
  return placementRes;
}

async function resolveAutoFitInput(seriesId, episodeId, clientSegments) {
  if (!seriesId) return { status: 400, error: "seriesId is required" };
  const seriesData = await getSeriesMetadata(seriesId);
  if (!seriesData) return { status: 404, error: `Series not found: ${seriesId}` };
  const ep = (seriesData.episodes || []).find(
    (e) => String(e.id) === String(episodeId) || Number(e.episodeNumber) === Number(episodeId)
  );
  if (!ep) return { status: 404, error: `Episode not found: ${episodeId}` };

  const segments = Array.isArray(clientSegments) && clientSegments.length > 0
    ? clientSegments
    : (ep.scriptData?.segments || []);
  if (!Array.isArray(segments) || segments.length === 0) {
    return { status: 400, error: "No segments found to auto-fit" };
  }
  return { ep, segments };
}

function initAutoFitProgressState(progressKey, seriesId, episodeId, ep, totalSegments) {
  autoFitProgressMap.set(progressKey, {
    status: "running",
    progress: 5,
    current: 0,
    total: totalSegments,
    fittedCount: 0,
    message: `កំពុងវិភាគសំឡេង ${totalSegments} ឃ្លា...`,
    logs: [{
      time: new Date().toLocaleTimeString(),
      message: `⚡ [EP${ep.episodeNumber || ep.id}] ចាប់ផ្តើមវិភាគសំឡេងដែលវែងលើស (${totalSegments} segments)...`,
    }],
  });
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));
}

function finalizeAutoFitSuccessResponse(params) {
  const { progressKey, seriesId, episodeId, ep, segments, updatedSegments, counters, placementRes, syncedFullAudioUrl, cappedMaxSpeed } = params;
  const finalLogs = autoFitProgressMap.get(progressKey)?.logs || [];
  const realignSuffix = placementRes.realignedCount > 0 ? ` និងតម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  const bulletSuffix = placementRes.realignedCount > 0 ? ` • តម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  finalLogs.push({
    time: new Date().toLocaleTimeString(),
    message: `✅ Auto-Fit Speed ជោគជ័យ: បានពន្លឿន ${counters.fittedCount} ឃ្លា${realignSuffix} ឱ្យ Fit ស្មើនឹង Subtitle ១០០%`,
  });

  autoFitProgressMap.set(progressKey, {
    status: "completed",
    progress: 100,
    current: segments.length,
    total: segments.length,
    fittedCount: counters.fittedCount,
    realignedCount: placementRes.realignedCount,
    message: `✅ Auto-Fit រួចរាល់: បានពន្លឿន ${counters.fittedCount} ឃ្លា${bulletSuffix}`,
    logs: finalLogs,
  });
  publishAutoFitProgress(seriesId, episodeId, autoFitProgressMap.get(progressKey));

  const noOverlapNote = placementRes.realignedCount > 0 ? ` និងតម្រៀប ${placementRes.realignedCount} ឃ្លាមិនឱ្យជាន់គ្នា` : "";
  return {
    success: true,
    fittedCount: counters.fittedCount,
    realignedCount: placementRes.realignedCount,
    leftShiftedCount: placementRes.leftShiftedCount,
    rightNudgedCount: placementRes.rightNudgedCount,
    remainingOverlapsCount: placementRes.remainingOverlapsCount,
    fullAudioUrl: syncedFullAudioUrl || ep.fullAudioUrl || null,
    totalCount: segments.length,
    segments: updatedSegments,
    logs: finalLogs,
    message: `⚡ បានពន្លឿន ${counters.fittedCount} ឃ្លា (1.0x - ${cappedMaxSpeed}x)${noOverlapNote} ឱ្យនិយាយទាន់ និងចប់គ្រប់អក្សរដោយជោគជ័យ!`,
  };
}

function recordAutoFitFailure(progressKey, seriesId, episodeId, error) {
  const pEntryErr = autoFitProgressMap.get(progressKey);
  if (!pEntryErr) return;
  pEntryErr.status = "error";
  pEntryErr.error = error.message;
  pEntryErr.logs.push({ time: new Date().toLocaleTimeString(), message: `❌ បរាជ័យ: ${error.message}` });
  publishAutoFitProgress(seriesId, episodeId, pEntryErr);
}

function shouldResyncAutoFitMaster(ep, anyChanged) {
  if (anyChanged || ep.audioOutdated || ep.isAudioOutdated) return true;
  return !(ep.fullAudioUrl && ep.fullAudioPath && fs.existsSync(ep.fullAudioPath));
}

async function handleAutoFitSpeed(req, res) {
  const { seriesId, episodeId, maxSpeed = 2.0, targetSegmentIds = null, segments: clientSegments = null } = req.body;
  const cappedMaxSpeed = Math.min(2.0, Math.max(1.0, Number(maxSpeed) || 2.0));
  const progressKey = `${seriesId}:${episodeId}`;

  try {
    const resolved = await resolveAutoFitInput(seriesId, episodeId, clientSegments);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });
    const { ep, segments } = resolved;

    initAutoFitProgressState(progressKey, seriesId, episodeId, ep, segments.length);
    const targetSet = Array.isArray(targetSegmentIds) && targetSegmentIds.length > 0 ? new Set(targetSegmentIds.map(String)) : null;
    const abortState = { aborted: false };
    autoFitAbortMap.set(progressKey, abortState);

    const fitTs = Date.now();
    const counters = { fittedCount: 0, clearedFlagCount: 0, processedCount: 0 };
    let updatedSegments = [...segments];
    const isAllowedAutoFitAudioPath = createAllowedAutoFitAudioPathChecker(seriesId, ep.id || episodeId);
    const workItems = buildAutoFitWorkItems(updatedSegments, targetSet, isAllowedAutoFitAudioPath);

    await probeAutoFitDurationsInParallel(workItems, abortState);
    await runAutoFitStretchWorkers(workItems, {
      abortState, cappedMaxSpeed, isAllowedAutoFitAudioPath, fitTs,
      updatedSegments, progressKey, seriesId, episodeId, counters,
    });

    if (abortState.aborted) {
      recordAutoFitCancellation(progressKey, seriesId, episodeId, counters.processedCount, segments.length, counters.fittedCount);
      return res.status(499).json({ success: false, cancelled: true, error: "Cancelled by user" });
    }
    autoFitAbortMap.delete(progressKey);

    const placementRes = runZeroOverlapPlacementPass(updatedSegments, targetSet, progressKey, seriesId, episodeId);
    const anyChanged = counters.fittedCount > 0 || placementRes.realignedCount > 0 || counters.clearedFlagCount > 0;
    updatedSegments = await persistAutoFitSegmentsLocked(seriesId, episodeId, placementRes.segments, anyChanged);
    const syncedFullAudioUrl = shouldResyncAutoFitMaster(ep, anyChanged)
      ? await resyncAutoFitMasterNarration(seriesId, episodeId, updatedSegments, fitTs, progressKey)
      : null;

    return res.json(finalizeAutoFitSuccessResponse({
      progressKey, seriesId, episodeId, ep, segments, updatedSegments, counters, placementRes, syncedFullAudioUrl, cappedMaxSpeed,
    }));
  } catch (error) {
    console.error("[Auto-Fit Speed] Error:", error);
    recordAutoFitFailure(progressKey, seriesId, episodeId, error);
    return res.status(500).json({ success: false, error: error.message || "Failed to auto-fit speed" });
  }
}

function handleAutoFitProgress(req, res) {
  try {
    const { seriesId, episodeId } = req.query;
    const entry = autoFitProgressMap.get(`${seriesId}:${episodeId}`) || {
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
