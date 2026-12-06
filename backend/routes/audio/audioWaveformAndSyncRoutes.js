const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  ensureProjectDirs,
  resolveMediaFileAsync,
} = require("../../utils/pathUtils");
const { isSegmentMuted } = require("../../models/segmentModel");
const { SUPPORTED_VOICES, getSupportedVoices } = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { createSynchronizedNarrationAudio, parseTimeToSec } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateSeriesMetadataAsync } = require("../../services/episodeService");
const {
  getUploadsDir,
  activeSyncJobs,
  extractSeriesEpisodeFromSegments,
  firstTruthy,
} = require("./audioHelpers");

function resolveSyncSegmentStartSec(seg, idx) {
  if (typeof seg.audioStartSec === "number" && !isNaN(seg.audioStartSec)) return seg.audioStartSec;
  if (typeof seg.startSec === "number" && !isNaN(seg.startSec)) return seg.startSec;
  return parseTimeToSec(seg.audioStart ?? seg.start, idx * 4);
}

async function resolveSingleSyncableSegment(seg, idx) {
  const mediaRef = firstTruthy(seg.audioFile, seg.audioPath, seg.audioUrl ? path.basename(seg.audioUrl) : null);
  const foundAudioPath = await resolveMediaFileAsync(mediaRef);
  if (!foundAudioPath) return null;
  try {
    if (!(await fs.promises.stat(foundAudioPath)).isFile()) return null;
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
  const secVal = resolveSyncSegmentStartSec(seg, idx);
  return {
    ...seg,
    audioPath: foundAudioPath,
    audioStartSec: secVal,
    startSec: secVal,
    audioEndSec: typeof seg.audioEndSec === "number" ? seg.audioEndSec : undefined,
    audioDurationSec: firstTruthy(seg.audioDurationSec, seg.audioDuration, 2.5),
    audioOffset: typeof seg.audioOffset === "number" && !isNaN(seg.audioOffset) ? seg.audioOffset : 0,
    audioTrimmed: Boolean(seg.audioTrimmed),
  };
}

function buildSyncFingerprint(syncSegs) {
  return crypto.createHash("sha256")
    .update(JSON.stringify(syncSegs.map((s) => ({
      id: s.id,
      t: s.audioStartSec,
      e: s.audioEndSec,
      dur: s.audioDurationSec,
      trimmed: Boolean(s.audioTrimmed),
      p: s.audioPath,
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
      await updateSeriesMetadataAsync(cleanSeries, (seriesMeta) => {
        const targetEp = (seriesMeta?.episodes || []).find(
          (e) => String(e.id) === String(cleanEpisode) || String(e.episodeNumber) === String(cleanEpisode)
        );
        if (!targetEp?.scriptData || !Array.isArray(targetEp.scriptData.segments)) return false;

        const { byUid, byId } = buildSegmentLookupMaps(segments);
        targetEp.scriptData.segments = targetEp.scriptData.segments.map((s, idx) => {
          const updated = (s._uid && byUid.get(String(s._uid))) || byId.get(String(s.id ?? s.segmentId ?? (idx + 1)));
          return updated ? mergeSyncedSegmentFields(s, updated) : s;
        });

        targetEp.scriptData.updatedAt = Date.now();
        console.log(`[Sync Audio] ✅ Auto-persisted ${segments.length} synced segments to series.json for ${cleanSeries} [${cleanEpisode}]`);
        return true;
      }, { skipHydration: true });
    });
  } catch (saveErr) {
    console.warn("[Sync Audio] Could not auto-persist synced segments to series.json:", saveErr.message);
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

async function handleSyncAudio(req, res) {
  try {
    const { segments = [] } = req.body;
    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({ error: "Segments array is required" });
    }

    const { audioDir, cleanName, cleanSeries, cleanEpisode, isEpisode } = resolveSyncDirectories(req.body, segments);
    const activeSegments = segments.filter((s) => !shouldSkipNonSpeechTts(s) && !isSegmentMuted(s));
    const syncSegs = (await Promise.all(activeSegments.map(resolveSingleSyncableSegment))).filter(Boolean);

    const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanName}_narration_khmer.mp3`;
    const fullAudioPath = path.join(audioDir, fullAudioFilename);
    const epTag = cleanEpisode ? ` [Episode: ${cleanEpisode}]` : "";

    if (syncSegs.length === 0) {
      await unlinkIfPresent(fullAudioPath);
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
    const baseResponse = {
      success: true,
      projectName: cleanSeries,
      seriesId: cleanSeries,
      episodeId: cleanEpisode,
      fullAudioUrl: relAudioUrl,
      fullAudioPath,
      fingerprint,
    };

    if (await isMasterSyncCacheHit(fullAudioPath, metaPath, fingerprint)) {
      console.log(`[Sync Audio] ✨ Cache hit for ${cleanSeries}${epTag}/audio (Fingerprint: ${fingerprint}). Skipping re-render.`);
      await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
      return res.json({ ...baseResponse, cached: true });
    }

    if (activeSyncJobs.has(fullAudioPath)) {
      console.log(`[Sync Audio] ⏳ Joining in-flight sync for ${fullAudioPath}...`);
      await activeSyncJobs.get(fullAudioPath);
      await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
      return res.json(baseResponse);
    }

    // Persist segment timing, lane placement, and userShifted anchor flags IMMEDIATELY before FFmpeg runs
    await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);

    const syncPromise = (async () => {
      console.log(`[Sync Audio] Re-syncing ${syncSegs.length} audio clips in ${cleanSeries}${epTag}/audio (Fingerprint: ${fingerprint})...`);
      await createSynchronizedNarrationAudio(syncSegs, fullAudioPath);
      await writeMasterSyncSidecar(metaPath, {
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        isEpisode,
        fingerprint,
        segmentCount: syncSegs.length,
        syncedAt: Date.now(),
      });
    })();

    activeSyncJobs.set(fullAudioPath, syncPromise);
    try {
      await syncPromise;
    } finally {
      activeSyncJobs.delete(fullAudioPath);
    }

    await persistSyncedSegmentsToSeriesJson(cleanSeries, cleanEpisode, segments);
    return res.json(baseResponse);
  } catch (error) {
    console.error("Audio sync error:", error);
    return res.status(500).json({ error: error.message || "Failed to re-sync timeline audio" });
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
};
