const fs = require("fs");
const path = require("path");
const {
  isSafeUploadPath,
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const {
  AUTOFIT_MAX_SPEED,
  MAX_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  stripUrlQuery,
  resolveSegmentBaseAudioDuration,
  computeTwoStageAutoFitPlacement,
} = require("../../utils/autoFitPlacement");
const { parseTimeToSec, getMediaDuration } = require("../../services/ffmpegService");
const { parseMp3DurationFast } = require("../../utils/mp3Duration");
const { getUploadsDir, firstTruthy } = require("./audioHelpers");
const {
  resolveAutoFitSegmentAudioPath,
  clearWaveformFields,
  appendAutoFitProgressLog,
} = require("./audioAutoFitPersistence");

const r3 = (n) => parseFloat(Number(n || 0).toFixed(3));

function createAllowedAutoFitAudioPathChecker(seriesId, episodeId) {
  const uploadsDir = getUploadsDir();
  const cleanFitSeries = sanitizeProjectName(seriesId);
  const cleanFitEpisode = sanitizeEpisodeId(episodeId);
  const allowedSeriesDir = path.join(uploadsDir, "projects", cleanFitSeries);
  const allowedEpisodeAudioDir = path.join(allowedSeriesDir, "episodes", cleanFitEpisode, "audio");
  const allowedCacheDir = path.join(uploadsDir, "cache");
  const resolvedUploadsRoot = path.resolve(uploadsDir).toLowerCase();

  return (candidatePath) => {
    if (!candidatePath || typeof candidatePath !== "string") return false;
    if (!/\.(?:mp3|wav|m4a|ogg|aac)$/i.test(candidatePath)) return false;
    if (!isSafeUploadPath(candidatePath, uploadsDir)) return false;
    const resolvedCandidate = path.resolve(candidatePath);
    if (fs.existsSync(allowedEpisodeAudioDir) && isSafeUploadPath(resolvedCandidate, allowedEpisodeAudioDir)) return true;
    if (fs.existsSync(allowedSeriesDir) && isSafeUploadPath(resolvedCandidate, allowedSeriesDir)) return true;
    if (fs.existsSync(allowedCacheDir) && isSafeUploadPath(resolvedCandidate, allowedCacheDir)) return true;
    return path.dirname(resolvedCandidate).toLowerCase() === resolvedUploadsRoot;
  };
}

function buildAutoFitWorkItems(updatedSegments, targetSet, isAllowedAutoFitAudioPath, scope = null) {
  const workItems = [];
  for (let i = 0; i < updatedSegments.length; i++) {
    const seg = { ...updatedSegments[i] };
    if (targetSet && !targetSet.has(String(seg.id ?? i))) continue;
    const resolvedAudio = resolveAutoFitSegmentAudioPath(seg, scope, isAllowedAutoFitAudioPath);
    if (!resolvedAudio) continue;
    const slotStart = typeof seg.startSec === "number" ? seg.startSec : parseTimeToSec(seg.start, i * 4);
    const slotEnd = typeof seg.endSec === "number" ? seg.endSec : parseTimeToSec(seg.end, slotStart + 2.5);
    workItems.push({
      idx: i,
      seg,
      resolvedAudio,
      slotStart,
      slotDur: Math.max(0.2, slotEnd - slotStart),
      currentDur: resolveSegmentBaseAudioDuration(seg, Math.max(0.2, slotEnd - slotStart)),
    });
  }
  return workItems;
}

function inferAudioFileSpeed(seg, probedFileDur) {
  if (typeof seg.audioFileSpeed === "number" && Number.isFinite(seg.audioFileSpeed) && seg.audioFileSpeed > 0) {
    return Math.min(4.0, Math.max(0.25, seg.audioFileSpeed));
  }
  const storedBase = Number(firstTruthy(seg.baseAudioDurationSec, seg.rawAudioDurationSec, seg.naturalAudioDuration, 0));
  const applied = Number(seg.appliedSpeed || 1.0);
  if (storedBase > 0 && probedFileDur > 0) {
    if (Math.abs(probedFileDur - storedBase) <= Math.max(0.06, storedBase * 0.04)) return 1.0;
    if (applied > 1.01 && Math.abs(probedFileDur * applied - storedBase) <= Math.max(0.12, storedBase * 0.08)) {
      return Math.min(4.0, Math.max(0.25, applied));
    }
  }
  if (applied > 1.01 && !seg.userCustomSpeed && storedBase <= 0) {
    return Math.min(4.0, Math.max(0.25, applied));
  }
  return 1.0;
}

async function getAutoFitAudioDuration(filePath, durationProbe = getMediaDuration) {
  if (path.extname(filePath).toLowerCase() === ".mp3") {
    const fastDuration = parseMp3DurationFast(filePath);
    if (Number.isFinite(fastDuration) && fastDuration > 0) return fastDuration;
  }
  return durationProbe(filePath);
}

async function restoreRawBaseAudioIfSafe(seg, resolvedAudio, priorFileSpeed, isAllowedAutoFitAudioPath, durationProbe = getMediaDuration, scope = null) {
  const rawCandidate = seg.rawAudioPath ? stripUrlQuery(seg.rawAudioPath) : null;
  const rawScope = rawCandidate && !path.isAbsolute(rawCandidate) && !/^[/\\]?uploads[/\\]/i.test(rawCandidate)
    ? (scope || {})
    : {};
  const resolvedRawCandidate = rawCandidate ? resolveMediaFile(rawCandidate, rawScope) : null;
  const cleanBasePath = (
    resolvedRawCandidate &&
    isAllowedAutoFitAudioPath(resolvedRawCandidate) &&
    fs.existsSync(resolvedRawCandidate)
  ) ? resolvedRawCandidate : null;

  const canRestore = Boolean(
    cleanBasePath &&
    isAllowedAutoFitAudioPath(resolvedAudio) &&
    path.resolve(cleanBasePath) !== path.resolve(resolvedAudio) &&
    priorFileSpeed > 1.01
  );
  if (!canRestore) return { restored: false, fileDur: null };

  try {
    fs.copyFileSync(cleanBasePath, resolvedAudio);
    const rawDur = await getAutoFitAudioDuration(resolvedAudio, durationProbe);
    if (rawDur && rawDur > 0) return { restored: true, fileDur: rawDur };
  } catch (_err) {
    return { restored: false, fileDur: null };
  }
  return { restored: false, fileDur: null };
}

async function probeSingleAutoFitItem(item, isAllowedAutoFitAudioPath, durationProbe = getMediaDuration, scope = null) {
  const { seg, resolvedAudio, slotDur } = item;
  const probedBefore = await getAutoFitAudioDuration(resolvedAudio, durationProbe).catch(() => null);
  const initialFileSpeed = inferAudioFileSpeed(seg, probedBefore || 0);
  const restoredRes = await restoreRawBaseAudioIfSafe(seg, resolvedAudio, initialFileSpeed, isAllowedAutoFitAudioPath, durationProbe, scope);

  if (restoredRes.restored && restoredRes.fileDur > 0) {
    const dur = r3(restoredRes.fileDur);
    return { baseDur: dur, fileSpeed: 1.0, fileDur: dur, restoredRawAudio: true };
  }
  if (probedBefore && probedBefore > 0) {
    const fileDur = r3(probedBefore);
    return { baseDur: r3(fileDur * initialFileSpeed), fileSpeed: initialFileSpeed, fileDur, restoredRawAudio: false };
  }
  const fallbackBase = resolveSegmentBaseAudioDuration(seg, slotDur);
  const fallbackFileSpeed = typeof seg.audioFileSpeed === "number" && seg.audioFileSpeed > 0 ? seg.audioFileSpeed : 1.0;
  return { baseDur: fallbackBase, fileSpeed: fallbackFileSpeed, fileDur: r3(fallbackBase / fallbackFileSpeed), restoredRawAudio: false };
}

async function probeAutoFitDurationsInParallel(workItems, abortState, isAllowedAutoFitAudioPath = null, scope = null) {
  const probedMap = new Map();
  if (workItems.length === 0) return probedMap;
  const allowCheck = typeof isAllowedAutoFitAudioPath === "function" ? isAllowedAutoFitAudioPath : () => false;

  let probeCursor = 0;
  const probeWorkers = Math.min(8, workItems.length);
  await Promise.all(
    Array.from({ length: probeWorkers }, async () => {
      while (probeCursor < workItems.length && !abortState.aborted) {
        const item = workItems[probeCursor++];
        const timing = await probeSingleAutoFitItem(item, allowCheck, getMediaDuration, scope);
        item.currentDur = timing.baseDur;
        probedMap.set(item.idx, timing);
      }
    })
  );
  return probedMap;
}

const VOICE_IDENTITY_FIELDS = [
  "voiceId", "khmerVoiceId", "voice", "voiceOverride", "speaker", "speakerId",
  "gender", "voiceGender", "speakerGender", "voiceAssignmentSource",
];
const STALE_AUDIO_BASE_FIELDS = [
  "rawAudioPath", "baseAudioDurationSec", "rawAudioDurationSec", "naturalAudioDuration",
  "audioFileSpeed", "audioFileDurationSec",
];

/**
 * Items whose voice is still longer than the script slot even at the speed cap.
 */
function findTooLongAutoFitItems(workItems, probedMap, cap = AUTOFIT_MAX_SPEED, toleranceSec = 0.02) {
  const tooLong = [];
  for (const item of workItems) {
    const base = Number(probedMap.get(item.idx)?.baseDur);
    if (!(base > 0)) continue;
    if (base / cap > item.slotDur + toleranceSec) tooLong.push(item);
  }
  return tooLong;
}

/**
 * Shorten Khmer text + regenerate TTS ONLY for clips that cannot fit their own script slot at the cap.
 * Voice identity (boy/girl voice, speaker) is always restored from the original segment.
 * Returns the ids that were regenerated (caller re-probes them). Non-fatal.
 */
async function shortenTooLongAutoFitSegments(segments, tooLongItems, probedMap, opts = {}) {
  const { shortenFn, aiClient, audioDir, cap = AUTOFIT_MAX_SPEED, ttsOptions = {} } = opts;
  const regeneratedIdx = [];
  if (!tooLongItems.length || typeof shortenFn !== "function" || !aiClient || !audioDir) return regeneratedIdx;
  const flagged = new Map(tooLongItems.map((it) => [it.idx, it]));
  const temp = segments.map((seg, i) => {
    const item = flagged.get(i);
    if (!item) return { ...seg, userOverridden: true };
    const base = Number(probedMap.get(i)?.baseDur);
    return {
      ...seg,
      userOverridden: false,
      userCustomSpeed: false,
      audioStartSec: item.slotStart,
      startSec: item.slotStart,
      availableSlotDuration: item.slotDur,
      slotDuration: item.slotDur,
      finalAudioDuration: r3(base / cap),
    };
  });
  try {
    const res = await shortenFn({
      segments: temp, audioDir, aiClient, maxOverflowThresholdSec: 0.02, maxSegments: 40, ttsOptions,
    });
    for (const [i, item] of flagged) {
      const out = res?.segments?.[i];
      if (!out || out === temp[i] || out.autoShortenedFrom === undefined) continue;
      const orig = segments[i];
      const merged = { ...out };
      for (const f of VOICE_IDENTITY_FIELDS) {
        if (orig[f] === undefined) delete merged[f]; else merged[f] = orig[f];
      }
      if (orig.userOverridden === undefined) delete merged.userOverridden; else merged.userOverridden = orig.userOverridden;
      if (orig.startSec === undefined) delete merged.startSec; else merged.startSec = orig.startSec;
      merged.audioStartSec = item.slotStart;
      for (const f of STALE_AUDIO_BASE_FIELDS) delete merged[f];
      merged.speed = 1.0;
      merged.appliedSpeed = 1.0;
      segments[i] = merged;
      regeneratedIdx.push(i);
    }
  } catch (err) {
    console.warn(`[Auto-Fit] shorten pass skipped: ${err?.message || err}`);
  }
  return regeneratedIdx;
}
function runTwoStageAutoFitPass(updatedSegments, probedMap, ctx) {
  const { cappedMaxSpeed, targetSet, fitTs, progressKey, seriesId, episodeId, totalDuration = 0 } = ctx;
  const maxNaturalSpeed = Math.min(AUTOFIT_MAX_SPEED, Math.max(1.0, Number(cappedMaxSpeed) || AUTOFIT_MAX_SPEED));

  const placementRes = computeTwoStageAutoFitPlacement(updatedSegments, {
    maxSpeed: maxNaturalSpeed,
    minGapSec: DEFAULT_BREATHING_GAP_SEC,
    totalDuration,
    probedDurationsByIndex: probedMap,
    targetSet,
    fitTs,
  });

  for (const seg of placementRes.segments) {
    if (seg?._wasAutoFitted) clearWaveformFields(seg);
  }

  for (const logMessage of placementRes.stepLogs.slice(0, 40)) {
    appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
      logMessage,
      publish: false,
    });
  }

  appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
    current: placementRes.segments.length,
    fittedCount: placementRes.fittedCount,
    progress: 86,
    message: `⚡ Auto-Fit 2-Stage: ពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា • រុញ Ripple ${placementRes.rippledCount} ឃ្លា លើ VOICE 1`,
    logMessage: `🎯 2-Stage VOICE 1: ពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា (<= ${maxNaturalSpeed.toFixed(2)}x) • Ripple ${placementRes.rippledCount} ឃ្លា • ជាន់គ្នា = ${placementRes.remainingOverlapsCount}`,
  });

  return placementRes;
}

module.exports = {
  createAllowedAutoFitAudioPathChecker,
  buildAutoFitWorkItems,
  getAutoFitAudioDuration,
  probeSingleAutoFitItem,
  probeAutoFitDurationsInParallel,
  findTooLongAutoFitItems,
  shortenTooLongAutoFitSegments,
  runTwoStageAutoFitPass,
};
