const fs = require('fs');
const path = require('path');
const {
  GENERATION_MODES,
  PIPELINE_STATUS,
  computePipelineCompletenessReport,
  buildOcrOnlySegments,
} = require('./pipelineTypes');
const { saveVerifiedChineseSrt } = require('./stages/stage3_extractChineseSubtitles');
const { restoreScriptCorrections, applyFastVoiceEvidence, contextualizePitch } = require('./fastScriptVoice');
const { scriptCompletionDetails } = require('./scriptReview');
const { enrichCuesWithAcousticPitch } = require('./stages/stage4_analyzeDialogueAudio');
const { generateModeSpecificScript } = require('./stages/stage6_generateModeSpecificScript');
const { translateAndValidateKhmer } = require('./stages/stage7_translateAndValidateKhmer');
const { validateSubtitleTiming } = require('./stages/stage8_validateSubtitleTiming');
const { generateSegmentTTS } = require('./stages/stage9_generateSegmentTTS');
const { previewAndExport } = require('./stages/stage10_previewAndExport');
const { buildSpeakerRegistry, syncSegmentsWithSpeakerRegistry } = require('../../models/speakerRegistry');
const { identifySpeakersForCues, buildVerifiedSeriesSpeakerMapPatch } = require('./speakerIdentificationService');
const { updateJob } = require('./jobManager');
const {
  resolveTranslationProvider,
  createSmartOpenAIClient,
  resolveOpenAIPrimaryModel,
  extractAllOpenAIKeys,
} = require('../openaiClientService');
const { isFlashLiteModel } = require('../geminiModelCatalog');
const {
  validateKhmerTranslationQuality,
  alignAcknowledgmentGenderToSegment,
} = require('../../utils/translationQuality');
const {
  deduplicateMergedSegments,
  mergeAndDeduplicateScriptSegments,
} = require('./scriptMergeAndDedup');

function alignAcknowledgmentGenderToSegmentVoice(segments = []) {
  if (!Array.isArray(segments)) return segments;
  for (const seg of segments) {
    alignAcknowledgmentGenderToSegment(seg);
  }
  return segments;
}

async function loadExistingEpisodeSegments(seriesId, episodeId, override = null) {
  if (Array.isArray(override)) return override;
  if (!seriesId || !episodeId) return [];
  try {
    const { readEpisodeMetadataAsync } = require('../episodeService');
    const existingEp = await readEpisodeMetadataAsync(seriesId, episodeId, { skipDiskHydration: true });
    return Array.isArray(existingEp?.scriptData?.segments) ? existingEp.scriptData.segments : [];
  } catch (err) {
    console.warn(`[FillMissing] Could not load existing segments for ${seriesId}/${episodeId}:`, err.message);
    return [];
  }
}

function resolveSemanticDedupModel(stage6AiClient, stage6ModelName) {
  if (!stage6AiClient) return null;
  if (stage6AiClient.isOpenAI) return stage6ModelName;
  if (stage6ModelName && isFlashLiteModel(stage6ModelName)) return stage6ModelName;
  return 'gemini-3.5-flash-lite';
}

function countInvalidNewKhmerSegments(segments = [], originByIndex = []) {
  let invalid = 0;
  for (let i = 0; i < segments.length; i++) {
    if (originByIndex[i] === 'existing') continue;
    const seg = segments[i] || {};
    const cn = String(seg.originalChineseText || seg.chineseText || seg.textZh || '').trim();
    const kh = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
    if (cn && (seg.translationStatus === 'review_needed' || !validateKhmerTranslationQuality(kh, cn).valid)) {
      invalid += 1;
    }
  }
  return invalid;
}

