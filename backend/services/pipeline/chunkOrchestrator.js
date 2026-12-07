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
  areChineseTextsEquivalent,
  deduplicateFastOcrCues,
} = require('./stages/stage3_extractChineseSubtitles');
const { isCrossChunkOriginPair, OCR_SCOPE_VERSION, isBottomDialogueOcrCue } = require('./stages/stage3VisionBatchRunner');
const { resolveSubtitleOcrRoi, formatOcrRoiCacheTag } = require('../ocr/ocrRoiResolver');
const { getSeriesMetadata } = require('../episode/episodeStorage');
const { analyzeDialogueAudio } = require('./stages/stage4_analyzeDialogueAudio');
const {
  reconcileTimelineEvidence,
  corroborateOcrCuesWithAsr,
} = require('./stages/stage5_reconcileTimelineEvidence');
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
    // Start times within 2.5s (or overlapping) and exact normalized Chinese text match
    const isTimeAdjacent = Math.abs(seg.startSec - prev.startSec) < 2.5 || (seg.startSec < prev.endSec + 0.25);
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
  fillMissing = false,
  autoDeduplicate = undefined,
  forceFreshScan = undefined,
  ocrMode = null,
  ocrOnly = false,
  translationProvider = 'auto',
  videoWidth = null,
  videoHeight = null,
}) {
  const isOcrOnly = Boolean(ocrOnly || mode === 'ocr_only');
  const isFillMissing = Boolean(fillMissing);
  const isAutoDeduplicate = autoDeduplicate !== undefined ? Boolean(autoDeduplicate) : isFillMissing;
  const shouldForceScan = Boolean(force || forceRegen || (forceFreshScan !== undefined ? forceFreshScan : isFillMissing));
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
    stage6ScriptMs: 0,
    stage7ValidationMs: 0,
    stage8TimingMs: 0,
    ffmpegPrepassMs: 0,
    f0Ms: 0,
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
    const chunkPercent = Math.round(10 + (cIdx / chunks.length) * 60);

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
    let chunkAsrDurationMs = 0;
    let chunkRecDurationMs = 0;
    let chunkF0DurationMs = 0;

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
          cachedChunk.ocrScopeVersion === OCR_SCOPE_VERSION &&
          cachedChunk.ocrRoiTag === chunkOcrRoiTag &&
          cachedChunk.characterRecognitionVersion === CHARACTER_RECOGNITION_VERSION &&
          cachedChunk.registryRevision === chunkRegistryRevision
        );
        if (!hasUnresolved && cacheMetadataMatches && Array.isArray(cachedChunk.segments) && cachedChunk.segments.length > 0) {
          const beforeCacheCount = cachedChunk.segments.length;
          chunkSegments = cachedChunk.segments.filter((seg) => !isNonChineseAsrHallucination(seg));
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

        const ocrCuesCount = Array.isArray(ocrResult?.visualSegments) ? ocrResult.visualSegments.length : 0;
        const chunkHasUnresolvedOcr = hasUnresolvedOcr;
        // Fast OCR is subtitle-only: a verified empty region is a gap, not an
        // invitation to create extra ASR-only cues. Unresolved OCR stays review_needed.
        if (effectiveChunkMode === GENERATION_MODES.FAST_OCR) {
          chunkSegments = deduplicateFastOcrCues(ocrResult.visualSegments || [], narratorGender);
          visualOnlyCount = chunkSegments.length;
          fusedCount = 0;

          // Step 1A: Corroborate OCR subtitles against local SenseVoice spoken Chinese audio (skipped in fast OCR-Only mode)
          if (!isOcrOnly && videoPath && fs.existsSync(videoPath) && chunkSegments.length > 0 && mode !== GENERATION_MODES.MODE_B_RECAP) {
            try {
              const asrStart = Date.now();
              report(
                'chunkASR',
                Math.min(70, Math.round(chunkPercent + (1 / chunks.length) * 30)),
                `Chunk ${cIdx + 1}/${chunks.length}: ផ្ទៀងអក្សរចិន OCR ជាមួយសំឡេងចិនដើម (SenseVoice Audio Corroboration)...`
              );
              const audioAnalysis = await analyzeDialogueAudio({
                videoPath,
                durationSec: chunk.durationSec,
                aiClient,
                modelName: effectiveModelName,
                startOffsetSec: chunk.startSec,
                force: shouldForceScan,
                signal,
              });
              chunkAsrDurationMs = Date.now() - asrStart;
              const audioSegs = Array.isArray(audioAnalysis?.audioSegments) ? audioAnalysis.audioSegments : [];
              if (audioSegs.length > 0) {
                const corr = corroborateOcrCuesWithAsr(chunkSegments, audioSegs);
                chunkSegments = corr.cues;
                fusedCount = corr.corroboratedCount;
                visualOnlyCount = Math.max(0, chunkSegments.length - fusedCount);
                console.log(
                  `[ChunkOrchestrator] 🎙️ OCR+Audio Corroboration (Chunk ${cIdx + 1}): ${corr.corroboratedCount}/${chunkSegments.length} matched spoken Chinese, ${corr.healedCount} OCR typo(s) healed, ${corr.mergedFlickerCount} duplicate flicker(s) merged (${(chunkAsrDurationMs / 1000).toFixed(1)}s)`
                );
              }
            } catch (asrErr) {
              if (asrErr?.name === 'AbortError' || signal?.aborted) throw asrErr;
              console.warn(`[ChunkOrchestrator] Fast OCR audio corroboration skipped gracefully (Chunk ${cIdx + 1}):`, asrErr.message);
            }
          }

          // Step 1B: Enrich Fast OCR cues with Acoustic F0 Pitch & Speaker ID
          const spkEnrich = await enrichAndIdentifySpeakers({
            cues: chunkSegments,
            videoPath,
            startOffsetSec: chunk.startSec,
            durationSec: chunk.durationSec,
            aiClient,
            modelName: effectiveModelName,
            mode,
            effectiveMode: effectiveChunkMode,
            seriesId: effectiveSeriesId,
            episodeId: effectiveEpisodeId,
            sourceMediaFingerprint: videoSignature,
            seriesSpeakerMap: {
              ...(seriesGlossary?.seriesSpeakerMap || {}),
              ...runningSeriesSpeakerMap,
            },
            castRegistry: seriesGlossary?.characters || [],
            narratorGender,
            signal,
            logContext: 'ChunkOrchestrator',
            trackRunningMap: true,
          });
          chunkSegments = spkEnrich.cues;
          speakerIdentificationCalls += spkEnrich.speakerIdentificationCalls;
          speakerIdentificationStats = spkEnrich.speakerIdentificationStats || speakerIdentificationStats;
          runningSeriesSpeakerMap = spkEnrich.runningSeriesSpeakerMap;
          chunkF0DurationMs = spkEnrich.f0DurationMs;

          console.log(`[ChunkOrchestrator] Chunk ${cIdx + 1} cues detected: ${ocrCuesCount} -> segments stored: ${chunkSegments.length}`);
          if (ocrCuesCount !== chunkSegments.length) {
            console.warn(`[ChunkOrchestrator] ⚠️ WARNING: Fast OCR 1:1 rule mismatch! cues detected: ${ocrCuesCount} -> segments stored: ${chunkSegments.length} (${ocrCuesCount} != ${chunkSegments.length})`);
          }
        } else {
          // 2. Stage 4 Audio Diarization for this chunk
          report(
            'chunkASR',
            Math.min(70, Math.round(chunkPercent + (1 / chunks.length) * 35)),
            `Chunk ${cIdx + 1}/${chunks.length}: កំពុងស្ដាប់សំឡេងតួអង្គចិន (ASR Audio Diarization)...`
          );
          const asrStart = Date.now();
          const audioAnalysis = await analyzeDialogueAudio({
            videoPath,
            durationSec: chunk.durationSec,
            aiClient,
            modelName: effectiveModelName,
            startOffsetSec: chunk.startSec,
            force: shouldForceScan,
            signal,
          });
          chunkAsrDurationMs = Date.now() - asrStart;

          const chunkEngine = audioAnalysis?.audioMeta?.asrEngineUsed || 'unknown';
          const chunkWallSec = audioAnalysis?.audioMeta?.wallTimeMs
            ? ` (${(audioAnalysis.audioMeta.wallTimeMs / 1000).toFixed(1)}s)`
            : '';
          console.log(`[ChunkOrchestrator] 🎙️ Chunk ${cIdx + 1} ASR engine: ${chunkEngine}${chunkWallSec}`);

          checkAbort();

          // 3. Stage 5 Reconcile chunk visual & audio
          report(
            'chunkReconcile',
            Math.min(70, Math.round(chunkPercent + (1 / chunks.length) * 50)),
            `Chunk ${cIdx + 1}/${chunks.length}: ផ្គូផ្គងអក្សរ និងសំឡេង (Reconciling Timeline)...`
          );
          const recStart = Date.now();
          const chunkReconciliation = await reconcileTimelineEvidence({
            visualSegments: ocrResult.visualSegments,
            audioSegments: audioAnalysis.audioSegments,
            rawObservations: ocrResult.rawObservations,
            durationSec: chunk.durationSec,
          });
          chunkRecDurationMs = Date.now() - recStart;

          const rawReconciled = chunkReconciliation.reconciledSegments || [];
          chunkSegments = rawReconciled.filter((seg) => !isNonChineseAsrHallucination(seg));
          if (chunkSegments.length !== rawReconciled.length) {
            console.log(`[ChunkOrchestrator] 🧹 Dropped ${rawReconciled.length - chunkSegments.length} non-Chinese ASR hallucination(s) from Chunk ${cIdx + 1}.`);
          }
          visualOnlyCount = chunkReconciliation.reconciliationMeta?.visualOnlyCount || 0;
          fusedCount = chunkReconciliation.reconciliationMeta?.fusedSegmentsCount || 0;
          const spkEnrich = await enrichAndIdentifySpeakers({
            cues: chunkSegments,
            videoPath,
            startOffsetSec: chunk.startSec,
            durationSec: chunk.durationSec,
            aiClient,
            modelName: effectiveModelName,
            mode,
            effectiveMode: effectiveChunkMode,
            seriesId: effectiveSeriesId,
            episodeId: effectiveEpisodeId,
            sourceMediaFingerprint: videoSignature,
            seriesSpeakerMap: {
              ...(seriesGlossary?.seriesSpeakerMap || {}),
              ...runningSeriesSpeakerMap,
            },
            castRegistry: seriesGlossary?.characters || [],
            narratorGender,
            signal,
            logContext: `ChunkOrchestrator Chunk ${cIdx + 1}`,
            trackRunningMap: true,
          });
          chunkSegments = spkEnrich.cues;
          speakerIdentificationCalls += spkEnrich.speakerIdentificationCalls;
          speakerIdentificationStats = spkEnrich.speakerIdentificationStats || speakerIdentificationStats;
          runningSeriesSpeakerMap = spkEnrich.runningSeriesSpeakerMap;
          console.log(`[ChunkOrchestrator] Chunk ${cIdx + 1} cues detected: ${ocrCuesCount} -> segments stored: ${chunkSegments.length} (Standard mode)`);
        }

        // Persist validated chunk result to disk for instant resumption
        try {
          fs.writeFileSync(chunkFile, JSON.stringify({
            chunkIndex: chunk.chunkIndex,
            startSec: chunk.startSec,
            endSec: chunk.endSec,
            seriesId: effectiveSeriesId,
            episodeId: effectiveEpisodeId,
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
      Math.min(70, Math.round(10 + ((cIdx + 1) / chunks.length) * 60)),
      `✅ Chunk ${cIdx + 1}/${chunks.length} រួចរាល់ (${chunkSegments.length} បន្ទាត់សន្ទនា)`
    );

    console.log(`[ChunkOrchestrator] Chunk ${cIdx + 1}/${chunks.length} completed with ${chunkSegments.length} reconciled segments.`);

    return {
      chunkSegments,
      visualOnlyCount,
      fusedCount,
      ocrPerf,
      chunkOcrDurationMs,
      chunkAsrDurationMs,
      chunkRecDurationMs,
      chunkF0DurationMs,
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
      pipelineStageDurations.asrMs += (res.chunkAsrDurationMs || 0);
      pipelineStageDurations.reconcileMs += (res.chunkRecDurationMs || 0);
      pipelineStageDurations.f0Ms = (pipelineStageDurations.f0Ms || 0) + (res.chunkF0DurationMs || 0);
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
  report('stitching', 72, 'កំពុងផ្គុំ និងផ្ទៀងផ្ទាត់ព្រំប្រទល់ Chunk ទាំងអស់ (Global Timeline Stitching)...');
  const stitchedSegments = effectiveChunkMode === GENERATION_MODES.FAST_OCR
    ? deduplicateFastOcrCues(allChunkSegments.filter(isBottomDialogueOcrCue), narratorGender)
    : stitchAndDeduplicateSegments(allChunkSegments);
  console.log(`[ChunkOrchestrator] Global stitching complete: ${stitchedSegments.length} total unified segments.`);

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
