const { hasSlotLockedVoice } = require("../../services/ffmpeg/autoFitSlotAudio");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  ensureProjectDirs,
  resolveMediaFileAsync,
} = require("../../utils/pathUtils");
const { isAudioRefForEpisode } = require("../../services/episode/episodeAudioPreserve");
const { isSegmentMuted } = require("../../models/segmentModel");
const { SUPPORTED_VOICES, getSupportedVoices, computeMasterAudioSignature } = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { createSynchronizedNarrationAudio, parseTimeToSec } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
const {
  getUploadsDir,
  activeSyncJobs,
  extractSeriesEpisodeFromSegments,
  firstTruthy,
} = require("./audioHelpers");
const { runWithGlobalMasterSyncSlot } = require("./ttsBatchPersistence");

function resolveSyncSegmentStartSec(seg, idx) {
  if (typeof seg.audioStartSec === "number" && !isNaN(seg.audioStartSec)) return seg.audioStartSec;
  if (typeof seg.startSec === "number" && !isNaN(seg.startSec)) return seg.startSec;
  return parseTimeToSec(seg.audioStart ?? seg.start, idx * 4);
}

async function resolveSingleSyncableSegment(seg, idx, scope = {}) {
  const { seriesId = null, episodeId = null } = scope || {};
  if ((seg.audioUrl && !isAudioRefForEpisode(seg.audioUrl, episodeId, seriesId)) ||
      (seg.audioPath && !isAudioRefForEpisode(seg.audioPath, episodeId, seriesId))) {
    return null;
  }
  const mediaRef = firstTruthy(seg.audioPath, seg.audioUrl, seg.audioFile);
  const foundAudioPath = await resolveMediaFileAsync(mediaRef, { seriesId, episodeId });
  if (!foundAudioPath || !isAudioRefForEpisode(foundAudioPath, episodeId, seriesId)) return null;
  try {
    const audioStat = await fs.promises.stat(foundAudioPath);
    if (!audioStat.isFile() || audioStat.size < 512) {
      if (audioStat.isFile() && audioStat.size < 512) {
        console.warn(`[Sync Audio] Skipping empty/corrupt audio file (${audioStat.size} bytes): ${foundAudioPath}`);
      }
      return null;
    }
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
  const secVal = resolveSyncSegmentStartSec(seg, idx);
  return {
    ...seg,
    audioPath: foundAudioPath,
    audioStartSec: secVal,
    startSec: seg.startSec ?? secVal,
    endSec: typeof seg.endSec === "number" && Number.isFinite(seg.endSec) ? seg.endSec : undefined,
    renderedEnd: typeof seg.renderedEnd === "number" && Number.isFinite(seg.renderedEnd) ? seg.renderedEnd : undefined,
    audioEndSec: typeof seg.audioEndSec === "number" ? seg.audioEndSec : undefined,
    audioDurationSec: firstTruthy(seg.audioDurationSec, seg.audioDuration, 2.5),
    finalAudioDuration: typeof seg.finalAudioDuration === "number" && Number.isFinite(seg.finalAudioDuration) ? seg.finalAudioDuration : undefined,
    audioOffset: typeof seg.audioOffset === "number" && !isNaN(seg.audioOffset) ? seg.audioOffset : 0,
    audioTrimmed: Boolean(seg.audioTrimmed),
    userTrimmed: Boolean(seg.userTrimmed),
    audioTrimEndSec: typeof seg.audioTrimEndSec === "number" && Number.isFinite(seg.audioTrimEndSec) ? seg.audioTrimEndSec : undefined,
    speed: seg.speed ?? undefined,
    appliedSpeed: typeof seg.appliedSpeed === "number" && Number.isFinite(seg.appliedSpeed) ? seg.appliedSpeed : undefined,
    audioFileSpeed: typeof seg.audioFileSpeed === "number" && Number.isFinite(seg.audioFileSpeed) ? seg.audioFileSpeed : undefined,
  };
}

function buildSyncFingerprint(syncSegs) {
  return crypto.createHash("sha256")
    .update(JSON.stringify(syncSegs.map((s) => ({
      v: "v2_clamp",
      id: s.id,
      t: s.audioStartSec,
      end: typeof s.endSec === "number" && Number.isFinite(s.endSec) ? s.endSec : null,
      rend: typeof s.renderedEnd === "number" && Number.isFinite(s.renderedEnd) ? s.renderedEnd : null,
      e: s.audioEndSec,
      dur: s.audioDurationSec,
      fdur: s.finalAudioDuration ?? null,
      trimmed: Boolean(s.audioTrimmed),
      utrimmed: Boolean(s.userTrimmed),
      te: s.audioTrimEndSec ?? s.trimEnd ?? null,
      p: s.audioPath,
      d: s.deliveryType || "out_loud",
      eff: s.audioEffect || "none",
      ec: s.effectConfig || null,
      sp: s.speed ?? null,
      asp: s.appliedSpeed ?? null,
      fsp: s.audioFileSpeed ?? null,
      off: s.audioOffset ?? 0,
    }))))
    .digest("hex")
    .slice(0, 16);
}

function buildSegmentLookupMaps(segments) {
  const byUid = new Map();
  const byId = new Map();
  for (const seg of segments) {
    if (!seg) continue;
    if (seg._uid) byUid.set(String(seg._uid), seg);
    if (seg.id !== undefined && seg.id !== null) byId.set(String(seg.id), seg);
    else if (seg.segmentId !== undefined && seg.segmentId !== null) byId.set(String(seg.segmentId), seg);
  }
  return { byUid, byId };
}

function pickNumberField(updatedVal, existingVal) {
  return typeof updatedVal === "number" ? updatedVal : existingVal;
}

function pickDefinedField(updatedVal, existingVal) {
  return updatedVal !== undefined ? updatedVal : existingVal;
}

function mergeSyncedSegmentFields(existing, updated) {
  const nextTrackRow = typeof updated.trackRow === "number"
    ? updated.trackRow
    : (typeof existing.trackRow === "number" ? existing.trackRow : 0);
  const merged = {
    ...existing,
    startSec: pickNumberField(updated.startSec, existing.startSec),
    endSec: pickNumberField(updated.endSec, existing.endSec),
    duration: pickNumberField(updated.duration, existing.duration),
    audioStartSec: pickNumberField(updated.audioStartSec, existing.audioStartSec),
    audioEndSec: pickNumberField(updated.audioEndSec, existing.audioEndSec),
    audioDurationSec: pickNumberField(updated.audioDurationSec, existing.audioDurationSec),
    audioDuration: pickNumberField(updated.audioDuration, existing.audioDuration),
    finalAudioDuration: pickNumberField(updated.finalAudioDuration, existing.finalAudioDuration),
    audioOffset: pickNumberField(updated.audioOffset, existing.audioOffset),
    audioTrimStartSec: pickNumberField(updated.audioTrimStartSec, existing.audioTrimStartSec),
    audioTrimEndSec: pickNumberField(updated.audioTrimEndSec, existing.audioTrimEndSec),
    renderedEnd: pickNumberField(updated.renderedEnd, existing.renderedEnd),
    speed: pickDefinedField(updated.speed, existing.speed),
    appliedSpeed: pickNumberField(updated.appliedSpeed, existing.appliedSpeed),
    audioFileSpeed: pickNumberField(updated.audioFileSpeed, existing.audioFileSpeed),
    audioFileDurationSec: pickNumberField(updated.audioFileDurationSec, existing.audioFileDurationSec),
    baseAudioDurationSec: pickNumberField(updated.baseAudioDurationSec, existing.baseAudioDurationSec),
    rawAudioDurationSec: pickNumberField(updated.rawAudioDurationSec, existing.rawAudioDurationSec),
    naturalAudioDuration: pickNumberField(updated.naturalAudioDuration, existing.naturalAudioDuration),
    rawAudioDur: pickNumberField(updated.rawAudioDur, existing.rawAudioDur),
    originalAudioDuration: pickNumberField(updated.originalAudioDuration, existing.originalAudioDuration),
    sourceStartSec: pickNumberField(updated.sourceStartSec, existing.sourceStartSec),
    sourceEndSec: pickNumberField(updated.sourceEndSec, existing.sourceEndSec),
    start: pickDefinedField(updated.start, existing.start),
    end: pickDefinedField(updated.end, existing.end),
    startTime: pickDefinedField(updated.startTime, existing.startTime),
    endTime: pickDefinedField(updated.endTime, existing.endTime),
    audioStart: pickDefinedField(updated.audioStart, existing.audioStart),
    audioEnd: pickDefinedField(updated.audioEnd, existing.audioEnd),
    trackRow: nextTrackRow,
    trackId: updated.trackId || `voice-${nextTrackRow + 1}`,
    subTrackRow: pickNumberField(updated.subTrackRow, existing.subTrackRow),
    subTrackId: pickDefinedField(updated.subTrackId, existing.subTrackId),
    audioTrimmed: Boolean(updated.audioTrimmed),
    userTrimmed: updated.userTrimmed !== undefined ? Boolean(updated.userTrimmed) : existing.userTrimmed,
    audioOverrun: Boolean(updated.audioOverrun),
    userShifted: Boolean(updated.userShifted),
    deliveryType: pickDefinedField(updated.deliveryType, existing.deliveryType),
    audioEffect: pickDefinedField(updated.audioEffect, existing.audioEffect),
    effectConfig: pickDefinedField(updated.effectConfig, existing.effectConfig),
    effectConfigKey: pickDefinedField(updated.effectConfigKey, existing.effectConfigKey),
    deliveryOverride: pickDefinedField(updated.deliveryOverride, existing.deliveryOverride),
    deliveryConfidence: pickDefinedField(updated.deliveryConfidence, existing.deliveryConfidence),
    deliveryReviewNeeded: pickDefinedField(updated.deliveryReviewNeeded, existing.deliveryReviewNeeded),
  };
  if (updated.overrunRatio !== undefined) merged.overrunRatio = updated.overrunRatio;
  else delete merged.overrunRatio;
  return merged;
}

async function persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments) {
  if (!cleanSeries || !cleanEpisode) return;
  try {
    const seriesJsonPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    await withSeriesMetadataLock(cleanSeries, async () => {
      try {
        await fs.promises.access(seriesJsonPath);
      } catch (err) {
        if (err.code === "ENOENT") return;
        throw err;
      }
      await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (targetEp) => {
        if (!targetEp?.scriptData || !Array.isArray(targetEp.scriptData.segments)) return false;

        const { byUid, byId } = buildSegmentLookupMaps(segments);
        targetEp.scriptData.segments = targetEp.scriptData.segments.map((s, idx) => {
          const updated = (s._uid && byUid.get(String(s._uid))) || byId.get(String(s.id ?? s.segmentId ?? (idx + 1)));
          return updated ? mergeSyncedSegmentFields(s, updated) : s;
        });

        targetEp.scriptData.updatedAt = Date.now();
        console.log(`[Sync Audio] ✅ Auto-persisted ${segments.length} synced segments to episode-data.json for ${cleanSeries} [${cleanEpisode}]`);
        return true;
      }, { skipDiskHydration: true, skipNormalize: true });
    });
  } catch (saveErr) {
    console.warn("[Sync Audio] Could not auto-persist synced segments to episode-data.json:", saveErr.message);
  }
}

