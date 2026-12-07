const fs = require('fs');
const { createSmartGenAIClient, extractAllGeminiKeys } = require('../geminiKeyManager');
const { DUBBING_CASCADE_MODELS, isUsableDubbingModel } = require('../geminiModelCatalog');
const { geminiQuotaTracker } = require('../geminiQuotaTracker');
const {
  GENERATION_MODES,
  resolveOcrEngineMode,
} = require('./pipelineTypes');
const { ingestEpisode } = require('./stages/stage1_ingestEpisode');
const { analyzeSourceMedia } = require('./stages/stage2_analyzeSourceMedia');
const {
  extractChineseSubtitles,
  deduplicateFastOcrCues,
} = require('./stages/stage3_extractChineseSubtitles');
const { analyzeDialogueAudio } = require('./stages/stage4_analyzeDialogueAudio');
const {
  reconcileTimelineEvidence,
  corroborateOcrCuesWithAsr,
} = require('./stages/stage5_reconcileTimelineEvidence');
const { runChunkedDubbingPipeline } = require('./chunkOrchestrator');
const { updateJob } = require('./jobManager');
const { isNonChineseAsrHallucination } = require('../../utils/translationQuality');
const {
  saveVerifiedChineseSrtCheckpoint,
  enrichAndIdentifySpeakers,
  finalizeOcrOnlySrtPipeline,
  finalizeStages6To10AndPersist,
} = require('./pipelineTailRunner');

const CASCADE_MODELS = DUBBING_CASCADE_MODELS;

function getAiClient(customApiKey) {
  return createSmartGenAIClient(customApiKey);
}

/**
 * Master AI Dubbing Pipeline Orchestrator
 * Executes Stages 1 through 10 with isolated workspace context,
 * real progress callback, cancellation protection, and error recovery.
 * Automatically delegates to chunked execution for videos > 360s (supporting up to 1-2 hours).
 * 
 * @param {object} params
 * @param {string} params.videoPath - Path to original source video
 * @param {string} [params.mode='dialogue'] - 'dialogue' (Mode A) or 'recap' (Mode B)
 * @param {string} [params.seriesId='series_default']
 * @param {string} [params.episodeId='ep_1']
 * @param {string} [params.apiKey]
 * @param {string} [params.modelName='gemini-3.5-flash-lite']
 * @param {string} [params.customPrompt='']
 * @param {string} [params.narratorGender='male']
 * @param {object} [params.seriesGlossary={}]
 * @param {boolean} [params.generateAudio=false] - If true, runs TTS stage immediately
 * @param {string} [params.jobId] - Optional tracking background job ID
 * @param {boolean} [params.forceChunking=false]
 * @param {AbortSignal} [params.signal]
 * @param {Function} [params.onProgress] - (stage, percent, message) => void
 * @returns {Promise<object>} Standardized generation result
 */
