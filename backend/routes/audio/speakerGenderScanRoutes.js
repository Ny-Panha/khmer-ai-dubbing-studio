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
const { findAnyCachedSeparationDir } = require("../../services/audioSeparationService");

const VIDEO_EXT_RE = /\.(mp4|mkv|mov|webm|avi|m4v|ts|m4a|mp3|wav|aac|flac|ogg)$/i;
const VOCALS_STEM_FILENAMES = ["vocals.wav", "vocals.mp3"];
const MIN_READABLE_VOCALS_BYTES = 44;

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

function isReadableVocalsFile(candidate, allowedRoots) {
  if (!candidate || typeof candidate !== "string") return false;
  if (!isPathInsideAllowedRoots(candidate, allowedRoots)) return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile() || stat.size < MIN_READABLE_VOCALS_BYTES) return false;
    fs.accessSync(candidate, fs.constants.R_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function findVocalsInDir(dirPath, allowedRoots) {
  if (!dirPath || typeof dirPath !== "string") return null;
  for (const fname of VOCALS_STEM_FILENAMES) {
    const candidate = path.join(dirPath, fname);
    if (isReadableVocalsFile(candidate, allowedRoots)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

function resolveEpisodeVocalsStemPath({
  episode,
  cleanSeries,
  cleanEpisode,
  originalMediaPath = null,
  projectsDir = null,
}) {
  const effectiveProjectsDir = projectsDir || path.join(uploadsDir, "projects");
  const allowedRoots = [uploadsDir, effectiveProjectsDir];

  // 1. Direct vocals stem refs on episode root
  const directVocalsRefs = [
    episode?.vocalsPath,
    episode?.vocalsUrl,
    episode?.vocalsAudioUrl,
  ];
  for (const ref of directVocalsRefs) {
    const resolved = resolveCandidateMediaPath(ref, allowedRoots);
    if (resolved && isReadableVocalsFile(resolved, allowedRoots)) {
      return resolved;
    }
  }

  // 2. Step 4 separationArtifacts (prefer active separationPreset, then studio, turbo, fight_sfx, others)
  const artifacts = episode?.separationArtifacts && typeof episode.separationArtifacts === "object"
    ? episode.separationArtifacts
    : null;
  if (artifacts) {
    const preferredOrder = [];
    if (episode?.separationPreset) preferredOrder.push(episode.separationPreset);
    for (const p of ["studio", "turbo", "fight_sfx", "ffmpeg_fast"]) {
      if (!preferredOrder.includes(p)) preferredOrder.push(p);
    }
    for (const k of Object.keys(artifacts)) {
      if (!preferredOrder.includes(k)) preferredOrder.push(k);
    }

    for (const key of preferredOrder) {
      const art = artifacts[key];
      if (!art || typeof art !== "object") continue;
      for (const directRef of [art.vocalsPath, art.vocalsUrl]) {
        const resolved = resolveCandidateMediaPath(directRef, allowedRoots);
        if (resolved && isReadableVocalsFile(resolved, allowedRoots)) {
          return resolved;
        }
      }
      for (const bgmRef of [art.cleanBgmPath, art.bgmAudioUrl]) {
        const resolvedBgm = resolveCandidateMediaPath(bgmRef, allowedRoots);
        if (resolvedBgm) {
          const sibling = findVocalsInDir(path.dirname(resolvedBgm), allowedRoots);
          if (sibling) return sibling;
        }
      }
    }
  }

  // 3. Episode-level cleanBgmPath / bgmAudioUrl sibling vocals stem
  for (const bgmRef of [episode?.cleanBgmPath, episode?.bgmAudioUrl]) {
    const resolvedBgm = resolveCandidateMediaPath(bgmRef, allowedRoots);
    if (resolvedBgm) {
      const sibling = findVocalsInDir(path.dirname(resolvedBgm), allowedRoots);
      if (sibling) return sibling;
    }
  }

  // 4. Episode local directories (epDir / epDir/audio / epDir/separation)
  const epDir = path.join(effectiveProjectsDir, cleanSeries, "episodes", cleanEpisode);
  for (const subDir of [epDir, path.join(epDir, "audio"), path.join(epDir, "separation")]) {
    const found = findVocalsInDir(subDir, allowedRoots);
    if (found) return found;
  }

  // 5. Demucs separation cache lookup based on original media file
  if (originalMediaPath && fs.existsSync(originalMediaPath)) {
    const presetsToCheck = [];
    if (episode?.separationPreset) presetsToCheck.push(episode.separationPreset);
    for (const p of ["studio", "turbo", "fight_sfx"]) {
      if (!presetsToCheck.includes(p)) presetsToCheck.push(p);
    }
    for (const preset of presetsToCheck) {
      try {
        const cached = findAnyCachedSeparationDir(originalMediaPath, preset, { seriesId: cleanSeries });
        if (cached?.cacheDir) {
          const found = findVocalsInDir(cached.cacheDir, allowedRoots);
          if (found) return found;
        }
      } catch (_) {}
    }
  }

  return null;
}

function resolveEpisodeScanMediaSource({
  episode,
  cleanSeries,
  cleanEpisode,
  requestedVideoPath = null,
  requestedVideoUrl = null,
  projectsDir = null,
}) {
  const originalMediaPath = resolveEpisodeOriginalMediaPath({
    episode,
    cleanSeries,
    cleanEpisode,
    requestedVideoPath: requestedVideoPath || requestedVideoUrl,
    projectsDir,
  });

  const vocalsStemPath = resolveEpisodeVocalsStemPath({
    episode,
    cleanSeries,
    cleanEpisode,
    originalMediaPath,
    projectsDir,
  });

  if (vocalsStemPath) {
    return {
      mediaPath: vocalsStemPath,
      audioSource: "vocals_stem",
      originalMediaPath,
    };
  }

  if (originalMediaPath) {
    return {
      mediaPath: originalMediaPath,
      audioSource: "original_video",
      originalMediaPath,
    };
  }

  return {
    mediaPath: null,
    audioSource: null,
    originalMediaPath: null,
  };
}

function buildSegmentLookupKey(seg, idx) {
  if (seg?._uid) return `u:${seg._uid}`;
  if (seg?.id !== undefined && seg?.id !== null && String(seg.id) !== "") return `i:${seg.id}`;
  if (seg?.segmentId !== undefined && seg?.segmentId !== null && String(seg.segmentId) !== "") return `i:${seg.segmentId}`;
  return `idx:${idx}`;
}

function mergeScannedSegmentsSafely(freshDiskSegments, scannedSegments, { audioSource = "original_video" } = {}) {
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

    const isResolvedGender = scanned.gender === "male" || scanned.gender === "female";
    const prevVoice = diskSeg.voiceId || diskSeg.khmerVoiceId || diskSeg.voice || "";
    const nextVoice = isResolvedGender ? (scanned.voiceId || scanned.khmerVoiceId || scanned.voice || "") : "";
    const voiceActuallyChanged = Boolean(isResolvedGender && nextVoice && prevVoice !== nextVoice);

    if (voiceActuallyChanged) {
      changedVoiceCount += 1;
    }

    if (scanned.gender === "male") maleCount += 1;
    else if (scanned.gender === "female") femaleCount += 1;
    else uncertainCount += 1;

    const hasGeneratedAudio = Boolean(
      diskSeg.audioUrl || diskSeg.audioPath || diskSeg.audioFile || diskSeg.audioGenerated
    );

    // Smart Diff: ONLY segments whose voice ACTUALLY changed get updated & marked audioOutdated/ttsStatus="outdated".
    // Unchanged segments keep their existing audioUrl, ttsStatus, audioOutdated, and audioGenerated untouched!
    const smartDiffAudioPatch = voiceActuallyChanged
      ? {
          audioOutdated: true,
          ttsStatus: "outdated",
          ...(hasGeneratedAudio ? { audioGenerated: false } : {}),
        }
      : {};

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
      ...(isResolvedGender
        ? {
            voiceId: nextVoice,
            khmerVoiceId: nextVoice,
            voice: nextVoice,
          }
        : {}),
      voiceAssignmentSource: scanned.voiceAssignmentSource,
      genderDetectionSource: scanned.genderDetectionSource,
      ...(scanned.hybridTieBreakerSource ? { hybridTieBreakerSource: scanned.hybridTieBreakerSource } : {}),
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
      ...smartDiffAudioPatch,
    };
  });

  const unchangedCount = Math.max(0, merged.length - changedVoiceCount);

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
      changedCount: changedVoiceCount,
      unchangedCount,
      audioSource,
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
    const {
      seriesId,
      episodeId,
      videoPath = null,
      videoUrl = null,
      segments: requestedSegments = null,
    } = body;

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

    const diskSegments = Array.isArray(episode?.scriptData?.segments) ? episode.scriptData.segments : [];
    const segments = Array.isArray(requestedSegments) && requestedSegments.length > 0
      ? requestedSegments
      : diskSegments;
    if (segments.length === 0) {
      return res.status(400).json({
        success: false,
        error: "ភាគនេះមិនទាន់មានឃ្លាអត្ថបទ (OCR segments) សម្រាប់ស្កេនទេ",
      });
    }

    const mediaSource = resolveEpisodeScanMediaSource({
      episode,
      cleanSeries,
      cleanEpisode,
      requestedVideoPath: videoPath,
      requestedVideoUrl: videoUrl,
      projectsDir,
    });
    const mediaPath = mediaSource.mediaPath;
    const audioSource = mediaSource.audioSource || "original_video";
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
        audioSource,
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
          audioSource,
          summary: result?.summary || {
            total: segments.length,
            scanned: state.current,
            audioSource,
            cancelled: true,
          },
        });
      }

      let persistedSegments = result.segments;
      let persistedSummary = result.summary;
      let persistedUpdatedAt = Date.now();
      let persistedEpisodeAudioOutdated = Boolean(episode.audioOutdated);

      const lockOpts = projectsDir ? { projectsDir } : {};
      await withSeriesMetadataLock(cleanSeries, async () => {
        await updateEpisodeMetadataAsync(
          cleanSeries,
          cleanEpisode,
          (freshEp) => {
            if (!freshEp?.scriptData || !Array.isArray(freshEp.scriptData.segments)) return false;
            const merged = mergeScannedSegmentsSafely(freshEp.scriptData.segments, result.segments, { audioSource });
            persistedSegments = merged.segments;
            persistedSummary = merged.summary;

            const nextUpdatedAt = Math.max(Date.now(), Number(freshEp.scriptData.updatedAt || 0) + 1);
            persistedUpdatedAt = nextUpdatedAt;
            freshEp.scriptData.segments = persistedSegments;
            freshEp.scriptData.updatedAt = nextUpdatedAt;
            freshEp.lastModified = Math.max(nextUpdatedAt, Number(freshEp.lastModified || 0) + 1);

            const episodeHadGeneratedAudio = Boolean(
              freshEp.audioGenerated ||
              freshEp.fullAudioUrl ||
              freshEp.fullAudioPath ||
              persistedSegments.some((s) => Boolean(s?.audioUrl || s?.audioPath || s?.audioFile || s?.audioGenerated))
            );

            if (merged.summary.changedVoiceCount > 0) {
              if (episodeHadGeneratedAudio) {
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
            persistedEpisodeAudioOutdated = Boolean(freshEp.audioOutdated);
            return true;
          },
          { ...lockOpts, skipDiskHydration: true, skipNormalize: true }
        );
      }, lockOpts);

      invalidateSeriesListCache(cleanSeries, projectsDir || undefined);

      const scannedCount = persistedSummary.scanned ?? persistedSegments.length;
      const changedCount = persistedSummary.changedVoiceCount ?? 0;
      const unchangedCount = persistedSummary.unchangedCount ?? Math.max(0, scannedCount - changedCount);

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
        audioSource,
        scannedCount,
        maleCount: persistedSummary.maleCount ?? 0,
        femaleCount: persistedSummary.femaleCount ?? 0,
        uncertainCount: persistedSummary.uncertainCount ?? 0,
        changedCount,
        unchangedCount,
        audioOutdated: persistedEpisodeAudioOutdated,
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
  // Canonical alias for Batch & Studio callers
  router.post("/audio/scan-speaker-gender", handlers.handleStartScan);
  router.get("/audio/scan-speaker-gender/progress", handlers.handleGetProgress);
  router.post("/audio/scan-speaker-gender/stop", handlers.handleStopScan);
  return handlers;
}

module.exports = {
  registerSpeakerGenderScanRoutes,
  createSpeakerGenderScanHandlers,
  resolveEpisodeOriginalMediaPath,
  resolveEpisodeVocalsStemPath,
  resolveEpisodeScanMediaSource,
  mergeScannedSegmentsSafely,
};
