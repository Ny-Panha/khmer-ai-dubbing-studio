const fs = require("fs");
const path = require("path");
const {
  speedToEdgeRate,
  isPlaceholderOrEmptyTtsText,
  markNonSpeechSkipped,
  generateBatchSegmentsAudio,
  resolvePriorSegmentAudioPath,
  computeSegmentAudioSignature,
  computeMasterAudioSignature,
} = require("../../services/ttsService");
const { reconcileCharacterVoices } = require("../../models/speakerRegistry");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const {
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  withSeriesMetadataLock,
  updateEpisodeMetadataAsync,
} = require("../../services/episodeService");
const { acquireEpisodeVoiceLock } = require("../../services/episode/episodeLocking");
const { getGeminiClient } = require("../../services/geminiService");
const { getConfiguredTtsConcurrency } = require("../../services/ttsQueue");
const {
  findOverflowShortenCandidates,
  autoShortenOverflowingSegments,
} = require("../../services/pipeline/stages/stage9_generateSegmentTTS");
const {
  getUploadsDir,
  activeBatchStages,
  publishTtsStepProgress,
  isSpokenSegment,
  doesSegmentNeedTts,
  firstTruthy,
  getRawSegmentText,
} = require("./audioHelpers");
const {
  readRecordedMasterSignature,
  buildSyncSegmentStartSec,
  persistImmediateBatchSegments,
  syncBatchMasterNarration,
  scheduleBackgroundBatchMasterNarration,
  isSpokenSegmentUnhealthy,
  persistFinalBatchAudioStatus,
} = require("./ttsBatchPersistence");

const ZERO_GEMINI_SOURCES = new Set(["chatgpt_srt_bridge", "imported_khmer_subtitles", "khmer_direct", "csv_gender_import"]);

function mapFastPathSegment(s, audioDir, uploadsRoot, rawBodyVoiceId) {
  if (shouldSkipNonSpeechTts(s)) return markNonSpeechSkipped(s);
  const raw = String(getRawSegmentText(s) ?? "");
  if (!raw.trim() || s.ttsStatus === "empty_text" || isPlaceholderOrEmptyTtsText(raw)) {
    return { ...s, audioUrl: null, audioPath: null, audioFile: null, ttsStatus: "empty_text", audioGenerated: false, audioOutdated: true };
  }
  const targetVoice = firstTruthy(s.voiceId, s.khmerVoiceId, rawBodyVoiceId, "km-KH-PisethNeural");
  const sig = computeSegmentAudioSignature(raw, targetVoice, s.speed ?? s.rate, s.pitch);
  const verifiedPath = resolvePriorSegmentAudioPath(s, audioDir);
  if (verifiedPath && (!s.audioPath || !s.audioFile)) {
    const relSeg = path.relative(uploadsRoot, verifiedPath).replace(/\\/g, "/");
    return {
      ...s,
      audioPath: s.audioPath || verifiedPath,
      audioFile: s.audioFile || path.basename(verifiedPath),
      audioUrl: s.audioUrl || `/uploads/${relSeg}`,
      ttsStatus: "ready",
      error: null,
      _failed: false,
      audioSignature: sig,
    };
  }
  const clearStaleFail = s.ttsStatus === "ready" && (s._failed === true || Boolean(s.error))
    ? { error: null, _failed: false }
    : {};
  return { ...s, ...clearStaleFail, audioSignature: s.audioSignature || sig };
}

async function persistFastPathFlagsIfNeeded(dirCtx, relAudioUrl, fullAudioPath) {
  const { isEpisode, cleanSeries, cleanEpisode } = dirCtx;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return;
  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    await withSeriesMetadataLock(cleanSeries, async () => {
      if (!fs.existsSync(metaPath)) return;
      await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (targetEp) => {
        if (!targetEp || (targetEp.audioGenerated && targetEp.fullAudioUrl && !targetEp.audioOutdated && !targetEp.isAudioOutdated)) return false;
        targetEp.audioGenerated = true;
        targetEp.audioOutdated = false;
        targetEp.isAudioOutdated = false;
        targetEp.fullAudioUrl = relAudioUrl;
        targetEp.fullAudioPath = fullAudioPath;
        targetEp.hasAudio = true;
        return true;
      }, { skipDiskHydration: true, skipNormalize: true });
    });
  } catch (_err) {
    // Non-fatal fast-path metadata sync
  }
}

