'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function resolveDefaultExportConcurrency(requestedConcurrency) {
  const explicit = Number(requestedConcurrency);
  if (Number.isFinite(explicit) && explicit >= 1) {
    return Math.min(4, Math.floor(explicit));
  }
  const envVal = Number(process.env.BATCH_EXPORT_CONCURRENCY);
  if (Number.isFinite(envVal) && envVal >= 1) {
    return Math.min(4, Math.floor(envVal));
  }
  const logicalCores = typeof os.cpus === 'function' ? os.cpus().length : 4;
  if (logicalCores >= 10) return 3;
  if (logicalCores >= 4) return 2;
  return 1;
}
const {
  DEFAULT_AUTO_SPLIT_MAX_SEC,
  normalizeMaxDurationSec,
  formatPartEpRange,
  buildAutoSplitPartFilename,
  partitionEpisodesByDuration,
} = require('../utils/autoSplitExportUtils');

function makeAbortError(message = 'Batch export cancelled by user') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function buildInitialAutoSplitPartStates(partitions, parentJobId) {
  const totalParts = Array.isArray(partitions) ? partitions.length : 0;
  return (partitions || []).map((part) => ({
    jobId: `${parentJobId}_part_${part.partIndex}`,
    partIndex: part.partIndex,
    totalParts,
    label: part.label,
    epRangeLabel: formatPartEpRange(part.startEp, part.endEp),
    startEp: part.startEp,
    endEp: part.endEp,
    episodeIds: part.episodeIds,
    episodeCount: part.episodeCount,
    estimatedDurationSec: part.estimatedDurationSec,
    status: 'queued',
    progress: 0,
    result: null,
    error: null,
  }));
}

async function probeMissingEpisodeDurations(eligiblePlans, {
  getMediaDurationFn,
  signal = null,
  concurrency = 4,
} = {}) {
  const missing = (eligiblePlans || []).filter(
    (ep) => ep && !(Number(ep.durationSec) > 0) && ep.inputVideoPath
  );
  if (missing.length === 0 || typeof getMediaDurationFn !== 'function') {
    return {};
  }

  const probedMap = {};
  let cursor = 0;
  const workerCount = Math.min(missing.length, Math.max(1, Number(concurrency) || 4));

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < missing.length) {
      if (signal?.aborted) throw makeAbortError();
      const idx = cursor;
      cursor += 1;
      const epPlan = missing[idx];
      try {
        const dur = Number(await getMediaDurationFn(epPlan.inputVideoPath)) || 0;
        if (dur > 0) {
          epPlan.durationSec = dur;
          probedMap[String(epPlan.episodeId)] = dur;
        }
      } catch (_probeErr) {
        // Keep 0 if ffprobe fails for a single episode; render stage handles fallback
      }
    }
  });

  await Promise.all(workers);
  return probedMap;
}

function resolveMergedVideoInputsWithAd(renderedPaths, applyAdToMerged, rawVideoAd) {
  if (!applyAdToMerged || !rawVideoAd) return renderedPaths;
  const { resolveAdMediaPath } = require('./ffmpeg/ffmpegVideoAdsHelper');
  const adPath = resolveAdMediaPath(rawVideoAd);
  if (!adPath || !fs.existsSync(adPath)) return renderedPaths;

  const placement = rawVideoAd.placement || 'preroll';
  if (placement === 'preroll') return [adPath, ...renderedPaths];
  if (placement === 'postroll') return [...renderedPaths, adPath];
  if (renderedPaths.length >= 2) {
    const mid = Math.floor(renderedPaths.length / 2);
    return [...renderedPaths.slice(0, mid), adPath, ...renderedPaths.slice(mid)];
  }
  return [adPath, ...renderedPaths];
}

function computeOverallPartsProgress(parts, totalEpisodes) {
  if (!Array.isArray(parts) || parts.length === 0) return 1;
  let weighted = 0;
  for (const part of parts) {
    const weight = totalEpisodes > 0
      ? (part.episodeCount || 1) / totalEpisodes
      : 1 / parts.length;
    weighted += (Number(part.progress) || 0) * weight;
  }
  return Math.max(1, Math.min(99, Math.round(weighted)));
}