async function reconcileSegmentsForFillMissingAndDedup({
  freshSegments = [],
  fillMissing = false,
  autoDeduplicate = false,
  seriesId,
  episodeId,
  existingSegmentsOverride = null,
  aiClient = null,
  modelName = null,
  semanticEquivalenceFn = null,
  signal = null,
  report = null,
  logContext = 'Pipeline',
}) {
  if (!fillMissing && !autoDeduplicate) {
    return { segments: freshSegments, originByIndex: null, fillMissingReport: null };
  }

  const semanticModel = resolveSemanticDedupModel(aiClient, modelName);

  if (fillMissing) {
    if (typeof report === 'function') {
      report('mergeAndDeduplicate', 94, 'កំពុងបញ្ចូលឃ្លាបាត់ + រក្សា Script ចាស់ + លុបឃ្លាស្ទួនស្វ័យប្រវត្តិ...');
    }
    const existingSegments = await loadExistingEpisodeSegments(seriesId, episodeId, existingSegmentsOverride);
    const hasExistingAudio = existingSegments.some(
      (s) => s && Boolean(s.audioUrl || s.audioPath || s.audioFile) && s.audioGenerated !== false
    );
    const mergedRes = await mergeAndDeduplicateScriptSegments(existingSegments, freshSegments, {
      autoDeduplicate,
      markNewAudioOutdated: hasExistingAudio,
      aiClient: autoDeduplicate ? aiClient : null,
      modelName: semanticModel,
      semanticEquivalenceFn,
      signal,
    });
    const rep = mergedRes.report;
    console.log(
      `[${logContext}] 🧩 FillMissing merge: existing=${rep.existingCount}, scanned=${rep.scannedCount}, keptOld=${rep.keptExistingCount}, added=${rep.addedCount}, dedupRemoved=${rep.removedDuplicatesCount}, semanticChecks=${rep.semanticChecksCount}, final=${rep.finalCount}`
    );
    return {
      segments: mergedRes.segments,
      originByIndex: mergedRes.originByIndex,
      fillMissingReport: rep,
    };
  }

  if (typeof report === 'function') {
    report('deduplicateSegments', 94, 'កំពុងត្រួតពិនិត្យ និងលុបឃ្លាស្ទួនស្វ័យប្រវត្តិ...');
  }
  const dedupRes = await deduplicateMergedSegments(freshSegments, {
    aiClient,
    modelName: semanticModel,
    semanticEquivalenceFn,
    signal,
  });
  return {
    segments: dedupRes.segments,
    originByIndex: dedupRes.originByIndex,
    fillMissingReport: {
      fillMissing: false,
      autoDeduplicate: true,
      existingCount: 0,
      scannedCount: freshSegments.length,
      keptExistingCount: 0,
      addedCount: dedupRes.segments.length,
      skippedMatchedCount: 0,
      removedDuplicatesCount: dedupRes.removedCount,
      finalCount: dedupRes.segments.length,
      semanticChecksCount: dedupRes.semanticChecksCount,
      semanticMatchesCount: dedupRes.semanticMatchesCount,
      duplicateGroupsCount: dedupRes.duplicateGroups.length,
      duplicateGroups: dedupRes.duplicateGroups,
    },
  };
}

/**
 * Save verified Chinese subtitle checkpoint (.srt + .json) before Stage 6 translation.
 */
function saveVerifiedChineseSrtCheckpoint(episodeDir, segments = []) {
  if (!episodeDir || !Array.isArray(segments) || segments.length === 0) return null;
  try {
    const srtPath = saveVerifiedChineseSrt(segments, path.join(episodeDir, 'verified_chinese.srt'));
    fs.writeFileSync(
      path.join(episodeDir, 'verified_chinese_cues.json'),
      JSON.stringify({
        updatedAt: Date.now(),
        count: segments.length,
        cues: segments.map((c) => ({
          sourceCueId: c.sourceCueId || null,
          startSec: c.startSec,
          endSec: c.endSec,
          ocrStartSec: Number.isFinite(c.ocrStartSec) ? c.ocrStartSec : c.startSec,
          ocrEndSec: Number.isFinite(c.ocrEndSec) ? c.ocrEndSec : c.endSec,
          originalChineseText: c.originalChineseText || c.chineseText || c.textZh || '',
        })),
      }, null, 2),
      'utf8'
    );
    return srtPath;
  } catch (_) {
    return null;
  }
}

/**
 * Enrich extracted cues with acoustic F0 pitch and run multimodal Speaker ID (skipped in Mode B Recap).
 */
