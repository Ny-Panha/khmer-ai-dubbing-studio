const fs = require("fs");
const path = require("path");
const {
  hasUnresolvedCharacterVoiceConflict,
  computeMasterAudioSignature,
} = require("../../services/ttsService");
const { shouldSkipNonSpeechTts, validateKhmerAcknowledgment, getSegmentChineseText } = require("../../utils/translationQuality");
const { createSynchronizedNarrationAudio, parseTimeToSec } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
const { getSegmentKhmerText } = require("../../models/segmentModel");
const {
  getUploadsDir,
  activeBatchStages,
  publishTtsStepProgress,
  isSpokenSegment,
  invalidateEpisodeRenderCache,
  getRawSegmentText,
} = require("./audioHelpers");

function readRecordedMasterSignature(fullAudioPath, isEpisode, cleanSeries, cleanEpisode) {
  const sigPath = `${fullAudioPath}.sig`;
  if (fs.existsSync(sigPath)) {
    return fs.readFileSync(sigPath, "utf8").trim();
  }
  if (!isEpisode || !cleanSeries || !cleanEpisode) return null;
  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    if (!fs.existsSync(metaPath)) return null;
    const seriesMeta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(cleanEpisode));
    return targetEp?.masterAudioSignature || null;
  } catch (_err) {
    return null;
  }
}

function buildSyncSegmentStartSec(seg, idx) {
  if (typeof seg.audioStartSec === "number" && !isNaN(seg.audioStartSec)) return seg.audioStartSec;
  if (typeof seg.startSec === "number" && !isNaN(seg.startSec)) return seg.startSec;
  return parseTimeToSec(seg.start, idx * 4);
}

function mergeBatchSegmentPreservingConcurrentTextEdit(diskSeg, freshSeg) {
  if (!freshSeg) return diskSeg;
  if (!diskSeg || typeof diskSeg !== "object") return freshSeg;
  const diskKhmer = String(getSegmentKhmerText(diskSeg) || diskSeg.text || "").trim();
  const freshKhmer = String(getSegmentKhmerText(freshSeg) || freshSeg.text || "").trim();
  if (diskKhmer && freshKhmer && diskKhmer !== freshKhmer) {
    return {
      ...diskSeg,
      ...freshSeg,
      textKh: diskSeg.textKh ?? diskKhmer,
      khmerText: diskSeg.khmerText ?? diskKhmer,
      khmerTranslatedText: diskSeg.khmerTranslatedText ?? diskKhmer,
      khmer: diskSeg.khmer ?? diskKhmer,
      ...(diskSeg.manualTextOverride !== undefined ? { manualTextOverride: diskSeg.manualTextOverride } : {}),
      ...(diskSeg.originalChineseText !== undefined ? { originalChineseText: diskSeg.originalChineseText } : {}),
      ...(diskSeg.chineseText !== undefined ? { chineseText: diskSeg.chineseText } : {}),
      ...(diskSeg.textZh !== undefined ? { textZh: diskSeg.textZh } : {}),
      audioOutdated: true,
      audioGenerated: false,
      ttsStatus: "outdated",
    };
  }
  return { ...diskSeg, ...freshSeg };
}

