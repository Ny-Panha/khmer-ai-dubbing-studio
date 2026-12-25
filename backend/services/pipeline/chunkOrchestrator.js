const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  GENERATION_MODES,
  resolveOcrEngineMode,
} = require('./pipelineTypes');
const {
  extractChineseSubtitles,
  isExactChineseSubtitleMatch,
  deduplicateFastOcrCues,
} = require('./stages/stage3_extractChineseSubtitles');
const { isCrossChunkOriginPair, OCR_SCOPE_VERSION, isBottomDialogueOcrCue } = require('./stages/stage3VisionBatchRunner');
const { resolveSubtitleOcrRoi, formatOcrRoiCacheTag } = require('../ocr/ocrRoiResolver');
const { getSeriesMetadata } = require('../episode/episodeStorage');
const { placeOcrSpeech } = require('./subtitleSpeechTiming');
const { analyzeDialogueAudio } = require('./stages/stage4_analyzeDialogueAudio');

const {
  CHARACTER_RECOGNITION_VERSION,
  computeSeriesRegistryRevision,
} = require('./speakerIdentificationService');
const { updateChunk, updateJob, productionJobQueue } = require('./jobManager');
const { createAbortError } = require('../../utils/asyncSemaphore');
const { isNonChineseAsrHallucination } = require('../../utils/translationQuality');
const { DUBBING_CASCADE_MODELS, isUsableDubbingModel } = require('../geminiModelCatalog');
const { geminiQuotaTracker } = require('../geminiQuotaTracker');
const { extractAllGeminiKeys } = require('../geminiKeyManager');
const { consolidateContinuousIntroductionCues } = require('../../utils/textEventClassifier');
const {
  saveVerifiedChineseSrtCheckpoint,
  enrichAndIdentifySpeakers,
  finalizeOcrOnlySrtPipeline,
  finalizeStages6To10AndPersist,
} = require('./pipelineTailRunner');

/**
 * Generate logical chunk plan for long videos.
 * Defaults to 5-minute (300s) chunks with 2-second overlap.
 * 
 * @param {number} totalDurationSec
 * @param {number} [chunkSizeSec=300]
 * @param {number} [overlapSec=2]
 * @returns {Array<object>}
 */
function generateChunkPlan(totalDurationSec, chunkSizeSec = 300, overlapSec = 2) {
  const chunks = [];
  if (!totalDurationSec || totalDurationSec <= 0) return chunks;

  let currentStart = 0;
  let chunkIdx = 0;

  while (currentStart < totalDurationSec) {
    const rawEnd = currentStart + chunkSizeSec;
    // Tail absorption: absorb small leftover tails (< 15s) into the current chunk instead of orphan micro-chunks
    const remainingAfterRawEnd = totalDurationSec - rawEnd;
    const isLast = rawEnd >= totalDurationSec || remainingAfterRawEnd < 15;
    const effectiveEnd = isLast ? totalDurationSec : Math.min(totalDurationSec, rawEnd + overlapSec);
    const duration = parseFloat((effectiveEnd - currentStart).toFixed(2));

    chunks.push({
      chunkIndex: chunkIdx,
      chunkId: `chunk_${chunkIdx}_${Math.round(currentStart)}_${Math.round(effectiveEnd)}`,
      startSec: parseFloat(currentStart.toFixed(2)),
      endSec: parseFloat(effectiveEnd.toFixed(2)),
      durationSec: duration,
      isLast,
      status: 'pending',
    });

    if (isLast) break;
    currentStart = rawEnd;
    chunkIdx++;
  }

  return chunks;
}

/**
 * Reconcile and stitch segments across chunk boundaries without duplicate lines
 * or dropped dialogue.
 * 
 * @param {Array<object>} allChunkSegments
 * @returns {Array<object>}
 */
