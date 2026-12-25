const { AUTOFIT_MAX_SPEED: MAX_NATURAL_SPEED } = require("../../utils/autoFitPlacement");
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
const { persistAutoFitSegmentsLocked, resyncAutoFitMasterNarration } = require("./audioAutoFitPersistence");
const { fitEpisodeVoiceSlots } = require("./fitEpisodeVoiceSlots");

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
        reviewCues: state.reviewCues || [],
        reviewNeeded: Boolean(state.reviewNeeded),
        tooLongCount: Number(state.tooLongCount) || 0,
        remainingOverlapsCount: Number(state.remainingOverlapsCount) || 0,
        shortenedCount: Number(state.shortenedCount) || 0,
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
  if (!state || !["running", "recovering", "completed", "cancelled", "error", "review_needed"].includes(state.status)) return null;
  const needsReview = state.status === "review_needed" || Boolean(state.reviewNeeded);
  const completedReview = state.status === "review_needed";
  const total = Number(state.total ?? ep.scriptData?.segments?.length) || 0;
  const reviewCues = state.reviewCues || [];
  return {
    status: completedReview ? "completed" : state.status === "running" ? "recovering" : state.status,
    progress: completedReview ? 100 : Number(state.progress) || 0,
    current: completedReview ? total : Number(state.current) || 0,
    total,
    fittedCount: Number(state.fittedCount) || 0,
    reviewCues,
    reviewNeeded: needsReview,
    tooLongCount: Number(state.tooLongCount) || 0,
    remainingOverlapsCount: Number(state.remainingOverlapsCount) || 0,
    shortenedCount: Number(state.shortenedCount) || 0,
    message: state.status === "running"
      ? "Auto-Fit ត្រូវបានផ្អាកដោយ backend restart — សូមដំណើរការ Auto-Fit ម្តងទៀត"
      : (state.message || (needsReview ? formatReviewMessage(reviewCues) : "")),
    logs: [],
  };
}

