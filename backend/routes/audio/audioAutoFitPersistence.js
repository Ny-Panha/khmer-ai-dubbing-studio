const fs = require("fs");
const path = require("path");
const { ensureProjectDirs, resolveMediaFile } = require("../../utils/pathUtils");
const { isSegmentMuted } = require("../../models/segmentModel");
const { computeMasterAudioSignature } = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const {
  extractCleanAudioCandidate,
  promoteNonCollidingClipsToMainTrack,
} = require("../../utils/autoFitPlacement");
const { createSynchronizedNarrationAudio } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateSeriesMetadata } = require("../../services/episodeService");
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
  "audioTrimmed", "userTrimmed", "audioOverrun", "trackRow", "trackId", "userShifted",
  "speed", "appliedSpeed", "userCustomSpeed", "speedPending", "audioOutdated", "ttsStatus",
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

async function persistAutoFitSegmentsLocked(seriesId, episodeId, updatedSegments, changed, options = {}) {
  const targetSet = options?.targetSet instanceof Set && options.targetSet.size > 0
    ? options.targetSet
    : null;
  let cleanedSegments = updatedSegments.map(stripInternalAutoFitFlag);
  await withSeriesMetadataLock(seriesId, () => updateSeriesMetadata(seriesId, (latestSeries) => {
    const latestEp = (latestSeries.episodes || []).find((candidate) => String(candidate.id) === String(episodeId));
    if (!latestEp?.scriptData || !Array.isArray(latestEp.scriptData.segments)) return false;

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
  }));
  return cleanedSegments;
}

function buildAutoFitSyncSegment(seg) {
  const foundPath = resolveMediaFile(extractCleanAudioCandidate(seg));
  if (!foundPath || !fs.existsSync(foundPath)) return null;
  return {
    ...seg,
    audioPath: foundPath,
    audioStartSec: typeof seg.audioStartSec === "number" ? seg.audioStartSec : seg.startSec,
    startSec: typeof seg.startSec === "number" ? seg.startSec : seg.audioStartSec,
    endSec: typeof seg.endSec === "number" ? seg.endSec : undefined,
    renderedEnd: typeof seg.renderedEnd === "number" ? seg.renderedEnd : undefined,
    audioEndSec: seg.audioEndSec,
    audioDurationSec: seg.audioDurationSec,
    audioOffset: 0,
    audioTrimmed: Boolean(seg.audioTrimmed),
    userTrimmed: Boolean(seg.userTrimmed),
  };
}

async function resyncAutoFitMasterNarration(
  seriesId,
  episodeId,
  updatedSegments,
  fitTs,
  progressKey,
  createAudio = createSynchronizedNarrationAudio
) {
  appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
    progress: 90,
    message: "កំពុង Sync Master Narration...",
    logMessage: `🎙️ Hierarchical Audio Sync: Dividing ${updatedSegments.length} segments into batches of 40...`,
  });

  try {
    const { audioDir, cleanSeries, cleanEpisode, isEpisode } = ensureProjectDirs(seriesId, episodeId, seriesId);
    const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanSeries}_narration_khmer.mp3`;
    const fullAudioPath = path.join(audioDir, fullAudioFilename);

    const syncSegs = updatedSegments
      .filter((s) => !shouldSkipNonSpeechTts(s) && !isSegmentMuted(s))
      .map(buildAutoFitSyncSegment)
      .filter(Boolean);

    if (syncSegs.length === 0) return null;

    const masterSig = computeMasterAudioSignature(syncSegs);
    const signaturePath = `${fullAudioPath}.sig`;
    let existingMasterSig = "";
    let existingMasterIsValid = false;
    try {
      existingMasterSig = fs.readFileSync(signaturePath, "utf8").trim();
    } catch (signatureErr) {
      if (signatureErr.code !== "ENOENT") {
        console.warn(`[Auto-Fit Speed] Could not read master signature: ${signatureErr.message}`);
      }
    }
    try {
      const stat = fs.statSync(fullAudioPath);
      existingMasterIsValid = stat.isFile() && stat.size > 250;
    } catch (audioStatErr) {
      if (audioStatErr.code !== "ENOENT") {
        console.warn(`[Auto-Fit Speed] Could not inspect existing master audio: ${audioStatErr.message}`);
      }
    }

    const canReuseMaster = Boolean(masterSig && existingMasterIsValid && existingMasterSig === masterSig);
    if (!canReuseMaster) {
      await createAudio(syncSegs, fullAudioPath);
    }
    if (masterSig && !canReuseMaster) {
      try {
        fs.writeFileSync(signaturePath, masterSig, "utf8");
      } catch (_err) {
        // Non-fatal signature cache write error
      }
    }
    const relAudioUrl = isEpisode
      ? `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${fullAudioFilename}?t=${fitTs}`
      : `/uploads/projects/${cleanSeries}/audio/${fullAudioFilename}?t=${fitTs}`;

    await withSeriesMetadataLock(seriesId, () => updateSeriesMetadata(seriesId, (latestSeries) => {
      const latestEp = (latestSeries.episodes || []).find((candidate) => String(candidate.id) === String(episodeId));
      if (!latestEp) return false;
      latestEp.fullAudioPath = fullAudioPath;
      latestEp.fullAudioUrl = relAudioUrl;
      latestEp.audioGenerated = true;
      latestEp.hasAudio = true;
      if (masterSig) latestEp.masterAudioSignature = masterSig;
      latestEp.audioOutdated = false;
      latestEp.isAudioOutdated = false;
      return true;
    }));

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
    const { audioDir, cleanSeries, cleanEpisode, isEpisode } = ensureProjectDirs(seriesId, episodeId, seriesId);
    const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanSeries}_narration_khmer.mp3`;
    const fullAudioPath = path.join(audioDir, fullAudioFilename);

    const syncSegs = updatedSegments
      .filter((s) => !shouldSkipNonSpeechTts(s) && !isSegmentMuted(s))
      .map(buildAutoFitSyncSegment)
      .filter(Boolean);

    if (syncSegs.length === 0) return { fullAudioUrl: null, backgroundPending: false };

    const relAudioUrl = isEpisode
      ? `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${fullAudioFilename}?t=${fitTs}`
      : `/uploads/projects/${cleanSeries}/audio/${fullAudioFilename}?t=${fitTs}`;

    const masterSig = computeMasterAudioSignature(syncSegs);
    const signaturePath = `${fullAudioPath}.sig`;
    let existingMasterSig = "";
    let existingMasterIsValid = false;
    try {
      existingMasterSig = fs.readFileSync(signaturePath, "utf8").trim();
    } catch (_err) {}
    try {
      const stat = fs.statSync(fullAudioPath);
      existingMasterIsValid = stat.isFile() && stat.size > 250;
    } catch (_err) {}

    if (masterSig && existingMasterIsValid && existingMasterSig === masterSig) {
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
  clearWaveformFields,
  appendAutoFitProgressLog,
  persistAutoFitSegmentsLocked,
  resyncAutoFitMasterNarration,
  scheduleBackgroundAutoFitMasterNarration,
};