async function loadBatchSeriesContextAsync(cleanSeries, cleanEpisode) {
  if (!cleanSeries) return { seriesMeta: null, seriesSpeakerMap: {} };
  try {
    const manifest = await readSeriesManifestAsync(cleanSeries);
    if (!manifest) return { seriesMeta: null, seriesSpeakerMap: {} };
    let seriesSpeakerMap = manifest.seriesSpeakerMap && typeof manifest.seriesSpeakerMap === "object"
      ? manifest.seriesSpeakerMap
      : {};
    const seriesDataPath = path.join(getUploadsDir(), "projects", cleanSeries, "series-data.json");
    try {
      const rawSeriesData = await fs.promises.readFile(seriesDataPath, "utf8");
      const parsedSeriesData = JSON.parse(rawSeriesData);
      if (parsedSeriesData?.seriesSpeakerMap && typeof parsedSeriesData.seriesSpeakerMap === "object") {
        seriesSpeakerMap = parsedSeriesData.seriesSpeakerMap;
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        console.warn("[TTS] series-data.json read notice:", err.message);
      }
    }
    const targetEp = cleanEpisode
      ? await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true, skipNormalize: true })
      : null;
    const seriesMeta = {
      ...manifest,
      seriesSpeakerMap,
      episodes: targetEp ? [targetEp] : (manifest.episodes || []),
    };
    return { seriesMeta, seriesSpeakerMap };
  } catch (_err) {
    return { seriesMeta: null, seriesSpeakerMap: {} };
  }
}

async function tryFastPathCompletedBatch(params) {
  const { segments, forceRegen, audioDir, fullAudioPath, relAudioUrl, dirCtx, batchSpeedInfo, batchExplicitCustom, rawBodyVoiceId, speed } = params;
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  if (forceRegen) return null;

  const hasDirtyNonSpeech = segments.some((s) => shouldSkipNonSpeechTts(s) && (s.ttsStatus !== "skipped_non_speech" || firstTruthy(s.audioPath, s.audioUrl, s.audioFile) || s.audioOutdated === true));
  if (hasDirtyNonSpeech || segments.some((s) => doesSegmentNeedTts(s, audioDir, batchSpeedInfo, batchExplicitCustom))) return null;
  if (!fs.existsSync(fullAudioPath) || fs.statSync(fullAudioPath).size <= 1000) return null;

  const fastSyncSegments = segments.filter(isSpokenSegment).map((s, idx) => ({
    ...s,
    audioPath: s.audioPath || resolvePriorSegmentAudioPath(s, audioDir),
    startSec: buildSyncSegmentStartSec(s, idx),
  }));
  const currentFastMasterSig = computeMasterAudioSignature(fastSyncSegments);
  const recordedMasterSig = readRecordedMasterSignature(fullAudioPath, isEpisode, cleanSeries, cleanEpisode);
  if (!currentFastMasterSig || recordedMasterSig !== currentFastMasterSig) return null;

  console.log(`[TTS] Master narration & all segment audio already exist for ${cleanEpisode || dirCtx.cleanName} (${fs.statSync(fullAudioPath).size} bytes). Skipping duplicate generation.`);
  await persistFastPathFlagsIfNeeded(dirCtx, relAudioUrl, fullAudioPath);

  const uploadsRoot = path.resolve(getUploadsDir());
  const mappedSegments = segments.map((s) => mapFastPathSegment(s, audioDir, uploadsRoot, rawBodyVoiceId));
  const skippedEmptyCount = mappedSegments.filter((s) => s.ttsStatus === "empty_text").length;
  const skippedNonSpeechCount = mappedSegments.filter(shouldSkipNonSpeechTts).length;
  const validCount = mappedSegments.length - skippedEmptyCount - skippedNonSpeechCount;
  const summaryMessage = skippedEmptyCount > 0
    ? `✅ សំឡេងខ្មែរមានរួចរាល់ ${validCount} ឃ្លា (រក្សាទុកដើម, រំលង ${skippedEmptyCount} ឃ្លា គ្មានអត្ថបទ)`
    : `✅ សំឡេងខ្មែរមានរួចរាល់ ${validCount} ឃ្លា (រក្សាទុកដើម)`;

  return {
    success: true,
    alreadyCompleted: true,
    projectName: cleanSeries,
    seriesId: cleanSeries,
    episodeId: cleanEpisode,
    voiceId: rawBodyVoiceId || "km-KH-PisethNeural",
    speed,
    fullAudioUrl: relAudioUrl,
    fullAudioPath,
    segments: mappedSegments,
    skippedEmptyCount,
    skippedNonSpeechCount,
    validCount,
    summaryMessage,
    telemetry: {
      totalDurationMs: 0,
      masterAudioMergeMs: 0,
      totalSegmentsCount: segments.length,
      reusedSegmentsCount: validCount,
      synthesizedSegmentsCount: 0,
      failedCount: 0,
      skippedEmptyCount,
      masterAudioSignature: currentFastMasterSig,
      masterMergeSkipped: true,
    },
  };
}

