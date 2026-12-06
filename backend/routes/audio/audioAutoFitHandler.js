const fs = require("fs");
const path = require("path");
const {
  isSafeUploadPath,
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const {
  extractCleanAudioCandidate,
  appendCacheBustParam,
  computeNextClipBudgets,
} = require("../../utils/autoFitPlacement");
const { parseTimeToSec, autoStretchTtsAudio, getMediaDuration } = require("../../services/ffmpegService");
const { getUploadsDir, firstTruthy } = require("./audioHelpers");
const { clearWaveformFields, appendAutoFitProgressLog } = require("./audioAutoFitPersistence");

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

function buildSingleAutoFitWorkItem(seg, i, budget, resolvedAudio) {
  const slotStart = budget ? budget.slotStart : (typeof seg.startSec === "number" ? seg.startSec : parseTimeToSec(seg.start, i * 4));
  const slotEnd = budget ? budget.slotEnd : (typeof seg.endSec === "number" ? seg.endSec : parseTimeToSec(seg.end, slotStart + 2.5));
  const slotDur = budget ? budget.slotDur : Math.max(0.2, slotEnd - slotStart);
  const nonOverlapMaxDur = budget ? budget.nonOverlapMaxDur : null;
  const effectiveStart = (seg.userShifted && typeof seg.audioStartSec === "number" && Number.isFinite(seg.audioStartSec))
    ? seg.audioStartSec
    : slotStart;
  const availableSlot = nonOverlapMaxDur !== null
    ? nonOverlapMaxDur
    : (slotDur > 0.30 ? Math.max(0.25, parseFloat((slotDur - 0.05).toFixed(3))) : slotDur);
  const metaDur = Number(firstTruthy(seg.finalAudioDuration, seg.audioDurationSec, seg.audioDuration, 0));

  return {
    idx: i,
    seg,
    resolvedAudio,
    slotStart,
    slotDur,
    availableSlot,
    effectiveStart,
    currentDur: metaDur > 0 ? metaDur : null,
  };
}

function buildAutoFitWorkItems(updatedSegments, targetSet, isAllowedAutoFitAudioPath) {
  const nextClipBudgets = computeNextClipBudgets(updatedSegments, { minGapSec: 0.05 });
  const workItems = [];
  for (let i = 0; i < updatedSegments.length; i++) {
    const seg = { ...updatedSegments[i] };
    if (targetSet && !targetSet.has(String(seg.id ?? i))) continue;
    const resolvedAudio = resolveMediaFile(extractCleanAudioCandidate(seg));
    if (!resolvedAudio || !isAllowedAutoFitAudioPath(resolvedAudio) || !fs.existsSync(resolvedAudio)) continue;
    workItems.push(buildSingleAutoFitWorkItem(seg, i, nextClipBudgets.get(i), resolvedAudio));
  }
  return workItems;
}

async function probeAutoFitDurationsInParallel(workItems, abortState) {
  if (workItems.length === 0) return;
  let probeCursor = 0;
  const probeWorkers = Math.min(8, workItems.length);
  await Promise.all(
    Array.from({ length: probeWorkers }, async () => {
      while (probeCursor < workItems.length && !abortState.aborted) {
        const item = workItems[probeCursor++];
        const dur = await getMediaDuration(item.resolvedAudio).catch(() => null);
        if (dur && dur > 0) item.currentDur = dur;
      }
    })
  );
}

function applyNonOverflowDurationUpdate(seg, currentDur, effectiveStart) {
  seg.audioDurationSec = currentDur;
  seg.audioDuration = currentDur;
  seg.finalAudioDuration = currentDur;
  seg.rawAudioDur = currentDur;
  seg.originalAudioDuration = currentDur;
  seg.audioStartSec = effectiveStart;
  seg.audioEndSec = parseFloat((effectiveStart + currentDur).toFixed(2));
  seg.audioTrimmed = false;
  seg.userTrimmed = false;
  seg.audioOverrun = false;
  delete seg.overrunRatio;
}

async function restoreRawBaseAudioIfSafe(seg, resolvedAudio, priorAppliedSpeed, isAllowedAutoFitAudioPath) {
  const resolvedRawCandidate = seg.rawAudioPath ? resolveMediaFile(seg.rawAudioPath) : null;
  const cleanBasePath = (
    resolvedRawCandidate &&
    isAllowedAutoFitAudioPath(resolvedRawCandidate) &&
    fs.existsSync(resolvedRawCandidate)
  ) ? resolvedRawCandidate : null;

  const canRestore = Boolean(
    cleanBasePath &&
    isAllowedAutoFitAudioPath(resolvedAudio) &&
    path.resolve(cleanBasePath) !== path.resolve(resolvedAudio) &&
    priorAppliedSpeed > 1.01
  );
  if (!canRestore) return priorAppliedSpeed;

  try {
    fs.copyFileSync(cleanBasePath, resolvedAudio);
    const rawDur = await getMediaDuration(resolvedAudio);
    if (rawDur && rawDur > 0) return 1.0;
  } catch (_err) {
    return priorAppliedSpeed;
  }
  return priorAppliedSpeed;
}

function applyStretchedResultToSegment(seg, newDur, cumulativeSpeed, effectiveStart, availableSlot, fitTs) {
  seg.audioDurationSec = newDur;
  seg.audioDuration = newDur;
  seg.finalAudioDuration = newDur;
  seg.rawAudioDur = newDur;
  seg.originalAudioDuration = newDur;
  seg.audioStartSec = effectiveStart;
  seg.audioEndSec = parseFloat((effectiveStart + newDur).toFixed(2));
  seg.audioTrimmed = false;
  seg.userTrimmed = false;
  seg.speed = cumulativeSpeed;
  seg.appliedSpeed = cumulativeSpeed;
  seg.userCustomSpeed = false;
  seg.audioOutdated = false;
  seg.ttsStatus = "ready";
  clearWaveformFields(seg);
  seg.audioOverrun = newDur > (availableSlot + 0.01);
  if (!seg.audioOverrun) delete seg.overrunRatio;
  seg._wasAutoFitted = true;
  if (seg.audioUrl) seg.audioUrl = appendCacheBustParam(seg.audioUrl, fitTs);
}

async function stretchOverflowingItem(item, ctx) {
  const { idx: i, seg, resolvedAudio, availableSlot, effectiveStart, currentDur } = item;
  const { cappedMaxSpeed, isAllowedAutoFitAudioPath, fitTs, updatedSegments, progressKey, seriesId, episodeId, workItemsLength, counters } = ctx;

  const priorAppliedSpeed = Math.max(1.0, Number(seg.appliedSpeed || 1.0));
  const baseSpeedForStretch = await restoreRawBaseAudioIfSafe(seg, resolvedAudio, priorAppliedSpeed, isAllowedAutoFitAudioPath);
  const remainingSafeSpeed = Math.max(1.0, parseFloat((cappedMaxSpeed / baseSpeedForStretch).toFixed(4)));

  if (remainingSafeSpeed <= 1.005) {
    const stillOver = currentDur > (availableSlot + 0.01);
    if (Boolean(seg.audioOverrun) !== stillOver) {
      seg.audioOverrun = stillOver;
      if (!stillOver) delete seg.overrunRatio;
      updatedSegments[i] = seg;
      counters.clearedFlagCount++;
    }
    return;
  }

  const stretchTarget = availableSlot > 0.30
    ? Math.max(0.25, parseFloat((availableSlot - 0.015).toFixed(3)))
    : availableSlot;

  try {
    const stretchRes = await autoStretchTtsAudio({
      inputAudioPath: resolvedAudio,
      targetDuration: stretchTarget,
      maxSpeed: remainingSafeSpeed,
      hardMaxSpeed: cappedMaxSpeed,
      minSpeed: 1.0,
      allowSlowdown: false,
      compactInternalSilence: true,
    });
    const newDur = stretchRes.finalDuration;
    const cumulativeSpeed = Math.min(cappedMaxSpeed, parseFloat((baseSpeedForStretch * stretchRes.appliedSpeed).toFixed(2)));
    applyStretchedResultToSegment(seg, newDur, cumulativeSpeed, effectiveStart, availableSlot, fitTs);
    updatedSegments[i] = seg;
    counters.fittedCount++;

    appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
      current: counters.processedCount,
      fittedCount: counters.fittedCount,
      progress: Math.min(82, Math.round((counters.processedCount / Math.max(1, workItemsLength)) * 77) + 5),
      message: `⚡ Auto-Stretch Seg #${seg.id ?? (i + 1)} (${counters.fittedCount} ឃ្លា fit)...`,
      logMessage: `⚡ Auto-Stretch: ${currentDur.toFixed(2)}s ➔ ${newDur.toFixed(2)}s (Slot: ${availableSlot.toFixed(2)}s | Speed: ${cumulativeSpeed.toFixed(2)}x)`,
    });
  } catch (stretchErr) {
    console.warn(`[Auto-Fit Speed] Failed to stretch segment #${seg.id}: ${stretchErr.message}`);
    appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
      logMessage: `⚠️ Stretch warning Seg #${seg.id ?? (i + 1)}: ${stretchErr.message}`,
      publish: false,
    });
  }
}

