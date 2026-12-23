const fs = require("fs");
const path = require("path");
const { isPlaceholderOrEmptyTtsText } = require("../../services/ttsService");
const { hasSlotLockedVoice } = require("../../services/ffmpeg/autoFitSlotAudio");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { createSynchronizedNarrationAudio } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
const { getRawSegmentText } = require("./audioHelpers");

const DEFAULT_MASTER_SYNC_DEBOUNCE_MS = 3500;
const pendingMasterSyncJobs = new Map();

let runtimeDeps = {
  createSynchronizedNarrationAudio,
  withSeriesMetadataLock,
  updateEpisodeMetadataAsync,
  debounceMs: DEFAULT_MASTER_SYNC_DEBOUNCE_MS,
};

function buildMasterSyncKey(dirCtx) {
  const seriesKey = String(dirCtx?.cleanSeries || dirCtx?.cleanName || "default");
  const episodeKey = String(dirCtx?.cleanEpisode || "single");
  return `${seriesKey}:${episodeKey}`;
}

function buildMasterAudioUrl(dirCtx, fullAudioFilename) {
  const stamp = Date.now();
  if (dirCtx.isEpisode) {
    return `/uploads/projects/${dirCtx.cleanSeries}/episodes/${dirCtx.cleanEpisode}/audio/${fullAudioFilename}?t=${stamp}`;
  }
  return `/uploads/projects/${dirCtx.cleanName}/audio/${fullAudioFilename}?t=${stamp}`;
}

function hasAnyRemainingOutdatedSpokenSegment(segments) {
  if (!Array.isArray(segments)) return false;
  return segments.some((s) => {
    const txt = String(getRawSegmentText(s)).trim();
    return (
      Boolean(txt) &&
      s?.ttsStatus !== "empty_text" &&
      !isPlaceholderOrEmptyTtsText(txt) &&
      Boolean(s?.audioOutdated || s?.ttsStatus === "outdated")
    );
  });
}

async function filterAccessibleSyncSegmentsAsync(allSegments, updatedById) {
  const merged = allSegments.map((seg) => {
    if (!seg || seg.id === undefined || seg.id === null) return seg;
    return updatedById.get(String(seg.id)) || seg;
  });

  // Keep missing or rejected spoken cues in the verification set. Dropping one would produce a partial master.
  if (hasSlotLockedVoice(merged)) return merged;
  const checks = await Promise.all(
    merged.map(async (seg) => {
      if (!seg || shouldSkipNonSpeechTts(seg) || !seg.audioPath) return null;
      try {
        await fs.promises.access(seg.audioPath, fs.constants.R_OK);
        return seg;
      } catch (_err) {
        return null;
      }
    })
  );
  return checks.filter(Boolean);
}

async function persistBackgroundMasterUrl(dirCtx, fullAudioUrl, fullAudioPath, deps, masterAudioSignature = null) {
  if (!dirCtx.isEpisode || !dirCtx.cleanSeries || !dirCtx.cleanEpisode) return;
  try {
    await deps.withSeriesMetadataLock(dirCtx.cleanSeries, async () => {
      await deps.updateEpisodeMetadataAsync(
        dirCtx.cleanSeries,
        dirCtx.cleanEpisode,
        (targetEp) => {
          if (!targetEp?.scriptData || !Array.isArray(targetEp.scriptData.segments)) return false;
          if (hasSlotLockedVoice(targetEp.scriptData.segments)) {
            if (targetEp.scriptData.segments.some(s => s.slotPlacementBlocked && !s.isMuted && !s.muted)) return false;
            const { computeMasterAudioSignature } = require("../../services/ttsService");
            if (!masterAudioSignature || computeMasterAudioSignature(targetEp.scriptData.segments) !== masterAudioSignature) return false;
            targetEp.autoFitted = targetEp.scriptData.autoFitted = true;
            targetEp.autoFitVersion = targetEp.scriptData.autoFitVersion = "decoded_slots_v1";
            targetEp.isAudioOutdated = false;
            targetEp.autoFitRuntime = { status: "completed", reviewNeeded: false, reviewCues: [] };
          }
          targetEp.fullAudioUrl = fullAudioUrl;
          targetEp.fullAudioPath = fullAudioPath;
          if (masterAudioSignature) {
            targetEp.masterAudioSignature = masterAudioSignature;
          }
          if (!hasAnyRemainingOutdatedSpokenSegment(targetEp.scriptData.segments)) {
            targetEp.audioOutdated = false;
          }
          targetEp.audioGenerated = true;
          targetEp.hasAudio = true;
          return true;
        },
        { skipDiskHydration: true }
      );
    });
  } catch (err) {
    console.warn("[TTS MasterSync] Background metadata update warning:", err.message);
  }
}

function resolveEffectiveDeps(overrides) {
  return {
    createSynchronizedNarrationAudio:
      overrides?.createSynchronizedNarrationAudio || runtimeDeps.createSynchronizedNarrationAudio,
    withSeriesMetadataLock:
      overrides?.withSeriesMetadataLock || runtimeDeps.withSeriesMetadataLock,
    updateEpisodeMetadataAsync:
      overrides?.updateEpisodeMetadataAsync || runtimeDeps.updateEpisodeMetadataAsync,
    debounceMs: Number.isFinite(Number(overrides?.debounceMs))
      ? Math.max(0, Number(overrides.debounceMs))
      : runtimeDeps.debounceMs,
  };
}

