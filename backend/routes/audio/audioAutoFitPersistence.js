const { hasSlotLockedVoice } = require("../../services/ffmpeg/autoFitSlotAudio");
const fs = require("fs");
const path = require("path");
const {
  resolveMediaFile,
  ensureProjectDirs,
  sanitizeProjectName,
  sanitizeEpisodeId,
} = require("../../utils/pathUtils");
const { isSegmentMuted } = require("../../models/segmentModel");
const { computeMasterAudioSignature } = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const {
  stripUrlQuery,
  extractCleanAudioCandidate,
  promoteNonCollidingClipsToMainTrack,
} = require("../../utils/autoFitPlacement");
const { createSynchronizedNarrationAudio } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
const {
  autoFitProgressMap,
  publishAutoFitProgress,
  invalidateEpisodeRenderCache,
  firstTruthy,
  getUploadsDir,
} = require("./audioHelpers");
const { enqueueBackgroundMasterSync } = require("./ttsBatchPersistence");

const AUTOFIT_PERSIST_FIELDS = [
  "audioStartSec", "audioEndSec", "audioDurationSec", "audioDuration",
  "baseAudioDurationSec", "rawAudioDurationSec", "naturalAudioDuration",
  "audioFileSpeed", "audioFileDurationSec",
  "finalAudioDuration", "rawAudioDur", "originalAudioDuration", "audioUrl",
  "audioTrimmed", "userTrimmed", "audioOverrun", "autoFitStatus", "slotPlacementBlocked", "autoFitReviewReasons", "autoFitReTtsAttempts", "autoFitTightTrimmed", "overflowSec",
  "trackRow", "trackId", "userShifted", "syncWarning", "safetyMarginSec", "overlapRisk", "overlapPreventionStatus",
  "speed", "appliedSpeed", "userCustomSpeed", "speedPending", "audioOutdated", "ttsStatus",
];

const AUTOFIT_TIGHT_TRIM_AUDIO_FIELDS = ["audioPath", "audioFile", "audioFileName", "audioUrl"];

const AUTOFIT_SHORTENED_FIELDS = [
  "khmer", "khmerText", "khmerTranslatedText", "textKh", "textHash", "autoShortenedFrom", "autoFitSpokenText", "voiceAudioVariants", "deliveryVariants",
  "audioPath", "audioFile", "audioFileName", "audioSignature",
  "actualVoiceId", "rawVoiceId",
];

function clearWaveformFields(seg) {
  delete seg.waveformDuration;
  delete seg.peaksDuration;
  delete seg.peaks;
  delete seg.waveform;
}

function appendAutoFitProgressLog(progressKey, seriesId, episodeId, update) {
  const pEntry = autoFitProgressMap.get(progressKey);
  if (!pEntry) return;
  if (update.current !== undefined) pEntry.current = update.current;
  if (update.fittedCount !== undefined) pEntry.fittedCount = update.fittedCount;
  if (update.progress !== undefined) pEntry.progress = update.progress;
  if (update.message !== undefined) pEntry.message = update.message;
  if (update.logMessage) {
    pEntry.logs.push({ time: new Date().toLocaleTimeString(), message: update.logMessage });
    if (pEntry.logs.length > 50) pEntry.logs.shift();
  }
  if (update.publish !== false) publishAutoFitProgress(seriesId, episodeId, pEntry);
}

function mergeFittedSegmentIntoStored(segment, fitted) {
  const next = { ...segment };
  for (const field of AUTOFIT_PERSIST_FIELDS) {
    if (fitted[field] === undefined) continue;
    if ((field === "audioUrl" || field === "audioPath") && !fitted[field] && next[field]) continue;
    next[field] = fitted[field];
  }
  if (fitted.autoShortenedFrom !== undefined && (fitted.audioPath !== segment.audioPath || fitted.autoShortenedFrom !== segment.autoShortenedFrom)) {
    for (const field of AUTOFIT_SHORTENED_FIELDS) {
      if (fitted[field] === undefined) continue;
      if ((field === "audioPath" || field === "audioFile" || field === "audioFileName") && !fitted[field]) continue;
      next[field] = fitted[field];
    }
    delete next.rawAudioPath;
    delete next.rawAudioFile;
  } else if (fitted.autoFitTightTrimmed && fitted.audioPath && fitted.audioPath !== segment.audioPath) {
    for (const field of AUTOFIT_TIGHT_TRIM_AUDIO_FIELDS) {
      if (fitted[field]) next[field] = fitted[field];
    }
    delete next.rawAudioPath;
    delete next.rawAudioFile;
  }
  if (!fitted.audioOverrun) {
    delete next.overrunRatio;
    delete next.overflowSec;
  }
  if (fitted._wasAutoFitted) {
    clearWaveformFields(next);
    delete next.renderedEnd;
    delete next.renderedDuration;
  }
  return next;
}