function reconcileNonOverflowSegment(item, updatedSegments, counters) {
  const { idx: i, seg, slotStart, availableSlot, effectiveStart, currentDur } = item;
  let touched = false;
  const recordedDur = Number(firstTruthy(seg.finalAudioDuration, seg.audioDurationSec, seg.audioDuration, 0));
  if (Math.abs(currentDur - recordedDur) > 0.015) {
    seg.audioDurationSec = currentDur;
    seg.audioDuration = currentDur;
    seg.finalAudioDuration = currentDur;
    seg.rawAudioDur = currentDur;
    seg.originalAudioDuration = currentDur;
    seg.audioStartSec = effectiveStart;
    seg.audioEndSec = parseFloat((effectiveStart + currentDur).toFixed(2));
    clearWaveformFields(seg);
    touched = true;
  }
  if (typeof seg.audioStartSec !== "number" || isNaN(seg.audioStartSec)) {
    seg.audioStartSec = slotStart;
    seg.audioEndSec = parseFloat((slotStart + currentDur).toFixed(2));
    touched = true;
  }
  if (seg.audioOverrun && currentDur <= (availableSlot + 0.01)) {
    seg.audioOverrun = false;
    delete seg.overrunRatio;
    touched = true;
  }
  if (touched) {
    counters.clearedFlagCount++;
    updatedSegments[i] = seg;
  }
}