async function enrichAndIdentifySpeakers({
  cues = [],
  videoPath,
  startOffsetSec = 0,
  durationSec = 0,
  aiClient = null,
  apiKey = null,
  modelName = null,
  mode = GENERATION_MODES.MODE_A_DIALOGUE,
  effectiveMode = GENERATION_MODES.MODE_A_DIALOGUE,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  sourceMediaFingerprint = null,
  seriesSpeakerMap = {},
  castRegistry = [],
  narratorGender = 'male',
  signal = null,
  onSpeakerLog = null,
  logContext = 'Pipeline',
  trackRunningMap = false,
  enableVisualSpeakerId = false,
}) {
  let updatedCues = cues;
  let speakerIdentificationCalls = 0;
  let speakerIdentificationStats = null;
  let nextSeriesSpeakerMap = seriesSpeakerMap;
  let acousticMs = 0;
  let speakerIdMs = 0;
  const f0Start = Date.now();

  if (!videoPath || !Array.isArray(updatedCues) || updatedCues.length === 0) {
    return {
      cues: updatedCues,
      speakerIdentificationCalls,
      speakerIdentificationStats,
      runningSeriesSpeakerMap: nextSeriesSpeakerMap,
      acousticMs: 0,
      speakerIdMs: 0,
      f0DurationMs: 0,
    };
  }

  const pitchOnly = effectiveMode === GENERATION_MODES.FAST_OCR && !enableVisualSpeakerId;
  if (pitchOnly) {
    updatedCues = cues.map(cue => ({ ...cue }));
    speakerIdentificationStats = { visualSkipped: true, method: 'pitch_scan' };
    onSpeakerLog?.('Script Fast: scanning voice pitch');
  }
  try {
    const pitchStart = Date.now();
    const pitchOpts = durationSec > 0 ? { startOffsetSec, durationSec, signal } : { signal };
    if (pitchOnly) pitchOpts.measureLevel = true;
    await enrichCuesWithAcousticPitch(videoPath, updatedCues, pitchOpts);
    if (pitchOnly) contextualizePitch(updatedCues);
    acousticMs = Date.now() - pitchStart;

    if (!pitchOnly && effectiveMode !== GENERATION_MODES.MODE_B_RECAP) {
      const spkStart = Date.now();
      const spkRes = await identifySpeakersForCues({
        cues: updatedCues,
        videoPath,
        ...(startOffsetSec > 0 || durationSec > 0 ? { startOffsetSec, durationSec } : {}),
        ...(apiKey ? { apiKey } : {}),
        aiClient,
        modelName,
        mode,
        seriesId,
        episodeId,
        ...(sourceMediaFingerprint ? { sourceMediaFingerprint } : {}),
        seriesSpeakerMap,
        castRegistry,
        narratorGender,
        signal,
        ...(typeof onSpeakerLog === 'function' ? { onLog: onSpeakerLog } : {}),
      });
      speakerIdMs = Date.now() - spkStart;
      if (Array.isArray(spkRes?.cues) && spkRes.cues.length === updatedCues.length) {
        updatedCues = spkRes.cues;
        speakerIdentificationCalls = Number(spkRes.geminiCallsCount || 0);
        speakerIdentificationStats = spkRes.stats || null;
        if (trackRunningMap) {
          nextSeriesSpeakerMap = buildVerifiedSeriesSpeakerMapPatch(
            updatedCues,
            null,
            seriesSpeakerMap,
            { seriesId }
          );
        }
      }
    }

    if (effectiveMode === GENERATION_MODES.FAST_OCR) {
      const maleCount = updatedCues.filter((s) => s.acousticGender === 'male').length;
      const femaleCount = updatedCues.filter((s) => s.acousticGender === 'female').length;
      const voicedCues = updatedCues.filter((s) => s.acousticF0 > 0);
      const avgF0 = voicedCues.length > 0
        ? Math.round(voicedCues.reduce((acc, c) => acc + c.acousticF0, 0) / voicedCues.length)
        : 0;
      console.log(`[${logContext}] 🎙️ Script Fast Acoustic F0 Pitch: Male=${maleCount} cues, Female=${femaleCount} cues (avg F0: ${avgF0}Hz)`);
    }
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) throw err;
    console.warn(`[${logContext}] Speaker/Pitch notice:`, err.message);
  }

  return {
    cues: updatedCues,
    speakerIdentificationCalls,
    speakerIdentificationStats,
    runningSeriesSpeakerMap: nextSeriesSpeakerMap,
    acousticMs,
    speakerIdMs,
    f0DurationMs: Date.now() - f0Start,
  };
}

/**
 * Persist and return the 10-Step Chinese-SRT-only (`ocr_ready`) result before Stage 6 translation.
 */