function isZeroGeminiBatchSource(segments, seriesMeta, isEpisode, cleanEpisode) {
  const targetEp = isEpisode && seriesMeta?.episodes
    ? seriesMeta.episodes.find((e) => String(e.id) === String(cleanEpisode))
    : null;
  const epTransSrc = String(
    firstTruthy(targetEp?.translationSource, targetEp?.scriptData?.translationSource, targetEp?.scriptData?.source, "")
  ).trim().toLowerCase();
  if (ZERO_GEMINI_SOURCES.has(epTransSrc)) return true;
  return Array.isArray(segments) && segments.length > 0 && segments.every((s) => {
    const src = String(s?.translationSource || s?.source || "").trim().toLowerCase();
    return ZERO_GEMINI_SOURCES.has(src);
  });
}

function shouldDisableGeminiAutoShorten(reqBody, segments, seriesMeta, isEpisode, cleanEpisode) {
  const isZeroGeminiSource = isZeroGeminiBatchSource(segments, seriesMeta, isEpisode, cleanEpisode);
  const explicitEnableShorten = reqBody.enableAiAutoShorten === true || reqBody.autoShortenOverflow === true;
  if (reqBody.disableAiAutoShorten === true || reqBody.enableAiAutoShorten === false) return true;
  if (reqBody.autoShortenOverflow === false || reqBody.isZeroGemini === true) return true;
  if (isZeroGeminiSource && !explicitEnableShorten) return true;
  // Default disabled on batch TTS so imported/translated episodes never waste 20-25s on Gemini auto-shorten unless explicitly opted-in.
  return !explicitEnableShorten;
}

async function runPostTtsAutoShortenIfEnabled(updatedSegments, params) {
  const { autoStretch, disableGeminiShorten, batchExplicitCustom, audioDir, cleanSeries, cleanEpisode, speakerMap } = params;
  if (autoStretch === false || disableGeminiShorten || batchExplicitCustom) return updatedSegments;
  try {
    const overflowCandidates = findOverflowShortenCandidates(updatedSegments, { maxOverflowThresholdSec: 0.15 });
    if (overflowCandidates.length === 0) return updatedSegments;
    const aiClient = getGeminiClient();
    if (!aiClient?.models?.generateContent) return updatedSegments;
    const shortenRes = await autoShortenOverflowingSegments({
      segments: updatedSegments,
      audioDir,
      aiClient,
      ttsOptions: { seriesId: cleanSeries, episodeId: cleanEpisode, speakerMap, autoShortenTimeoutMs: 20000 },
    });
    return shortenRes.shortenedCount > 0 ? shortenRes.segments : updatedSegments;
  } catch (shortenErr) {
    console.warn("[TTS] Post-TTS auto-shorten pass notice:", shortenErr?.message || shortenErr);
    return updatedSegments;
  }
}