async function persistImmediateBatchSegments(dirCtx, updatedSegments, hasAnyFailures) {
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return;
  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    await withSeriesMetadataLock(cleanSeries, async () => {
      if (!fs.existsSync(metaPath)) return;
      await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (targetEp) => {
        if (!targetEp) return false;
        if (!targetEp.scriptData) targetEp.scriptData = {};
        if (Array.isArray(targetEp.scriptData.segments) && targetEp.scriptData.segments.length > 0) {
          const updatedMap = new Map(updatedSegments.map((s) => [String(s?.id ?? s?.segmentId ?? s?.index), s]));
          const diskIds = new Set(targetEp.scriptData.segments.map((s) => String(s?.id ?? s?.segmentId ?? s?.index)));
          const mergedExisting = targetEp.scriptData.segments.map((s) =>
            mergeBatchSegmentPreservingConcurrentTextEdit(s, updatedMap.get(String(s?.id ?? s?.segmentId ?? s?.index)))
          );
          const extraIncoming = updatedSegments.filter((s) => !diskIds.has(String(s?.id ?? s?.segmentId ?? s?.index)));
          targetEp.scriptData.segments = extraIncoming.length > 0 ? [...mergedExisting, ...extraIncoming] : mergedExisting;
        } else {
          targetEp.scriptData.segments = updatedSegments;
        }
        targetEp.scriptData.hasScript = targetEp.scriptData.segments.length > 0;
        targetEp.scriptData.totalSegments = targetEp.scriptData.segments.length;
        targetEp.scriptData.updatedAt = Math.max(Date.now(), Number(targetEp.scriptData.updatedAt || 0) + 1);
        const anyConcurrentOutdated = targetEp.scriptData.segments.some(
          (s) => s && (s.audioOutdated === true || s.ttsStatus === "outdated")
        );
        targetEp.audioGenerated = !hasAnyFailures && !anyConcurrentOutdated && updatedSegments.some((s) => s.audioGenerated && !s._failed);
        targetEp.audioOutdated = Boolean(hasAnyFailures || anyConcurrentOutdated);
        targetEp.isAudioOutdated = Boolean(hasAnyFailures || anyConcurrentOutdated);
        targetEp.hasAudio = updatedSegments.some((s) => s.audioPath && fs.existsSync(s.audioPath));
        invalidateEpisodeRenderCache(targetEp);
        console.log(`[TTS] Immediately persisted ${targetEp.scriptData.segments.length} segments with audio to series.json for episode ${cleanEpisode}`);
        return true;
      }, { skipDiskHydration: true, skipNormalize: true });
    });
  } catch (saveErr) {
    console.warn("[TTS] Error saving updated segments to series.json:", saveErr.message);
  }
}

function isSegmentReadyForMasterSync(s) {
  if (shouldSkipNonSpeechTts(s) || hasUnresolvedCharacterVoiceConflict(s)) return false;
  if (!validateKhmerAcknowledgment(getRawSegmentText(s), getSegmentChineseText(s), s).valid) return false;
  return Boolean(s.audioPath && s.ttsStatus !== "empty_text" && fs.existsSync(s.audioPath));
}

const pendingBatchMasterSyncs = new Map();
const latestQueuedMasterSyncToken = new Map();
const MAX_GLOBAL_BACKGROUND_MASTER_SYNCS = Math.max(
  1,
  Math.min(3, Number(process.env.MASTER_SYNC_CONCURRENCY) || 2)
);
let activeBackgroundMasterSyncs = 0;
const backgroundMasterSyncWaiters = [];
let masterSyncSeq = 0;

function acquireBackgroundMasterSyncSlot() {
  if (activeBackgroundMasterSyncs < MAX_GLOBAL_BACKGROUND_MASTER_SYNCS) {
    activeBackgroundMasterSyncs += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    backgroundMasterSyncWaiters.push(resolve);
  });
}

function releaseBackgroundMasterSyncSlot() {
  const next = backgroundMasterSyncWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeBackgroundMasterSyncs = Math.max(0, activeBackgroundMasterSyncs - 1);
}

async function runWithGlobalMasterSyncSlot(taskFn) {
  await acquireBackgroundMasterSyncSlot();
  try {
    return await taskFn();
  } finally {
    releaseBackgroundMasterSyncSlot();
  }
}

function buildBatchMasterSyncKey(seriesId, episodeId) {
  return `${String(seriesId || "default")}:${String(episodeId || "single")}`;
}

async function awaitPendingBatchMasterSync(seriesId, episodeId) {
  const key = buildBatchMasterSyncKey(seriesId, episodeId);
  const pending = pendingBatchMasterSyncs.get(key);
  if (pending) {
    try {
      await pending;
    } catch (_) {}
  }
}