function stripInternalAutoFitFlag(segment) {
  if (!segment || segment._wasAutoFitted === undefined) return segment;
  const clean = { ...segment };
  delete clean._wasAutoFitted;
  return clean;
}

function segmentMatchesTargetSet(segment, idx, targetSet) {
  if (!targetSet || targetSet.size === 0) return true;
  if (!segment) return false;
  const explicitKeys = [segment._uid, segment.id, segment.segmentId]
    .filter((v) => v !== undefined && v !== null && v !== "")
    .map(String);
  if (explicitKeys.length > 0) {
    return explicitKeys.some((k) => targetSet.has(k));
  }
  return targetSet.has(String(idx));
}

function buildAutoFitMediaScope(seriesId, episodeId) {
  const cleanSeries = seriesId ? sanitizeProjectName(seriesId) : null;
  const cleanEpisode = episodeId ? sanitizeEpisodeId(episodeId) : null;
  return cleanSeries || cleanEpisode ? { seriesId: cleanSeries, episodeId: cleanEpisode } : null;
}

function resolveAutoFitSegmentAudioPath(seg, scope = null, isAllowedAutoFitAudioPath = null) {
  if (!seg || typeof seg !== "object") return null;
  const allow = typeof isAllowedAutoFitAudioPath === "function" ? isAllowedAutoFitAudioPath : () => true;
  const directCandidates = [
    typeof seg.audioPath === "string" ? stripUrlQuery(seg.audioPath) : null,
    typeof seg.audioUrl === "string" && /^\/uploads\//i.test(seg.audioUrl) ? stripUrlQuery(seg.audioUrl) : null,
  ].filter(Boolean);
  for (const direct of directCandidates) {
    const resolved = resolveMediaFile(direct);
    if (resolved && allow(resolved) && fs.existsSync(resolved)) return resolved;
  }

  const candidate = extractCleanAudioCandidate(seg);
  if (!candidate) return null;
  const cleanScope = scope && (scope.seriesId || scope.episodeId)
    ? buildAutoFitMediaScope(scope.seriesId, scope.episodeId)
    : null;
  if (cleanScope) {
    const scopedResolved = resolveMediaFile(candidate, cleanScope);
    if (scopedResolved && allow(scopedResolved) && fs.existsSync(scopedResolved)) return scopedResolved;
    // Fast direct check for shared /uploads/cache/ files without crawling every project directory.
    const cacheCandidate = path.join(getUploadsDir(), "cache", path.basename(candidate));
    const resolvedCache = resolveMediaFile(cacheCandidate);
    if (resolvedCache && allow(resolvedCache) && fs.existsSync(resolvedCache)) return resolvedCache;
    return null;
  }

  const resolvedUnscoped = resolveMediaFile(candidate);
  return resolvedUnscoped && allow(resolvedUnscoped) && fs.existsSync(resolvedUnscoped) ? resolvedUnscoped : null;
}

