const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { createSmartGenAIClient, extractAllGeminiKeys } = require('./geminiKeyManager');
const { DUBBING_CASCADE_MODELS } = require('./geminiModelCatalog');
const { geminiQuotaTracker } = require('./geminiQuotaTracker');
const { GENERATION_MODES, resolveOcrEngineMode } = require('./pipeline/pipelineTypes');
const { analyzeSourceMedia } = require('./pipeline/stages/stage2_analyzeSourceMedia');
const {
  extractChineseSubtitles,
  deduplicateFastOcrCues,
} = require('./pipeline/stages/stage3_extractChineseSubtitles');
const { analyzeDialogueAudio } = require('./pipeline/stages/stage4_analyzeDialogueAudio');
const { reconcileTimelineEvidence } = require('./pipeline/stages/stage5_reconcileTimelineEvidence');
const { generateChunkPlan, stitchAndDeduplicateSegments } = require('./pipeline/chunkOrchestrator');
const { isNonChineseAsrHallucination } = require('../utils/translationQuality');
const {
  UTF8_BOM, SCAN_ONLY_SRT_FILENAME, normalizeScanPipelineMode, resolveEpisodeNumber,
  formatEpisodeSrtFileName, formatSrtTimestamp, normalizeScanCues,
  parseChineseSrtContent, buildChineseSrtContent, resolveEpisodeDurationSec,
  buildMergedChineseSrt,
} = require('../utils/scanSrtFormatter');
const {
  getUploadsDir, getProjectsDir, sanitizeProjectName, sanitizeEpisodeId,
  isTraversalIdentifier, withSeriesMetadataLock, firstTruthy,
} = require('./episode/episodeLocking');
const {
  readSeriesManifestAsync, readEpisodeMetadataAsync, updateEpisodeMetadataAsync,
} = require('./episode/episodeStorageAsync');
const { invalidateSeriesListCache } = require('./seriesListCache');

const CHUNK_THRESHOLD_SEC = 150;
const CHUNK_SIZE_SEC = 300;
const CHUNK_OVERLAP_SEC = 2;

function createHttpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

function checkAbort(signal) {
  if (!signal?.aborted) return;
  const err = new Error('Scan subtitle cancelled by client');
  err.name = 'AbortError';
  err.status = 499;
  throw err;
}

