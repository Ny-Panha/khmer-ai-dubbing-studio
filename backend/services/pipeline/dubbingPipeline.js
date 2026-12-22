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
const { alignSubtitleSpeech } = require('./subtitleSpeechTiming');
const { analyzeDialogueAudio } = require('./stages/stage4_analyzeDialogueAudio');
const {
  reconcileTimelineEvidence,
} = require('./stages/stage5_reconcileTimelineEvidence');
const { runChunkedDubbingPipeline } = require('./chunkOrchestrator');
const { updateJob, getJob } = require('./jobManager');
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
  ocrRegion = null,
  ocrZone = null,
  translationProvider = 'auto',
  mediaAnalysis: prefetchedMediaAnalysis = null,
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

  // Stage 2: Analyze Source Media (reuse prefetched FFprobe metadata from jobRoutes when valid)
  const jobMeta = (!prefetchedMediaAnalysis && jobId)
    ? getJob(jobId, seriesId, episodeId)?.config?.mediaMetadata
    : null;
  const cachedProbe = prefetchedMediaAnalysis || jobMeta || null;
  let mediaAnalysis;
  if (cachedProbe && Number(cachedProbe.durationSec) > 0 && Number(cachedProbe.width) > 0 && Number(cachedProbe.height) > 0) {
    const w = parseInt(cachedProbe.width, 10) || 1920;
    const h = parseInt(cachedProbe.height, 10) || 1080;
    mediaAnalysis = {
      videoPath: ingestResult.videoPath,
      durationSec: parseFloat(Number(cachedProbe.durationSec).toFixed(2)),
      fps: parseFloat(cachedProbe.fps) || 30,
      width: w,
      height: h,
      aspectRatio: w >= h ? `${(w / h).toFixed(2)}:1` : `1:${(h / w).toFixed(2)}`,
      hasAudio: cachedProbe.hasAudio !== false,
      audioSampleRate: cachedProbe.audioSampleRate || 44100,
      audioChannels: cachedProbe.audioChannels || 2,
      analyzedAt: Date.now(),
      reusedPrefetch: true,
    };
    report('analyzeSourceMedia', 20, `ប្រើប្រាស់ទិន្នន័យ FFprobe ពី Job (${mediaAnalysis.durationSec}s, ${w}x${h})...`);
  } else {
    report('analyzeSourceMedia', 20, 'កំពុងវិភាគ Duration, Resolution និងកម្រិតសំឡេងដើម (FFprobe)...');
    mediaAnalysis = await analyzeSourceMedia({
      videoPath: ingestResult.videoPath,
    });
  }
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
      ocrRegion: ocrRegion || ocrZone || null,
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
  const stage3Start = Date.now();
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
    ocrRegion: ocrRegion || ocrZone || null,
    seriesId: ingestResult.seriesId,
    episodeId: ingestResult.episodeId,
    videoWidth: mediaAnalysis?.width || null,
    videoHeight: mediaAnalysis?.height || null,
  });
  const stage3OcrMs = Date.now() - stage3Start;
  const pipelineStageDurations = {
    ocrMs: stage3OcrMs,
    asrMs: 0,
    reconcileMs: 0,
    acousticMs: 0,
    speakerIdMs: 0,
    f0Ms: 0,
    ffmpegPrepassMs: ocrResult?.ocrMeta?.performance?.ffmpegPrepassMs || ocrResult?.ocrMeta?.performance?.frameExtractionMs || 0,
    ocrRetriesCount: Number(ocrResult?.ocrMeta?.retriesCount || ocrResult?.ocrMeta?.performance?.retriesCount || 0),
    cooldownCount: Number(ocrResult?.ocrMeta?.cooldownCount || 0),
  };

  checkAbort();

  let inputSegmentsForScript = [];
  let reconciliation = null;
  const detectedCuesCount = Array.isArray(ocrResult?.visualSegments) ? ocrResult.visualSegments.length : 0;

  if (isFastOcr) {
    report('analyzeDialogueAudio', 50, 'ASR speech timing + OCR subtitles');
    const started = Date.now();
    const analysis = await analyzeDialogueAudio({
      videoPath: ingestResult.videoPath, durationSec, aiClient, modelName: chosenModel,
      startOffsetSec: 0, force: shouldForceScan, tokenTiming: true, signal,
    });
    pipelineStageDurations.asrMs = Date.now() - started;
    const ocrCues = deduplicateFastOcrCues(ocrResult.visualSegments || [], narratorGender);
    inputSegmentsForScript = alignSubtitleSpeech(ocrCues, analysis.audioSegments);
    const storedSegmentsCount = inputSegmentsForScript.length;
    const matched = inputSegmentsForScript.filter(c => c.timingSource === 'asr').length;
    const partial = inputSegmentsForScript.filter(c => c.timingSource === 'asr_partial').length;
    report('reconcileTimelineEvidence', 65, `ASR timing: ${matched}/${storedSegmentsCount} full, ${partial} partial, ${storedSegmentsCount - matched - partial} OCR`);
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
      onSpeakerLog: (msg) => report('reconcileTimelineEvidence', 65, `[SpeakerID] ${msg}`),
      logContext: 'Pipeline',
    });
    inputSegmentsForScript = spkEnrich.cues;
    speakerIdentificationCalls += spkEnrich.speakerIdentificationCalls;
    speakerIdentificationStats = spkEnrich.speakerIdentificationStats || speakerIdentificationStats;
    pipelineStageDurations.acousticMs += Number(spkEnrich.acousticMs || 0);
    pipelineStageDurations.speakerIdMs += Number(spkEnrich.speakerIdMs || 0);
    pipelineStageDurations.f0Ms += Number(spkEnrich.f0DurationMs || 0);

    console.log(`[Pipeline] cues detected: ${detectedCuesCount} -> segments stored: ${storedSegmentsCount}`);
    if (detectedCuesCount !== storedSegmentsCount) {
      console.warn(`[Pipeline] ⚠️ WARNING: Script Fast 1:1 rule mismatch! cues detected: ${detectedCuesCount} -> segments stored: ${storedSegmentsCount} (${detectedCuesCount} != ${storedSegmentsCount})`);
    }
  } else {
    // Stage 4: Analyze Dialogue Audio & Diarization (Script Full)
    report('analyzeDialogueAudio', 50, 'កំពុងស្រង់ & វិភាគសំឡេងសន្ទនាចិនដើម និងភេទសំឡេង (Audio Diarization)...');
    const stage4Start = Date.now();
    const audioAnalysis = await analyzeDialogueAudio({
      videoPath: ingestResult.videoPath,
      durationSec,
      aiClient,
      modelName: chosenModel,
      startOffsetSec: 0,
      force: shouldForceScan,
      signal,
    });
    pipelineStageDurations.asrMs = Date.now() - stage4Start;

    const engineNotice = audioAnalysis?.audioMeta?.asrEngineUsed || 'unknown';
    const wallSec = audioAnalysis?.audioMeta?.wallTimeMs
      ? ` (${(audioAnalysis.audioMeta.wallTimeMs / 1000).toFixed(1)}s)`
      : '';
    console.log(`[Pipeline] 🎙️ ASR engine: ${engineNotice}${wallSec}`);
    report('analyzeDialogueAudio', 58, `ASR engine: ${engineNotice}${wallSec} (${audioAnalysis?.audioSegments?.length || 0} segments)`);

    checkAbort();

    // Stage 5: Reconcile Timeline Evidence & Legitimate Silence
    report('reconcileTimelineEvidence', 65, 'កំពុងផ្គូផ្គងភស្តុតាង Visual OCR & Audio និងរក្សាចន្លោះស្ងាត់ធម្មជាតិ...');
    const stage5Start = Date.now();
    reconciliation = await reconcileTimelineEvidence({
      visualSegments: ocrResult.visualSegments,
      audioSegments: audioAnalysis.audioSegments,
      rawObservations: ocrResult.rawObservations,
      durationSec,
    });
    pipelineStageDurations.reconcileMs = Date.now() - stage5Start;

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
    pipelineStageDurations.acousticMs += Number(spkEnrich.acousticMs || 0);
    pipelineStageDurations.speakerIdMs += Number(spkEnrich.speakerIdMs || 0);
    pipelineStageDurations.f0Ms += Number(spkEnrich.f0DurationMs || 0);
    console.log(`[Pipeline] cues detected: ${ocrResult.visualSegments?.length || 0} -> segments stored: ${inputSegmentsForScript.length} (Script Full)`);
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
    pipelineStageDurations,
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