async function isMasterSyncCacheHit(fullAudioPath, metaPath, fingerprint) {
  try {
    await fs.promises.access(fullAudioPath);
    const existingMeta = JSON.parse(await fs.promises.readFile(metaPath, "utf8"));
    return Boolean(existingMeta && existingMeta.fingerprint === fingerprint);
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
    return false;
  }
}

async function writeMasterSyncSidecar(metaPath, payload) {
  try {
    await fs.promises.writeFile(metaPath, JSON.stringify(payload, null, 2), "utf8");
  } catch (_err) {
    // Non-fatal sidecar write failure
  }
}

function resolveSyncDirectories(reqBody, segments) {
  const { projectName, videoId, episodeId, seriesId } = reqBody;
  const { extractedSeries, extractedEpisode } = extractSeriesEpisodeFromSegments(null, segments);
  const rawEpisodeId = firstTruthy(episodeId, extractedEpisode) || null;
  const rawSeriesId = firstTruthy(seriesId, extractedSeries) || null;
  const videoFallback = videoId ? path.basename(videoId, path.extname(videoId)).replace(/_source$/, "") : null;
  const rawProjectName = firstTruthy(projectName, videoFallback, extractedSeries, "drama_project");
  return ensureProjectDirs(rawProjectName, rawEpisodeId, rawSeriesId);
}