function stitchAndDeduplicateSegments(allChunkSegments = []) {
  const { sameFlow } = require('../../utils/subtitleRuns');
  const validSegmentsRaw = Array.isArray(allChunkSegments)
    ? allChunkSegments.filter((seg) => !isNonChineseAsrHallucination(seg))
    : [];
  const validSegments = consolidateContinuousIntroductionCues(validSegmentsRaw, {
    maxGapSec: 0.75,
    dropNonSpokenMetadata: true,
  });
  if (validSegments.length === 0) return [];

  // Sort globally by startSec
  const sorted = [...validSegments].sort((a, b) => a.startSec - b.startSec);
  const stitched = [];

  for (const seg of sorted) {
    if (stitched.length === 0) {
      stitched.push({ ...seg });
      continue;
    }

    const prev = stitched[stitched.length - 1];
    // Check overlap condition across chunk boundaries only:
    const isTimeAdjacent = seg.startSec <= prev.endSec + 0.5 && sameFlow(prev, seg);
    const textA = seg.originalChineseText || seg.chineseText || '';
    const textB = prev.originalChineseText || prev.chineseText || '';
    const isTextMatch = isExactChineseSubtitleMatch(textA, textB);
    const sameChunkSourceIds = Boolean(prev.sourceCueId && seg.sourceCueId && prev.sourceCueId !== seg.sourceCueId && !isCrossChunkOriginPair(prev, seg));

    if (!sameChunkSourceIds && isTimeAdjacent && isTextMatch) {
      // Merge boundary segment without creating duplicate
      const mergedStart = Math.min(prev.startSec, seg.startSec);
      const mergedEnd = Math.max(prev.endSec, seg.endSec);
      prev.startSec = parseFloat(mergedStart.toFixed(2));
      prev.endSec = parseFloat(mergedEnd.toFixed(2));
      prev.duration = parseFloat((prev.endSec - prev.startSec).toFixed(2));
      prev.sourceStartSec = prev.startSec;
      prev.sourceEndSec = prev.endSec;
      if (seg.evidenceSource === 'audio_and_ocr' || prev.evidenceSource === 'audio_and_ocr') {
        prev.evidenceSource = 'audio_and_ocr';
        prev.evidenceType = 'audio_and_ocr';
      }
      if (prev.voiceGender === 'male' && prev.genderConfidence < 0.6 && seg.genderConfidence >= 0.7) {
        prev.voiceGender = seg.voiceGender;
        prev.speakerGender = seg.speakerGender;
        prev.khmerVoiceId = seg.khmerVoiceId;
        prev.genderConfidence = seg.genderConfidence;
      }
      if (textA.length > textB.length) {
        prev.originalChineseText = textA;
        prev.chineseText = textA;
      }
      continue;
    }

    stitched.push({ ...seg });
  }

  // Renumber IDs sequentially
  return stitched.map((s, idx) => ({
    ...s,
    id: idx + 1,
    segmentId: idx + 1,
  }));
}

/**
 * Executes Chunk-Based AI Dubbing Pipeline for long-form media (up to 1-2 hours)
 * Processes 5-minute chunks in sequence, persists chunk results for resumption,
 * and stitches timeline globally.
 * 
 * @param {object} params
 * @returns {Promise<object>} Standardized pipeline output
 */