function markUnfinishedPartsCancelled(parts) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (part && (part.status === 'running' || part.status === 'queued')) {
      part.status = 'cancelled';
    }
  }
}

async function copyPartToExplicitDownloads(outputPath, filename, targetDownloadsDir, explicitDownloadsCopy) {
  if (!explicitDownloadsCopy || !targetDownloadsDir || !fs.existsSync(outputPath)) {
    return null;
  }
  try {
    const dst = path.join(targetDownloadsDir, filename);
    await fs.promises.copyFile(outputPath, dst);
    return dst;
  } catch (cpErr) {
    console.warn(`[BatchExport] Could not copy ${filename} to Downloads:`, cpErr.message);
    return null;
  }
}

async function renderPartEpisodesParallel({
  partState,
  slotIndices,
  job,
  totalParts,
  totalEpisodes,
  renderEpisodeSlot,
  episodeConcurrency,
  signal,
}) {
  const partEpCount = slotIndices.length;
  const partEpPercents = new Array(partEpCount).fill(0);
  const partRenderedPaths = new Array(partEpCount);
  const workerCount = Math.min(
    Math.max(1, partEpCount),
    resolveDefaultExportConcurrency(episodeConcurrency)
  );
  let completedCount = 0;

  const updatePartRenderProgress = (partEpIdx, epPct, epPlan, reused) => {
    partEpPercents[partEpIdx] = epPct;
    const avgPct = partEpPercents.reduce((sum, v) => sum + v, 0) / Math.max(1, partEpCount);
    partState.progress = Math.max(1, Math.min(80, Math.round((avgPct / 100) * 80)));
    job.progress = Math.max(job.progress, computeOverallPartsProgress(job.parts, totalEpisodes));
    const parallelTag = workerCount > 1 ? ` · ${workerCount} ភាគស្របគ្នា (${completedCount}/${partEpCount})` : '';
    job.stage = reused
      ? `កំពុង Render Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel}) — EP${epPlan.episodeNumber} រួចស្រាប់ (Skip)${parallelTag}...`
      : `កំពុង Render Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel}) — EP${epPlan.episodeNumber} (${epPct}%)${parallelTag}...`;
    job.updatedAt = Date.now();
  };

  let nextLocalIdx = 0;
  let firstError = null;
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      if (firstError) return;
      if (signal?.aborted) throw makeAbortError();
      const localIdx = nextLocalIdx;
      nextLocalIdx += 1;
      if (localIdx >= partEpCount) return;

      const slotIdx = slotIndices[localIdx];
      try {
        const epOutputPath = await renderEpisodeSlot(slotIdx, {
          onSlotProgress: (epPct, epPlan, reused) =>
            updatePartRenderProgress(localIdx, epPct, epPlan, reused),
        });
        partRenderedPaths[localIdx] = epOutputPath;
        completedCount += 1;
      } catch (err) {
        if (!firstError) firstError = err;
        throw err;
      }
    }
  });

  await Promise.all(workers);
  return partRenderedPaths;
}