async function finalizeOcrOnlySrtPipeline({
  segments = [],
  narratorGender = 'male',
  ocrApiCalls = 0,
  speakerIdentificationCalls = 0,
  aiClient = null,
  modelName = null,
  verifiedChineseSrtPath = null,
  ingestResult,
  jobId = null,
  jobSeriesId = null,
  jobEpisodeId = null,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  durationSec = 0,
  totalTimeMs = 0,
  genre = 'auto',
  totalChunks = null,
  fillMissing = false,
  autoDeduplicate = undefined,
  existingSegmentsOverride = null,
  pipelinePerformance = null,
  step1Timing = null,
  report,
}) {
  const isFillMissing = Boolean(fillMissing);
  const isAutoDeduplicate = autoDeduplicate !== undefined ? Boolean(autoDeduplicate) : isFillMissing;
  const resolvedSeriesId = ingestResult?.seriesId || jobSeriesId || seriesId;
  const resolvedEpisodeId = ingestResult?.episodeId || jobEpisodeId || episodeId;
  const freshOcrSegments = buildOcrOnlySegments(segments, narratorGender);
  const mergeRes = await reconcileSegmentsForFillMissingAndDedup({
    freshSegments: freshOcrSegments,
    fillMissing: isFillMissing,
    autoDeduplicate: isAutoDeduplicate,
    seriesId: resolvedSeriesId,
    episodeId: resolvedEpisodeId,
    existingSegmentsOverride,
    report,
    logContext: 'Pipeline-OCR',
  });
  const ocrOnlySegments = mergeRes.segments;
  const fillMissingReport = mergeRes.fillMissingReport;
  const hasPreservedKhmer = isFillMissing && ocrOnlySegments.some(
    (s) => Boolean(String(s?.khmerTranslatedText || s?.khmerText || s?.khmer || '').trim())
  );
  const ocrSpeakerRegistry = buildSpeakerRegistry(ocrOnlySegments);
  const totalApiCalls = Number(ocrApiCalls || 0) + Number(speakerIdentificationCalls || 0);
  const ocrPayload = {
    success: true,
    status: PIPELINE_STATUS.COMPLETED,
    mode: GENERATION_MODES.MODE_A_DIALOGUE,
    generationMode: hasPreservedKhmer ? 'standard' : 'ocr_only',
    source: 'ocr_only_srt',
    ocrOnly: !hasPreservedKhmer,
    genre,
    totalSegments: ocrOnlySegments.length,
    segments: ocrOnlySegments,
    script: ocrOnlySegments,
    speakers: Object.values(ocrSpeakerRegistry),
    speakerRegistry: ocrSpeakerRegistry,
    ...(fillMissingReport ? { fillMissingReport } : {}),
    pipelineMeta: {
      jobId: jobId || ingestResult.jobId,
      seriesId: ingestResult.seriesId,
      episodeId: ingestResult.episodeId,
      modelUsed: aiClient ? modelName : 'rapidocr-sensevoice-local',
      ocrEngineMode: aiClient ? 'hybrid_local_gemini_10step' : 'rapidocr-sensevoice-local',
      usage: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0, apiCallsCount: totalApiCalls },
      verifiedChineseSrtPath,
      fileHash: ingestResult.fileHash,
      durationSec,
      totalTimeMs,
      ...(totalChunks != null ? { totalChunks } : {}),
      ...(step1Timing ? { step1Timing } : {}),
      completedAt: Date.now(),
      ...(fillMissingReport ? { fillMissingReport } : {}),
      ...(pipelinePerformance ? { pipelinePerformance } : {}),
    },
  };

  report('persistScript', 99, `កំពុងរក្សាទុក Chinese .SRT (${ocrOnlySegments.length} ឃ្លា)...`);
  const { persistEpisodeScriptData } = require('../episodeService');
  await persistEpisodeScriptData({
    seriesId: resolvedSeriesId,
    episodeId: resolvedEpisodeId,
    expectedSeriesId: jobSeriesId || seriesId || resolvedSeriesId,
    expectedEpisodeId: jobEpisodeId || episodeId || resolvedEpisodeId,
    scriptData: { ...ocrPayload, hasScript: ocrOnlySegments.length > 0, updatedAt: Date.now() },
    generationMode: hasPreservedKhmer ? undefined : 'ocr_only',
    status: hasPreservedKhmer ? 'translated' : 'ocr_ready',
    fillMissingMergeInfo: fillMissingReport,
    jobId: jobId || ingestResult?.jobId,
  });

  if (jobId) {
    updateJob(jobId, {
      status: PIPELINE_STATUS.COMPLETED,
      progress: 100,
      currentStage: PIPELINE_STATUS.COMPLETED,
      stageMessage: `ចាប់ Subtitle ចិន 10-Step (.SRT) រួចរាល់ ${ocrOnlySegments.length} ឃ្លា (OCR + SenseVoice ASR · រួចរាល់សម្រាប់ Download / Import .SRT)`,
      finalResult: ocrPayload,
    });
  }
  return ocrPayload;
}

/**
 * Execute Stages 6 through 10 (Script Generation, Khmer Validation, Timing, Optional TTS, Export Prep)
 * and atomically persist the completed script & job status.
 */
