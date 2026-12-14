const fs = require("fs");
const path = require("path");
const {
  uploadsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  isSafeUploadPath,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const { isTraversalIdentifier } = require("../../services/episode/episodeLocking");
const {
  readEpisodeMetadataAsync,
  withSeriesMetadataLock,
  updateEpisodeMetadataAsync,
} = require("../../services/episodeService");
const { invalidateSeriesListCache } = require("../../services/seriesListCache");
const { emitStepProgress } = require("../../utils/stepProgressEvents");
const {
  scanEpisodeSpeakerGender,
  isSegmentManualGender,
} = require("../../services/speakerGenderScanService");

const VIDEO_EXT_RE = /\.(mp4|mkv|mov|webm|avi|m4v|ts|m4a|mp3|wav|aac|flac|ogg)$/i;

function getActiveScanKey(cleanSeries, cleanEpisode) {
  return `${cleanSeries}:${cleanEpisode}`;
}

function isPathInsideAllowedRoots(candidatePath, allowedRoots) {
  if (!candidatePath || typeof candidatePath !== "string") return false;
  const resolved = path.resolve(candidatePath);
  for (const root of allowedRoots) {
    if (!root) continue;
    if (isSafeUploadPath(resolved, root)) return true;
  }
  return false;
}

function resolveCandidateMediaPath(rawRef, allowedRoots) {
  if (!rawRef || typeof rawRef !== "string") return null;
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  const directCandidates = [];
  if (trimmed.startsWith("/uploads/") || trimmed.startsWith("uploads/")) {
    const rel = trimmed.replace(/^[/\\]?uploads[/\\]/i, "");
    directCandidates.push(path.join(uploadsDir, rel));
  } else if (path.isAbsolute(trimmed)) {
    directCandidates.push(trimmed);
  } else {
    directCandidates.push(path.join(uploadsDir, trimmed));
    const resolvedViaHelper = resolveMediaFile(trimmed);
    if (resolvedViaHelper) directCandidates.push(resolvedViaHelper);
  }

  for (const candidate of directCandidates) {
    if (!candidate) continue;
    if (!isPathInsideAllowedRoots(candidate, allowedRoots)) continue;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function resolveEpisodeOriginalMediaPath({
  episode,
  cleanSeries,
  cleanEpisode,
  requestedVideoPath = null,
  projectsDir = null,
}) {
  const effectiveProjectsDir = projectsDir || path.join(uploadsDir, "projects");
  const allowedRoots = [uploadsDir, effectiveProjectsDir];

  const candidates = [
    episode?.sourceVideoPath,
    episode?.video?.videoPath,
    episode?.videoPath,
    episode?.video?.videoUrl,
    episode?.videoUrl,
    episode?.video?.videoId,
    episode?.videoFile,
    requestedVideoPath,
  ];

  for (const ref of candidates) {
    const found = resolveCandidateMediaPath(ref, allowedRoots);
    if (found) return found;
  }

  // Fallback: locate original video inside the episode's video/ directory
  const epVideoDir = path.join(effectiveProjectsDir, cleanSeries, "episodes", cleanEpisode, "video");
  if (isPathInsideAllowedRoots(epVideoDir, allowedRoots) && fs.existsSync(epVideoDir)) {
    try {
      const files = fs.readdirSync(epVideoDir)
        .filter((f) => VIDEO_EXT_RE.test(f) && !f.startsWith(".tmp"))
        .sort((a, b) => {
          const aSource = /_source\./i.test(a) ? 0 : 1;
          const bSource = /_source\./i.test(b) ? 0 : 1;
          return aSource - bSource || a.localeCompare(b);
        });
      if (files.length > 0) {
        const candidate = path.join(epVideoDir, files[0]);
        if (isPathInsideAllowedRoots(candidate, allowedRoots) && fs.existsSync(candidate)) {
          return path.resolve(candidate);
        }
      }
    } catch (_) {}
  }

  return null;
}

function buildSegmentLookupKey(seg, idx) {
  if (seg?._uid) return `u:${seg._uid}`;
  if (seg?.id !== undefined && seg?.id !== null && String(seg.id) !== "") return `i:${seg.id}`;
  if (seg?.segmentId !== undefined && seg?.segmentId !== null && String(seg.segmentId) !== "") return `i:${seg.segmentId}`;
  return `idx:${idx}`;
}

function mergeScannedSegmentsSafely(freshDiskSegments, scannedSegments) {
  const scannedByKey = new Map();
  scannedSegments.forEach((seg, idx) => {
    if (!seg) return;
    if (seg._uid) scannedByKey.set(`u:${seg._uid}`, seg);
    if (seg.id !== undefined && seg.id !== null) scannedByKey.set(`i:${seg.id}`, seg);
    if (seg.segmentId !== undefined && seg.segmentId !== null) scannedByKey.set(`i:${seg.segmentId}`, seg);
    scannedByKey.set(`idx:${idx}`, seg);
  });

  let maleCount = 0;
  let femaleCount = 0;
  let uncertainCount = 0;
  let skippedManualCount = 0;
  let changedVoiceCount = 0;

  const merged = freshDiskSegments.map((diskSeg, idx) => {
    // Race-condition safety: if user manually toggled gender while scan ran, preserve disk manual lock!
    if (isSegmentManualGender(diskSeg)) {
      skippedManualCount += 1;
      const g = String(diskSeg.gender || diskSeg.voiceGender || "").toLowerCase();
      if (g === "male") maleCount += 1;
      else if (g === "female") femaleCount += 1;
      return { ...diskSeg, genderSource: "manual" };
    }

    const scanned = scannedByKey.get(buildSegmentLookupKey(diskSeg, idx)) || scannedByKey.get(`idx:${idx}`);
    if (!scanned) {
      return diskSeg;
    }

    const prevVoice = diskSeg.voiceId || diskSeg.khmerVoiceId || diskSeg.voice || "";
    const nextVoice = scanned.voiceId || scanned.khmerVoiceId || scanned.voice || "";
    if (prevVoice !== nextVoice && (scanned.gender === "male" || scanned.gender === "female")) {
      changedVoiceCount += 1;
    }

    if (scanned.gender === "male") maleCount += 1;
    else if (scanned.gender === "female") femaleCount += 1;
    else uncertainCount += 1;

    // Preserve any fresh text edits made on disk while applying the pitch scan fields cleanly
    return {
      ...diskSeg,
      gender: scanned.gender,
      medianHz: scanned.medianHz,
      confidence: scanned.confidence,
      genderSource: scanned.genderSource,
      voicedRatio: scanned.voicedRatio,
      voicedFrames: scanned.voicedFrames,
      voiceGender: scanned.voiceGender,
      speakerGender: scanned.speakerGender,
      ...(scanned.gender === "male" || scanned.gender === "female"
        ? {
            voiceId: scanned.voiceId,
            khmerVoiceId: scanned.khmerVoiceId,
            voice: scanned.voice,
          }
        : {}),
      voiceAssignmentSource: scanned.voiceAssignmentSource,
      genderDetectionSource: scanned.genderDetectionSource,
      genderConfidence: scanned.genderConfidence,
      acousticF0: scanned.acousticF0,
      pitchHz: scanned.pitchHz,
      acousticGender: scanned.acousticGender,
      audioGender: scanned.audioGender,
      acousticConfidence: scanned.acousticConfidence,
      acousticAmbiguous: scanned.acousticAmbiguous,
      unverifiedSpeaker: scanned.unverifiedSpeaker,
      speakerReviewNeeded: scanned.speakerReviewNeeded,
      speakerStatus: scanned.speakerStatus,
      isFallback: scanned.isFallback,
      userOverridden: false,
      ...(scanned.audioOutdated !== undefined ? { audioOutdated: scanned.audioOutdated } : {}),
      ...(scanned.ttsStatus !== undefined ? { ttsStatus: scanned.ttsStatus } : {}),
      ...(scanned.audioGenerated !== undefined ? { audioGenerated: scanned.audioGenerated } : {}),
    };
  });

  return {
    segments: merged,
    summary: {
      total: merged.length,
      scanned: merged.length,
      maleCount,
      femaleCount,
      uncertainCount,
      skippedManualCount,
      changedVoiceCount,
      cancelled: false,
    },
  };
}

function createSpeakerGenderScanHandlers({
  projectsDir = null,
  scannerFn = scanEpisodeSpeakerGender,
} = {}) {
  const activeScans = new Map();

  async function handleStartScan(req, res) {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const { seriesId, episodeId, videoPath = null } = body;

    if (!seriesId || !episodeId) {
      return res.status(400).json({
        success: false,
        error: "seriesId and episodeId are required",
      });
    }
    if (isTraversalIdentifier(seriesId) || isTraversalIdentifier(episodeId)) {
      return res.status(400).json({
        success: false,
        error: "Invalid seriesId or episodeId",
      });
    }

    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const scanKey = getActiveScanKey(cleanSeries, cleanEpisode);

    if (activeScans.has(scanKey)) {
      return res.status(409).json({
        success: false,
        code: "SCAN_IN_PROGRESS",
        error: "កំពុងស្កេនសំឡេងប្រុស/ស្រីសម្រាប់ភាគនេះរួចហើយ",
      });
    }

    const storageOpts = projectsDir ? { projectsDir, skipDiskHydration: true } : { skipDiskHydration: true };
    const episode = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, storageOpts);
    if (!episode) {
      return res.status(404).json({
        success: false,
        error: `Episode ${cleanEpisode} not found in series ${cleanSeries}`,
      });
    }

    const segments = Array.isArray(episode?.scriptData?.segments) ? episode.scriptData.segments : [];
    if (segments.length === 0) {
      return res.status(400).json({
        success: false,
        error: "ភាគនេះមិនទាន់មានឃ្លាអត្ថបទ (OCR segments) សម្រាប់ស្កេនទេ",
      });
    }

    const mediaPath = resolveEpisodeOriginalMediaPath({
      episode,
      cleanSeries,
      cleanEpisode,
      requestedVideoPath: videoPath,
      projectsDir,
    });
    if (!mediaPath) {
      return res.status(404).json({
        success: false,
        error: "រកមិនឃើញវីដេអូ ឬសំឡេងដើមសម្រាប់ភាគនេះទេ",
      });
    }

    const controller = new AbortController();
    const state = {
      controller,
      status: "running",
      stage: "extracting",
      current: 0,
      total: segments.length,
      percent: 1,
      message: "កំពុងចាប់ផ្ដើមស្កេនប្រុស/ស្រី...",
      startedAt: Date.now(),
    };
    activeScans.set(scanKey, state);

    const publish = (patch) => {
      Object.assign(state, patch);
      emitStepProgress({
        step: "gender_scan",
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        status: state.status,
        stage: state.stage,
        current: state.current,
        total: state.total,
        progress: state.percent,
        message: state.message,
      });
    };

    const onClientAbort = () => {
      if (!res.writableEnded && !controller.signal.aborted) {
        controller.abort();
      }
    };
    req.once("aborted", onClientAbort);

    publish({ status: "running", stage: "extracting", current: 0, total: segments.length, percent: 2 });

    try {
      const result = await scannerFn({
        mediaPath,
        segments,
        signal: controller.signal,
        onProgress: (prog) => {
          publish({
            status: "running",
            stage: prog.stage || "scanning",
            current: Number(prog.current) || 0,
            total: Number(prog.total) || segments.length,
            percent: Number(prog.percent) || 0,
            message: prog.message || "",
          });
        },
      });

      if (controller.signal.aborted || result?.summary?.cancelled) {
        publish({
          status: "cancelled",
          stage: "cancelled",
          message: "បានបញ្ឈប់ការស្កេនប្រុស/ស្រី",
        });
        return res.json({
          success: true,
          cancelled: true,
          seriesId: cleanSeries,
          episodeId: cleanEpisode,
          summary: result?.summary || {
            total: segments.length,
            scanned: state.current,
            cancelled: true,
          },
        });
      }

      let persistedSegments = result.segments;
      let persistedSummary = result.summary;
      let persistedUpdatedAt = Date.now();

      const lockOpts = projectsDir ? { projectsDir } : {};
      await withSeriesMetadataLock(cleanSeries, async () => {
        await updateEpisodeMetadataAsync(
          cleanSeries,
          cleanEpisode,
          (freshEp) => {
            if (!freshEp?.scriptData || !Array.isArray(freshEp.scriptData.segments)) return false;
            const merged = mergeScannedSegmentsSafely(freshEp.scriptData.segments, result.segments);
            persistedSegments = merged.segments;
            persistedSummary = merged.summary;

            const nextUpdatedAt = Math.max(Date.now(), Number(freshEp.scriptData.updatedAt || 0) + 1);
            persistedUpdatedAt = nextUpdatedAt;
            freshEp.scriptData.segments = persistedSegments;
            freshEp.scriptData.updatedAt = nextUpdatedAt;
            freshEp.lastModified = Math.max(nextUpdatedAt, Number(freshEp.lastModified || 0) + 1);

            if (merged.summary.changedVoiceCount > 0) {
              if (freshEp.audioGenerated || freshEp.fullAudioUrl || freshEp.fullAudioPath) {
                freshEp.audioOutdated = true;
                freshEp.isAudioOutdated = true;
                freshEp.fullAudioUrl = null;
                freshEp.fullAudioPath = null;
                freshEp.masterAudioSignature = null;
              }
              if (freshEp.renderedVideo !== null) {
                const prevRenderedAt = Number(freshEp.renderedVideo?.renderedAt || 0);
                freshEp.renderedVideo = null;
                freshEp.renderInvalidatedAt = Math.max(
                  nextUpdatedAt,
                  Number(freshEp.renderInvalidatedAt || 0) + 1,
                  prevRenderedAt > 0 ? prevRenderedAt + 1 : 0
                );
              }
            }
            return true;
          },
          { ...lockOpts, skipDiskHydration: true, skipNormalize: true }
        );
      }, lockOpts);

      invalidateSeriesListCache(cleanSeries, projectsDir || undefined);

      publish({
        status: "completed",
        stage: "completed",
        current: persistedSummary.total,
        total: persistedSummary.total,
        percent: 100,
        message: `រួចរាល់: ប្រុស ${persistedSummary.maleCount} · ស្រី ${persistedSummary.femaleCount} · សង្ស័យ ${persistedSummary.uncertainCount}`,
      });

      return res.json({
        success: true,
        cancelled: false,
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        segments: persistedSegments,
        summary: persistedSummary,
        updatedAt: persistedUpdatedAt,
      });
    } catch (err) {
      if (err?.name === "AbortError" || err?.code === "SCAN_ABORTED" || controller.signal.aborted) {
        publish({
          status: "cancelled",
          stage: "cancelled",
          message: "បានបញ្ឈប់ការស្កេនប្រុស/ស្រី",
        });
        return res.json({
          success: true,
          cancelled: true,
          seriesId: cleanSeries,
          episodeId: cleanEpisode,
          summary: {
            total: segments.length,
            scanned: state.current,
            cancelled: true,
          },
        });
      }
      publish({
        status: "error",
        stage: "error",
        message: err?.message || "Speaker gender scan failed",
      });
      console.error("[SpeakerGenderScan] Error:", err?.message || err);
      return res.status(500).json({
        success: false,
        error: err?.message || "បរាជ័យក្នុងការស្កេនសំឡេងប្រុស/ស្រី",
      });
    } finally {
      req.removeListener("aborted", onClientAbort);
      if (activeScans.get(scanKey) === state) {
        activeScans.delete(scanKey);
      }
    }
  }

  function handleGetProgress(req, res) {
    const { seriesId, episodeId } = req.query || {};
    if (!seriesId || !episodeId) {
      return res.json({
        success: true,
        isRunning: false,
        status: "idle",
        current: 0,
        total: 0,
        percent: 0,
      });
    }
    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const entry = activeScans.get(getActiveScanKey(cleanSeries, cleanEpisode));
    if (!entry) {
      return res.json({
        success: true,
        isRunning: false,
        status: "idle",
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        current: 0,
        total: 0,
        percent: 0,
      });
    }
    return res.json({
      success: true,
      isRunning: entry.status === "running",
      status: entry.status,
      stage: entry.stage,
      seriesId: cleanSeries,
      episodeId: cleanEpisode,
      current: entry.current,
      total: entry.total,
      percent: entry.percent,
      message: entry.message,
    });
  }

  function handleStopScan(req, res) {
    const { seriesId, episodeId } = req.body || {};
    if (!seriesId || !episodeId) {
      return res.status(400).json({
        success: false,
        error: "seriesId and episodeId are required",
      });
    }
    if (isTraversalIdentifier(seriesId) || isTraversalIdentifier(episodeId)) {
      return res.status(400).json({
        success: false,
        error: "Invalid seriesId or episodeId",
      });
    }
    const cleanSeries = sanitizeProjectName(seriesId);
    const cleanEpisode = sanitizeEpisodeId(episodeId);
    const key = getActiveScanKey(cleanSeries, cleanEpisode);
    const entry = activeScans.get(key);
    if (!entry) {
      return res.json({ success: true, stopped: false, message: "No active speaker gender scan" });
    }
    entry.status = "cancelled";
    entry.stage = "cancelled";
    entry.message = "កំពុងបញ្ឈប់ការស្កេន...";
    try {
      entry.controller.abort();
    } catch (_) {}
    emitStepProgress({
      step: "gender_scan",
      seriesId: cleanSeries,
      episodeId: cleanEpisode,
      status: "cancelled",
      stage: "cancelled",
      current: entry.current,
      total: entry.total,
      progress: entry.percent,
      message: "បានបញ្ឈប់ការស្កេនប្រុស/ស្រី",
    });
    return res.json({ success: true, stopped: true });
  }

  return {
    activeScans,
    handleStartScan,
    handleGetProgress,
    handleStopScan,
  };
}

function registerSpeakerGenderScanRoutes(router, options = {}) {
  const handlers = createSpeakerGenderScanHandlers(options);
  router.post("/audio/speaker-gender-scan", handlers.handleStartScan);
  router.get("/audio/speaker-gender-scan/progress", handlers.handleGetProgress);
  router.post("/audio/speaker-gender-scan/stop", handlers.handleStopScan);
  return handlers;
}

module.exports = {
  registerSpeakerGenderScanRoutes,
  createSpeakerGenderScanHandlers,
  resolveEpisodeOriginalMediaPath,
  mergeScannedSegmentsSafely,
};