function enqueueBackgroundMasterSync(seriesId, episodeId, taskFn) {
  const key = buildBatchMasterSyncKey(seriesId, episodeId);
  const myToken = ++masterSyncSeq;
  latestQueuedMasterSyncToken.set(key, myToken);
  const prevPromise = pendingBatchMasterSyncs.get(key) || Promise.resolve();
  const bgPromise = prevPromise
    .catch(() => {})
    .then(async () => {
      if (latestQueuedMasterSyncToken.get(key) !== myToken) {
        return;
      }
      await acquireBackgroundMasterSyncSlot();
      try {
        if (latestQueuedMasterSyncToken.get(key) !== myToken) {
          return;
        }
        await taskFn();
      } finally {
        releaseBackgroundMasterSyncSlot();
      }
    })
    .finally(() => {
      if (pendingBatchMasterSyncs.get(key) === bgPromise) {
        pendingBatchMasterSyncs.delete(key);
      }
      if (latestQueuedMasterSyncToken.get(key) === myToken) {
        latestQueuedMasterSyncToken.delete(key);
      }
    });
  pendingBatchMasterSyncs.set(key, bgPromise);
  return bgPromise;
}

function scheduleBackgroundBatchMasterNarration(params) {
  const { updatedSegments, fullAudioPath, relAudioUrl, dirCtx, forceRegen, bypassPhraseCache = false, rebuiltOutputCount = 0, hasAnyFailures, newlySynthesizedCount, reusedCount } = params;
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  const syncSegments = updatedSegments.filter(isSegmentReadyForMasterSync).map((s, idx) => ({
    ...s,
    audioPath: s.audioPath,
    startSec: buildSyncSegmentStartSec(s, idx),
  }));
  const currentMasterSig = computeMasterAudioSignature(syncSegments);
  const recordedMasterSig = readRecordedMasterSignature(fullAudioPath, isEpisode, cleanSeries, cleanEpisode);
  const isMasterSigValid = Boolean(currentMasterSig && recordedMasterSig === currentMasterSig);

  const canSkipRedundantMasterMerge =
    !hasAnyFailures &&
    newlySynthesizedCount === 0 &&
    (!forceRegen || (!bypassPhraseCache && rebuiltOutputCount === 0)) &&
    fs.existsSync(fullAudioPath) &&
    fs.statSync(fullAudioPath).size > 1000 &&
    isMasterSigValid;

  if (canSkipRedundantMasterMerge) {
    console.log(`[TTS] ⚡ Master Audio Signature matched (${currentMasterSig.substring(0, 8)}) and all ${reusedCount} clips verified. Skipping redundant master audio merge.`);
    return { narrationSynced: true, masterAudioMergeMs: 0, currentMasterSig, backgroundPending: false };
  }
  if (syncSegments.length === 0) {
    return { narrationSynced: false, masterAudioMergeMs: 0, currentMasterSig, backgroundPending: false };
  }

  enqueueBackgroundMasterSync(cleanSeries, cleanEpisode, async () => {
    const mergeStart = Date.now();
    try {
      await createSynchronizedNarrationAudio(syncSegments, fullAudioPath);
      const narrationSynced = fs.existsSync(fullAudioPath);
      if (narrationSynced && currentMasterSig) {
        try {
          fs.writeFileSync(`${fullAudioPath}.sig`, currentMasterSig, "utf8");
        } catch (_err) {}
      }
      await persistFinalBatchAudioStatus(dirCtx, updatedSegments, fullAudioPath, relAudioUrl, {
        hasAnyFailures,
        narrationSynced,
        currentMasterSig,
        skipSegmentMerge: true,
      });
      console.log(`[TTS] 🎙️ Background batch master narration synced for ${cleanSeries}/${cleanEpisode || dirCtx.cleanName} in ${Date.now() - mergeStart}ms`);
    } catch (syncErr) {
      console.warn("[TTS] Background batch master narration warning:", syncErr.message);
    }
  });
  return { narrationSynced: false, masterAudioMergeMs: 0, currentMasterSig, backgroundPending: true };
}