function buildEmptyBatchResponse(segments, dirCtx, rawBodyVoiceId, speed) {
  return {
    success: true,
    projectName: dirCtx.cleanSeries,
    seriesId: dirCtx.cleanSeries,
    episodeId: dirCtx.cleanEpisode,
    voiceId: rawBodyVoiceId || "km-KH-PisethNeural",
    speed,
    fullAudioUrl: null,
    fullAudioPath: null,
    segments: segments.map((s) => ({
      ...s, audioUrl: null, audioPath: null, audioFile: null,
      ttsStatus: "empty_text", audioGenerated: false, audioOutdated: true,
    })),
    skippedEmptyCount: segments.length,
    validCount: 0,
    summaryMessage: `រំលង ${segments.length} ឃ្លា (គ្មានអត្ថបទ)`,
  };
}

function buildBatchSummaryPayload(updatedSegments, failedSegments) {
  const skippedEmptyCount = updatedSegments.filter(
    (s) => !shouldSkipNonSpeechTts(s) && (s.ttsStatus === "empty_text" || isPlaceholderOrEmptyTtsText(getRawSegmentText(s)))
  ).length;
  const skippedNonSpeechCount = updatedSegments.filter(shouldSkipNonSpeechTts).length;
  const failedCount = failedSegments.length;
  const validGeneratedCount = updatedSegments.length - skippedEmptyCount - skippedNonSpeechCount - failedCount;

  let summaryMessage = `ជោគជ័យ ${validGeneratedCount} ឃ្លា (100%)`;
  if (failedCount > 0) {
    summaryMessage = `⚠️ បង្កើតសំឡេងបាន ${validGeneratedCount} ឃ្លា (បរាជ័យ ${failedCount} ឃ្លា - សូមចុច Generate ម្តងទៀត)`;
  } else if (skippedEmptyCount > 0) {
    summaryMessage = `ជោគជ័យ ${validGeneratedCount} ឃ្លា (រំលង ${skippedEmptyCount} ឃ្លា គ្មានអត្ថបទ)`;
  }
  return { skippedEmptyCount, skippedNonSpeechCount, failedCount, validGeneratedCount, summaryMessage };
}