function formatReviewMessage(cues) {
  const details = cues.map(c => "#" + c.id + " " + (c.reasons || []).join("+")).join(", ");
  return `⚠ Auto-Fit review required: ${details}. Master withheld.`;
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

  let segments = ep.scriptData?.segments || [];
  if (Array.isArray(clientSegments) && clientSegments.length > 0) {
    // Older editors can omit the retry count. Keep the durable budget for the same cue.
    const cueKey = (s, i) => String(s.id ?? s.segmentId ?? s._uid ?? i);
    const stored = new Map(segments.map((s, i) => [cueKey(s, i), s]));
    segments = clientSegments.map((s, i) => {
      const attempts = stored.get(cueKey(s, i))?.autoFitReTtsAttempts;
      return attempts > (Number(s.autoFitReTtsAttempts) || 0) ? { ...s, autoFitReTtsAttempts: attempts } : s;
    });
  }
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
  const { progressKey, seriesId, episodeId, segments, updatedSegments, placementRes, syncedFullAudioUrl, cappedMaxSpeed, shortenedCount = 0 } = params;
  const tooLongCount = Number(placementRes.tooLongCount) || 0;
  const remainingOverlapsCount = Number(placementRes.remainingOverlapsCount) || 0;
  const reviewCues = placementRes.reviewCues;
  const reviewNeeded = reviewCues.length > 0;
  const reviewMessage = formatReviewMessage(reviewCues);
  const finalLogs = autoFitProgressMap.get(progressKey)?.logs || [];
  const realignSuffix = placementRes.realignedCount > 0 ? ` និងតម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  const bulletSuffix = placementRes.realignedCount > 0 ? ` • តម្រៀប ${placementRes.realignedCount} ឃ្លា` : "";
  const shortenedSuffix = shortenedCount > 0 ? ` • កាត់បន្ថយ ${shortenedCount} ឃ្លា` : "";
  finalLogs.push({
    time: new Date().toLocaleTimeString(),
    message: reviewNeeded
      ? reviewMessage
      : `✅ Auto-Fit Speed ជោគជ័យ: បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា${realignSuffix}${shortenedSuffix} លើ VOICE 1 ដោយគ្មានការជាន់ពាក្យ ឬស៊ីដាច់ពាក្យ`,
  });
  const successState = {
    status: "completed",
    progress: 100,
    current: segments.length,
    total: segments.length,
    fittedCount: placementRes.fittedCount,
    reviewNeeded, reviewCues, tooLongCount, remainingOverlapsCount, shortenedCount,
    message: reviewNeeded ? reviewMessage : `✅ Auto-Fit រួចរាល់: បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា${bulletSuffix}${shortenedSuffix}`,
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
    reviewNeeded, reviewCues, tooLongCount, shortenedCount,
    fittedCount: placementRes.fittedCount,
    speedAdjustedCount: placementRes.speedAdjustedCount,
    rippledCount: placementRes.rippledCount,
    realignedCount: placementRes.realignedCount,
    leftShiftedCount: placementRes.leftShiftedCount,
    rightNudgedCount: placementRes.rightNudgedCount,
    remainingOverlapsCount,
    fullAudioUrl: syncedFullAudioUrl,
    totalCount: segments.length,
    segments: updatedSegments,
    logs: finalLogs,
    message: reviewNeeded ? reviewMessage : `⚡ បានពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា (1.0x - ${cappedMaxSpeed.toFixed(2)}x)${noOverlapNote} មិនជាន់ពាក្យ មិនស៊ីដាច់ពាក្យ!`,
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
  const options = { targetSet, invalidateMaster: true, abortState, expectedRevision: Number(ep.scriptData?.updatedAt || 0) };
  const updatedSegments = await persistAutoFitSegmentsLocked(seriesId, episodeId, placementRes.segments, anyChanged || placementRes.reviewCues.length > 0, options);
  // Render only from the merged on-disk selection. Never advertise a pending or stale master.
  let syncedFullAudioUrl = null;
  const masterSyncPending = false;
  if (!placementRes.reviewCues.length && !abortState?.aborted) {
    syncedFullAudioUrl = await resyncAutoFitMasterNarration(seriesId, episodeId, updatedSegments, fitTs, progressKey,
      undefined, { expectedRevision: options.persistedRevision, abortState });
    if (!syncedFullAudioUrl) throw new Error("Auto-Fit master was not verified; review the current voice files.");
  }
  return { updatedSegments, syncedFullAudioUrl, masterSyncPending, aborted: Boolean(abortState?.aborted) };
}

async function handleAutoFitSpeed(req, res) {
  const { seriesId, episodeId, maxSpeed = MAX_NATURAL_SPEED, targetSegmentIds = null, segments: clientSegments = null } = req.body;
  const cappedMaxSpeed = Math.min(MAX_NATURAL_SPEED, Math.max(1.0, Number(maxSpeed) || MAX_NATURAL_SPEED));
  const progressKey = `${seriesId}:${episodeId}`;
  if (autoFitAbortMap.has(progressKey)) {
    return res.status(409).json({ success: false, error: "Auto-Fit is already running for this episode." });
  }
  const controller = new AbortController();
  const abortState = { get aborted() { return controller.signal.aborted; }, set aborted(value) { if (value) controller.abort(); } };
  const onResClose = () => {
    if (!res.writableEnded) {
      abortState.aborted = true;
    }
  };
  if (typeof res.on === "function") {
    res.on("close", onResClose);
  }

  // Reserve before reading the retry budget so a double click cannot start two shortening runs.
  autoFitAbortMap.set(progressKey, abortState);
  try {
    const resolved = await resolveAutoFitInput(seriesId, episodeId, clientSegments);
    if (resolved.error) return res.status(resolved.status).json({ success: false, error: resolved.error });
    const { ep, segments } = resolved;

    await initAutoFitProgressState(progressKey, seriesId, episodeId, ep, segments.length);
    const targetSet = Array.isArray(targetSegmentIds) && targetSegmentIds.length > 0 ? new Set(targetSegmentIds.map(String)) : null;

    const fitTs = Date.now();
    const resolvedEpisodeId = ep.id || episodeId;
    const { placementRes, shortenedCount } = await fitEpisodeVoiceSlots(segments, {
      seriesId, episodeId: resolvedEpisodeId, cappedMaxSpeed, targetSet, fitTs, progressKey,
      allowShorten: !req.body.disableAiAutoShorten && !req.body.isZeroGemini &&
        req.body.autoShortenOverflow !== false && req.body.enableAiAutoShorten !== false,
      totalDuration: resolveEpisodeTotalDuration(req.body, ep), signal: controller.signal,
    });
    const { updatedSegments, syncedFullAudioUrl, masterSyncPending, aborted } = await persistAndSyncAutoFitResult({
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
        shortenedCount,
      })),
      masterSyncPending,
    });
  } catch (error) {
    if (abortState.aborted) {
      recordAutoFitCancellation(progressKey, seriesId, episodeId, 0, 0, 0);
      return res.destroyed ? undefined : res.status(499).json({ cancelled: true });
    }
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
