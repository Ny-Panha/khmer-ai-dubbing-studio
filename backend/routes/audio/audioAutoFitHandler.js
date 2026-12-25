const fs = require("fs");
const path = require("path");
const {
  isSafeUploadPath,
  sanitizeProjectName,
  sanitizeEpisodeId,
} = require("../../utils/pathUtils");
const {
  AUTOFIT_MAX_SPEED,
  MAX_NATURAL_SPEED,
  DEFAULT_BREATHING_GAP_SEC,
  resolveSegmentBaseAudioDuration,
  computeTwoStageAutoFitPlacement,
} = require("../../utils/autoFitPlacement");
const { parseTimeToSec, getMediaDuration } = require("../../services/ffmpegService");
const { verifyAudioFileProvenance } = require("../../services/ttsService");
const { parseMp3DurationFast } = require("../../utils/mp3Duration");
const { isSegmentMuted, isSegmentSkipTts } = require("../../models/segmentModel");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { decodedFileDuration, renderSlotAudio } = require("../../services/ffmpeg/autoFitSlotAudio");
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
    if (isSegmentMuted(seg) || isSegmentSkipTts(seg) || shouldSkipNonSpeechTts(seg)) continue;
    if (targetSet && !targetSet.has(String(seg.id ?? i))) continue;
    const resolvedAudio = resolveAutoFitSegmentAudioPath(seg, scope, isAllowedAutoFitAudioPath);
    if (!resolvedAudio || seg._failed || seg.audioOutdated || ["error", "failed"].includes(seg.ttsStatus)) continue;
    const slotStart = typeof seg.startSec === "number" ? seg.startSec : parseTimeToSec(seg.startTime ?? seg.start, NaN);
    const slotEnd = typeof seg.endSec === "number" ? seg.endSec : parseTimeToSec(seg.endTime ?? seg.end, NaN);
    if (!Number.isFinite(slotStart) || !Number.isFinite(slotEnd) || slotStart < 0 || slotEnd <= slotStart) continue;
    workItems.push({
      idx: i,
      seg,
      resolvedAudio,
      slotStart,
      slotEnd,
      slotDur: slotEnd - slotStart,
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

async function probeSingleAutoFitItem(item, isAllowedAutoFitAudioPath, durationProbe = getMediaDuration, scope = null) {
  const { seg, resolvedAudio, slotDur } = item;
  const probedBefore = await getAutoFitAudioDuration(resolvedAudio, durationProbe).catch(() => null);
  const initialFileSpeed = inferAudioFileSpeed(seg, probedBefore || 0);
  if (probedBefore && probedBefore > 0) {
    const fileDur = r3(probedBefore);
    return { baseDur: r3(fileDur * initialFileSpeed), fileSpeed: initialFileSpeed, fileDur, restoredRawAudio: false };
  }
  const fallbackBase = resolveSegmentBaseAudioDuration(seg, slotDur);
  const fallbackFileSpeed = typeof seg.audioFileSpeed === "number" && seg.audioFileSpeed > 0 ? seg.audioFileSpeed : 1.0;
  return { baseDur: fallbackBase, fileSpeed: fallbackFileSpeed, fileDur: r3(fallbackBase / fallbackFileSpeed), restoredRawAudio: false };
}

async function probeAutoFitDurationsInParallel(workItems, abortState) {
  const probedMap = new Map();
  if (workItems.length === 0) return probedMap;

  let probeCursor = 0;
  const probeWorkers = Math.min(4, workItems.length);
  await Promise.all(
    Array.from({ length: probeWorkers }, async () => {
      while (probeCursor < workItems.length && !abortState.aborted) {
        const item = workItems[probeCursor++];
        const provenance = verifyAudioFileProvenance(item.resolvedAudio);
        const fileSpeed = Number(provenance.valid ? provenance.meta.appliedSpeed : item.seg.audioFileSpeed ?? 1);
        const fileDur = await decodedFileDuration(item.resolvedAudio, abortState).catch(() => null);
        if (fileDur > 0 && fileSpeed > 0) {
          item.currentDur = fileDur * fileSpeed;
          probedMap.set(item.idx, { baseDur: item.currentDur, fileSpeed, fileDur });
        }
      }
    })
  );
  return probedMap;
}

const VOICE_IDENTITY_FIELDS = [
  "voiceId", "khmerVoiceId", "voice", "voiceOverride", "speaker", "speakerName", "speakerId",
  "characterId", "gender", "voiceGender", "speakerGender", "voiceAssignmentSource",
  "genderSource", "manualCharacterOverridden", "speakerStatus", "speakerVerified",
  "speakerReviewNeeded", "voiceLabel", "avatar", "badgeColor", "manualTextOverridden",
];
const STALE_AUDIO_BASE_FIELDS = [
  "rawAudioPath", "rawAudioFile", "baseAudioDurationSec", "rawAudioDurationSec", "naturalAudioDuration",
  "audioFileSpeed", "audioFileDurationSec",
];
const SHORTEN_CHUNK_SIZE = 8;
const SHORTEN_MAX_TOTAL = 40;

/**
 * Items whose voice is still longer than the script slot even at the speed cap.
 */
function findTooLongAutoFitItems(workItems, probedMap, cap = AUTOFIT_MAX_SPEED, toleranceSec = 0) {
  const tooLong = [];
  for (const item of workItems) {
    const base = Number(probedMap.get(item.idx)?.baseDur);
    if (!(base > 0)) continue;
    if (base / cap > item.slotDur + toleranceSec) tooLong.push(item);
  }
  return tooLong;
}

async function measureItemsAtCap(workItems, probedMap, cap, signal) {
  const results = new Map();
  const needCapItems = [];
  for (const it of workItems) {
    const probed = probedMap.get(it.idx);
    // Cues that already comfortably fit at 1.0x (with 20ms+ margin and no manual trim/shift)
    // never need a 1.25x atempo decode pass or shortening.
    const comfortablyFitsAtBase = Boolean(
      probed &&
      probed.baseDur > 0 &&
      probed.baseDur <= it.slotDur - 0.02 &&
      !it.seg.userShifted &&
      !it.seg.userTrimmed &&
      Number(it.seg.audioOffset || 0) === 0
    );
    if (comfortablyFitsAtBase) {
      results.set(it.idx, {
        id: it.seg.id ?? it.seg.segmentId ?? it.idx + 1,
        index: it.idx,
        slotStart: it.slotStart,
        slotEnd: it.slotEnd,
        start: it.slotStart,
        speed: cap,
        fileSpeed: probed.fileSpeed,
        reasons: [],
        requiresShortening: false,
      });
    } else {
      needCapItems.push(it);
    }
  }
  if (!needCapItems.length) return results;

  const segments = needCapItems.map(it => ({
    ...it.seg, startSec: it.slotStart, endSec: it.slotEnd, audioStartSec: it.slotStart,
    audioPath: it.resolvedAudio, speed: cap, audioFileSpeed: probedMap.get(it.idx)?.fileSpeed,
  }));
  const { rows } = await renderSlotAudio(segments, null, { signal });
  for (const row of rows) {
    const item = needCapItems[row.index];
    row.requiresShortening = row.reasons.includes("past_slot") ||
      probedMap.get(item.idx)?.baseDur > cap * item.slotDur + 1e-9;
    results.set(item.idx, row);
  }
  return results;
}

async function verifyAutoFitPlacement(result, capMeasurements, cap, resolveAudio, targetSet, signal) {
  // The estimated speed can miss by several milliseconds after FFmpeg's tempo filter.
  // Try the measured cap locally before asking for a rewrite or marking a slot for review.
  // The segment model stores three decimals. Verify the rate that survives reload.
  for (const seg of result.segments) {
    if (seg?._wasAutoFitted && Number.isFinite(seg.speed)) {
      seg.speed = seg.appliedSpeed = Math.min(cap, Math.ceil(seg.speed * 1000 - 1e-9) / 1000);
    }
  }
  const inputs = result.segments.map(seg => ({ ...seg, audioPath: resolveAudio(seg) }));
  let { rows } = await renderSlotAudio(inputs, null, { signal });
  // FFmpeg atempo works in sample windows. Correct only a measured residual, then
  // use the already-measured cap if that smaller correction still cannot fit.
  for (let pass = 0; pass < 2; pass++) {
    let changed = false;
    for (const row of rows) {
      const i = row.index;
      const measured = capMeasurements.get(i);
      if (!row.reasons.includes("past_slot") || !measured?.frames || !result.segments[i]._wasAutoFitted ||
          inputs[i].speed >= cap || measured.duration >= row.duration) continue;
      const corrected = Math.ceil(1000 * inputs[i].speed * row.duration / (row.slotEnd - row.slotStart)) / 1000;
      const speed = pass === 0 ? Math.min(cap, corrected) : cap;
      inputs[i].speed = result.segments[i].appliedSpeed = result.segments[i].speed = speed;
      changed = true;
    }
    if (!changed) break;
    ({ rows } = await renderSlotAudio(inputs, null, { signal }));
  }
  // Only accepted takes occupy the lane. An overlong proposal cannot displace its next cue.
  let placedEnd = 0;
  result.reviewCues = [];
  for (const row of rows) {
    const reasons = row.reasons.filter(reason => reason !== "overlap");
    if (capMeasurements.get(row.index)?.requiresShortening && !reasons.includes("past_slot")) {
      reasons.push("required_speed_exceeds_cap");
    }
    if (row.frames && row.start < placedEnd - 1e-9) reasons.push("overlap");
    if (reasons.length) result.reviewCues.push({ id: row.id, reasons });
    else placedEnd = row.end;
    row.placementReasons = reasons;
  }
  result.tooLongCount = rows.filter(row => row.reasons.includes("past_slot")).length;
  result.remainingOverlapsCount = rows.filter(row => row.overlapSec > 0).length;
  for (const row of rows) {
    const seg = result.segments[row.index];
    if (targetSet && !targetSet.has(String(seg.id ?? row.index))) continue;
    seg.slotPlacementBlocked = row.placementReasons.length > 0;
    seg.autoFitReviewReasons = row.placementReasons;
    seg.autoFitStatus = row.reasons.includes("past_slot") ? "too_long" : row.placementReasons.length ? "review" : "fit";
    seg.audioOverrun = row.reasons.includes("past_slot");
    if (row.frames) {
      seg.audioEndSec = row.end;
      seg.audioDurationSec = seg.audioDuration = seg.finalAudioDuration = row.duration;
      if (seg.audioOverrun) seg.overflowSec = row.end - row.slotEnd;
      if (!seg.slotPlacementBlocked && seg._wasAutoFitted) {
        delete seg.overflowSec;
        seg.safetyMarginSec = row.slotEnd - row.end;
        seg.overlapRisk = "LOW";
        seg.overlapPreventionStatus = "SAFE";
        seg.syncWarning = null;
      }
    }
  }
  result.speedAdjustedCount = rows.filter(row => row.speed > 1 && result.segments[row.index]._wasAutoFitted).length;
}

/**
 * Shorten Khmer text + regenerate TTS ONLY for clips that cannot fit their own script slot at the cap.
 * Chunks items into bounded batches so one timeout never aborts an entire episode.
 * Voice identity (boy/girl voice, speaker) is always restored from the original segment,
 * and regenerated file speed is preserved to prevent hidden double-speed stacking.
 * Returns the indices that were regenerated (caller re-probes them). Non-fatal.
 */
async function shortenTooLongAutoFitSegments(segments, tooLongItems, probedMap, opts = {}) {
  const {
    shortenFn,
    aiClient,
    audioDir,
    cap = AUTOFIT_MAX_SPEED,
    ttsOptions = {},
    chunkSize = SHORTEN_CHUNK_SIZE,
    maxTotal = SHORTEN_MAX_TOTAL,
    shouldAbort = null,
    signal = null,
  } = opts;
  const regeneratedIdx = [];
  if (!tooLongItems.length || typeof shortenFn !== "function" || !aiClient || !audioDir) return regeneratedIdx;
  const eligible = tooLongItems.filter((it) => {
    const orig = segments[it.idx];
    if (!orig) return false;
    return !(orig.userOverridden || orig.userShifted || orig.manualTextOverride || orig.userCustomSpeed || orig.userTrimmed || Number(orig.audioOffset || 0) !== 0 || orig.manualTextOverridden || orig.translationSource === "manual");
  }).slice(0, Math.max(1, Number(maxTotal) || SHORTEN_MAX_TOTAL));
  if (!eligible.length) return regeneratedIdx;

  const safeChunkSize = Math.max(1, Math.min(SHORTEN_CHUNK_SIZE, Number(chunkSize) || SHORTEN_CHUNK_SIZE));
  const failedModels = new Set();
  let preferredModel = null;
  const mergedTtsOptions = {
    autoStretch: false,
    compareBaseDur: true,
    honorResolvedVoice: true,
    autoShortenTimeoutMs: 10000,
    ...ttsOptions,
    failedModels,
    onModelFailed: (m) => { if (m) failedModels.add(m); },
  };

  for (let offset = 0; offset < eligible.length; offset += safeChunkSize) {
    if (signal?.aborted || (typeof shouldAbort === "function" && shouldAbort())) break;
    const chunk = eligible.slice(offset, offset + safeChunkSize);
    const flagged = new Map(chunk.map((it) => [it.idx, it]));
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
        endSec: Number.isFinite(item.slotEnd) ? item.slotEnd : r3(item.slotStart + item.slotDur),
        availableSlotDuration: item.slotDur,
        slotDuration: item.slotDur,
        baseAudioDurationSec: base > 0 ? base : seg.baseAudioDurationSec,
        rawAudioDurationSec: base > 0 ? base : seg.rawAudioDurationSec,
        finalAudioDuration: item.capDuration ?? base / cap,
        overflowSec: Math.max(0, (item.capDuration ?? base / cap) - item.slotDur),
      };
    });
    try {
      const res = await shortenFn({
        segments: temp,
        audioDir,
        aiClient,
        modelName: preferredModel,
        maxOverflowThresholdSec: 0,
        maxSegments: chunk.length,
        signal,
        ttsOptions: mergedTtsOptions,
      });
      if (res?.modelUsed) {
        preferredModel = res.modelUsed;
        failedModels.delete(res.modelUsed);
      }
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
        if (orig.endSec === undefined) delete merged.endSec; else merged.endSec = orig.endSec;
        merged.audioStartSec = item.slotStart;
        const regenFileSpeed = Number(out.audioFileSpeed ?? out.appliedSpeed ?? 1);
        if (!(regenFileSpeed > 0 && regenFileSpeed <= cap)) continue;
        for (const f of STALE_AUDIO_BASE_FIELDS) delete merged[f];
        merged.audioFileSpeed = regenFileSpeed;
        merged.speed = regenFileSpeed;
        merged.appliedSpeed = regenFileSpeed;
        segments[i] = merged;
        regeneratedIdx.push(i);
      }
    } catch (err) {
      console.warn(`[Auto-Fit] shorten chunk ${Math.floor(offset / safeChunkSize) + 1} skipped: ${err?.message || err}`);
    }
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

  const tooLongNote = placementRes.tooLongCount > 0 ? ` • វែងលើស ${placementRes.tooLongCount} ឃ្លា` : "";
  appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
    current: placementRes.segments.length,
    fittedCount: placementRes.fittedCount,
    progress: 86,
    message: `⚡ Auto-Fit Slot-Lock: ពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា (<= ${maxNaturalSpeed.toFixed(2)}x)${tooLongNote}`,
    logMessage: `🎯 Slot-Lock VOICE 1: ពន្លឿន ${placementRes.speedAdjustedCount} ឃ្លា (<= ${maxNaturalSpeed.toFixed(2)}x) • វែងលើស = ${placementRes.tooLongCount} • ជាន់គ្នា = ${placementRes.remainingOverlapsCount}`,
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
  measureItemsAtCap,
  verifyAutoFitPlacement,
  shortenTooLongAutoFitSegments,
  runTwoStageAutoFitPass,
};