async function finalizeStages6To10AndPersist({
  mode,
  reconciledSegments = [],
  durationSec = 0,
  aiClient,
  modelName,
  translationProvider = 'auto',
  openaiApiKey = null,
  customPrompt = '',
  narratorGender = 'male',
  seriesGlossary = {},
  runningSeriesSpeakerMap = {},
  genre = 'auto',
  force = false,
  forceRegen = false,
  fillMissing = false,
  autoDeduplicate = undefined,
  existingSegmentsOverride = null,
  semanticEquivalenceFn = null,
  generateAudio = false,
  ingestResult,
  jobId = null,
  jobSeriesId = null,
  jobEpisodeId = null,
  seriesId = 'series_default',
  episodeId = 'ep_1',
  verifiedChineseSrtPath = null,
  ocrUsage = { requests: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0 },
  ocrTotalFrames = 0,
  ocrVerifiedFrames = 0,
  ocrUnresolvedFrames = 0,
  ocrEngineMode = 'hybrid',
  speakerIdentificationCalls = 0,
  speakerIdentificationStats = null,
  recoveryReportBase = {},
  pipelineStageDurations = null,
  pipelineStartTime = Date.now(),
  totalChunks = null,
  stage6Progress = 75,
  logContext = 'Pipeline',
  signal = null,
  checkAbort,
  report,
}) {
  // Stage 6: Generate Mode Specific Script
  report(
    'generateModeSpecificScript',
    stage6Progress,
    mode === GENERATION_MODES.MODE_B_RECAP
      ? 'កំពុងតែងនិពន្ធសម្រាយសាច់រឿងបែបកុនភាគខ្មែរ (Mode B Recap)...'
      : (mode === GENERATION_MODES.FAST_OCR
        ? '⚡ កំពុងបកប្រែពាក្យសន្ទនា Subtitle ចិន ➡️ ខ្មែរ ភ្លាមៗ (Fast OCR)...'
        : 'កំពុងបកប្រែពាក្យសន្ទនាតាមបន្ទាត់ចិនដើម ១០០% (Mode A Faithful Dialogue)...')
  );

  const mergedSpeakerMap = {
    ...(seriesGlossary?.seriesSpeakerMap || {}),
    ...(runningSeriesSpeakerMap || {}),
  };
  const stage6Glossary = {
    ...(seriesGlossary || {}),
    seriesSpeakerMap: mergedSpeakerMap,
  };

  const resolvedProvider = resolveTranslationProvider({
    requestedProvider: translationProvider,
    openaiKeyInput: openaiApiKey,
  });
  const openaiKeys = extractAllOpenAIKeys(openaiApiKey);
  const canUseOpenAI = resolvedProvider === 'openai' && openaiKeys.length > 0 && (
    String(translationProvider || '').toLowerCase() === 'openai' ||
    String(translationProvider || '').toLowerCase() === 'gpt' ||
    !aiClient ||
    Boolean(aiClient.pool)
  );
  if (String(translationProvider || '').toLowerCase() === 'openai' && openaiKeys.length === 0) {
    throw new Error('OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)');
  }
  const stage6AiClient = canUseOpenAI ? createSmartOpenAIClient(openaiApiKey) : aiClient;
  const stage6ModelName = canUseOpenAI ? resolveOpenAIPrimaryModel(modelName) : modelName;
  if (canUseOpenAI) {
    console.log(`[${logContext}] 🤖 Stage 6 Auto-Translation routed to OpenAI GPT (${stage6ModelName})`);
  }

  const fast = mode === GENERATION_MODES.FAST_OCR;
  const previous = fast ? await loadExistingEpisodeSegments(
    ingestResult?.seriesId || jobSeriesId || seriesId,
    ingestResult?.episodeId || jobEpisodeId || episodeId, existingSegmentsOverride
  ) : [];
  if (fast) reconciledSegments = restoreScriptCorrections(reconciledSegments, previous);

  const stage6Start = Date.now();
  const stage6ProgressCeiling = Math.max(stage6Progress, 84);
  const scriptResult = await generateModeSpecificScript({
    mode: mode === GENERATION_MODES.FAST_OCR ? GENERATION_MODES.MODE_A_DIALOGUE : mode,
    generationMode: mode,
    reconciledSegments,
    durationSec,
    aiClient: stage6AiClient,
    modelName: stage6ModelName,
    userDirection: customPrompt,
    narratorGender,
    seriesGlossary: stage6Glossary,
    seriesId: ingestResult?.seriesId,
    episodeId: ingestResult?.episodeId,
    genre,
    force: Boolean(force || forceRegen),
    forceRegen: Boolean(forceRegen),
    signal,
    onProgress: ({ fraction = 0, message = '' } = {}) => {
      if (!message) return;
      const pct = Math.min(
        stage6ProgressCeiling,
        Math.max(stage6Progress, Math.round(stage6Progress + fraction * (stage6ProgressCeiling - stage6Progress)))
      );
      report('generateModeSpecificScript', pct, message);
    },
  });
  const stage6ScriptMs = Date.now() - stage6Start;

  if (totalChunks != null) {
    console.log(`[ChunkOrchestrator] ⏱️ Stage 6 Script Translation Duration: ${(stage6ScriptMs / 1000).toFixed(1)}s for ${reconciledSegments.length} segments.`);
  }

  checkAbort();

  // Stage 7: Translate and Validate Khmer
  report('translateAndValidateKhmer', 85, 'កំពុងផ្ទៀងផ្ទាត់ភាសាខ្មែរ រក្សាអក្សរចិនដើម និងសម្គាល់ Review Needed...');
  const stage7Start = Date.now();
  const validationRes = await translateAndValidateKhmer({
    scriptSegments: scriptResult.scriptSegments,
    fastOcr: fast,
    sourceCues: mode === GENERATION_MODES.MODE_B_RECAP ? null : reconciledSegments,
    mode: scriptResult.mode,
  });
  const stage7ValidationMs = Date.now() - stage7Start;

  checkAbort();

  // Stage 8: Validate Subtitle Timing
  report('validateSubtitleTiming', 92, 'កំពុងផ្ទៀងផ្ទាត់ Subtitle Timing (ទប់ស្កាត់ 0.01s និងចៀសវាង Overlap)...');
  const stage8Start = Date.now();
  const timingRes = await validateSubtitleTiming({
    segments: validationRes.validatedSegments,
    sourceCues: mode === GENERATION_MODES.MODE_B_RECAP ? null : reconciledSegments,
    durationSec,
  });
  const stage8TimingMs = Date.now() - stage8Start;

  let finalizedSegments = timingRes.timedSegments;

  // Canonical Speaker Registry Sync on freshly scanned segments (before merging, so existing segments stay untouched)
  if (fast) finalizedSegments = restoreScriptCorrections(finalizedSegments, previous);
  const syncResult = syncSegmentsWithSpeakerRegistry(finalizedSegments, {
    seriesSpeakerMap: mergedSpeakerMap,
  });
  finalizedSegments = syncResult.segments || finalizedSegments;
  if (fast) {
    finalizedSegments = finalizedSegments.map(applyFastVoiceEvidence);
    report('validateSubtitleTiming', 93, 'Voice review: ' +
      finalizedSegments.filter(c => c.speakerReviewNeeded).length + ' / ' + finalizedSegments.length);
  }
  let speakerRegistry = fast ? buildSpeakerRegistry(finalizedSegments) : syncResult.speakerRegistry || {};
  let speakers = fast ? Object.values(speakerRegistry) : syncResult.speakers || [];

  const isFillMissing = Boolean(fillMissing);
  const isAutoDeduplicate = autoDeduplicate !== undefined ? Boolean(autoDeduplicate) : isFillMissing;
  const resolvedSeriesId = ingestResult?.seriesId || jobSeriesId || seriesId;
  const resolvedEpisodeId = ingestResult?.episodeId || jobEpisodeId || episodeId;

  const mergeRes = await reconcileSegmentsForFillMissingAndDedup({
    freshSegments: finalizedSegments,
    fillMissing: isFillMissing,
    autoDeduplicate: isAutoDeduplicate,
    seriesId: resolvedSeriesId,
    episodeId: resolvedEpisodeId,
    existingSegmentsOverride,
    aiClient: stage6AiClient,
    modelName: stage6ModelName,
    semanticEquivalenceFn,
    signal,
    report,
    logContext,
  });
  finalizedSegments = mergeRes.segments;
  const mergedOriginByIndex = mergeRes.originByIndex;
  const fillMissingReport = mergeRes.fillMissingReport;

  if (fillMissingReport) {
    speakerRegistry = buildSpeakerRegistry(finalizedSegments);
    speakers = Object.values(speakerRegistry);
  }

  alignAcknowledgmentGenderToSegmentVoice(finalizedSegments);

  const updatedSeriesSpeakerMap = buildVerifiedSeriesSpeakerMapPatch(
    finalizedSegments,
    speakerRegistry,
    mergedSpeakerMap,
    { seriesId: ingestResult?.seriesId || seriesId }
  );

  checkAbort();

  // Stage 9: Optional Initial Segment TTS
  let ttsReport = null;
  if (generateAudio && finalizedSegments.length > 0) {
    report('generateSegmentTTS', 96, 'កំពុងបង្កើតសំឡេងខ្មែរ Neural TTS សម្រាប់ឃ្លានីមួយៗ...');
    const ttsRes = await generateSegmentTTS({
      segments: finalizedSegments,
      audioDir: ingestResult.audioDir,
      defaultVoiceId: 'km-KH-PisethNeural',
      forceRegen: false,
      signal,
      aiClient,
      modelName,
    });
    finalizedSegments = ttsRes.segmentsWithAudio;
    ttsReport = ttsRes.ttsReport || null;
  }

  checkAbort();

  // Stage 10: Preview and Export Preparation
  report('previewAndExport', 99, 'រៀបចំ Timeline Data និងត្រៀមផ្ទៀងផ្ទាត់រក្សាទុកទិន្នន័យ...');
  const exportPrep = await previewAndExport({
    videoPath: ingestResult.videoPath,
    segments: finalizedSegments,
    episodeDir: ingestResult.episodeDir,
    exportOptions: { renderVideo: false },
  });

  const totalTimeMs = Date.now() - pipelineStartTime;
  const transUsage = scriptResult?.usage || { requests: 0, promptTokens: 0, outputTokens: 0, totalTokens: 0 };
  const combinedUsage = {
    ocrRequests: ocrUsage.requests || 0,
    ocrPromptTokens: ocrUsage.promptTokens || 0,
    ocrOutputTokens: ocrUsage.outputTokens || 0,
    ocrTotalTokens: ocrUsage.totalTokens || 0,
    translationRequests: transUsage.requests || 0,
    translationPromptTokens: transUsage.promptTokens || 0,
    translationOutputTokens: transUsage.outputTokens || 0,
    translationTotalTokens: transUsage.totalTokens || 0,
    speakerIdentificationRequests: speakerIdentificationCalls,
    totalRequests: (ocrUsage.requests || 0) + (transUsage.requests || 0) + speakerIdentificationCalls,
    totalPromptTokens: (ocrUsage.promptTokens || 0) + (transUsage.promptTokens || 0),
    totalOutputTokens: (ocrUsage.outputTokens || 0) + (transUsage.outputTokens || 0),
    totalTokens: (ocrUsage.totalTokens || 0) + (transUsage.totalTokens || 0),
  };

  const isFastScriptMode = mode === GENERATION_MODES.FAST_OCR;
  const step1ModeLabel = isFastScriptMode ? 'Script Fast' : 'Script Full';
  const stageRetryCount =
    Number(pipelineStageDurations?.ocrRetriesCount || 0) +
    Number(transUsage.retryRequests || 0) +
    Number(transUsage.rescueRequests || 0);
  const stageCooldownCount =
    Number(pipelineStageDurations?.cooldownCount || 0) +
    Number(transUsage.cooldownCount || 0);
  const step1Timing = {
    mode: isFastScriptMode ? 'fast' : 'full',
    modeLabel: step1ModeLabel,
    generationMode: mode,
    totalMs: totalTimeMs,
    totalSec: Number((totalTimeMs / 1000).toFixed(2)),
    stages: {
      ocrSec: Number(((pipelineStageDurations?.ocrMs || 0) / 1000).toFixed(2)),
      asrSec: Number(((pipelineStageDurations?.asrMs || 0) / 1000).toFixed(2)),
      reconcileSec: Number(((pipelineStageDurations?.reconcileMs || 0) / 1000).toFixed(2)),
      acousticSec: Number(((pipelineStageDurations?.acousticMs || 0) / 1000).toFixed(2)),
      speakerIdSec: Number(((pipelineStageDurations?.speakerIdMs || 0) / 1000).toFixed(2)),
      translateSec: Number(((stage6ScriptMs || 0) / 1000).toFixed(2)),
      validateSec: Number((((stage7ValidationMs || 0) + (stage8TimingMs || 0)) / 1000).toFixed(2)),
    },
    geminiCalls: combinedUsage.totalRequests,
    ocrCalls: combinedUsage.ocrRequests,
    speakerIdCalls: combinedUsage.speakerIdentificationRequests,
    translationCalls: combinedUsage.translationRequests,
    retryCount: stageRetryCount,
    cooldownCount: stageCooldownCount,
  };
  const timingSummaryLine =
    `[Step1 Timing] mode=${step1Timing.modeLabel} | total=${step1Timing.totalSec.toFixed(1)}s` +
    ` | OCR=${step1Timing.stages.ocrSec.toFixed(1)}s` +
    ` | ASR=${step1Timing.stages.asrSec.toFixed(1)}s` +
    ` | Reconcile=${step1Timing.stages.reconcileSec.toFixed(1)}s` +
    ` | Acoustic=${step1Timing.stages.acousticSec.toFixed(1)}s` +
    ` | SpeakerID=${step1Timing.stages.speakerIdSec.toFixed(1)}s` +
    ` | Translate=${step1Timing.stages.translateSec.toFixed(1)}s` +
    ` | GeminiCalls=${step1Timing.geminiCalls} (OCR=${step1Timing.ocrCalls}, SpkID=${step1Timing.speakerIdCalls}, Trans=${step1Timing.translationCalls})` +
    ` | Retries=${step1Timing.retryCount} | Cooldowns=${step1Timing.cooldownCount}`;
  console.log(timingSummaryLine);
  report('step1Timing', 99, timingSummaryLine);

  const hasMergedOrDeduped = Boolean(
    isFillMissing || (fillMissingReport && fillMissingReport.removedDuplicatesCount > 0)
  );
  const sourceCuesForCheck = (mode === GENERATION_MODES.MODE_B_RECAP || hasMergedOrDeduped)
    ? null
    : reconciledSegments;
  const coverageReport = computePipelineCompletenessReport({
    durationSec,
    verifiedSourceCuesCount: hasMergedOrDeduped ? finalizedSegments.length : reconciledSegments.length,
    ocrTotalFrames,
    ocrVerifiedFrames,
    ocrUnresolvedFrames,
    finalizedSegments,
    sourceCues: sourceCuesForCheck,
    ocrEngineMode,
    usage: combinedUsage,
  });
  if (fillMissingReport) {
    coverageReport.fillMissingReport = fillMissingReport;
  }

  const ttsHasFailures = Boolean(ttsReport && (ttsReport.failedCount > 0 || ttsReport.isComplete === false));
  const invalidNewCount = isFillMissing && Array.isArray(mergedOriginByIndex)
    ? countInvalidNewKhmerSegments(finalizedSegments, mergedOriginByIndex)
    : 0;
  const isPipelineComplete = (
    mode === GENERATION_MODES.MODE_B_RECAP
      ? ((coverageReport.ocrUnresolvedFramesCount || 0) === 0 && finalizedSegments.length > 0)
      : (isFillMissing
        ? (ocrUnresolvedFrames === 0 && invalidNewCount === 0 && finalizedSegments.length > 0)
        : Boolean(coverageReport.oneToOneMappingValid))
  ) && !ttsHasFailures;
  const pipelineFinalStatus = isPipelineComplete ? 'completed' : 'review_needed';

  const resultPayload = {
    success: isPipelineComplete,
    status: pipelineFinalStatus,
    ...scriptCompletionDetails(pipelineFinalStatus, finalizedSegments),
    mode: scriptResult.mode,
    generationMode: mode,
    step1Timing,
    genre: scriptResult.genre || genre,
    detectedGenre: scriptResult.detectedGenre || scriptResult.genre || genre,
    summary: scriptResult.summary,
    totalSegments: finalizedSegments.length,
    segments: finalizedSegments,
    script: finalizedSegments,
    speakers,
    speakerRegistry,
    seriesSpeakerMap: updatedSeriesSpeakerMap,
    ...(speakerIdentificationStats ? { speakerIdentificationStats } : {}),
    ...(fillMissingReport ? { fillMissingReport } : {}),
    coverage: coverageReport,
    recoveryReport: {
      status: pipelineFinalStatus,
      recoveredSegmentsCount: recoveryReportBase.recoveredSegmentsCount ?? finalizedSegments.length,
      ...(recoveryReportBase.visualObservationsCount !== undefined ? { visualObservationsCount: recoveryReportBase.visualObservationsCount } : {}),
      ...(totalChunks != null ? { totalChunksProcessed: totalChunks } : {}),
    },
    pipelineMeta: {
      jobId: jobId || ingestResult.jobId,
      seriesId: ingestResult.seriesId,
      episodeId: ingestResult.episodeId,
      modelUsed: modelName,
      ocrEngineMode,
      usage: combinedUsage,
      verifiedChineseSrtPath,
      fileHash: ingestResult.fileHash,
      durationSec,
      totalTimeMs,
      ...(totalChunks != null ? { totalChunks } : {}),
      ...(step1Timing ? { step1Timing } : {}),
      completedAt: Date.now(),
      assSubtitlePath: exportPrep.assSubtitlePath,
      srtSubtitlePath: exportPrep.srtSubtitlePath,
      ...(pipelineStageDurations ? {
        pipelinePerformance: {
          totalWallTimeMs: totalTimeMs,
          stage3OcrTotalMs: pipelineStageDurations.ocrMs,
          stage4AsrTotalMs: pipelineStageDurations.asrMs,
          stage5ReconcileTotalMs: pipelineStageDurations.reconcileMs,
          stage6ScriptMs,
          stage7ValidationMs,
          stage8TimingMs,
        },
      } : {}),
      ...(scriptResult.translationReport ? { translationReport: scriptResult.translationReport } : {}),
      ...(validationRes?.validationReport ? { validationReport: validationRes.validationReport } : {}),
      ...(fillMissingReport ? { fillMissingReport } : {}),
      ...(ttsReport ? { ttsReport } : {}),
      ...(exportPrep?.reviewWarnings?.length ? { exportReviewWarnings: exportPrep.reviewWarnings } : {}),
    },
  };

  report('persistScript', 99, 'កំពុងរក្សាទុក & ផ្ទៀងផ្ទាត់ទិន្នន័យ Script ចូល series.json...');
  const { persistEpisodeScriptData } = require('../episodeService');
  const persistRes = await persistEpisodeScriptData({
    seriesId: resolvedSeriesId,
    episodeId: resolvedEpisodeId,
    expectedSeriesId: jobSeriesId || seriesId || resolvedSeriesId,
    expectedEpisodeId: jobEpisodeId || episodeId || resolvedEpisodeId,
    scriptData: {
      ...resultPayload,
      hasScript: finalizedSegments.length > 0,
      updatedAt: Date.now(),
    },
    generationMode: mode,
    status: isPipelineComplete ? 'translated' : 'review_needed',
    seriesGenre: scriptResult.genre || genre,
    seriesDetectedGenre: scriptResult.detectedGenre || scriptResult.genre || genre,
    seriesSpeakerMap: updatedSeriesSpeakerMap,
    fillMissingMergeInfo: fillMissingReport,
    jobId: jobId || ingestResult?.jobId,
  });
  console.log(`[${logContext}] ✅ Persisted ${persistRes.savedCount} script segments atomically to series.json for ${persistRes.episodeId} (status=${pipelineFinalStatus})`);

  if (jobId) {
    const completeMsg = isFillMissing && fillMissingReport
      ? `Fill Missing completed (${step1Timing.modeLabel} · ${step1Timing.totalSec.toFixed(1)}s): ${finalizedSegments.length} segments (kept ${fillMissingReport.keptExistingCount}, +${fillMissingReport.addedCount} added, -${fillMissingReport.removedDuplicatesCount} duplicates removed).`
      : (totalChunks != null
        ? `${step1Timing.modeLabel} completed in ${step1Timing.totalSec.toFixed(1)}s (${finalizedSegments.length} segments across ${totalChunks} chunks).`
        : `${step1Timing.modeLabel} completed in ${step1Timing.totalSec.toFixed(1)}s (${finalizedSegments.length} segments).`);
    updateJob(jobId, {
      status: pipelineFinalStatus,
      progress: isPipelineComplete ? 100 : 99,
      currentStage: pipelineFinalStatus,
      stageMessage: isPipelineComplete
        ? (resultPayload.completedWithReview ? `${resultPayload.message} • ${completeMsg}` : completeMsg)
        : `Review needed: ${coverageReport.missingTranslationsCount || 0} missing or flagged translation(s), ${coverageReport.ocrUnresolvedFramesCount || 0} unresolved OCR frame(s).`,
      finalResult: resultPayload,
    });
  }

  return resultPayload;
}

module.exports = {
  saveVerifiedChineseSrtCheckpoint,
  enrichAndIdentifySpeakers,
  reconcileSegmentsForFillMissingAndDedup,
  finalizeOcrOnlySrtPipeline,
  finalizeStages6To10AndPersist,
  alignAcknowledgmentGenderToSegmentVoice,
};