async function persistAutoFitSegmentsLocked(seriesId, episodeId, updatedSegments, changed, options = {}) {
  if (options?.abortState?.aborted) return updatedSegments.map(stripInternalAutoFitFlag);
  const targetSet = options?.targetSet instanceof Set && options.targetSet.size > 0
    ? options.targetSet
    : null;
  let cleanedSegments = updatedSegments.map(stripInternalAutoFitFlag);
  await withSeriesMetadataLock(seriesId, () => {
    if (options?.abortState?.aborted) return false;
    return updateEpisodeMetadataAsync(seriesId, episodeId, (latestEp) => {
    if (options?.abortState?.aborted) return false;
    if (!latestEp?.scriptData || !Array.isArray(latestEp.scriptData.segments)) return false;
    if (options.expectedRevision !== undefined && options.expectedRevision !== Number(latestEp.scriptData.updatedAt || 0)) {
      throw new Error("Script changed during Auto-Fit; current edits have been preserved.");
    }

    const fittedByIdentity = new Map(updatedSegments.map((segment) => [
      String(firstTruthy(segment._uid, segment.id, segment.segmentId)),
      segment,
    ]));
    const mergedStoredSegments = latestEp.scriptData.segments.map((segment, idx) => {
      const identity = String(firstTruthy(segment._uid, segment.id, segment.segmentId));
      const fitted = fittedByIdentity.get(identity);
      if (!fitted) return segment;
      if (targetSet) {
        const isTargeted = Boolean(fitted._wasAutoFitted) || segmentMatchesTargetSet(segment, idx, targetSet) || segmentMatchesTargetSet(fitted, idx, targetSet);
        if (!isTargeted) {
          // Targeted single-clip Auto-Fit MUST NOT overwrite untargeted sibling segments on disk
          // (preserves concurrent drags, mutes, speed edits, and text edits on latest disk state).
          return segment;
        }
      }
      const merged = mergeFittedSegmentIntoStored(segment, fitted);
      delete merged._wasAutoFitted;
      return merged;
    });

    if (targetSet) {
      // Re-evaluate Track 2 -> Track 1 promotion against the true latest disk state so newly
      // unblocked non-userShifted neighbors promote without clobbering concurrent user edits.
      promoteNonCollidingClipsToMainTrack(mergedStoredSegments);
    }

    latestEp.scriptData.segments = mergedStoredSegments;
    cleanedSegments = mergedStoredSegments.map((segment) => stripInternalAutoFitFlag({ ...segment }));
    latestEp.autoFitted = true;
    latestEp.autoFitVersion = "v3_natural_ripple";
    latestEp.scriptData.autoFitted = true;
    latestEp.scriptData.autoFitVersion = "v3_natural_ripple";
    latestEp.scriptData.updatedAt = Math.max(Date.now(), Number(latestEp.scriptData.updatedAt || 0) + 1);
    options.persistedRevision = latestEp.scriptData.updatedAt;
    if (options.invalidateMaster) {
      latestEp.autoFitted = latestEp.scriptData.autoFitted = false;
      latestEp.autoFitVersion = latestEp.scriptData.autoFitVersion = "decoded_slots_v1";
      latestEp.audioGenerated = false;
      latestEp.audioOutdated = latestEp.isAudioOutdated = true;
      latestEp.fullAudioUrl = null;
      latestEp.fullAudioPath = null;
      latestEp.masterAudioSignature = null;
    }
    if (options?.fullAudioPath) latestEp.fullAudioPath = options.fullAudioPath;
    if (options?.fullAudioUrl) latestEp.fullAudioUrl = options.fullAudioUrl;
    if (options?.clearAudioOutdated) {
      latestEp.audioGenerated = true;
      latestEp.hasAudio = true;
      latestEp.audioOutdated = false;
      latestEp.isAudioOutdated = false;
    }
    if (changed) invalidateEpisodeRenderCache(latestEp);
    return true;
  }, { skipDiskHydration: true, skipNormalize: true });
  });
  return cleanedSegments;
}

function buildAutoFitSyncSegment(seg, scope = null) {
  const foundPath = resolveAutoFitSegmentAudioPath(seg, scope);
  if (!foundPath) return null;
  return {
    ...seg,
    audioPath: foundPath,
    audioStartSec: typeof seg.audioStartSec === "number" ? seg.audioStartSec : seg.startSec,
    startSec: typeof seg.startSec === "number" ? seg.startSec : seg.audioStartSec,
    endSec: typeof seg.endSec === "number" ? seg.endSec : undefined,
    renderedEnd: typeof seg.renderedEnd === "number" ? seg.renderedEnd : undefined,
    audioEndSec: seg.audioEndSec,
    audioDurationSec: seg.audioDurationSec,
    audioOffset: seg.audioOffset ?? 0,
    audioTrimmed: Boolean(seg.audioTrimmed),
    userTrimmed: Boolean(seg.userTrimmed),
  };
}