async function mergeSingleAutoSplitPart({
  partState,
  partRenderedPaths,
  job,
  totalParts,
  totalEpisodes,
  seriesTitle,
  cleanSeries,
  exportsDir,
  batchForcedAspectRatio,
  mergeTargetDimensions,
  verticalStyle,
  applyAdToMerged,
  rawVideoAd,
  targetDownloadsDir,
  explicitDownloadsCopy,
  mergeVideosConcatFn,
  signal,
  pendingTempPaths,
}) {
  const partFilename = buildAutoSplitPartFilename(
    seriesTitle,
    partState.partIndex,
    partState.startEp,
    partState.endEp,
    cleanSeries
  );
  const partOutputPath = path.join(exportsDir, partFilename);
  const tempMergePath = path.join(exportsDir, `.tmp_${job.jobId}_part${partState.partIndex}.mp4`);
  pendingTempPaths.add(tempMergePath);

  if (fs.existsSync(partOutputPath)) {
    try {
      fs.unlinkSync(partOutputPath);
    } catch (_unlinkErr) {
      // Ignore stale cleanup error
    }
  }

  job.currentEpisodeId = null;
  job.currentEpisodeNumber = null;
  job.currentEpisodeTitle = `កំពុងបូក Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel})...`;
  job.currentEpisodePercent = 0;
  partState.progress = Math.max(partState.progress, 81);
  job.progress = Math.max(job.progress, computeOverallPartsProgress(job.parts, totalEpisodes));
  job.stage = `🎞️ កំពុងបូក Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel}) — Merge 0%...`;
  job.updatedAt = Date.now();

  const finalMergeInputs = resolveMergedVideoInputsWithAd(
    partRenderedPaths,
    applyAdToMerged,
    rawVideoAd
  );

  try {
    const mergeRes = await mergeVideosConcatFn({
      inputVideoPaths: finalMergeInputs,
      outputVideoPath: tempMergePath,
      targetResolution: mergeTargetDimensions,
      jobId: job.jobId,
      signal,
      onProgress: ({ percent }) => {
        const mergePct = Math.max(1, Math.min(99, Number(percent) || 0));
        job.currentEpisodePercent = mergePct;
        partState.progress = Math.max(partState.progress, Math.min(99, 80 + Math.round((mergePct / 100) * 19)));
        job.progress = Math.max(job.progress, computeOverallPartsProgress(job.parts, totalEpisodes));
        job.stage = `🎞️ កំពុងបូក Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel}) — Merge ${mergePct}%...`;
        job.updatedAt = Date.now();
      },
    });

    const mergedStat = await fs.promises.stat(tempMergePath);
    if (!mergedStat.isFile() || mergedStat.size <= 0) {
      throw new Error(`Merged video output for Part ${partState.partIndex} is empty (0 bytes)`);
    }

    try {
      await fs.promises.rename(tempMergePath, partOutputPath);
    } catch (_renameErr) {
      await fs.promises.copyFile(tempMergePath, partOutputPath);
      await fs.promises.unlink(tempMergePath).catch(() => {});
    }
    const downloadsPath = await copyPartToExplicitDownloads(
      partOutputPath,
      partFilename,
      targetDownloadsDir,
      explicitDownloadsCopy
    );
    const relPath = `projects/${cleanSeries}/exports/${partFilename}`;
    const videoUrl = `/uploads/${relPath}`;
    const downloadUrl = `/api/download-export?file=${encodeURIComponent(relPath)}&name=${encodeURIComponent(partFilename)}`;

    return {
      success: true,
      jobId: partState.jobId,
      partIndex: partState.partIndex,
      label: partState.label,
      startEp: partState.startEp,
      endEp: partState.endEp,
      outputFilename: partFilename,
      videoUrl,
      outputVideoUrl: videoUrl,
      downloadUrl,
      mergedCount: mergeRes?.mergedCount || partRenderedPaths.length,
      fastCopy: Boolean(mergeRes?.fastCopy),
      renderTimeSeconds: mergeRes?.renderTimeSeconds || 0,
      savedToDownloads: Boolean(downloadsPath),
      downloadsPath,
      aspectRatio: batchForcedAspectRatio || '16:9',
      verticalStyle,
    };
  } finally {
    pendingTempPaths.delete(tempMergePath);
    if (fs.existsSync(tempMergePath)) {
      try {
        fs.unlinkSync(tempMergePath);
      } catch (_tmpErr) {
        // Ignore temp cleanup failure
      }
    }
  }
}