async function runChunkedDubbingPipeline({
  videoPath,
  durationSec,
  ingestResult,
  mode = GENERATION_MODES.MODE_A_DIALOGUE,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  jobSeriesId = null,
  jobEpisodeId = null,
  jobId,
  aiClient,
  modelName = null,
  customPrompt = '',
  narratorGender = 'male',
  seriesGlossary = {},
  genre = 'auto',
  generateAudio = false,
  signal = null,
  onProgress = null,
  chunkSizeSec = 300,
  overlapSec = 2,
  force = false,
  forceRegen = false,
  confirmed = false,
  overwriteEditedClips = undefined,
  fillMissing = false,
  autoDeduplicate = undefined,
  forceFreshScan = undefined,
  ocrMode = null,
  ocrOnly = false,
  ocrRegion = null,
  ocrZone = null,
  translationProvider = 'auto',
  videoWidth = null,
  videoHeight = null,
}) {
  const isOcrOnly = Boolean(ocrOnly || mode === 'ocr_only');
  const isFillMissing = Boolean(fillMissing);
  const isAutoDeduplicate = autoDeduplicate !== undefined ? Boolean(autoDeduplicate) : isFillMissing;
  const shouldForceScan = Boolean(force || forceRegen || (forceFreshScan !== undefined ? forceFreshScan : isFillMissing));
  const isConfirmedRerun = Boolean(confirmed || force || forceRegen);
  const allowOverwriteEditedClips = !isFillMissing && (
    overwriteEditedClips !== undefined
      ? Boolean(overwriteEditedClips)
      : isConfirmedRerun
  );
  // 10-Step SRT mode runs full Stage 3 OCR + Stage 4 SenseVoice ASR + Stage 5 Reconcile + Pitch/Speaker ID, stopping before Stage 6 translation.
  const effectiveChunkMode = isOcrOnly ? GENERATION_MODES.MODE_A_DIALOGUE : mode;
  const resolvedOcrMode = resolveOcrEngineMode({ ocrMode });
  const cleanRequestedModel = String(modelName || '').trim();
  const effectiveModelName = (cleanRequestedModel && cleanRequestedModel !== 'auto' && isUsableDubbingModel(cleanRequestedModel))
    ? cleanRequestedModel
    : geminiQuotaTracker.getPreferredPrimaryModel(DUBBING_CASCADE_MODELS[0]);
  const checkAbort = () => {
    if (signal?.aborted) {
      const err = new Error('Pipeline execution was cancelled by user');
      err.name = 'AbortError';
      throw err;
    }
  };

  const report = (stageName, percent, msg) => {
    if (typeof onProgress === 'function') {
      onProgress(stageName, percent, msg);
    }
    if (jobId) {
      updateJob(jobId, { progress: percent, currentStage: stageName, stageMessage: msg });
    }
    console.log(`[ChunkOrchestrator] [${percent}%] [${stageName}]: ${msg}`);
  };

  const chunks = generateChunkPlan(durationSec, chunkSizeSec, overlapSec);
  console.log(`[ChunkOrchestrator] Generated ${chunks.length} chunks for ${durationSec}s video (chunkSize=${chunkSizeSec}s, overlap=${overlapSec}s)`);


  if (jobId) {
    updateJob(jobId, {
      status: 'running',
      chunks: chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        chunkId: c.chunkId,
        startSec: c.startSec,
        endSec: c.endSec,
        status: 'pending',
      })),
    });
  }

  const chunkCacheDir = path.resolve(__dirname, '../../uploads/cache/chunks');
  if (!fs.existsSync(chunkCacheDir)) {
    fs.mkdirSync(chunkCacheDir, { recursive: true });
  }

  const allChunkSegments = [];
  const effectiveSeriesId = ingestResult?.seriesId || seriesId || 'series_default';
  const effectiveEpisodeId = ingestResult?.episodeId || episodeId || 'ep_1';
  const chunkResolvedOcrRoi = resolveSubtitleOcrRoi({
    seriesId: effectiveSeriesId,
    episodeId: effectiveEpisodeId,
    videoWidth,
    videoHeight,
    loadSeriesMetadataFn: (id) => getSeriesMetadata(id, { useStatCache: true }),
  });
  const chunkOcrRoiTag = formatOcrRoiCacheTag(chunkResolvedOcrRoi);
  let runningSeriesSpeakerMap = { ...(seriesGlossary?.seriesSpeakerMap || {}) };
  let speakerIdentificationCalls = 0;
  let speakerIdentificationStats = null;
  const pipelineStartTime = Date.now();
  const pipelineStageDurations = {
    ocrMs: 0,
    asrMs: 0,
    reconcileMs: 0,
    acousticMs: 0,
    speakerIdMs: 0,
    stage6ScriptMs: 0,
    stage7ValidationMs: 0,
    stage8TimingMs: 0,
    ffmpegPrepassMs: 0,
    f0Ms: 0,
    ocrRetriesCount: 0,
    cooldownCount: 0,
  };

  const allAvailableKeys = extractAllGeminiKeys();
  const healthyKeyCount = Array.isArray(allAvailableKeys) && allAvailableKeys.length > 0
    ? allAvailableKeys.length
    : (aiClient?.pool?.keys?.length || 4);
  const CHUNK_CONCURRENCY = (effectiveChunkMode === GENERATION_MODES.FAST_OCR && healthyKeyCount >= 4 && chunks.length > 1) ? 2 : 1;
  if (CHUNK_CONCURRENCY > 1) {
    console.log(`[ChunkOrchestrator] 🚀 Turbo Multi-Key: Running ${chunks.length} chunks with CHUNK_CONCURRENCY = ${CHUNK_CONCURRENCY} across ${healthyKeyCount} Gemini keys`);
  }

  async function processSingleChunk(chunk, cIdx) {
    checkAbort();
    const chunkPercent = Math.round(10 + (cIdx / chunks.length) * 35);

    report(
      'chunkProcessing',
      chunkPercent,
      `ដំណើរការ Chunk ទី ${cIdx + 1}/${chunks.length} (${chunk.startSec}s -> ${chunk.endSec}s)...`
    );

    if (jobId) {
      updateChunk(jobId, chunk.chunkIndex, {
        status: 'running',
        startedAt: Date.now(),
      });
    }

    let videoSignature = '';
    try {
      if (fs.existsSync(videoPath)) {
        const stat = fs.statSync(videoPath);
        videoSignature = `_${stat.size}_${Math.round(stat.mtimeMs)}`;
      }
    } catch (_) {}

    const chunkRegistryRevision = computeSeriesRegistryRevision(
      { ...(seriesGlossary?.seriesSpeakerMap || {}), ...runningSeriesSpeakerMap },
      seriesGlossary?.characters || []
    );
    const chunkHash = crypto.createHash('md5')
      .update(`${effectiveSeriesId}::${effectiveEpisodeId}::${videoPath}${videoSignature}_${chunk.startSec}_${chunk.endSec}_${isOcrOnly ? (aiClient ? `ocr_only_10step_gemini_${effectiveModelName}` : 'ocr_only_10step_local') : effectiveModelName}_${effectiveChunkMode}_${resolvedOcrMode}_${OCR_SCOPE_VERSION}_${chunkOcrRoiTag}_${CHARACTER_RECOGNITION_VERSION}_${chunkRegistryRevision}`)
      .digest('hex');
    const chunkFile = path.join(chunkCacheDir, `chunk_${chunkHash}.json`);

    let chunkSegments = [];
    let isChunkReused = false;
    let visualOnlyCount = 0;
    let fusedCount = 0;
    let ocrPerf = null;
    let chunkOcrDurationMs = 0;


    if (shouldForceScan && fs.existsSync(chunkFile)) {
      try { fs.unlinkSync(chunkFile); } catch (_) {}
    }

    if (!shouldForceScan && fs.existsSync(chunkFile)) {
      try {
        const cachedChunk = JSON.parse(fs.readFileSync(chunkFile, 'utf8'));
        const hasUnresolved = Boolean(
          cachedChunk.hasUnresolvedFrames ||
          cachedChunk.isComplete === false ||
          cachedChunk.status === 'review_needed'
        );
        const cacheMetadataMatches = Boolean(
          cachedChunk.seriesId === effectiveSeriesId &&
          cachedChunk.episodeId === effectiveEpisodeId &&
          cachedChunk.videoSignature === videoSignature &&
          cachedChunk.speechTimingVersion === 'ocr-first-v4' &&
          cachedChunk.ocrScopeVersion === OCR_SCOPE_VERSION &&
          cachedChunk.ocrRoiTag === chunkOcrRoiTag &&
          cachedChunk.characterRecognitionVersion === CHARACTER_RECOGNITION_VERSION &&
          cachedChunk.registryRevision === chunkRegistryRevision
        );
        if (!hasUnresolved && cacheMetadataMatches && Array.isArray(cachedChunk.segments) && cachedChunk.segments.length > 0) {
          const beforeCacheCount = cachedChunk.segments.length;
          chunkSegments = cachedChunk.segments;
          const droppedCacheJunk = beforeCacheCount - chunkSegments.length;
          visualOnlyCount = cachedChunk.visualOnlyCount || 0;
          fusedCount = cachedChunk.fusedCount || 0;
          ocrPerf = cachedChunk.ocrPerformance || null;
          isChunkReused = true;
          console.log(
            `[ChunkOrchestrator] ⚡ Resuming Chunk ${cIdx + 1}/${chunks.length}: Loaded ${chunkSegments.length} validated segments from disk cache${droppedCacheJunk > 0 ? ` (dropped ${droppedCacheJunk} non-Chinese ASR junk)` : ''}`
          );
        } else if (hasUnresolved) {
          console.warn(`[ChunkOrchestrator] ⚠️ Chunk cache at ${path.basename(chunkFile)} contains unresolved frames or was not completed. Re-running chunk.`);
        } else if (!cacheMetadataMatches) {
          console.warn(`[ChunkOrchestrator] ⚠️ Chunk cache at ${path.basename(chunkFile)} failed series/episode/recognition/registry validation. Re-running chunk.`);
        }
      } catch (_) {}
    }

    if (!isChunkReused) {
      try {
        // 1. Stage 3 Visual OCR for this chunk (1.8s step = ~5 API calls per chunk, perfectly safe for 15 RPM)
        report(
          'chunkOCR',
          Math.min(70, Math.round(chunkPercent + (1 / chunks.length) * 15)),
          isOcrOnly
            ? (aiClient
              ? `Chunk ${cIdx + 1}/${chunks.length}: 📄 Subtitle ចិន (.SRT): Local OCR + Gemini ផ្ទៀងអក្សរចិន...`
              : `Chunk ${cIdx + 1}/${chunks.length}: 📄 Subtitle ចិន (.SRT): Local OCR ចាប់អក្សរចិន...`)
            : `Chunk ${cIdx + 1}/${chunks.length}: កំពុងស្កេនអក្សរចិនលើរូបភាព (Vision OCR)...`
        );
        const chunkOcrStart = Date.now();
        const isFastOcr = effectiveChunkMode === GENERATION_MODES.FAST_OCR;
        const ocrResult = await extractChineseSubtitles({
          videoPath,
          durationSec: chunk.durationSec,
          aiClient,
          modelName: effectiveModelName,
          baseStepSec: isFastOcr ? 1.0 : 1.0,
          startOffsetSec: chunk.startSec,
          force: shouldForceScan,
          signal,
          isFastOcrMode: isFastOcr,
          generationMode: isOcrOnly ? 'ocr_only' : effectiveChunkMode,
          ocrMode: resolvedOcrMode,
          ocrOnly: isOcrOnly,
          ocrRegion: ocrRegion || ocrZone || null,
          seriesId: effectiveSeriesId,
          episodeId: effectiveEpisodeId,
          videoWidth,
          videoHeight,
          onProgress: (p) => {
            const batchPercent = p.totalBatches > 0
              ? Math.round(chunkPercent + (p.completedBatches / p.totalBatches) * ((1 / chunks.length) * 15))
              : chunkPercent;
            const statusText = p.statusMessage || `ស្កេន OCR ${p.completedBatches}/${p.totalBatches} batches (${p.completedFrames}/${p.totalFrames} frames) [Model: ${p.modelUsed || effectiveModelName}]${p.retriesCount > 0 ? ` (Retries: ${p.retriesCount})` : ''}`;
            report(
              'chunkOCR',
              Math.min(70, batchPercent),
              `Chunk ${cIdx + 1}/${chunks.length}: ${statusText}`
            );
          },
        });
        chunkOcrDurationMs = Date.now() - chunkOcrStart;

        checkAbort();

        ocrPerf = ocrResult?.ocrMeta?.performance || {
          wallTimeMs: ocrResult?.ocrMeta?.wallTimeMs || 0,
          totalStage3Ms: ocrResult?.ocrMeta?.wallTimeMs || 0,
          ffmpegPrepassMs: 0,
          frameExtractionMs: 0,
          localOcrMs: 0,
          geminiVerificationMs: 0,
          apiTotalMs: 0,
          retrySleepMs: 0,
          tieBreakMs: 0,
          candidateFramesCount: ocrResult?.ocrMeta?.totalFramesSampled || 0,
          localOcrFramesCount: 0,
          localVerifiedCount: 0,
          geminiVerifiedCount: 0,
          geminiBatchCount: 0,
          geminiActualAttemptsCount: ocrResult?.ocrMeta?.apiCallsCount || 0,
          apiCallsCount: ocrResult?.ocrMeta?.apiCallsCount || 0,
          retriesCount: ocrResult?.ocrMeta?.retriesCount || 0,
          batchSplitsCount: ocrResult?.ocrMeta?.batchSplitsCount || 0,
          dedupedFramesCount: ocrResult?.ocrMeta?.dedupedFramesCount || 0,
          verifiedFramesCount: ocrResult?.ocrMeta?.verifiedFramesCount || 0,
          unresolvedFramesCount: ocrResult?.ocrMeta?.unresolvedFramesCount || 0,
          finalChineseCuesCount: ocrResult?.ocrMeta?.detectedSegmentsCount || 0,
        };

        console.log(`[ChunkOrchestrator] 📊 Chunk ${cIdx + 1}/${chunks.length} OCR Performance Metrics:`, {
          wallTimeMs: ocrPerf.wallTimeMs,
          localOcrMs: ocrPerf.localOcrMs,
          geminiVerificationMs: ocrPerf.geminiVerificationMs,
          ffmpegPrepassMs: ocrPerf.ffmpegPrepassMs,
          localVerifiedCount: ocrPerf.localVerifiedCount,
          geminiVerifiedCount: ocrPerf.geminiVerifiedCount,
          geminiBatchCount: ocrPerf.geminiBatchCount,
          apiCallsCount: ocrPerf.apiCallsCount,
          retriesCount: ocrPerf.retriesCount,
          batchSplitsCount: ocrPerf.batchSplitsCount,
          dedupedFramesCount: ocrPerf.dedupedFramesCount,
          verifiedFramesCount: ocrPerf.verifiedFramesCount,
        });

        // Validate OCR completeness: Do not allow incomplete OCR to silently trigger downstream stages
        const hasUnresolvedOcr = Boolean(
          ocrResult?.hasUnresolvedFrames ||
          ocrResult?.ocrMeta?.hasUnresolvedFrames ||
          ocrResult?.isComplete === false ||
          ocrResult?.ocrMeta?.isComplete === false ||
          (ocrResult?.ocrMeta?.unresolvedFramesCount > 0)
        );

        if (hasUnresolvedOcr) {
          const unresCount = ocrResult?.ocrMeta?.unresolvedFramesCount || ocrResult?.unresolvedFrames?.length || 0;
          console.warn(`[ChunkOrchestrator] ⚠️ Chunk ${cIdx + 1}/${chunks.length} had ${unresCount} unresolved OCR frame(s); proceeding with ${(ocrResult?.visualSegments || []).length} extracted subtitle cues.`);
        }

        const chunkHasUnresolvedOcr = hasUnresolvedOcr;
        chunkSegments = ocrResult.visualSegments || [];
        visualOnlyCount = chunkSegments.length;

        // Persist validated chunk result to disk for instant resumption
        try {
          fs.writeFileSync(chunkFile, JSON.stringify({
            chunkIndex: chunk.chunkIndex,
            startSec: chunk.startSec,
            endSec: chunk.endSec,
            seriesId: effectiveSeriesId,
            episodeId: effectiveEpisodeId,
            speechTimingVersion: 'ocr-first-v4',
            ocrScopeVersion: OCR_SCOPE_VERSION,
            ocrRoiTag: chunkOcrRoiTag,
            characterRecognitionVersion: CHARACTER_RECOGNITION_VERSION,
            registryRevision: chunkRegistryRevision,
            segments: chunkSegments,
            visualOnlyCount,
            fusedCount,
            ocrPerformance: ocrPerf,
            videoSignature,
            isComplete: !chunkHasUnresolvedOcr,
            hasUnresolvedFrames: chunkHasUnresolvedOcr,
            status: chunkHasUnresolvedOcr ? 'review_needed' : 'completed',
            savedAt: Date.now(),
          }, null, 2), 'utf8');
        } catch (_) {}
      } catch (chunkErr) {
        if (chunkErr?.name === 'AbortError' || signal?.aborted) {
          console.warn(`[ChunkOrchestrator] 🛑 Chunk ${cIdx + 1}/${chunks.length} aborted by user.`);
          throw chunkErr?.name === 'AbortError' ? chunkErr : createAbortError('Pipeline execution was cancelled by user');
        }
        if (chunkErr?.code === 'OCR_REVIEW_NEEDED' || chunkErr?.reviewNeeded) {
          console.warn(`[ChunkOrchestrator] ⚠️ Chunk ${cIdx + 1}/${chunks.length} entered review_needed state without silent completion.`);
          throw chunkErr;
        }
        console.error(`[ChunkOrchestrator] ❌ Chunk ${cIdx + 1}/${chunks.length} failed: ${chunkErr.message}`);
        if (jobId) {
          const managedByQueue = Boolean(productionJobQueue?.activeExecutions?.has(jobId));
          updateChunk(jobId, chunk.chunkIndex, {
            status: 'failed',
            error: chunkErr.message,
            failedAt: Date.now(),
          });
          updateJob(jobId, {
            ...(managedByQueue ? {} : { status: 'failed' }),
            error: `Chunk ${cIdx + 1}/${chunks.length} failed: ${chunkErr.message}`,
            failedChunkIndex: chunk.chunkIndex,
          });
        }
        throw new Error(`[ChunkOrchestrator] Chunk ${cIdx + 1}/${chunks.length} (start: ${chunk.startSec}s) failed: ${chunkErr.message}`);
      }
    }

    if (jobId) {
      updateChunk(jobId, chunk.chunkIndex, {
        status: 'completed',
        completedAt: Date.now(),
        segmentsCount: chunkSegments.length,
        visualOnlyCount,
        fusedCount,
        ocrPerformance: ocrPerf,
      });
    }

    report(
      'chunkCompleted',
      Math.min(70, Math.round(10 + ((cIdx + 1) / chunks.length) * 35)),
      `✅ Chunk ${cIdx + 1}/${chunks.length} រួចរាល់ (${chunkSegments.length} បន្ទាត់សន្ទនា)`
    );

    console.log(`[ChunkOrchestrator] Chunk ${cIdx + 1}/${chunks.length} completed with ${chunkSegments.length} OCR cues.`);

    return {
      videoSignature, chunkSegments,
      visualOnlyCount,
      fusedCount,
      ocrPerf,
      chunkOcrDurationMs,

    };
  }

  // Process chunks with dynamic CHUNK_CONCURRENCY
  const chunkResults = Array.from({ length: chunks.length });
  for (let cStart = 0; cStart < chunks.length; cStart += CHUNK_CONCURRENCY) {
    checkAbort();
    const chunkBatch = chunks.slice(cStart, cStart + CHUNK_CONCURRENCY);
    const batchResults = await Promise.all(
      chunkBatch.map((chunk, relIdx) => processSingleChunk(chunk, cStart + relIdx))
    );
    batchResults.forEach((res, relIdx) => {
      chunkResults[cStart + relIdx] = res;
      pipelineStageDurations.ocrMs += (res.chunkOcrDurationMs || 0);
      pipelineStageDurations.ocrRetriesCount += Number(res.ocrPerf?.retriesCount || 0);
      pipelineStageDurations.ffmpegPrepassMs = (pipelineStageDurations.ffmpegPrepassMs || 0) +
        (res.ocrPerf?.ffmpegPrepassMs || res.ocrPerf?.frameExtractionMs || 0);
    });
  }

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const res = chunkResults[cIdx];
    if (res?.chunkSegments) {
      allChunkSegments.push(...res.chunkSegments);
    }
  }

  checkAbort();

  // 4. Global Stitching and Boundary Deduplication
  const { mergeSubtitleRuns, mergeSummary } = require('../../utils/subtitleRuns');
  const fast = effectiveChunkMode === GENERATION_MODES.FAST_OCR;
  const runs = mergeSubtitleRuns(allChunkSegments.filter(isBottomDialogueOcrCue).sort((a,b) => a.startSec - b.startSec));
  const cues = fast ? deduplicateFastOcrCues(runs, narratorGender) : runs;
  const cueReport = mergeSummary(cues);
  if (cueReport.message) report('chunkOCR', 47, cueReport.message);

  const audio = [];
  const asrStart = Date.now();
  for (const [i, chunk] of chunks.entries()) {
    checkAbort();
    report('chunkASR', 50 + Math.floor(13*i/chunks.length), `2 ASR timing ${i+1}/${chunks.length}`);
    const analysis = await analyzeDialogueAudio({
      videoPath, durationSec: chunk.durationSec, startOffsetSec: chunk.startSec,
      aiClient, modelName: effectiveModelName, force: shouldForceScan, tokenTiming: true, signal,
    });
    audio.push(...(analysis.audioSegments || []));
  }
  pipelineStageDurations.asrMs = Date.now() - asrStart;
  checkAbort();
  report('chunkReconcile', 65, '3 Place segments');
  const placeStart = Date.now();
  const placement = placeOcrSpeech(cues, audio);
  let stitchedSegments = placement.segments;
  pipelineStageDurations.reconcileMs = Date.now() - placeStart;
  if (!fast && stitchedSegments.length) {
    const enriched = await enrichAndIdentifySpeakers({
      cues: stitchedSegments, videoPath, startOffsetSec: 0, durationSec,
      aiClient, modelName: effectiveModelName, mode, effectiveMode: effectiveChunkMode,
      seriesId: effectiveSeriesId, episodeId: effectiveEpisodeId,
      sourceMediaFingerprint: chunkResults[0]?.videoSignature,
      seriesSpeakerMap: { ...seriesGlossary?.seriesSpeakerMap, ...runningSeriesSpeakerMap },
      castRegistry: seriesGlossary?.characters || [], narratorGender, signal,
      logContext: 'ChunkOrchestrator', trackRunningMap: true,
    });
    stitchedSegments = enriched.cues;
    speakerIdentificationCalls += enriched.speakerIdentificationCalls || 0;
    speakerIdentificationStats = enriched.speakerIdentificationStats;
    runningSeriesSpeakerMap = enriched.runningSeriesSpeakerMap;
    pipelineStageDurations.acousticMs += enriched.acousticMs || 0;
    pipelineStageDurations.speakerIdMs += enriched.speakerIdMs || 0;
  }
  const verifiedChineseSrtPath = saveVerifiedChineseSrtCheckpoint(ingestResult?.episodeDir, stitchedSegments);

  if (isOcrOnly) {
    const totalOcrApiCalls = (chunkResults || []).reduce((acc, res) => acc + Number(res?.ocrPerf?.apiCallsCount || 0), 0);
    return await finalizeOcrOnlySrtPipeline({
      segments: stitchedSegments,
      narratorGender,
      ocrApiCalls: totalOcrApiCalls,
      speakerIdentificationCalls,
      aiClient,
      modelName: effectiveModelName,
      verifiedChineseSrtPath,
      ingestResult,
      jobId,
      jobSeriesId,
      jobEpisodeId,
      seriesId,
      episodeId,
      durationSec,
      totalTimeMs: Date.now() - pipelineStartTime,
      genre,
      totalChunks: chunks.length,
      force,
      forceRegen,
      confirmed: isConfirmedRerun,
      overwriteEditedClips: allowOverwriteEditedClips,
      fillMissing: isFillMissing,
      autoDeduplicate: isAutoDeduplicate,
      pipelinePerformance: {
        totalWallTimeMs: Date.now() - pipelineStartTime,
        stage3OcrTotalMs: pipelineStageDurations.ocrMs,
        stage4AsrTotalMs: pipelineStageDurations.asrMs,
        stage5ReconcileMs: pipelineStageDurations.reconcileMs,
      },
      report,
    });
  }

  const totalOcrFrames = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.candidateFramesCount || 0), 0);
  const totalOcrVerifiedFrames = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.verifiedFramesCount ?? ((r?.ocrPerf?.localVerifiedCount || 0) + (r?.ocrPerf?.geminiVerifiedCount || 0))), 0);
  const totalOcrUnresolvedFrames = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.unresolvedFramesCount || 0), 0);
  const ocrRequests = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.geminiUsage?.requests ?? r?.ocrPerf?.apiCallsCount ?? 0), 0);
  const ocrPromptTokens = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.geminiUsage?.promptTokens || 0), 0);
  const ocrOutputTokens = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.geminiUsage?.outputTokens || 0), 0);
  const ocrTotalTokens = chunkResults.reduce((sum, r) => sum + (r?.ocrPerf?.geminiUsage?.totalTokens || 0), 0);

  return await finalizeStages6To10AndPersist({
    mode: effectiveChunkMode,
    reconciledSegments: stitchedSegments,
    durationSec,
    aiClient,
    modelName: effectiveModelName,
    translationProvider,
    customPrompt,
    narratorGender,
    seriesGlossary,
    runningSeriesSpeakerMap,
    genre,
    force,
    forceRegen,
    confirmed: isConfirmedRerun,
    overwriteEditedClips: allowOverwriteEditedClips,
    fillMissing: isFillMissing,
    autoDeduplicate: isAutoDeduplicate,
    generateAudio,
    ingestResult,
    jobId,
    jobSeriesId,
    jobEpisodeId,
    seriesId,
    episodeId,
    verifiedChineseSrtPath,
    subtitleMerge: cueReport,
    timingReport: placement.report,
    ocrUsage: { requests: ocrRequests, promptTokens: ocrPromptTokens, outputTokens: ocrOutputTokens, totalTokens: ocrTotalTokens },
    ocrTotalFrames: totalOcrFrames,
    ocrVerifiedFrames: totalOcrVerifiedFrames,
    ocrUnresolvedFrames: totalOcrUnresolvedFrames,
    ocrEngineMode: resolvedOcrMode,
    speakerIdentificationCalls,
    speakerIdentificationStats,
    recoveryReportBase: { recoveredSegmentsCount: stitchedSegments.length },
    pipelineStageDurations,
    pipelineStartTime,
    totalChunks: chunks.length,
    stage6Progress: 78,
    logContext: 'ChunkOrchestrator',
    signal,
    checkAbort,
    report,
  });
}

module.exports = {
  runChunkedDubbingPipeline,
  generateChunkPlan,
  stitchAndDeduplicateSegments,
};