function resolveUploadsVideoUrl(urlCandidates) {
  const uploadsRoot = path.resolve(getUploadsDir());
  for (const urlRef of urlCandidates) {
    try {
      const rel = decodeURIComponent(urlRef.slice('/uploads/'.length).split(/[?#]/)[0]);
      const abs = path.resolve(uploadsRoot, rel);
      const relCheck = path.relative(uploadsRoot, abs);
      if (!relCheck.startsWith('..') && !path.isAbsolute(relCheck) && fs.existsSync(abs)) {
        return abs;
      }
    } catch (_err) {
      // Ignore malformed URI
    }
  }
  return null;
}

function findEpisodeDiskVideo(seriesDir, episodeId) {
  if (!episodeId) return null;
  const epVideoDir = path.join(seriesDir, 'episodes', sanitizeEpisodeId(episodeId), 'video');
  if (!fs.existsSync(epVideoDir)) return null;
  try {
    const files = fs.readdirSync(epVideoDir)
      .filter((f) => /\.(mp4|mkv|avi|webm|mov)$/i.test(f) && !f.startsWith('.tmp'));
    if (files.length === 0) return null;
    return path.join(epVideoDir, files.find((f) => f.includes('source')) || files[0]);
  } catch (_err) {
    return null;
  }
}

function resolveEpisodeVideoPath(seriesDir, episode) {
  const direct = [episode?.sourceVideoPath, episode?.video?.videoPath]
    .filter((p) => typeof p === 'string' && p.trim());
  for (const candidate of direct) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  const urls = [episode?.videoFile, episode?.video?.videoUrl]
    .filter((u) => typeof u === 'string' && u.startsWith('/uploads/'));
  return resolveUploadsVideoUrl(urls) || findEpisodeDiskVideo(seriesDir, episode?.id);
}

async function atomicWriteTextFileAsync(targetPath, content) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = path.join(
    path.dirname(targetPath),
    `.tmp_${path.basename(targetPath)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  );
  await fsp.writeFile(tempPath, content, 'utf8');
  try {
    await fsp.rename(tempPath, targetPath);
  } catch (renameErr) {
    try {
      await fsp.copyFile(tempPath, targetPath);
      await fsp.unlink(tempPath);
    } catch (copyErr) {
      await fsp.unlink(tempPath).catch(() => null);
      copyErr.cause = renameErr;
      throw copyErr;
    }
  }
}

function getScanOnlySrtPath(seriesDir, episodeId) {
  return path.join(seriesDir, 'episodes', sanitizeEpisodeId(episodeId), SCAN_ONLY_SRT_FILENAME);
}

function resolveExtractionContext(deps = {}) {
  const fns = {
    extractOcr: deps.extractChineseSubtitles || extractChineseSubtitles,
    dedupFastOcr: deps.deduplicateFastOcrCues || deduplicateFastOcrCues,
    analyzeAudio: deps.analyzeDialogueAudio || analyzeDialogueAudio,
    reconcile: deps.reconcileTimelineEvidence || reconcileTimelineEvidence,
  };
  if (deps.aiClient !== undefined) {
    return { ...fns, aiClient: deps.aiClient, chosenModel: deps.modelName || null };
  }
  const keys = extractAllGeminiKeys(null);
  return {
    ...fns,
    aiClient: keys.length > 0 ? createSmartGenAIClient(null) : null,
    chosenModel: deps.modelName || geminiQuotaTracker.getPreferredPrimaryModel(DUBBING_CASCADE_MODELS[0]),
  };
}

async function runExtractionWindow(ctx, startOffsetSec, windowDurationSec) {
  checkAbort(ctx.signal);
  const ocrResult = await ctx.extractOcr({
    videoPath: ctx.videoPath,
    durationSec: windowDurationSec,
    aiClient: ctx.aiClient,
    modelName: ctx.chosenModel,
    baseStepSec: 1.0,
    startOffsetSec,
    force: ctx.force,
    signal: ctx.signal,
    isFastOcrMode: ctx.isFastOcr,
    generationMode: ctx.isFastOcr ? GENERATION_MODES.FAST_OCR : 'ocr_only',
    ocrMode: ctx.resolvedOcrMode,
    ocrOnly: true,
    ocrRegion: ctx.effectiveOcrRegion,
    seriesId: ctx.seriesId,
    episodeId: ctx.episodeId,
    videoWidth: ctx.width,
    videoHeight: ctx.height,
    onProgress: ctx.onProgress,
  });

  checkAbort(ctx.signal);
  if (ctx.isFastOcr) {
    return ctx.dedupFastOcr(ocrResult?.visualSegments || [], 'male');
  }

  const audioAnalysis = await ctx.analyzeAudio({
    videoPath: ctx.videoPath,
    durationSec: windowDurationSec,
    aiClient: ctx.aiClient,
    modelName: ctx.chosenModel,
    startOffsetSec,
    force: ctx.force,
    signal: ctx.signal,
  });

  checkAbort(ctx.signal);
  const reconciliation = await ctx.reconcile({
    visualSegments: ocrResult?.visualSegments || [],
    audioSegments: audioAnalysis?.audioSegments || [],
    rawObservations: ocrResult?.rawObservations || [],
    durationSec: windowDurationSec,
  });

  return (reconciliation?.reconciledSegments || []).filter(
    (seg) => !isNonChineseAsrHallucination(seg)
  );
}

/**
 * Run source-only OCR/ASR Chinese subtitle extraction (Stages 3-5 only).
 * Strictly ZERO translation calls.
 */
async function extractChineseCuesOnly(options = {}) {
  const signal = options.signal || null;
  checkAbort(signal);
  const ctx = {
    ...resolveExtractionContext(options.deps),
    videoPath: options.videoPath,
    width: options.width || null,
    height: options.height || null,
    seriesId: options.seriesId,
    episodeId: options.episodeId,
    isFastOcr: normalizeScanPipelineMode(options.pipelineMode) === 'fast_ocr',
    resolvedOcrMode: resolveOcrEngineMode({ ocrMode: options.ocrMode || null }),
    effectiveOcrRegion: options.ocrRegion || options.ocrZone || null,
    force: Boolean(options.force),
    signal,
    onProgress: options.onProgress || null,
  };

  const durationSec = Number(options.durationSec) || 0;
  if (durationSec <= CHUNK_THRESHOLD_SEC) {
    return normalizeScanCues(await runExtractionWindow(ctx, 0, durationSec));
  }

  const chunks = generateChunkPlan(durationSec, CHUNK_SIZE_SEC, CHUNK_OVERLAP_SEC);
  const allChunkSegments = [];
  for (const chunk of chunks) {
    checkAbort(signal);
    const chunkCues = await runExtractionWindow(ctx, chunk.startSec, chunk.durationSec);
    if (Array.isArray(chunkCues)) allChunkSegments.push(...chunkCues);
  }
  checkAbort(signal);
  return normalizeScanCues(stitchAndDeduplicateSegments(allChunkSegments));
}

async function resolveScanTarget(options) {
  if (isTraversalIdentifier(options.seriesId) || isTraversalIdentifier(options.episodeId)) {
    throw createHttpError(400, 'Invalid seriesId or episodeId');
  }
  const cleanSeries = sanitizeProjectName(options.seriesId);
  const cleanEpisode = sanitizeEpisodeId(options.episodeId);
  const resolvedProjectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(resolvedProjectsDir, cleanSeries);

  const episode = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, {
    projectsDir: resolvedProjectsDir,
    skipDiskHydration: true,
  });
  if (!episode) {
    throw createHttpError(404, `Episode "${cleanEpisode}" not found in series "${cleanSeries}"`);
  }

  const videoPath = resolveEpisodeVideoPath(seriesDir, episode);
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw createHttpError(400, `Source video file not found for episode "${cleanEpisode}"`);
  }

  return { cleanSeries, cleanEpisode, resolvedProjectsDir, seriesDir, episode, videoPath };
}

async function persistScanOnlyResult({ cleanSeries, cleanEpisode, seriesDir, resolvedProjectsDir, record, srtContent }) {
  await atomicWriteTextFileAsync(getScanOnlySrtPath(seriesDir, cleanEpisode), srtContent);

  await withSeriesMetadataLock(cleanSeries, async () => {
    const updated = await updateEpisodeMetadataAsync(
      cleanSeries,
      cleanEpisode,
      (ep) => {
        // Strictly replace ONLY scanOnlySrt — never touch scriptData, status, or Step 1-4 flags
        ep.scanOnlySrt = record;
        return ep;
      },
      { projectsDir: resolvedProjectsDir, skipDiskHydration: true }
    );
    if (!updated) {
      throw createHttpError(404, `Episode "${cleanEpisode}" not found while saving scan result`);
    }
  }, { projectsDir: resolvedProjectsDir });

  invalidateSeriesListCache(cleanSeries, resolvedProjectsDir);
}

async function probeScanMedia(target, deps) {
  const analyzeMediaFn = deps.analyzeSourceMedia || analyzeSourceMedia;
  const media = (await analyzeMediaFn({ videoPath: target.videoPath })) || {};
  const epVideo = target.episode.video || {};
  const durationSec = Number(media.durationSec) || Number(target.episode.duration) || 0;
  if (durationSec <= 0) {
    throw createHttpError(400, `Unable to determine valid video duration for episode "${target.cleanEpisode}"`);
  }
  return {
    durationSec,
    width: media.width || epVideo.width || null,
    height: media.height || epVideo.height || null,
  };
}

async function scanEpisodeSubtitleOnly(options = {}) {
  const signal = options.signal || null;
  checkAbort(signal);
  const target = await resolveScanTarget(options);
  checkAbort(signal);

  const media = await probeScanMedia(target, options.deps || {});
  const resolvedPipelineMode = normalizeScanPipelineMode(options.pipelineMode);
  const cues = await extractChineseCuesOnly({
    ...options,
    videoPath: target.videoPath,
    durationSec: media.durationSec,
    width: media.width,
    height: media.height,
    seriesId: target.cleanSeries,
    episodeId: target.cleanEpisode,
    pipelineMode: resolvedPipelineMode,
  });

  checkAbort(signal);
  const episodeNumber = resolveEpisodeNumber(target.episode, 1);
  const scanOnlySrtRecord = {
    status: 'ready',
    cueCount: cues.length,
    durationSec: parseFloat(media.durationSec.toFixed(2)),
    scannedAt: Date.now(),
    fileName: formatEpisodeSrtFileName(episodeNumber),
    mode: resolvedPipelineMode,
    cues,
  };

  await persistScanOnlyResult({ ...target, record: scanOnlySrtRecord, srtContent: buildChineseSrtContent(cues) });
  const { cues: _omittedCues, ...summaryRecord } = scanOnlySrtRecord;
  return { success: true, episodeId: target.cleanEpisode, episodeNumber, scanOnlySrt: summaryRecord };
}

async function readSrtFileWithBom(srtPath) {
  try {
    const raw = await fsp.readFile(srtPath, 'utf8');
    return raw.startsWith(UTF8_BOM) ? raw : (UTF8_BOM + raw);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function extractEpisodeChineseCues(seriesDir, cleanEpisode, episode) {
  const diskContent = await readSrtFileWithBom(getScanOnlySrtPath(seriesDir, cleanEpisode));
  if (diskContent !== null) {
    const parsed = parseChineseSrtContent(diskContent);
    if (parsed.length > 0) {
      return { cues: parsed, contentBuffer: Buffer.from(diskContent, 'utf8'), source: 'scan_only_file' };
    }
  }
  if (episode.scanOnlySrt?.status === 'ready' && Array.isArray(episode.scanOnlySrt.cues)) {
    const cues = normalizeScanCues(episode.scanOnlySrt.cues);
    if (cues.length > 0) {
      return { cues, contentBuffer: Buffer.from(buildChineseSrtContent(cues), 'utf8'), source: 'scan_only_meta' };
    }
  }
  if (Array.isArray(episode.scriptData?.segments) && episode.scriptData.segments.length > 0) {
    const cues = normalizeScanCues(episode.scriptData.segments, { fromScriptSegments: true });
    if (cues.length > 0) {
      return { cues, contentBuffer: Buffer.from(buildChineseSrtContent(cues), 'utf8'), source: 'script_chinese' };
    }
  }
  return null;
}

async function readEpisodeScanSrtFile({ seriesId, episodeId, padWidth = 3, projectsDir = null, includeScriptSegments = false }) {
  if (isTraversalIdentifier(seriesId) || isTraversalIdentifier(episodeId)) {
    throw createHttpError(400, 'Invalid seriesId or episodeId');
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);
  const resolvedProjectsDir = projectsDir || getProjectsDir();
  const episode = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, {
    projectsDir: resolvedProjectsDir, skipDiskHydration: true,
  });
  if (!episode) return null;

  const extracted = await extractEpisodeChineseCues(path.join(resolvedProjectsDir, cleanSeries), cleanEpisode, episode);
  if (!extracted) return null;

  const episodeNumber = resolveEpisodeNumber(episode, 1);
  return {
    episodeId: cleanEpisode, episodeNumber,
    fileName: formatEpisodeSrtFileName(episodeNumber, padWidth),
    cues: extracted.cues, cueCount: extracted.cues.length,
    durationSec: resolveEpisodeDurationSec(episode, extracted.cues),
    contentBuffer: extracted.contentBuffer, source: extracted.source,
    ...(includeScriptSegments
      ? { scriptSegments: Array.isArray(episode.scriptData?.segments) ? episode.scriptData.segments : [] }
      : {}),
  };
}

function collectUniqueEpisodeIds(episodeIds) {
  const uniqueIds = [];
  const seen = new Set();
  for (const rawId of episodeIds) {
    const idStr = String(rawId || '').trim();
    if (!idStr || isTraversalIdentifier(idStr)) continue;
    const cleanId = sanitizeEpisodeId(idStr);
    if (seen.has(cleanId)) continue;
    seen.add(cleanId);
    uniqueIds.push(cleanId);
  }
  return uniqueIds;
}

async function resolveBatchScanSrtEntries({ seriesId, episodeIds = [], projectsDir = null }) {
  if (isTraversalIdentifier(seriesId)) {
    throw createHttpError(400, 'Invalid seriesId');
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const resolvedProjectsDir = projectsDir || getProjectsDir();
  const manifest = await readSeriesManifestAsync(cleanSeries, { projectsDir: resolvedProjectsDir });
  if (!manifest) {
    throw createHttpError(404, `Series "${cleanSeries}" not found`);
  }

  const manifestById = new Map(
    (manifest.episodes || []).filter((ep) => ep?.id).map((ep) => [sanitizeEpisodeId(ep.id), ep])
  );
  const candidates = collectUniqueEpisodeIds(episodeIds).map((cleanId, idx) => {
    const ep = manifestById.get(cleanId) || { id: cleanId };
    return { cleanId, ep, episodeNumber: resolveEpisodeNumber(ep, idx + 1) };
  });

  candidates.sort((a, b) => (
    a.episodeNumber !== b.episodeNumber
      ? a.episodeNumber - b.episodeNumber
      : a.cleanId.localeCompare(b.cleanId, undefined, { numeric: true })
  ));

  const maxEpNum = candidates.reduce((max, c) => Math.max(max, c.episodeNumber), 1);
  const padWidth = Math.max(3, String(maxEpNum).length);
  const included = [];
  const skipped = [];

  for (const item of candidates) {
    const fileInfo = await readEpisodeScanSrtFile({
      seriesId: cleanSeries, episodeId: item.cleanId, padWidth, projectsDir: resolvedProjectsDir,
    });
    if (fileInfo) included.push(fileInfo);
    else skipped.push(item.episodeNumber);
  }

  skipped.sort((a, b) => a - b);
  const merged = buildMergedChineseSrt(included);
  return {
    seriesTitle: firstTruthy(manifest.title, cleanSeries),
    included, skipped, padWidth,
    totalCues: merged.totalCues,
    mergedSrtBuffer: Buffer.from(merged.content, 'utf8'),
  };
}

function escapeCsvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function resolveSegmentGenderMeta(seg) {
  if (!seg || typeof seg !== 'object') {
    return { boyGirl: '', voice: '', confidence: '', pitchHz: '' };
  }
  const rawGender = String(
    seg.voiceGender || seg.gender || seg.speakerGender || seg.characterGender || ''
  ).trim().toLowerCase();
  const rawVoice = String(seg.voiceId || seg.khmerVoiceId || seg.voice || '').trim().toLowerCase();

  let boyGirl = '';
  let voice = '';
  if (['female', 'girl', 'f', 'woman'].includes(rawGender) || rawVoice.includes('sreymom')) {
    boyGirl = 'girl';
    voice = 'Sreymom';
  } else if (['male', 'boy', 'm', 'man'].includes(rawGender) || rawVoice.includes('piseth')) {
    boyGirl = 'boy';
    voice = 'Piseth';
  }

  let confidence = '';
  const confCandidate = seg.genderConfidence ?? seg.confidence;
  if (typeof confCandidate === 'string') {
    const lower = confCandidate.trim().toLowerCase();
    if (['high', 'medium', 'low'].includes(lower)) confidence = lower;
    else {
      const parsed = Number(lower);
      if (Number.isFinite(parsed) && parsed > 0) {
        confidence = parsed >= 0.8 ? 'high' : (parsed >= 0.5 ? 'medium' : 'low');
      }
    }
  } else if (typeof confCandidate === 'number' && Number.isFinite(confCandidate) && confCandidate > 0) {
    confidence = confCandidate >= 0.8 ? 'high' : (confCandidate >= 0.5 ? 'medium' : 'low');
  }

  let pitchHz = '';
  const pitchCandidates = [
    seg.medianF0Hz,
    seg.f0Hz,
    seg.pitchHz,
    seg.acousticPitchHz,
    seg.median_f0_hz,
    seg.acoustic?.medianF0Hz,
    seg.acoustic?.f0Hz,
  ];
  for (const val of pitchCandidates) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      pitchHz = num.toFixed(1);
      break;
    }
  }

  return { boyGirl, voice, confidence, pitchHz };
}

function findMatchingScriptSegment(cue, idx, segments, usedIndices) {
  if (!Array.isArray(segments) || segments.length === 0) return null;
  const cStart = Number(cue?.startSec) || 0;
  const cEnd = Math.max(cStart + 0.1, Number(cue?.endSec) || cStart + 0.1);
  const cMid = (cStart + cEnd) / 2;

  // 1. Direct index match if timestamps closely agree
  if (idx >= 0 && idx < segments.length && !usedIndices.has(idx)) {
    const candidate = segments[idx];
    const sStart = Number(candidate?.startSec) || 0;
    if (Math.abs(sStart - cStart) <= 1.0) {
      usedIndices.add(idx);
      return candidate;
    }
  }

  // 2. Best overlap / closest midpoint within 1.5s
  let bestIdx = -1;
  let bestOverlap = 0;
  let bestDist = Infinity;
  for (let i = 0; i < segments.length; i++) {
    if (usedIndices.has(i)) continue;
    const seg = segments[i];
    if (!seg) continue;
    const sStart = Number(seg.startSec) || 0;
    const sEnd = Math.max(sStart + 0.1, Number(seg.endSec) || sStart + 0.1);
    const overlap = Math.max(0, Math.min(cEnd, sEnd) - Math.max(cStart, sStart));
    const dist = Math.abs(((sStart + sEnd) / 2) - cMid);
    if (overlap > bestOverlap || (overlap === 0 && bestOverlap === 0 && dist < bestDist && dist <= 1.5)) {
      bestOverlap = overlap;
      bestDist = dist;
      bestIdx = i;
    }
  }

  if (bestIdx !== -1) {
    usedIndices.add(bestIdx);
    return segments[bestIdx];
  }
  return null;
}

function buildMergedChineseBoyGirlCsv(includedEntries = []) {
  const lines = ['cue,episode,start,end,boy_girl,voice,chinese_text'];
  let cueCounter = 0;

  for (const entry of includedEntries) {
    const epNum = entry.episodeNumber;
    const cues = Array.isArray(entry.cues) ? entry.cues : [];
    const segments = Array.isArray(entry.scriptSegments) ? entry.scriptSegments : [];
    const usedIndices = new Set();

    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      cueCounter += 1;
      const startSec = Math.max(0, Number(cue?.startSec) || 0);
      const endSec = Math.max(startSec + 0.1, Number(cue?.endSec) || startSec + 0.1);
      const startStr = formatSrtTimestamp(startSec);
      const endStr = formatSrtTimestamp(endSec);
      const matchedSeg = segments.length > 0
        ? findMatchingScriptSegment(cue, i, segments, usedIndices)
        : null;
      const meta = resolveSegmentGenderMeta(matchedSeg);
      const chineseText = String(cue?.originalChineseText || cue?.text || '')
        .replace(/\r?\n/g, ' ')
        .trim();

      lines.push([
        cueCounter,
        epNum,
        startStr,
        endStr,
        meta.boyGirl,
        meta.voice,
        chineseText,
      ].map(escapeCsvCell).join(','));
    }
  }

  return {
    content: UTF8_BOM + lines.join('\r\n') + '\r\n',
    totalCues: cueCounter,
  };
}

async function resolveBatchScanCsvEntries({ seriesId, episodeIds = [], projectsDir = null }) {
  if (isTraversalIdentifier(seriesId)) {
    throw createHttpError(400, 'Invalid seriesId');
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const resolvedProjectsDir = projectsDir || getProjectsDir();
  const manifest = await readSeriesManifestAsync(cleanSeries, { projectsDir: resolvedProjectsDir });
  if (!manifest) {
    throw createHttpError(404, `Series "${cleanSeries}" not found`);
  }

  const manifestById = new Map(
    (manifest.episodes || []).filter((ep) => ep?.id).map((ep) => [sanitizeEpisodeId(ep.id), ep])
  );
  const candidates = collectUniqueEpisodeIds(episodeIds).map((cleanId, idx) => {
    const ep = manifestById.get(cleanId) || { id: cleanId };
    return { cleanId, ep, episodeNumber: resolveEpisodeNumber(ep, idx + 1) };
  });

  candidates.sort((a, b) => (
    a.episodeNumber !== b.episodeNumber
      ? a.episodeNumber - b.episodeNumber
      : a.cleanId.localeCompare(b.cleanId, undefined, { numeric: true })
  ));

  const maxEpNum = candidates.reduce((max, c) => Math.max(max, c.episodeNumber), 1);
  const padWidth = Math.max(3, String(maxEpNum).length);
  const included = [];
  const skipped = [];

  for (const item of candidates) {
    const fileInfo = await readEpisodeScanSrtFile({
      seriesId: cleanSeries,
      episodeId: item.cleanId,
      padWidth,
      projectsDir: resolvedProjectsDir,
      includeScriptSegments: true,
    });
    if (fileInfo) included.push(fileInfo);
    else skipped.push(item.episodeNumber);
  }

  skipped.sort((a, b) => a - b);
  const merged = buildMergedChineseBoyGirlCsv(included);
  return {
    seriesTitle: firstTruthy(manifest.title, cleanSeries),
    included, skipped, padWidth,
    totalCues: merged.totalCues,
    mergedCsvBuffer: Buffer.from(merged.content, 'utf8'),
  };
}

module.exports = {
  UTF8_BOM, SCAN_ONLY_SRT_FILENAME, normalizeScanPipelineMode, resolveEpisodeNumber,
  formatEpisodeSrtFileName, formatSrtTimestamp, normalizeScanCues, buildChineseSrtContent,
  buildMergedChineseBoyGirlCsv, resolveEpisodeVideoPath, getScanOnlySrtPath,
  extractChineseCuesOnly, scanEpisodeSubtitleOnly, readEpisodeScanSrtFile,
  resolveBatchScanSrtEntries, resolveBatchScanCsvEntries,
};