async function unlinkIfPresent(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

const latestSyncSeqByPath = new Map();

function buildSyncBaseResponse({ cleanSeries, cleanEpisode, relAudioUrl, fullAudioPath, fingerprint }) {
  return {
    success: true,
    projectName: cleanSeries,
    seriesId: cleanSeries,
    episodeId: cleanEpisode,
    fullAudioUrl: relAudioUrl,
    fullAudioPath,
    fingerprint,
  };
}

function registerClientDisconnectTracker(res) {
  let disconnected = false;
  const onClose = () => {
    if (!res.writableEnded) disconnected = true;
  };
  if (typeof res.on === "function") {
    res.on("close", onClose);
  }
  return {
    isDisconnected: () => disconnected,
    cleanup: () => {
      if (typeof res.off === "function") res.off("close", onClose);
      else if (typeof res.removeListener === "function") res.removeListener("close", onClose);
    },
  };
}

async function handleSyncAudio(req, res) {
  const tracker = registerClientDisconnectTracker(res);
  try {
    const { segments = [] } = req.body;
    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({ error: "Segments array is required" });
    }

    const { audioDir, cleanName, cleanSeries, cleanEpisode, isEpisode } = resolveSyncDirectories(req.body, segments);
    const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanName}_narration_khmer.mp3`;
    const fullAudioPath = path.join(audioDir, fullAudioFilename);
    const epTag = cleanEpisode ? ` [Episode: ${cleanEpisode}]` : "";

    // Monotonic per-episode sequence: latest-wins coalescing prevents stale queued edits
    // from spawning redundant 10-thread FFmpeg renders or overwriting newer episode metadata.
    const reqSeq = (latestSyncSeqByPath.get(fullAudioPath) || 0) + 1;
    latestSyncSeqByPath.set(fullAudioPath, reqSeq);
    const isSuperseded = () =>
      tracker.isDisconnected() || latestSyncSeqByPath.get(fullAudioPath) !== reqSeq;

    const activeSegments = segments.filter((s) => !shouldSkipNonSpeechTts(s) && !isSegmentMuted(s));
    const syncScope = { seriesId: cleanSeries, episodeId: isEpisode ? cleanEpisode : null };
    const syncSegs = (await Promise.all(activeSegments.map((s, idx) => resolveSingleSyncableSegment(s, idx, syncScope)))).filter(Boolean);

    if (isSuperseded()) {
      return tracker.isDisconnected()
        ? undefined
        : res.json({ success: true, superseded: true, fullAudioUrl: null, fullAudioPath: null });
    }

    const strictSlots = hasSlotLockedVoice(activeSegments);
    if (strictSlots && activeSegments.length !== syncSegs.length) {
      return res.status(409).json({ error: "Auto-Fit review required: missing voice audio", fullAudioUrl: null });
    }
    if (syncSegs.length === 0) {
      const existingSync = activeSyncJobs.get(fullAudioPath);
      if (existingSync?.promise) {
        try { await existingSync.promise; } catch (_err) {}
      }
      await Promise.all([
        unlinkIfPresent(fullAudioPath),
        unlinkIfPresent(`${fullAudioPath}.sig`),
        unlinkIfPresent(`${fullAudioPath}.meta.json`),
      ]);
      return res.json({
        success: true,
        projectName: cleanSeries,
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        fullAudioUrl: null,
        fullAudioPath: null,
      });
    }

    const fingerprint = buildSyncFingerprint(syncSegs);
    const metaPath = `${fullAudioPath}.meta.json`;
    const relAudioUrl = isEpisode
      ? `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${fullAudioFilename}`
      : `/uploads/projects/${cleanName}/audio/${fullAudioFilename}`;
    const baseResponse = buildSyncBaseResponse({
      cleanSeries, cleanEpisode, relAudioUrl, fullAudioPath, fingerprint,
    });

    if (!strictSlots && await isMasterSyncCacheHit(fullAudioPath, metaPath, fingerprint)) {
      if (isSuperseded()) {
        return tracker.isDisconnected()
          ? undefined
          : res.json({ ...baseResponse, superseded: true, fullAudioUrl: null });
      }
      console.log(`[Sync Audio] ✨ Cache hit for ${cleanSeries}${epTag}/audio (Fingerprint: ${fingerprint}). Skipping re-render.`);
      await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
      return res.json({ ...baseResponse, cached: true });
    }

    while (activeSyncJobs.has(fullAudioPath)) {
      const inFlight = activeSyncJobs.get(fullAudioPath);
      console.log(`[Sync Audio] ⏳ Joining in-flight sync for ${fullAudioPath}...`);
      try {
        await inFlight.promise;
      } catch (_inFlightErr) {
        // Let the latest surviving caller re-evaluate cache / run fresh sync if previous job failed
      }
      if (isSuperseded()) {
        console.log(`[Sync Audio] ⏭️ Skipping superseded sync #${reqSeq} for ${cleanSeries}${epTag} (newer request active).`);
        return tracker.isDisconnected()
          ? undefined
          : res.json({ ...baseResponse, superseded: true, fullAudioUrl: null });
      }
      if (!strictSlots && inFlight.fingerprint === fingerprint && await isMasterSyncCacheHit(fullAudioPath, metaPath, fingerprint)) {
        await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
        return res.json({ ...baseResponse, coalesced: true });
      }
      if (!strictSlots && await isMasterSyncCacheHit(fullAudioPath, metaPath, fingerprint)) {
        await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
        return res.json({ ...baseResponse, cached: true });
      }
    }

    if (isSuperseded()) {
      return tracker.isDisconnected()
        ? undefined
        : res.json({ ...baseResponse, superseded: true, fullAudioUrl: null });
    }

    // Claim the single-flight lock SYNCHRONOUSLY before ANY await (including metadata persist)
    // so waking waiters can NEVER race into parallel FFmpeg master-sync runs (thundering herd).
    const syncPromise = (async () => {
      await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
      if (isSuperseded()) return { superseded: true };
      const ranSync = await runWithGlobalMasterSyncSlot(async () => {
        if (isSuperseded()) return false;
        console.log(`[Sync Audio] Re-syncing ${syncSegs.length} audio clips in ${cleanSeries}${epTag}/audio (Fingerprint: ${fingerprint})...`);
        await createSynchronizedNarrationAudio(syncSegs, fullAudioPath);
        return true;
      });
      if (!ranSync || isSuperseded()) return { superseded: true };
      const masterSig = computeMasterAudioSignature(syncSegs);
      if (masterSig) {
        try {
          await fs.promises.writeFile(`${fullAudioPath}.sig`, masterSig, "utf8");
        } catch (_err) {}
      }
      await writeMasterSyncSidecar(metaPath, {
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        isEpisode,
        fingerprint,
        masterAudioSignature: masterSig || null,
        segmentCount: syncSegs.length,
        syncedAt: Date.now(),
      });
      return { superseded: false };
    })();

    const syncEntry = { promise: syncPromise, fingerprint, seq: reqSeq };
    activeSyncJobs.set(fullAudioPath, syncEntry);
    let outcome = null;
    try {
      outcome = await syncPromise;
    } finally {
      if (activeSyncJobs.get(fullAudioPath) === syncEntry) {
        activeSyncJobs.delete(fullAudioPath);
      }
    }

    if (tracker.isDisconnected()) return undefined;
    if (outcome?.superseded) {
      return res.json({ ...baseResponse, superseded: true, fullAudioUrl: null });
    }
    return res.json(baseResponse);
  } catch (error) {
    if (tracker.isDisconnected() || res.headersSent) return undefined;
    console.error("Audio sync error:", error);
    return res.status(500).json({ error: error.message || "Failed to re-sync timeline audio" });
  } finally {
    tracker.cleanup();
  }
}

function registerAudioWaveformAndSyncRoutes(router) {
  router.get("/voices", (_req, res) => {
    res.json({ success: true, voices: SUPPORTED_VOICES });
  });

  router.get("/tts/voices", (_req, res) => {
    res.json({ success: true, ...getSupportedVoices() });
  });

  router.post("/sync-audio", handleSyncAudio);
}

module.exports = {
  registerAudioWaveformAndSyncRoutes,
  mergeSyncedSegmentFields,
};