async function syncBatchMasterNarration(params) {
  const { updatedSegments, fullAudioPath, dirCtx, forceRegen, bypassPhraseCache = false, rebuiltOutputCount = 0, hasAnyFailures, newlySynthesizedCount, reusedCount, batchKey, totalCount } = params;
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  const syncSegments = updatedSegments.filter(isSegmentReadyForMasterSync).map((s, idx) => ({
    ...s,
    audioPath: s.audioPath,
    startSec: buildSyncSegmentStartSec(s, idx),
  }));
  const currentMasterSig = computeMasterAudioSignature(syncSegments);
  const recordedMasterSig = readRecordedMasterSignature(fullAudioPath, isEpisode, cleanSeries, cleanEpisode);
  const isMasterSigValid = Boolean(currentMasterSig && recordedMasterSig === currentMasterSig);

  const canSkipRedundantMasterMerge =
    !hasAnyFailures &&
    newlySynthesizedCount === 0 &&
    (!forceRegen || (!bypassPhraseCache && rebuiltOutputCount === 0)) &&
    fs.existsSync(fullAudioPath) &&
    fs.statSync(fullAudioPath).size > 1000 &&
    isMasterSigValid;

  if (canSkipRedundantMasterMerge) {
    console.log(`[TTS] ⚡ Master Audio Signature matched (${currentMasterSig.substring(0, 8)}) and all ${reusedCount} clips verified. Skipping redundant master audio merge.`);
    return { narrationSynced: true, masterAudioMergeMs: 0, currentMasterSig };
  }
  if (syncSegments.length === 0) {
    return { narrationSynced: false, masterAudioMergeMs: 0, currentMasterSig };
  }

  activeBatchStages.set(batchKey, { stage: "syncing", total: totalCount });
  publishTtsStepProgress(cleanSeries, cleanEpisode, {
    stage: "syncing",
    progress: 98,
    current: totalCount,
    total: totalCount,
    message: "Master audio sync",
  });
  const mergeStart = Date.now();
  try {
    await createSynchronizedNarrationAudio(syncSegments, fullAudioPath);
    const narrationSynced = fs.existsSync(fullAudioPath);
    if (narrationSynced && currentMasterSig) {
      try {
        fs.writeFileSync(`${fullAudioPath}.sig`, currentMasterSig, "utf8");
      } catch (_err) {
        // Non-fatal signature cache write
      }
    }
    return { narrationSynced, masterAudioMergeMs: Date.now() - mergeStart, currentMasterSig };
  } catch (syncErr) {
    console.warn("[TTS] Could not build master narration audio:", syncErr.message);
    return { narrationSynced: false, masterAudioMergeMs: 0, currentMasterSig };
  }
}

function hasMissingOrErrorAudioState(s) {
  if (s.audioOutdated || s.ttsStatus === "outdated" || s.ttsStatus === "error") return true;
  if (!s.audioPath || !fs.existsSync(s.audioPath)) return true;
  const statusLower = String(s.ttsStatus || s.status || "").trim().toLowerCase();
  const isExplicitlyReady = (statusLower === "ready" || statusLower === "audio_ready") && s.audioGenerated !== false && s.audioFileMissing !== true;
  if (s.status === "tts_error" || (!isExplicitlyReady && (s.error || s._failed))) return true;
  return false;
}

function isSpokenSegmentUnhealthy(s) {
  return isSpokenSegment(s) && hasMissingOrErrorAudioState(s);
}