function armMasterSyncTimer(key, entry, debounceMs) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    void runCoalescedMasterSync(key, entry);
  }, debounceMs);
  entry.timer.unref?.();
}

async function runCoalescedMasterSync(key, entry) {
  if (entry.cancelled) {
    pendingMasterSyncJobs.delete(key);
    return;
  }
  if (entry.running) {
    entry.pendingRerun = true;
    return;
  }

  entry.running = true;
  entry.pendingRerun = false;
  const runVersion = entry.version;
  const dirCtx = entry.dirCtx;
  const allSegments = entry.latestAllSegments;
  const updatedSnapshot = new Map(entry.updatedById);
  const deps = resolveEffectiveDeps(entry.overrides);

  try {
    const fullAudioFilename = dirCtx.isEpisode
      ? `${dirCtx.cleanEpisode}_narration_khmer.mp3`
      : `${dirCtx.cleanName}_narration_khmer.mp3`;
    const fullAudioPath = path.join(dirCtx.audioDir, fullAudioFilename);
    const syncSegments = await filterAccessibleSyncSegmentsAsync(allSegments, updatedSnapshot);
    if (syncSegments.length > 0 && !entry.cancelled) {
      await deps.createSynchronizedNarrationAudio(syncSegments, fullAudioPath);
      if (!entry.cancelled && entry.version === runVersion) {
        let masterSig = null;
        try {
          const { computeMasterAudioSignature } = require("../../services/ttsService");
          masterSig = computeMasterAudioSignature(syncSegments);
          if (masterSig) {
            await fs.promises.writeFile(`${fullAudioPath}.sig`, masterSig, "utf8");
          }
        } catch (_sigErr) {}
        const fullAudioUrl = buildMasterAudioUrl(dirCtx, fullAudioFilename);
        await persistBackgroundMasterUrl(dirCtx, fullAudioUrl, fullAudioPath, deps, masterSig);
      }
    }
  } catch (syncErr) {
    console.warn("[TTS MasterSync] Background master narration re-sync warning:", syncErr.message);
  } finally {
    entry.running = false;
    if (entry.cancelled) {
      pendingMasterSyncJobs.delete(key);
    } else if (entry.pendingRerun || entry.version !== runVersion) {
      entry.pendingRerun = false;
      const nextDeps = resolveEffectiveDeps(entry.overrides);
      armMasterSyncTimer(key, entry, nextDeps.debounceMs);
    } else if (!entry.timer) {
      pendingMasterSyncJobs.delete(key);
    }
  }
}

function scheduleBackgroundMasterResync({ dirCtx, allSegments, updatedSegment }, overrides = null) {
  if (!dirCtx || !Array.isArray(allSegments) || allSegments.length === 0) return false;
  const key = buildMasterSyncKey(dirCtx);
  const deps = resolveEffectiveDeps(overrides);

  let entry = pendingMasterSyncJobs.get(key);
  if (!entry || entry.cancelled) {
    entry = {
      key,
      version: 0,
      timer: null,
      running: false,
      pendingRerun: false,
      cancelled: false,
      dirCtx,
      latestAllSegments: allSegments,
      updatedById: new Map(),
      overrides,
    };
    pendingMasterSyncJobs.set(key, entry);
  }

  entry.version += 1;
  entry.dirCtx = dirCtx;
  entry.latestAllSegments = allSegments;
  if (overrides) entry.overrides = overrides;
  if (updatedSegment && updatedSegment.id !== undefined && updatedSegment.id !== null) {
    entry.updatedById.set(String(updatedSegment.id), updatedSegment);
  }

  if (entry.running) {
    entry.pendingRerun = true;
    return true;
  }

  armMasterSyncTimer(key, entry, deps.debounceMs);
  return true;
}

function cancelBackgroundMasterResync(seriesId, episodeId) {
  const key = `${String(seriesId || "default")}:${String(episodeId || "single")}`;
  const entry = pendingMasterSyncJobs.get(key);
  if (!entry) return false;
  entry.cancelled = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  pendingMasterSyncJobs.delete(key);
  return true;
}

function clearAllBackgroundMasterResyncs() {
  for (const [, entry] of pendingMasterSyncJobs.entries()) {
    entry.cancelled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }
  pendingMasterSyncJobs.clear();
}

function getBackgroundMasterSyncStats() {
  return {
    pendingCount: pendingMasterSyncJobs.size,
    keys: Array.from(pendingMasterSyncJobs.keys()),
  };
}

function configureMasterSyncForTest(overrides = null) {
  if (!overrides) {
    runtimeDeps = {
      createSynchronizedNarrationAudio,
      withSeriesMetadataLock,
      updateEpisodeMetadataAsync,
      debounceMs: DEFAULT_MASTER_SYNC_DEBOUNCE_MS,
    };
    return;
  }
  runtimeDeps = {
    ...runtimeDeps,
    ...overrides,
  };
}

module.exports = {
  DEFAULT_MASTER_SYNC_DEBOUNCE_MS,
  hasAnyRemainingOutdatedSpokenSegment,
  scheduleBackgroundMasterResync,
  cancelBackgroundMasterResync,
  clearAllBackgroundMasterResyncs,
  getBackgroundMasterSyncStats,
  configureMasterSyncForTest,
};