async function runDubbingPipeline({
  videoPath,
  mode = GENERATION_MODES.MODE_A_DIALOGUE,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  apiKey = null,
  modelName = null,
  customPrompt = '',
  narratorGender = 'male',
  seriesGlossary = {},
  genre = 'auto',
  generateAudio = false,
  jobId = null,
  forceChunking = false,
  force = false,
  forceRegen = false,
  fillMissing = false,
  autoDeduplicate = undefined,
  forceFreshScan = undefined,
  ocrMode = null,
  ocrOnly = false,
  translationProvider = 'auto',
  signal = null,
  onProgress = null,
}) {
  const isOcrOnly = Boolean(ocrOnly || mode === 'ocr_only');
  const isFillMissing = Boolean(fillMissing);
  const isAutoDeduplicate = autoDeduplicate !== undefined ? Boolean(autoDeduplicate) : isFillMissing;
  const shouldForceScan = Boolean(force || forceRegen || (forceFreshScan !== undefined ? forceFreshScan : isFillMissing));
  // 10-Step SRT mode runs full Stage 3 OCR + Stage 4 SenseVoice ASR + Stage 5 Reconcile + Pitch/Speaker ID, stopping before Stage 6 translation.
  const effectivePipelineMode = isOcrOnly ? GENERATION_MODES.MODE_A_DIALOGUE : mode;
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
    console.log(`[Pipeline] [${percent}%] [${stageName}]: ${msg}`);
  };

  checkAbort();

  const jobSeriesId = seriesId;
  const jobEpisodeId = episodeId;
  const cleanReqModel = String(modelName || '').trim();
  const hasExplicitModel = Boolean(cleanReqModel && cleanReqModel !== 'auto' && isUsableDubbingModel(cleanReqModel));
  const trackerSettings = geminiQuotaTracker.getSettings();
  const hasPinnedPreferred = Boolean(
    trackerSettings?.preferredModel &&
    trackerSettings.preferredModel !== 'auto' &&
    isUsableDubbingModel(trackerSettings.preferredModel)
  );
  const availablePipelineKeys = extractAllGeminiKeys(apiKey);
  const prioritizedPool = geminiQuotaTracker.prioritizeAvailableModels(
    CASCADE_MODELS,
    availablePipelineKeys
  );
  const chosenModel = hasExplicitModel
    ? cleanReqModel
    : hasPinnedPreferred
      ? trackerSettings.preferredModel
      : (prioritizedPool[0] || geminiQuotaTracker.getPreferredPrimaryModel(CASCADE_MODELS[0]));
  // In ocrOnly or OpenAI-translated runs where Gemini keys may be empty, keep aiClient null when zero Gemini keys exist
  // so Stage 3 uses local RapidOCR cleanly and Stage 6 uses OpenAI GPT when configured.
  const aiClient = availablePipelineKeys.length > 0 ? getAiClient(apiKey) : null;
  const startTime = Date.now();
  let speakerIdentificationCalls = 0;
  let speakerIdentificationStats = null;

  // Stage 1: Ingest Episode
  report('ingestEpisode', 10, 'កំពុងផ្ទៀងផ្ទាត់ទិន្នន័យវីដេអូ និងបង្កើត Folder សម្គាល់ភាគ...');
  const ingestResult = await ingestEpisode({
    videoPath,
    seriesId,
    episodeId,
  });

  checkAbort();

  // Stage 2: Analyze Source Media
  report('analyzeSourceMedia', 20, 'កំពុងវិភាគ Duration, Resolution និងកម្រិតសំឡេងដើម (FFprobe)...');
  const mediaAnalysis = await analyzeSourceMedia({
    videoPath: ingestResult.videoPath,
  });
  const durationSec = mediaAnalysis.durationSec;

  checkAbort();

  // SCALABILITY DISPATCH: If video duration > 150 seconds (~2.5 minutes) or forceChunking is set,
  // automatically dispatch to Chunk Orchestrator (300s chunks, 5-minute target) to eliminate Gemini 429 rate limits
  // and speech transcription JSON token-limit truncation on long videos.
  if (durationSec > 150 || forceChunking) {
    console.log(`[Pipeline] Video duration is ${durationSec}s (> 150s). Activating Chunk Orchestrator for rate-safe long-form processing...`);
    return await runChunkedDubbingPipeline({
      videoPath: ingestResult.videoPath,
      durationSec,
      ingestResult,
      mode: effectivePipelineMode,
      seriesId: ingestResult.seriesId,
      episodeId: ingestResult.episodeId,
      jobSeriesId,
      jobEpisodeId,
      jobId: jobId || ingestResult.jobId,
      aiClient,
      modelName: chosenModel,
      customPrompt,
      narratorGender,
      seriesGlossary,
      genre,
      generateAudio,
      signal,
      onProgress,
      chunkSizeSec: 300,
      overlapSec: 2,
      force: Boolean(force || forceRegen),
      forceRegen: Boolean(forceRegen),
      fillMissing: isFillMissing,
      autoDeduplicate: isAutoDeduplicate,
      forceFreshScan: shouldForceScan,
      ocrMode,
      ocrOnly: isOcrOnly,
      translationProvider,
      videoWidth: mediaAnalysis?.width || null,
      videoHeight: mediaAnalysis?.height || null,
    });
  }

  // ==========================================
  // SINGLE-CHUNK EXECUTION (For episodes <= 150s)
  // With high-density 1.0s sampling to capture all dialogue
  // ==========================================

  // Stage 3: Extract Chinese Subtitles (Hybrid RapidOCR-first + Gemini Vision verification)
  report('extractChineseSubtitles', 35, isOcrOnly
    ? (aiClient
      ? '📄 Subtitle ចិន (.SRT): Local RapidOCR + Gemini Vision ផ្ទៀងអក្សរចិន...'
      : '📄 Subtitle ចិន (.SRT): Local RapidOCR ចាប់អក្សរចិន...')
    : 'កំពុងស្កេនរកអក្សរចិន Subtitles និងចំណងជើងលើវីដេអូទាំងមូល (Visual OCR)...');
  const isFastOcr = effectivePipelineMode === GENERATION_MODES.FAST_OCR;
  const resolvedOcrMode = resolveOcrEngineMode({ ocrMode });
  const ocrResult = await extractChineseSubtitles({
    videoPath: ingestResult.videoPath,
    durationSec,
    aiClient,
    modelName: chosenModel,
    baseStepSec: isFastOcr ? 1.0 : 1.0,
    startOffsetSec: 0,
    force: shouldForceScan,
    signal,
    isFastOcrMode: isFastOcr,
    generationMode: isOcrOnly ? 'ocr_only' : effectivePipelineMode,
    ocrMode: resolvedOcrMode,
    ocrOnly: isOcrOnly,
    seriesId: ingestResult.seriesId,
    episodeId: ingestResult.episodeId,
    videoWidth: mediaAnalysis?.width || null,
    videoHeight: mediaAnalysis?.height || null,
  });

  checkAbort();

  let inputSegmentsForScript = [];
  let reconciliation = null;

  const hasUnresolvedOcr = Boolean(
    ocrResult?.hasUnresolvedFrames ||
    ocrResult?.ocrMeta?.hasUnresolvedFrames ||
    ocrResult?.isComplete === false ||
    ocrResult?.ocrMeta?.isComplete === false ||
    (ocrResult?.ocrMeta?.unresolvedFramesCount > 0)
  );
  const detectedCuesCount = Array.isArray(ocrResult?.visualSegments) ? ocrResult.visualSegments.length : 0;
  const needsSelectiveAsrFallback = !isOcrOnly && effectivePipelineMode === GENERATION_MODES.FAST_OCR && (detectedCuesCount === 0 || hasUnresolvedOcr);

  if (effectivePipelineMode === GENERATION_MODES.FAST_OCR && !needsSelectiveAsrFallback) {
    // ==========================================
    // ⚡ FAST OCR BYPASS: SKIP STAGES 4 & 5
    // Direct Vision Subtitle to Translation Pipeline (clean OCR with 0 unresolved frames)
    // ==========================================
    console.log(`[Pipeline] ⚡ Fast OCR Mode activated: Bypassing Stage 4 (ASR) & Stage 5 (Reconciliation) for Episode ${ingestResult.episodeId}`);
    report('analyzeDialogueAudio', 50, isOcrOnly
      ? '📄 Subtitle ចិន (.SRT): រំលង SenseVoice ASR — កំពុងផ្ទៀងភេទប្រុស/ស្រី (Pitch)...'
      : '⚡ Fast OCR: រំលង Stage 4 Audio Diarization (Skipped - CPU Saved)');
    report('reconcileTimelineEvidence', 65, '⚡ Fast OCR: រំលង Stage 5 Reconcile (Skipped)');

    if (jobId) {
      updateJob(jobId, {
        stages: {
          analyzeDialogueAudio: 'skipped',
          reconcileTimelineEvidence: 'skipped',
        },
      });
    }

    inputSegmentsForScript = deduplicateFastOcrCues(ocrResult.visualSegments || [], narratorGender);

    // Step 1A: Corroborate OCR subtitles against local SenseVoice spoken Chinese audio (skipped in fast OCR-Only mode)
    if (!isOcrOnly && ingestResult?.videoPath && fs.existsSync(ingestResult.videoPath) && inputSegmentsForScript.length > 0 && effectivePipelineMode !== GENERATION_MODES.MODE_B_RECAP) {
      try {
        report('analyzeDialogueAudio', 50, '🎙️ កំពុងផ្ទៀង Chinese Subtitle OCR ជាមួយសំឡេងចិនដើម (Audio Corroboration)...');
        const audioAnalysis = await analyzeDialogueAudio({
          videoPath: ingestResult.videoPath,
          durationSec,
          aiClient,
          modelName: chosenModel,
          startOffsetSec: 0,
          force: shouldForceScan,
          signal,
        });
        const audioSegs = Array.isArray(audioAnalysis?.audioSegments) ? audioAnalysis.audioSegments : [];
        if (audioSegs.length > 0) {
          const corr = corroborateOcrCuesWithAsr(inputSegmentsForScript, audioSegs);
          inputSegmentsForScript = corr.cues;
          console.log(
            `[Pipeline] 🎙️ OCR+Audio Corroboration: ${corr.corroboratedCount}/${inputSegmentsForScript.length} matched spoken Chinese, ${corr.healedCount} typo(s) healed, ${corr.mergedFlickerCount} flicker(s) merged`
          );
        }
      } catch (asrErr) {
        if (asrErr?.name === 'AbortError' || signal?.aborted) throw asrErr;
        console.warn('[Pipeline] Fast OCR audio corroboration skipped gracefully:', asrErr.message);
      }
    }

    const storedSegmentsCount = inputSegmentsForScript.length;

    // Step 1B: Enrich Fast OCR cues with Acoustic F0 Pitch & Speaker ID
    const spkEnrich = await enrichAndIdentifySpeakers({
      cues: inputSegmentsForScript,
      videoPath: ingestResult?.videoPath,
      aiClient,
      apiKey,
      modelName: chosenModel,
      mode,
      effectiveMode: effectivePipelineMode,
      seriesId: ingestResult.seriesId,
      episodeId: ingestResult.episodeId,
      seriesSpeakerMap: seriesGlossary?.seriesSpeakerMap || {},
      castRegistry: seriesGlossary?.characters || [],
      narratorGender,
      signal,
      onSpeakerLog: (msg) => report('analyzeDialogueAudio', 54, `[SpeakerID] ${msg}`),
      logContext: 'Pipeline',
    });
    inputSegmentsForScript = spkEnrich.cues;
    speakerIdentificationCalls += spkEnrich.speakerIdentificationCalls;
    speakerIdentificationStats = spkEnrich.speakerIdentificationStats || speakerIdentificationStats;

    console.log(`[Pipeline] cues detected: ${detectedCuesCount} -> segments stored: ${storedSegmentsCount}`);
    if (detectedCuesCount !== storedSegmentsCount) {
      console.warn(`[Pipeline] ⚠️ WARNING: Fast OCR 1:1 rule mismatch! cues detected: ${detectedCuesCount} -> segments stored: ${storedSegmentsCount} (${detectedCuesCount} != ${storedSegmentsCount})`);
    }
  } else {
    if (needsSelectiveAsrFallback) {
      console.warn(`[Pipeline] 🎙️ Fast OCR selective ASR fallback triggered (visualCues=${detectedCuesCount}, unresolvedFrames=${ocrResult?.ocrMeta?.unresolvedFramesCount || 0}). Running Stage 4-5 to prevent missed dialogue.`);
    }
    // Stage 4: Analyze Dialogue Audio & Diarization
    report('analyzeDialogueAudio', 50, 'កំពុងស្រង់ & វិភាគសំឡេងសន្ទនាចិនដើម និងភេទសំឡេង (Audio Diarization)...');
    const audioAnalysis = await analyzeDialogueAudio({
      videoPath: ingestResult.videoPath,
      durationSec,
      aiClient,
      modelName: chosenModel,
      startOffsetSec: 0,
      force: shouldForceScan,
      signal,
    });

    const engineNotice = audioAnalysis?.audioMeta?.asrEngineUsed || 'unknown';
    const wallSec = audioAnalysis?.audioMeta?.wallTimeMs
      ? ` (${(audioAnalysis.audioMeta.wallTimeMs / 1000).toFixed(1)}s)`
      : '';
    console.log(`[Pipeline] 🎙️ ASR engine: ${engineNotice}${wallSec}`);
    report('analyzeDialogueAudio', 58, `ASR engine: ${engineNotice}${wallSec} (${audioAnalysis?.audioSegments?.length || 0} segments)`);

    checkAbort();

    // Stage 5: Reconcile Timeline Evidence & Legitimate Silence
    report('reconcileTimelineEvidence', 65, 'កំពុងផ្គូផ្គងភស្តុតាង Visual OCR & Audio និងរក្សាចន្លោះស្ងាត់ធម្មជាតិ...');
    reconciliation = await reconcileTimelineEvidence({
      visualSegments: ocrResult.visualSegments,
      audioSegments: audioAnalysis.audioSegments,
      rawObservations: ocrResult.rawObservations,
      durationSec,
    });

    inputSegmentsForScript = (reconciliation.reconciledSegments || []).filter(
      (seg) => !isNonChineseAsrHallucination(seg)
    );
    const spkEnrich = await enrichAndIdentifySpeakers({
      cues: inputSegmentsForScript,
      videoPath: ingestResult.videoPath,
      aiClient,
      apiKey,
      modelName: chosenModel,
      mode,
      effectiveMode: effectivePipelineMode,
      seriesId: ingestResult.seriesId,
      episodeId: ingestResult.episodeId,
      seriesSpeakerMap: seriesGlossary?.seriesSpeakerMap || {},
      castRegistry: seriesGlossary?.characters || [],
      narratorGender,
      signal,
      onSpeakerLog: (msg) => report('reconcileTimelineEvidence', 68, `[SpeakerID] ${msg}`),
      logContext: 'Pipeline',
    });
    inputSegmentsForScript = spkEnrich.cues;
    speakerIdentificationCalls += spkEnrich.speakerIdentificationCalls;
    speakerIdentificationStats = spkEnrich.speakerIdentificationStats || speakerIdentificationStats;
    console.log(`[Pipeline] cues detected: ${ocrResult.visualSegments?.length || 0} -> segments stored: ${inputSegmentsForScript.length} (Standard mode)`);
  }

  checkAbort();

  const verifiedChineseSrtPath = saveVerifiedChineseSrtCheckpoint(ingestResult?.episodeDir, inputSegmentsForScript);

  if (isOcrOnly) {
    return await finalizeOcrOnlySrtPipeline({
      segments: inputSegmentsForScript,
      narratorGender,
      ocrApiCalls: Number(ocrResult?.ocrMeta?.apiCallsCount || 0),
      speakerIdentificationCalls,
      aiClient,
      modelName: chosenModel,
      verifiedChineseSrtPath,
      ingestResult,
      jobId,
      jobSeriesId,
      jobEpisodeId,
      seriesId,
      episodeId,
      durationSec,
      totalTimeMs: Date.now() - startTime,
      genre,
      fillMissing: isFillMissing,
      autoDeduplicate: isAutoDeduplicate,
      report,
    });
  }

  return await finalizeStages6To10AndPersist({
    mode: effectivePipelineMode,
    reconciledSegments: inputSegmentsForScript,
    durationSec,
    aiClient,
    modelName: chosenModel,
    translationProvider,
    customPrompt,
    narratorGender,
    seriesGlossary,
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
    ocrUsage: ocrResult?.ocrMeta?.usage || { requests: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0 },
    ocrTotalFrames: ocrResult?.ocrMeta?.performance?.candidateFramesCount || ocrResult?.ocrMeta?.totalFramesSampled || 0,
    ocrVerifiedFrames: ocrResult?.ocrMeta?.verifiedFramesCount || 0,
    ocrUnresolvedFrames: ocrResult?.ocrMeta?.unresolvedFramesCount || 0,
    ocrEngineMode: ocrResult?.ocrMeta?.ocrEngineMode || resolvedOcrMode,
    speakerIdentificationCalls,
    speakerIdentificationStats,
    recoveryReportBase: {
      recoveredSegmentsCount: reconciliation?.reconciliationMeta?.fusedSegmentsCount || 0,
      visualObservationsCount: ocrResult?.ocrMeta?.totalObservations || 0,
    },
    pipelineStartTime: startTime,
    stage6Progress: 75,
    logContext: 'Pipeline',
    signal,
    checkAbort,
    report,
  });
}

module.exports = {
  runDubbingPipeline,
  CASCADE_MODELS,
};