function mergeUpdatedSegmentsIntoEpisode(targetEp, updatedSegments) {
  if (!Array.isArray(updatedSegments) || updatedSegments.length === 0) return;
  if (!Array.isArray(targetEp.scriptData?.segments)) return;
  const segKey = (s) => String(s?.id ?? s?.segmentId ?? s?.index);
  const segMap = new Map(updatedSegments.map((s) => [segKey(s), s]));
  targetEp.scriptData.segments = targetEp.scriptData.segments.map((s) => {
    const fresh = segMap.get(segKey(s));
    return fresh ? mergeBatchSegmentPreservingConcurrentTextEdit(s, fresh) : s;
  });
}

function applyFinalBatchMetadataToEpisode(targetEp, updatedSegments, fullAudioPath, relAudioUrl, params) {
  const { hasAnyFailures, narrationSynced, currentMasterSig, skipSegmentMerge = false, backgroundPending = false } = params;
  if (!skipSegmentMerge) {
    mergeUpdatedSegmentsIntoEpisode(targetEp, updatedSegments);
  }
  targetEp.audioGenerated = !hasAnyFailures && updatedSegments.some((s) => s.audioGenerated);
  if (backgroundPending) {
    // Background FFmpeg master merge is still running; preserve segment-level audio availability
    // and avoid publishing a stale pre-merge fullAudioUrl or flipping hasAudio back to false.
    targetEp.hasAudio = Boolean(
      targetEp.hasAudio || updatedSegments.some((s) => s.audioPath && fs.existsSync(s.audioPath))
    );
  } else {
    targetEp.hasAudio = fs.existsSync(fullAudioPath);
    if (targetEp.hasAudio) {
      targetEp.fullAudioUrl = relAudioUrl;
      targetEp.fullAudioPath = fullAudioPath;
    }
  }
  if (narrationSynced && currentMasterSig) targetEp.masterAudioSignature = currentMasterSig;
  const hasRemainingOutdated = Array.isArray(targetEp.scriptData?.segments) &&
    targetEp.scriptData.segments.some(isSpokenSegmentUnhealthy);
  const nextAudioOutdated = Boolean(hasRemainingOutdated || hasAnyFailures);
  targetEp.audioOutdated = nextAudioOutdated;
  targetEp.isAudioOutdated = nextAudioOutdated;

  // Guard double invalidation when already invalidated immediately after segment persistence
  if (targetEp.renderedVideo !== null) {
    const prevRenderedAt = Number(targetEp.renderedVideo?.renderedAt || 0);
    targetEp.renderedVideo = null;
    targetEp.renderInvalidatedAt = Math.max(Date.now(), Number(targetEp.renderInvalidatedAt || 0) + 1, prevRenderedAt > 0 ? prevRenderedAt + 1 : 0);
  }
}

async function persistFinalBatchAudioStatus(dirCtx, updatedSegments, fullAudioPath, relAudioUrl, params) {
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return;

  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    await withSeriesMetadataLock(cleanSeries, async () => {
      if (!fs.existsSync(metaPath)) return;
      await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (targetEp) => {
        if (!targetEp) return false;
        applyFinalBatchMetadataToEpisode(targetEp, updatedSegments, fullAudioPath, relAudioUrl, params);
        console.log(`[TTS] Auto-persisted audioGenerated=${targetEp.audioGenerated} (audioOutdated=${Boolean(targetEp.audioOutdated)}) in series.json for episode ${cleanEpisode}`);
        return true;
      }, { skipDiskHydration: true, skipNormalize: true });
    });
  } catch (saveErr) {
    console.warn("[TTS] Could not persist audio status in series.json:", saveErr.message);
  }
}

module.exports = {
  readRecordedMasterSignature,
  buildSyncSegmentStartSec,
  mergeBatchSegmentPreservingConcurrentTextEdit,
  persistImmediateBatchSegments,
  syncBatchMasterNarration,
  scheduleBackgroundBatchMasterNarration,
  enqueueBackgroundMasterSync,
  runWithGlobalMasterSyncSlot,
  MAX_GLOBAL_BACKGROUND_MASTER_SYNCS,
  awaitPendingBatchMasterSync,
  isSpokenSegmentUnhealthy,
  persistFinalBatchAudioStatus,
};