async function runAutoFitStretchWorkers(workItems, ctx) {
  const { abortState, updatedSegments, progressKey, seriesId, episodeId, counters } = ctx;
  const fileLockChains = new Map();
  const withAudioFileLock = (filePath, fn) => {
    const normKey = path.resolve(filePath).toLowerCase();
    const prev = fileLockChains.get(normKey) || Promise.resolve();
    const next = prev.then(fn, fn);
    fileLockChains.set(normKey, next.catch(() => undefined));
    return next;
  };

  const processWorkItem = async (item) => {
    const { idx: i, seg, resolvedAudio, availableSlot, effectiveStart, currentDur } = item;
    if (!currentDur || currentDur <= 0 || abortState.aborted) return;
    const overflowsSlot = currentDur > (availableSlot + 0.005);
    const needsFit = overflowsSlot || Boolean(seg.audioTrimmed);

    if (!needsFit) {
      reconcileNonOverflowSegment(item, updatedSegments, counters);
      return;
    }
    if (!overflowsSlot) {
      applyNonOverflowDurationUpdate(seg, currentDur, effectiveStart);
      updatedSegments[i] = seg;
      counters.clearedFlagCount++;
      return;
    }
    await withAudioFileLock(resolvedAudio, async () => {
      if (!abortState.aborted) await stretchOverflowingItem(item, { ...ctx, workItemsLength: workItems.length });
    });
  };

  let workCursor = 0;
  const stretchWorkers = Math.min(4, Math.max(1, workItems.length));
  await Promise.all(
    Array.from({ length: stretchWorkers }, async () => {
      while (workCursor < workItems.length && !abortState.aborted) {
        const item = workItems[workCursor++];
        await processWorkItem(item);
        counters.processedCount++;
        if (counters.processedCount % 10 === 0) {
          appendAutoFitProgressLog(progressKey, seriesId, episodeId, {
            current: counters.processedCount,
            progress: Math.min(82, Math.round((counters.processedCount / Math.max(1, workItems.length)) * 77) + 5),
          });
        }
      }
    })
  );
}

module.exports = {
  createAllowedAutoFitAudioPathChecker,
  buildAutoFitWorkItems,
  probeAutoFitDurationsInParallel,
  runAutoFitStretchWorkers,
};