async function ensureDurationsAndBuildParts(job, plan, maxDurationSec, {
  getMediaDurationFn,
  persistProbedDurations,
  signal,
}) {
  const limitSec = normalizeMaxDurationSec(maxDurationSec);
  const hasMissingDuration = plan.eligible.some((ep) => !(Number(ep.durationSec) > 0));
  if (hasMissingDuration) {
    job.stage = '🔍 កំពុងវាស់រយៈពេលភាគ (ffprobe) ដើម្បីបែងចែក Parts...';
    job.updatedAt = Date.now();
    const probedMap = await probeMissingEpisodeDurations(plan.eligible, {
      getMediaDurationFn,
      signal,
    });
    if (typeof persistProbedDurations === 'function' && Object.keys(probedMap).length > 0) {
      await persistProbedDurations(probedMap);
    }
  }

  const partitions = partitionEpisodesByDuration(plan.eligible, limitSec);
  job.maxDurationSec = limitSec;
  job.parts = buildInitialAutoSplitPartStates(partitions, job.jobId);
  job.totalParts = job.parts.length;
  job.completedPartsCount = 0;
}

async function executeSingleAutoSplitPart(partState, slotIndices, ctx) {
  const { job, totalParts, totalEpisodes, renderEpisodeSlot, episodeConcurrency, signal } = ctx;
  partState.status = 'running';
  partState.progress = 1;
  job.currentPartIndex = partState.partIndex;
  job.currentPartLabel = partState.label;
  job.stage = `កំពុង Render Part ${partState.partIndex}/${totalParts} (${partState.epRangeLabel})...`;
  job.updatedAt = Date.now();

  try {
    const partRenderedPaths = await renderPartEpisodesParallel({
      partState,
      slotIndices,
      job,
      totalParts,
      totalEpisodes,
      renderEpisodeSlot,
      episodeConcurrency,
      signal,
    });

    if (signal?.aborted) {
      markUnfinishedPartsCancelled(job.parts);
      throw makeAbortError();
    }

    const partResult = await mergeSingleAutoSplitPart({
      ...ctx,
      partState,
      partRenderedPaths,
    });

    partState.result = partResult;
    partState.status = 'completed';
    partState.progress = 100;
    job.completedPartsCount += 1;
    job.currentEpisodePercent = 100;
    job.progress = computeOverallPartsProgress(job.parts, totalEpisodes);
    job.updatedAt = Date.now();
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      markUnfinishedPartsCancelled(job.parts);
    } else {
      partState.status = 'failed';
      partState.error = err?.message || 'Part export failed';
    }
    throw err;
  }
}

/**
 * Execute sequential Auto-Split multi-part render & merge (strictly 1 Part at a time).
 */
async function runAutoSplitPartsSequential(options) {
  const {
    job,
    plan,
    maxDurationSec = DEFAULT_AUTO_SPLIT_MAX_SEC,
    getMediaDurationFn,
    persistProbedDurations = null,
    signal,
  } = options;

  await ensureDurationsAndBuildParts(job, plan, maxDurationSec, {
    getMediaDurationFn,
    persistProbedDurations,
    signal,
  });

  const totalParts = job.parts.length;
  const totalEpisodes = plan.eligible.length;
  const slotByEpId = new Map(
    plan.eligible.map((ep, idx) => [String(ep.episodeId), idx])
  );
  const partCtx = { ...options, totalParts, totalEpisodes };

  for (let pIdx = 0; pIdx < totalParts; pIdx += 1) {
    if (signal?.aborted) {
      markUnfinishedPartsCancelled(job.parts);
      throw makeAbortError();
    }
    const partState = job.parts[pIdx];
    const slotIndices = partState.episodeIds
      .map((id) => slotByEpId.get(String(id)))
      .filter((idx) => Number.isInteger(idx));
    await executeSingleAutoSplitPart(partState, slotIndices, partCtx);
  }

  return { totalParts, totalEpisodes };
}

module.exports = {
  resolveDefaultExportConcurrency,
  buildInitialAutoSplitPartStates,
  probeMissingEpisodeDurations,
  computeOverallPartsProgress,
  markUnfinishedPartsCancelled,
  runAutoSplitPartsSequential,
};