function resolveAutoFitMasterTarget(seriesId, episodeId, updatedSegments, fitTs) {
  const { audioDir, cleanSeries, cleanEpisode, isEpisode } = ensureProjectDirs(seriesId, episodeId, seriesId);
  const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanSeries}_narration_khmer.mp3`;
  const fullAudioPath = path.join(audioDir, fullAudioFilename);
  const mediaScope = buildAutoFitMediaScope(cleanSeries, isEpisode ? cleanEpisode : null);
  const syncSegs = updatedSegments
    .filter((s) => !shouldSkipNonSpeechTts(s) && !isSegmentMuted(s))
    .map((s) => buildAutoFitSyncSegment(s, mediaScope) || (hasSlotLockedVoice(updatedSegments) ? { ...s, audioPath: null } : null))
    .filter(Boolean);
  const relAudioUrl = isEpisode
    ? `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${fullAudioFilename}?t=${fitTs}`
    : `/uploads/projects/${cleanSeries}/audio/${fullAudioFilename}?t=${fitTs}`;
  return { cleanSeries, cleanEpisode, fullAudioPath, relAudioUrl: hasSlotLockedVoice(syncSegs) ? relAudioUrl + "&slotVerified=1" : relAudioUrl, syncSegs };
}

function inspectMasterAudioCache(fullAudioPath, syncSegs, { logErrors = false } = {}) {
  const masterSig = computeMasterAudioSignature(syncSegs);
  const signaturePath = `${fullAudioPath}.sig`;
  let existingMasterSig = "";
  let existingMasterIsValid = false;
  try {
    existingMasterSig = fs.readFileSync(signaturePath, "utf8").trim();
  } catch (signatureErr) {
    if (logErrors && signatureErr.code !== "ENOENT") {
      console.warn(`[Auto-Fit Speed] Could not read master signature: ${signatureErr.message}`);
    }
  }
  try {
    const stat = fs.statSync(fullAudioPath);
    existingMasterIsValid = stat.isFile() && stat.size > 250;
  } catch (audioStatErr) {
    if (logErrors && audioStatErr.code !== "ENOENT") {
      console.warn(`[Auto-Fit Speed] Could not inspect existing master audio: ${audioStatErr.message}`);
    }
  }
  const canReuseMaster = Boolean(!hasSlotLockedVoice(syncSegs) && masterSig && existingMasterIsValid && existingMasterSig === masterSig);
  return { masterSig, signaturePath, canReuseMaster };
}

function atomicReplaceAudioFileSync(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
        try {
          fs.copyFileSync(srcPath, destPath);
          fs.rmSync(srcPath, { force: true });
          return;
        } catch (copyErr) {
          lastErr = copyErr;
        }
      } else {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function resyncAutoFitMasterNarration(
  seriesId,
  episodeId,
  updatedSegments,
  fitTs,
  progressKey,
  createAudio = createSynchronizedNarrationAudio,
  { expectedRevision, abortState } = {}
) {
  appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
    progress: 90,
    message: "កំពុង Sync Master Narration...",
    logMessage: `🎙️ Hierarchical Audio Sync: Dividing ${updatedSegments.length} segments into batches of 40...`,
  });

  let stagedPath;
  try {
    const { fullAudioPath, relAudioUrl, syncSegs } = resolveAutoFitMasterTarget(seriesId, episodeId, updatedSegments, fitTs);
    if (syncSegs.length === 0) return null;

    const { masterSig, signaturePath, canReuseMaster } = inspectMasterAudioCache(fullAudioPath, syncSegs, { logErrors: true });
    if (expectedRevision !== undefined) stagedPath = fullAudioPath + "." + require("node:crypto").randomUUID() + ".mp3";
    if (!canReuseMaster) {
      await createAudio(syncSegs, stagedPath || fullAudioPath);
      if (masterSig && !stagedPath) {
        try {
          fs.writeFileSync(signaturePath, masterSig, "utf8");
        } catch (_err) {
          // Non-fatal signature cache write error
        }
      }
    }

    await withSeriesMetadataLock(seriesId, () => updateEpisodeMetadataAsync(seriesId, episodeId, (latestEp) => {
      if (!latestEp) return false;
      if (stagedPath) {
        if (abortState?.aborted || latestEp.scriptData?.updatedAt !== expectedRevision) {
          throw new Error("The Auto-Fit selection changed before the master was published.");
        }
        atomicReplaceAudioFileSync(stagedPath, fullAudioPath);
        if (masterSig) {
          try { fs.writeFileSync(signaturePath, masterSig, "utf8"); } catch (_) { /* optional cache */ }
        }
      }
      if (stagedPath && latestEp.autoFitVersion === "decoded_slots_v1") {
        latestEp.autoFitted = latestEp.scriptData.autoFitted = true;
        if (latestEp.autoFitRuntime?.status === "publishing") latestEp.autoFitRuntime.status = "completed";
      }
      latestEp.fullAudioPath = fullAudioPath;
      latestEp.fullAudioUrl = relAudioUrl;
      latestEp.audioGenerated = true;
      latestEp.hasAudio = true;
      if (masterSig) latestEp.masterAudioSignature = masterSig;
      latestEp.audioOutdated = false;
      latestEp.isAudioOutdated = false;
      return true;
    }, { skipDiskHydration: true, skipNormalize: true }));

    appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
      logMessage: canReuseMaster
        ? `♻️ Reuse Master Narration ដែលមាន Signature ដូចគ្នា (${syncSegs.length} segments)`
        : `🎙️ Master Narration បាន Sync រួចរាល់ (${syncSegs.length} segments via batches)`,
      publish: false,
    });
    return relAudioUrl;
  } catch (syncErr) {
    console.warn(`[Auto-Fit Speed] Notice re-syncing master narration: ${syncErr.message}`);
    return null;
  } finally {
    if (stagedPath) await fs.promises.rm(stagedPath, { force: true });
  }
}

function scheduleBackgroundAutoFitMasterNarration(
  seriesId,
  episodeId,
  updatedSegments,
  fitTs,
  progressKey,
  createAudio = createSynchronizedNarrationAudio
) {
  try {
    const { cleanSeries, cleanEpisode, fullAudioPath, relAudioUrl, syncSegs } = resolveAutoFitMasterTarget(
      seriesId,
      episodeId,
      updatedSegments,
      fitTs
    );
    if (syncSegs.length === 0) return { fullAudioUrl: null, backgroundPending: false };

    const { canReuseMaster } = inspectMasterAudioCache(fullAudioPath, syncSegs);
    if (canReuseMaster) {
      appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
        logMessage: `♻️ Reuse Master Narration ដែលមាន Signature ដូចគ្នា (${syncSegs.length} segments)`,
        publish: false,
      });
      return { fullAudioUrl: relAudioUrl, fullAudioPath, backgroundPending: false };
    }

    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    enqueueBackgroundMasterSync(cleanSeries, cleanEpisode, async () => {
      if (!fs.existsSync(metaPath)) return;
      const syncStart = Date.now();
      await resyncAutoFitMasterNarration(seriesId, episodeId, updatedSegments, fitTs, progressKey, createAudio);
      console.log(`[Auto-Fit Speed] 🎙️ Background master narration synced for ${cleanSeries}/${cleanEpisode || "single"} in ${Date.now() - syncStart}ms`);
    });

    return { fullAudioUrl: relAudioUrl, fullAudioPath, backgroundPending: true };
  } catch (err) {
    console.warn(`[Auto-Fit Speed] Failed to schedule background master narration: ${err.message}`);
    return { fullAudioUrl: null, backgroundPending: false };
  }
}

module.exports = {
  buildAutoFitMediaScope,
  resolveAutoFitSegmentAudioPath,
  clearWaveformFields,
  appendAutoFitProgressLog,
  persistAutoFitSegmentsLocked,
  resyncAutoFitMasterNarration,
  scheduleBackgroundAutoFitMasterNarration,
};