async function executeBatchSynthesisPipeline(params) {
  const { reqBody, segments, seriesMeta, seriesSpeakerMap, dirCtx, fullAudioPath, batchKey, batchExplicitCustom, ctx } = params;
  const { audioDir, cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  activeBatchStages.set(batchKey, { stage: "synthesizing", total: segments.length, provider: "local" });

  const ttsBatchStart = Date.now();
  const batchTiming = { trimMs: 0, autoStretchMs: 0, sharedCacheHits: 0 };
  let updatedSegments = await generateBatchSegmentsAudio(segments, audioDir, {
        concurrency: reqBody.concurrency ?? getConfiguredTtsConcurrency(),
        episodeConcurrency: reqBody.episodeConcurrency,
        autoStretch: ctx.autoStretch,
        maxSpeed: ctx.maxSpeed,
        speed: ctx.hasBodySpeed ? ctx.rawBodySpeed : undefined,
        rate: ctx.hasBodyRate ? ctx.rawBodyRate : undefined,
        userCustomSpeed: ctx.rawBodyUserCustomSpeed !== undefined ? Boolean(ctx.rawBodyUserCustomSpeed) : undefined,
        speakerMap: ctx.speakerMap,
        seriesSpeakerMap,
        seriesId: cleanSeries,
        episodeId: cleanEpisode,
        deferProgressCompletion: true,
        forceRegen: Boolean(ctx.forceRegen),
        bypassPhraseCache: reqBody.bypassPhraseCache === true,
        forceVoice: reqBody.forceVoice === true,
        _batchTiming: batchTiming,
      });
  const ttsBatchMs = Date.now() - ttsBatchStart;

  const autoShortenStart = Date.now();
  const disableGeminiShorten = shouldDisableGeminiAutoShorten(reqBody, segments, seriesMeta, isEpisode, cleanEpisode);
  if (!disableGeminiShorten) {
    const completedCount = (updatedSegments || []).filter(
      (s) => s && (s.audioGenerated || s.ttsStatus === "empty_text" || s.ttsStatus === "skipped_non_speech" || s._failed)
    ).length;
    activeBatchStages.set(batchKey, { stage: "shortening", completed: completedCount, total: segments.length });
    publishTtsStepProgress(cleanSeries, cleanEpisode, {
      stage: "shortening", progress: 95, current: completedCount, total: segments.length, message: "Finalizing voice segments",
    });
  }
  updatedSegments = await runPostTtsAutoShortenIfEnabled(updatedSegments, {
    autoStretch: ctx.autoStretch, disableGeminiShorten, batchExplicitCustom, audioDir, cleanSeries, cleanEpisode, speakerMap: ctx.speakerMap,
  });
  const autoShortenMs = Date.now() - autoShortenStart;

  const failedSegments = (updatedSegments || []).filter(isSpokenSegmentUnhealthy);
  const newlySynthesizedCount = (updatedSegments || []).filter((s) => s?._wasNewlySynthesized).length;
  const rebuiltOutputCount = (updatedSegments || []).filter((s) => s?._wasNewlySynthesized || s?._rebuiltOutputFile).length;
  const reusedCount = (updatedSegments || []).filter((s) => s?.audioGenerated && !s._wasNewlySynthesized && !s._failed).length;
  const bypassPhraseCache = reqBody.bypassPhraseCache === true;

  const persistStart = Date.now();
  await persistImmediateBatchSegments(dirCtx, updatedSegments, failedSegments.length > 0);
  const persistMs = Date.now() - persistStart;
  const awaitMasterSync = reqBody.awaitMasterSync === true || reqBody.syncMasterImmediately === true;
  const syncRes = awaitMasterSync
    ? await syncBatchMasterNarration({
        updatedSegments, fullAudioPath, dirCtx, forceRegen: ctx.forceRegen, bypassPhraseCache, rebuiltOutputCount,
        hasAnyFailures: failedSegments.length > 0, newlySynthesizedCount, reusedCount, batchKey, totalCount: segments.length,
      })
    : scheduleBackgroundBatchMasterNarration({
        updatedSegments, fullAudioPath, relAudioUrl: params.relAudioUrl, dirCtx, forceRegen: ctx.forceRegen, bypassPhraseCache, rebuiltOutputCount,
        hasAnyFailures: failedSegments.length > 0, newlySynthesizedCount, reusedCount, batchKey, totalCount: segments.length,
      });
  const ttsTelemetry = updatedSegments?.telemetry || null;
  const phaseTiming = {
    ttsBatchMs,
    trimMs: batchTiming.trimMs,
    autoStretchMs: batchTiming.autoStretchMs,
    sharedCacheHits: batchTiming.sharedCacheHits,
    autoShortenMs,
    persistMs,
    masterMergeMs: syncRes.masterAudioMergeMs || 0,
    rateLimitDetected: Boolean(ttsTelemetry?.rateLimitDetected),
    rateLimitStatus: ttsTelemetry?.rateLimitStatus || null,
    rateLimitPauseUntil: ttsTelemetry?.rateLimitPauseUntil || 0,
  };
  console.log(`[TTS Batch Timing] ${cleanSeries}/${cleanEpisode || dirCtx.cleanName}: ttsBatch=${ttsBatchMs}ms (trim=${batchTiming.trimMs}ms, autoStretch=${batchTiming.autoStretchMs}ms, sharedCacheHits=${batchTiming.sharedCacheHits}), autoShorten=${autoShortenMs}ms, persist=${persistMs}ms, masterMerge=${phaseTiming.masterMergeMs}ms`);
  return { updatedSegments, failedSegments, newlySynthesizedCount, reusedCount, syncRes, phaseTiming };
}

function buildFinalBatchResponse(params) {
  const { dirCtx, rawBodyVoiceId, speed, fullAudioPath, relAudioUrl, updatedSegments, summary, batchStartTime, segmentsCount, reusedCount, newlySynthesizedCount, syncRes } = params;
  const masterExists = fs.existsSync(fullAudioPath);
  return {
    success: summary.failedCount === 0,
    projectName: dirCtx.cleanSeries,
    seriesId: dirCtx.cleanSeries,
    episodeId: dirCtx.cleanEpisode,
    voiceId: rawBodyVoiceId || "km-KH-PisethNeural",
    speed,
    fullAudioUrl: masterExists ? relAudioUrl : null,
    fullAudioPath: masterExists ? fullAudioPath : null,
    masterSyncPending: Boolean(syncRes?.backgroundPending),
    segments: updatedSegments,
    skippedEmptyCount: summary.skippedEmptyCount,
    skippedNonSpeechCount: summary.skippedNonSpeechCount,
    validCount: summary.validGeneratedCount,
    failedCount: summary.failedCount,
    summaryMessage: summary.summaryMessage,
    telemetry: {
      totalDurationMs: Date.now() - batchStartTime,
      ttsBatchMs: params.phaseTiming?.ttsBatchMs ?? null,
      trimMs: params.phaseTiming?.trimMs ?? null,
      autoStretchMs: params.phaseTiming?.autoStretchMs ?? null,
      sharedCacheHits: params.phaseTiming?.sharedCacheHits ?? 0,
      autoShortenMs: params.phaseTiming?.autoShortenMs ?? null,
      persistMs: params.phaseTiming?.persistMs ?? null,
      masterAudioMergeMs: syncRes.masterAudioMergeMs,
      totalSegmentsCount: segmentsCount,
      reusedSegmentsCount: reusedCount,
      synthesizedSegmentsCount: newlySynthesizedCount,
      failedCount: summary.failedCount,
      skippedEmptyCount: summary.skippedEmptyCount,
      masterAudioSignature: syncRes.currentMasterSig,
      masterMergeSkipped: Boolean(syncRes.narrationSynced && syncRes.masterAudioMergeMs === 0),
      rateLimitDetected: Boolean(params.phaseTiming?.rateLimitDetected),
      rateLimitStatus: params.phaseTiming?.rateLimitStatus || null,
      rateLimitPauseUntil: params.phaseTiming?.rateLimitPauseUntil || 0,
    },
  };
}

function resolveBatchPaths(dirCtx) {
  const fullAudioFilename = dirCtx.isEpisode
    ? `${dirCtx.cleanEpisode}_narration_khmer.mp3`
    : `${dirCtx.cleanName}_narration_khmer.mp3`;
  const fullAudioPath = path.join(dirCtx.audioDir, fullAudioFilename);
  const relAudioUrl = dirCtx.isEpisode
    ? `/uploads/projects/${dirCtx.cleanSeries}/episodes/${dirCtx.cleanEpisode}/audio/${fullAudioFilename}`
    : `/uploads/projects/${dirCtx.cleanName}/audio/${fullAudioFilename}`;
  return { fullAudioPath, relAudioUrl };
}

function publishBatchFinalProgress(cleanSeries, cleanEpisode, summary, totalSegments) {
  publishTtsStepProgress(cleanSeries, cleanEpisode, {
    status: summary.failedCount ? "error" : "completed",
    stage: "completed",
    progress: summary.failedCount ? Math.round((summary.validGeneratedCount / Math.max(1, totalSegments)) * 100) : 100,
    current: summary.validGeneratedCount,
    total: totalSegments,
    message: summary.failedCount ? "TTS completed with failed segments" : "TTS complete",
  });
}

function resolveBatchSpeedConfig(ctx) {
  const batchRequestedSpeed = ctx.hasBodyRate ? ctx.rawBodyRate : (ctx.hasBodySpeed ? ctx.rawBodySpeed : undefined);
  const batchSpeedInfo = speedToEdgeRate(batchRequestedSpeed);
  if (batchSpeedInfo.provided && !batchSpeedInfo.valid) {
    console.warn(`[TTS] ⚠️ Route /generate-audio batch requested speed ${JSON.stringify(batchSpeedInfo.requested)} cannot be applied (${batchSpeedInfo.reason})`);
  }
  const batchExplicitCustom = Boolean(ctx.rawBodyUserCustomSpeed) || batchSpeedInfo.isCustomNonDefault;
  return { batchRequestedSpeed, batchSpeedInfo, batchExplicitCustom };
}

function batchHasAnySpeakableOrSkippedSegment(segments) {
  return segments.some((s) => {
    if (shouldSkipNonSpeechTts(s)) return true;
    const raw = getRawSegmentText(s);
    return typeof raw === "string" && !isPlaceholderOrEmptyTtsText(raw);
  });
}

async function handleBatchSegmentsTts(req, res, ctx) {
  const { inputSegments, rawBodyVoiceId, speed, forceRegen, dirCtx } = ctx;
  const { audioDir, cleanSeries, cleanEpisode, isEpisode } = dirCtx;

  const { seriesMeta, seriesSpeakerMap } = isEpisode && cleanSeries
    ? await loadBatchSeriesContextAsync(cleanSeries, cleanEpisode)
    : { seriesMeta: null, seriesSpeakerMap: {} };
  const stored = seriesMeta?.episodes?.find(ep => String(ep.id) === String(cleanEpisode));
  if (stored?.scriptData?.segments?.length && inputSegments.length === stored.scriptData.segments.length &&
      inputSegments.every((s, i) => String(s.id) === String(stored.scriptData.segments[i].id))) {
    return require("./generateEpisodeVoice").generateEpisodeVoice(req, res, ctx, stored);
  }
  if (req.body.fitScriptSlots) return res.status(409).json({ error: "Episode script changed. Reload before generating voice." });
  const segments = reconcileCharacterVoices(inputSegments, seriesSpeakerMap).segments;
  const { fullAudioPath, relAudioUrl } = resolveBatchPaths(dirCtx);

  if (!batchHasAnySpeakableOrSkippedSegment(segments)) {
    console.warn(`[TTS] Batch audio request has 0 segments with real Khmer text (${segments.length} segments skipped).`);
    return res.json(buildEmptyBatchResponse(segments, dirCtx, rawBodyVoiceId, speed));
  }

  const { batchRequestedSpeed, batchSpeedInfo, batchExplicitCustom } = resolveBatchSpeedConfig(ctx);
  const fastPathPayload = await tryFastPathCompletedBatch({
    segments, forceRegen, audioDir, fullAudioPath, relAudioUrl,
    dirCtx, batchSpeedInfo, batchExplicitCustom, rawBodyVoiceId, speed,
  });
  if (fastPathPayload) return res.json(fastPathPayload);

  const batchKey = cleanEpisode ? `${cleanSeries}:${cleanEpisode}` : cleanSeries;
  const batchStartTime = Date.now();
  const epLabel = cleanEpisode ? ` [Episode: ${cleanEpisode}]` : "";
  const rateLabel = batchSpeedInfo.valid ? batchSpeedInfo.rate : "INVALID";
  console.log(`[TTS] Batch generating audio for ${segments.length} segments in ${cleanSeries}${epLabel} (forceRegen=${Boolean(forceRegen)}, batchSpeed=${batchRequestedSpeed ?? "default"}, batchRate=${rateLabel})...`);

  let result;
  const releaseVoiceLock = isEpisode ? acquireEpisodeVoiceLock(cleanSeries, cleanEpisode) : () => {};
  try {
    result = await executeBatchSynthesisPipeline({
      reqBody: req.body, segments, seriesMeta, seriesSpeakerMap, dirCtx, fullAudioPath, relAudioUrl, batchKey, batchExplicitCustom, ctx,
    });
  } finally {
    releaseVoiceLock();
    activeBatchStages.delete(batchKey);
  }

  await persistFinalBatchAudioStatus(dirCtx, result.updatedSegments, fullAudioPath, relAudioUrl, {
    hasAnyFailures: result.failedSegments.length > 0,
    narrationSynced: result.syncRes.narrationSynced,
    currentMasterSig: result.syncRes.currentMasterSig,
    backgroundPending: Boolean(result.syncRes.backgroundPending),
  });

  const summary = buildBatchSummaryPayload(result.updatedSegments, result.failedSegments);
  publishBatchFinalProgress(cleanSeries, cleanEpisode, summary, segments.length);

  return res.json(buildFinalBatchResponse({
    dirCtx, rawBodyVoiceId, speed, fullAudioPath, relAudioUrl,
    updatedSegments: result.updatedSegments, summary, batchStartTime,
    segmentsCount: segments.length, reusedCount: result.reusedCount,
    newlySynthesizedCount: result.newlySynthesizedCount, syncRes: result.syncRes,
    phaseTiming: result.phaseTiming,
  }));
}

module.exports = {
  handleBatchSegmentsTts,
};
