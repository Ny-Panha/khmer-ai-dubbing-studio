const express = require("express");
const fs = require("fs");
const path = require("path");
const { uploadsDir, resolveMediaFile, sanitizeProjectName, sanitizeEpisodeId } = require("../utils/pathUtils");
const { extractAllGeminiKeys } = require("../services/geminiKeyManager");
const { extractAllOpenAIKeys, resolveTranslationProvider } = require("../services/openaiClientService");
const {
  createJob,
  getJob,
  getAllJobs,
  cancelJob,
  pauseJob,
  resumeJob,
  retryJob,
} = require("../services/pipeline");
const { productionJobQueue } = require("../services/pipeline/productionJobQueue");
const {
  ensurePipelineWorkerRegistered,
  setTransientJobApiKey,
  clearTransientJobApiKey,
} = require("../services/pipeline/jobWorker");
const { getMediaDuration, getVideoMetadata, pauseJobRenderProcess, cancelJobRenderProcess } = require("../services/ffmpegService");
const {
  getSeriesMetadata,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  updateSeriesMetadata,
  withSeriesMetadataLock,
  ensureEpisodeDirectories,
} = require("../services/episodeService");
const { GENERATION_MODES } = require("../services/pipeline/pipelineTypes");
const { scanEpisodeBrokenSegments } = require("../utils/translationQuality");
const { buildDiskAudioChecker } = require("../services/repairBrokenService");
const { isNonRecurringSpeakerRole } = require("../models/speakerRegistry");
const { events: stepProgressEvents, getStepProgressSnapshot } = require("../utils/stepProgressEvents");

const router = express.Router();
const activeSseClients = new Set();

function serializeFinalResultSummary(finalResult) {
  if (!finalResult || typeof finalResult !== "object") return finalResult || null;
  const derivedTotal =
    typeof finalResult.totalSegments === "number"
      ? finalResult.totalSegments
      : Array.isArray(finalResult.segments)
        ? finalResult.segments.length
        : Array.isArray(finalResult.script)
          ? finalResult.script.length
          : 0;

  return {
    success: finalResult.success,
    status: finalResult.status,
    ...(finalResult.completedWithReview ? { completedWithReview: true, reviewSummary: finalResult.reviewSummary } : {}),
    episodeId: finalResult.episodeId,
    mode: finalResult.mode,
    generationMode: finalResult.generationMode,
    genre: finalResult.genre,
    detectedGenre: finalResult.detectedGenre,
    summary: finalResult.summary,
    totalSegments: derivedTotal,
    fixedCount: finalResult.fixedCount,
    remainingCount: finalResult.remainingCount,
    textFixed: finalResult.textFixed,
    voiceFixed: finalResult.voiceFixed,
    remainingTextBroken: finalResult.remainingTextBroken,
    remainingVoiceBroken: finalResult.remainingVoiceBroken,
    remainingBroken: finalResult.remainingBroken,
    unresolvedSegments: finalResult.unresolvedSegments,
    repairScope: finalResult.repairScope,
    repairStats: finalResult.repairStats,
    reason: finalResult.reason,
    message: finalResult.message,
    coverage: finalResult.coverage,
    recoveryReport: finalResult.recoveryReport,
    fillMissingReport: finalResult.fillMissingReport,
    pipelineMeta: finalResult.pipelineMeta,
  };
}

function serializeConfigSafe(config) {
  if (!config || typeof config !== "object") return config;
  const { apiKey: _strippedApiKey, seriesGlossary: _strippedGlossary, ...rest } = config;
  return rest;
}

function serializeJobForList(job) {
  if (!job || typeof job !== "object") return job;
  const lightFinalResult = serializeFinalResultSummary(job.finalResult);
  const derivedTotalSegments =
    typeof job.totalSegments === "number" && job.totalSegments > 0
      ? job.totalSegments
      : lightFinalResult?.totalSegments || 0;

  return {
    jobId: job.jobId,
    seriesId: job.seriesId,
    episodeId: job.episodeId,
    mode: job.mode,
    generationMode: job.config?.generationMode || null,
    ocrOnly: Boolean(job.config?.ocrOnly || job.config?.generationMode === "ocr_only"),
    priority: job.priority,
    videoPath: job.videoPath,
    totalDurationSec: job.totalDurationSec,
    chunkSizeSec: job.chunkSizeSec,
    overlapSec: job.overlapSec,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    currentStage: job.currentStage,
    stageMessage: job.stageMessage,
    progress: job.progress,
    totalSegments: derivedTotalSegments,
    completedSegments: job.completedSegments,
    failedSegments: job.failedSegments,
    failedChunkIndex: job.failedChunkIndex,
    error: job.error,
    retryPolicy: job.retryPolicy,
    recoveryInfo: job.recoveryInfo,
    stages: job.stages,
    output: job.output,
    config: serializeConfigSafe(job.config),
    chunks: Array.isArray(job.chunks)
      ? job.chunks.map((c) => ({
          chunkIndex: c.chunkIndex,
          chunkId: c.chunkId,
          startSec: c.startSec,
          endSec: c.endSec,
          status: c.status,
          startedAt: c.startedAt,
          completedAt: c.completedAt,
          segmentsCount: c.segmentsCount,
          visualOnlyCount: c.visualOnlyCount,
          fusedCount: c.fusedCount,
          error: c.error,
          failedAt: c.failedAt,
        }))
      : [],
    logs: Array.isArray(job.logs) ? job.logs.slice(-40) : [],
    repairStats: job.repairStats || null,
    finalResult: lightFinalResult,
    isExecuting: productionJobQueue.isWorkerExecuting(job.jobId),
    isStopping: job.status === "cancelled" && productionJobQueue.isWorkerExecuting(job.jobId),
  };
}

function serializeJobDetail(job) {
  if (!job || typeof job !== "object") return job;
  const ocrOnly = Boolean(job.config?.ocrOnly || job.config?.generationMode === "ocr_only");
  const generationMode = job.config?.generationMode || null;
  if (job.config && Object.prototype.hasOwnProperty.call(job.config, "apiKey")) {
    const { apiKey: _strippedApiKey, ...safeCfg } = job.config;
    return { ...job, ocrOnly, generationMode, config: safeCfg };
  }
  return { ...job, ocrOnly, generationMode };
}

function closeAllJobStreams() {
  for (const cleanup of Array.from(activeSseClients)) {
    try {
      cleanup(true);
    } catch (_) {}
  }
}

const VIDEO_EXT_RE = /\.(mp4|mkv|mov|webm|m4v|avi)$/i;

async function readSeriesSpeakerMapAsync(seriesId) {
  try {
    const cleanSeries = sanitizeProjectName(seriesId);
    const dataPath = path.join(uploadsDir, "projects", cleanSeries, "series-data.json");
    const parsed = JSON.parse(await fs.promises.readFile(dataPath, "utf8"));
    return parsed?.seriesSpeakerMap && typeof parsed.seriesSpeakerMap === "object"
      ? parsed.seriesSpeakerMap
      : null;
  } catch (_) {
    return null;
  }
}

function resolveJobVideoPath({ videoPath, videoFileName, videoId, seriesId, episodeId, targetEp }) {
  const candidates = [
    videoPath,
    videoFileName ? (path.isAbsolute(videoFileName) ? videoFileName : path.join(uploadsDir, videoFileName)) : null,
    videoId,
    targetEp?.video?.videoPath,
    targetEp?.video?.videoUrl,
    targetEp?.videoPath,
    targetEp?.sourceVideoPath,
    targetEp?.videoUrl,
  ];

  for (const ref of candidates) {
    if (!ref || typeof ref !== "string") continue;
    const resolved = resolveMediaFile(ref);
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  }

  // Final disk fallback: check canonical episode video directory for slim-summary callers
  if (seriesId && episodeId) {
    try {
      const cleanSeries = sanitizeProjectName(seriesId);
      const cleanEp = sanitizeEpisodeId(episodeId);
      const epVideoDir = path.join(uploadsDir, "projects", cleanSeries, "episodes", cleanEp, "video");
      if (fs.existsSync(epVideoDir)) {
        const preferred = path.join(epVideoDir, `${cleanEp}_source.mp4`);
        if (fs.existsSync(preferred)) {
          const resolvedPreferred = resolveMediaFile(preferred);
          if (resolvedPreferred && fs.existsSync(resolvedPreferred)) return resolvedPreferred;
        }
        const entries = fs.readdirSync(epVideoDir).filter((name) => VIDEO_EXT_RE.test(name)).sort();
        for (const name of entries) {
          const resolvedEntry = resolveMediaFile(path.join(epVideoDir, name));
          if (resolvedEntry && fs.existsSync(resolvedEntry)) return resolvedEntry;
        }
      }
    } catch (_) {}
  }

  return null;
}

router.post("/generate", async (req, res) => {
  try {
    const {
      videoPath,
      videoId,
      videoFileName,
      mode: rawMode = "dialogue",
      dubbingMode: rawDubbingMode,
      generationMode: rawGenMode,
      pipelineMode,
      customPrompt = "",
      narratorGender = "male",
      genre = "auto",
      seriesId = "series_default",
      episodeId = "ep_1",
      seriesGlossary,
      apiKey,
      modelName,
      translationProvider = "auto",
      ocrMode = null,
      ocrRegion = null,
      ocrZone = null,
      chunkSizeSec = 300,
      overlapSec = 2,
    } = req.body;

    const isOcrOnly = Boolean(
      req.body.ocrOnly === true ||
      req.body.ocrOnly === 'true' ||
      rawGenMode === 'ocr_only' ||
      pipelineMode === 'ocr_only' ||
      rawMode === 'ocr_only'
    );
    const generationMode = isOcrOnly
      ? 'ocr_only'
      : (rawGenMode || (pipelineMode === 'fast_ocr' ? 'fast_ocr' : null) || (rawMode === 'fast_ocr' ? 'fast_ocr' : 'standard'));
    const effectiveDubbingMode = rawDubbingMode || (rawMode === 'recap' ? 'recap' : 'dialogue');
    const mode = isOcrOnly
      ? (effectiveDubbingMode === 'recap' ? GENERATION_MODES.MODE_B_RECAP : GENERATION_MODES.MODE_A_DIALOGUE)
      : (effectiveDubbingMode === 'recap'
        ? GENERATION_MODES.MODE_B_RECAP
        : (generationMode === 'fast_ocr' ? GENERATION_MODES.FAST_OCR : rawMode));

    const isForce = req.body.force === true || req.body.force === 'true' || req.body.confirmed === true || req.body.confirmed === 'true';
    const isFillMissing = req.body.fillMissing === true || req.body.fillMissing === 'true';
    const isAutoDeduplicate = req.body.autoDeduplicate !== undefined
      ? (req.body.autoDeduplicate === true || req.body.autoDeduplicate === 'true')
      : isFillMissing;

    const [seriesManifest, targetEp, diskSeriesSpeakerMap] = await Promise.all([
      readSeriesManifestAsync(seriesId).catch(() => null),
      readEpisodeMetadataAsync(seriesId, episodeId, { skipDiskHydration: true }).catch(() => null),
      readSeriesSpeakerMapAsync(seriesId),
    ]);

    const resolvedVideoPath = resolveJobVideoPath({
      videoPath,
      videoFileName,
      videoId,
      seriesId,
      episodeId,
      targetEp,
    });

    if (!resolvedVideoPath || !fs.existsSync(resolvedVideoPath)) {
      return res.status(400).json({ success: false, error: "រកមិនឃើញ File វីដេអូសម្រាប់ដំណើរការ Job ឡើយ" });
    }

    // Anti-duplication Guard & Re-Translate Safety
    const seriesMeta = seriesManifest
      ? {
          ...seriesManifest,
          ...(diskSeriesSpeakerMap ? { seriesSpeakerMap: diskSeriesSpeakerMap } : {}),
        }
      : null;
    const hasExistingSegments = Boolean(targetEp?.scriptData?.segments?.length > 0);

    if (hasExistingSegments) {
      if (!isForce && !isFillMissing) {
        console.log(`[Job Dispatch] ⚡ Episode ${episodeId} in series ${seriesId} already completed (${targetEp.scriptData.segments.length} segments). Re-translation requires confirmation.`);
        return res.status(409).json({
          success: false,
          requireConfirmation: true,
          alreadyCompleted: true,
          error: `ភាគ ${episodeId} បាន Translate រួចរាល់ហើយ (${targetEp.scriptData.segments.length} ឃ្លា)។ ការ Translate ឡើងវិញតម្រូវឱ្យមានការបញ្ជាក់ (Confirmation required)។`,
          episodeId,
          segmentsCount: targetEp.scriptData.segments.length,
        });
      }

      // STEP 5: Re-Translate Safety — snapshot episode's scriptData AND series.json before overwriting
      try {
        const seriesCleanId = sanitizeProjectName(seriesId);
        const episodeCleanId = sanitizeEpisodeId(episodeId);
        const seriesDir = path.join(uploadsDir, 'projects', seriesCleanId);
        const episodeDir = path.join(seriesDir, 'episodes', episodeCleanId);
        const backupsDir = path.join(episodeDir, 'backups');

        if (!fs.existsSync(backupsDir)) {
          fs.mkdirSync(backupsDir, { recursive: true });
        }
        const now = Date.now();
        // 1. Snapshot episode scriptData
        const epBackupName = `script_backup_${now}.json`;
        const epBackupPath = path.join(backupsDir, epBackupName);
        fs.writeFileSync(epBackupPath, JSON.stringify(targetEp.scriptData, null, 2), 'utf8');

        // 2. Snapshot series.json
        const seriesJsonPath = path.join(seriesDir, 'series.json');
        if (fs.existsSync(seriesJsonPath)) {
          const seriesBackupPath = path.join(seriesDir, `series.json.backup_${now}`);
          fs.copyFileSync(seriesJsonPath, seriesBackupPath);
          console.log(`[Job Dispatch] 🛡️ Snapshot series.json backed up to ${seriesBackupPath}`);
        } else if (seriesMeta) {
          const seriesBackupPath = path.join(seriesDir, `series.json.backup_${now}`);
          fs.writeFileSync(seriesBackupPath, JSON.stringify(seriesMeta, null, 2), 'utf8');
        }

        console.log(`[Job Dispatch] 🛡️ Re-Translate Safety: Backed up script to ${epBackupName}`);

        const existingBackups = fs.readdirSync(backupsDir).filter((f) => f.startsWith('script_backup_') && f.endsWith('.json')).sort();
        if (existingBackups.length > 5) {
          for (let i = 0; i < existingBackups.length - 5; i++) {
            try { fs.unlinkSync(path.join(backupsDir, existingBackups[i])); } catch (_) {}
          }
        }
      } catch (backupErr) {
        console.error(`[Job Dispatch] ❌ FATAL: Re-Translate backup failed:`, backupErr.message);
        return res.status(500).json({
          success: false,
          error: `Re-Translate Safety Error: Could not create required backups before overwriting (${backupErr.message}). Operation refused.`,
        });
      }
    }

    if (targetEp && targetEp.generationMode !== generationMode) {
      await withSeriesMetadataLock(seriesId, () =>
        updateSeriesMetadata(seriesId, (freshSeries) => {
          const freshEp = (freshSeries?.episodes || []).find((e) => String(e.id) === String(episodeId));
          if (!freshEp || freshEp.generationMode === generationMode) return false;
          freshEp.generationMode = generationMode;
          return true;
        })
      );
    }

    const availableKeys = extractAllGeminiKeys(apiKey);
    const openAIKeys = extractAllOpenAIKeys();
    const resolvedProvider = resolveTranslationProvider({ requestedProvider: translationProvider });
    const hasOpenAIForTranslate = resolvedProvider === "openai" && openAIKeys.length > 0;
    if (!isOcrOnly && availableKeys.length === 0 && !hasOpenAIForTranslate) {
      return res.status(400).json({
        success: false,
        error: resolvedProvider === "openai"
          ? "OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)"
          : "Gemini API Key មិនទាន់បានកំណត់ទេ",
      });
    }
    const keyToUse = availableKeys.length > 0 ? availableKeys.join(",") : null;

    const probedMeta = await getVideoMetadata(resolvedVideoPath).catch(() => null);
    const durSec = probedMeta?.durationSec > 0
      ? probedMeta.durationSec
      : await getMediaDuration(resolvedVideoPath).catch(() => 0);

    ensurePipelineWorkerRegistered(productionJobQueue);

    // If force re-translate is requested and an active job/lock exists, cancel it cleanly first
    if (isForce && productionJobQueue.hasActiveJobForEpisode(seriesId, episodeId)) {
      const active = productionJobQueue.getActiveJobForEpisode(seriesId, episodeId);
      if (active?.jobId) {
        cancelJobRenderProcess(active.jobId);
        cancelJob(active.jobId);
        clearTransientJobApiKey(active.jobId);
        if (productionJobQueue.isWorkerExecuting(active.jobId)) {
          await productionJobQueue.waitForWorkerSettlement(active.jobId, 2500);
        }
      }
      if (productionJobQueue.isWorkerExecutingForEpisode(seriesId, episodeId)) {
        return res.status(409).json({
          success: false,
          error: `ភាគ ${episodeId} កំពុងដំណើរការបញ្ឈប់ Worker ចាស់ (Worker is still terminating/cleaning up). សូមរង់ចាំបន្តិចរួចចុច Retry ម្តងទៀត។`,
        });
      }
      productionJobQueue.releaseEpisodeLock(seriesId, episodeId, true);
      console.log(`[Job Dispatch] 🔄 Force Re-Run: Cancelled previous active job for ${seriesId}/${episodeId}`);
    }

    const mergedSeriesSpeakerMap = {};
    if (seriesMeta?.seriesSpeakerMap && typeof seriesMeta.seriesSpeakerMap === "object") {
      Object.assign(mergedSeriesSpeakerMap, seriesMeta.seriesSpeakerMap);
    }
    if (Array.isArray(seriesMeta?.glossary?.characters)) {
      for (const ch of seriesMeta.glossary.characters) {
        if (!ch || !ch.name) continue;
        const k = String(ch.name).trim();
        const cid = ch.speakerId || ch.id || k;
        if (isNonRecurringSpeakerRole(k, cid)) continue;
        const resolvedVoice = ch.khmerVoiceId || ch.voiceId;
        if (!resolvedVoice) continue;
        const chGender = String(ch.gender || ch.voiceGender || "").toLowerCase();
        const isFemale = chGender === "female" || chGender === "f" || chGender === "ស្រី";
        const isMale = chGender === "male" || chGender === "m" || chGender === "ប្រុស";
        const voiceIsFemale = String(resolvedVoice).toLowerCase().includes("sreymom");
        if (!ch.manualCharacterOverridden && ((isFemale && !voiceIsFemale) || (isMale && voiceIsFemale))) {
          continue;
        }
        const isCharManual = Boolean(ch.manualCharacterOverridden);
        if (!mergedSeriesSpeakerMap[k]) {
          mergedSeriesSpeakerMap[k] = {
            ...ch,
            speakerId: cid,
            khmerVoiceId: resolvedVoice,
            voiceId: resolvedVoice,
            voiceAssignmentSource: isCharManual ? "manual" : "series_glossary",
            userOverridden: isCharManual,
            manualCharacterOverridden: isCharManual,
          };
        }
      }
    }
    if (seriesGlossary?.seriesSpeakerMap && typeof seriesGlossary.seriesSpeakerMap === "object") {
      Object.assign(mergedSeriesSpeakerMap, seriesGlossary.seriesSpeakerMap);
    }
    const baseDiskGlossary = (seriesMeta?.glossary && typeof seriesMeta.glossary === "object")
      ? seriesMeta.glossary
      : {};
    const reqGlossary = (seriesGlossary && typeof seriesGlossary === "object")
      ? seriesGlossary
      : {};
    const hydratedSeriesGlossary = {
      ...baseDiskGlossary,
      ...reqGlossary,
      characters: Array.isArray(reqGlossary.characters) && reqGlossary.characters.length > 0
        ? reqGlossary.characters
        : (Array.isArray(baseDiskGlossary.characters) ? baseDiskGlossary.characters : []),
      terms: Array.isArray(reqGlossary.terms) && reqGlossary.terms.length > 0
        ? reqGlossary.terms
        : (Array.isArray(baseDiskGlossary.terms) ? baseDiskGlossary.terms : []),
      relationships: Array.isArray(reqGlossary.relationships)
        ? reqGlossary.relationships
        : (Array.isArray(baseDiskGlossary.relationships) ? baseDiskGlossary.relationships : []),
      seriesSpeakerMap: mergedSeriesSpeakerMap,
    };

    const { jobData } = createJob({
      seriesId,
      episodeId,
      videoPath: resolvedVideoPath,
      mode,
      totalDurationSec: durSec,
      chunkSizeSec,
      overlapSec,
      config: {
        mode,
        generationMode,
        ocrOnly: isOcrOnly,
        ...(probedMeta && probedMeta.durationSec > 0 ? { mediaMetadata: probedMeta } : {}),
        translationProvider,
        modelName: modelName || process.env.GEMINI_MODEL || null,
        customPrompt,
        narratorGender,
        seriesGlossary: hydratedSeriesGlossary,
        genre,
        ocrMode,
        ocrRegion: ocrRegion || ocrZone || null,
        force: isForce,
        forceRegen: Boolean(isForce || req.body.forceRegen === true || req.body.forceRegen === 'true'),
        fillMissing: isFillMissing,
        autoDeduplicate: isAutoDeduplicate,
      },
      baseUploadsDir: uploadsDir,
    });

    // Store per-request API keys only in transient in-memory map (never written to disk job manifest)
    if (jobData?.jobId) {
      setTransientJobApiKey(jobData.jobId, keyToUse);
    }

    const initialStatus = jobData.status || "queued";
    res.json({
      success: true,
      jobId: jobData.jobId,
      status: initialStatus,
      message: initialStatus === "queued"
        ? "Job added to production queue"
        : "Background generation job started successfully",
      job: serializeJobForList(jobData),
    });
  } catch (err) {
    if (err.code === 'DUPLICATE_ACTIVE_JOB' || err.httpStatus === 409) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_ACTIVE_JOB',
        error: err.message,
        existingJobId: err.existingJobId,
        status: err.status,
        isVirtualLock: Boolean(err.isVirtualLock),
      });
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/repair-broken", async (req, res) => {
  try {
    const {
      seriesId = "series_default",
      episodeIds = null,
      episodeId = null,
      apiKey = null,
      modelName = null,
      translationProvider = "auto",
      repairText,
      repairVoice,
      skipTts = false,
    } = req.body || {};

    const normalizedEpisodeIds = Array.isArray(episodeIds)
      ? episodeIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    const normalizedEpisodeId =
      episodeId !== null && episodeId !== undefined ? String(episodeId).trim() : "";

    if (normalizedEpisodeIds.length === 0 && !normalizedEpisodeId) {
      return res.status(400).json({
        success: false,
        code: "MISSING_EPISODE_SCOPE",
        error: "សូមបញ្ជាក់ episodeIds ឬ episodeId សម្រាប់ជួសជុល (Explicit episodeIds or episodeId is required)",
      });
    }

    const normalizedSkipTts = Boolean(skipTts === true || skipTts === "true");
    const normalizedRepairText = repairText !== undefined ? Boolean(repairText) : true;
    const normalizedRepairVoice = normalizedSkipTts
      ? false
      : (repairVoice !== undefined ? Boolean(repairVoice) : true);

    if (!normalizedRepairText && !normalizedRepairVoice) {
      return res.status(400).json({
        success: false,
        code: "INVALID_REPAIR_SCOPE",
        error: "ត្រូវជ្រើសរើសយ៉ាងហោចណាស់ repairText ឬ repairVoice (At least one repair target is required)",
      });
    }

    const repairScope =
      normalizedRepairText && !normalizedRepairVoice
        ? "text_only"
        : (!normalizedRepairText && normalizedRepairVoice ? "voice_only" : "both");

    const seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true });
    const allEpisodes = Array.isArray(seriesMeta?.episodes) ? seriesMeta.episodes : [];

    let candidateEpisodes = [];
    if (normalizedEpisodeIds.length > 0) {
      const idSet = new Set(normalizedEpisodeIds);
      candidateEpisodes = allEpisodes.filter((ep) => idSet.has(String(ep.id)));
    } else {
      candidateEpisodes = allEpisodes.filter((ep) => String(ep.id) === normalizedEpisodeId);
    }

    if (candidateEpisodes.length === 0) {
      return res.status(404).json({
        success: false,
        error: "មិនមានភាគដែលត្រូវជួសជុលទេ (No matching episodes found)",
      });
    }

    let totalTextBrokenBefore = 0;
    let totalVoiceBrokenBefore = 0;
    const episodesWithBroken = [];

    for (const ep of candidateEpisodes) {
      const dirInfo = ensureEpisodeDirectories(seriesId, ep.id);
      const checkAudioFileFn = buildDiskAudioChecker(dirInfo.audioDir, uploadsDir);
      const scan = scanEpisodeBrokenSegments(ep, { checkAudioFileFn });
      const effectiveTextBroken = normalizedRepairText ? scan.textBrokenCount : 0;
      const effectiveVoiceBroken = normalizedRepairVoice ? scan.voiceBrokenCount : 0;
      const effectiveBrokenCount = effectiveTextBroken + effectiveVoiceBroken;
      totalTextBrokenBefore += effectiveTextBroken;
      totalVoiceBrokenBefore += effectiveVoiceBroken;
      if (effectiveBrokenCount > 0) {
        episodesWithBroken.push({
          ep,
          scan,
          effectiveTextBroken,
          effectiveVoiceBroken,
          effectiveBrokenCount,
        });
      }
    }

    const totalBrokenBefore = totalTextBrokenBefore + totalVoiceBrokenBefore;
    if (totalBrokenBefore === 0) {
      return res.json({
        success: true,
        seriesId,
        repairScope,
        repairText: normalizedRepairText,
        repairVoice: normalizedRepairVoice,
        skipTts: normalizedSkipTts,
        jobs: [],
        enqueuedCount: 0,
        skippedHealthyCount: candidateEpisodes.length,
        scanBefore: {
          textBrokenCount: 0,
          voiceBrokenCount: 0,
          totalBrokenCount: 0,
        },
        message: normalizedRepairText && !normalizedRepairVoice
          ? "គ្រប់អត្ថបទខ្មែររួចរាល់ 100% — គ្មានឃ្លាអក្សរខូចទេ!"
          : "គ្រប់ឃ្លារួចរាល់ 100% — គ្មានឃ្លាខូចទេ!",
      });
    }

    const availableKeys = extractAllGeminiKeys(apiKey);
    const openAIKeys = extractAllOpenAIKeys();
    const resolvedProvider = resolveTranslationProvider({ requestedProvider: translationProvider });
    const hasOpenAIForRepair = resolvedProvider === "openai" && openAIKeys.length > 0;
    if (normalizedRepairText && totalTextBrokenBefore > 0 && availableKeys.length === 0 && !hasOpenAIForRepair) {
      return res.status(400).json({
        success: false,
        error: resolvedProvider === "openai"
          ? "OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)"
          : "Gemini API Key មិនទាន់បានកំណត់ទេ (ត្រូវការសម្រាប់បកប្រែអត្ថបទខូច)",
      });
    }
    const keyToUse = availableKeys.join(",");

    ensurePipelineWorkerRegistered(productionJobQueue);

    const enqueuedJobs = [];
    const conflicts = [];

    for (const { ep, effectiveTextBroken, effectiveVoiceBroken, effectiveBrokenCount } of episodesWithBroken) {
      try {
        const { jobData } = createJob({
          seriesId,
          episodeId: ep.id,
          videoPath: ep.video?.videoPath || ep.sourceVideoPath || null,
          mode: "repair_broken",
          priority: 2,
          totalSegments: effectiveBrokenCount,
          config: {
            mode: "repair_broken",
            isRepairBroken: true,
            repairText: normalizedRepairText,
            repairVoice: normalizedRepairVoice,
            skipTts: normalizedSkipTts,
            repairScope,
            episodeNumber: ep.episodeNumber || null,
            translationProvider,
            modelName: modelName || process.env.GEMINI_MODEL || null,
            initialTextBroken: effectiveTextBroken,
            initialVoiceBroken: effectiveVoiceBroken,
            initialTotalBroken: effectiveBrokenCount,
          },
          baseUploadsDir: uploadsDir,
        });
        if (jobData?.jobId && keyToUse) {
          setTransientJobApiKey(jobData.jobId, keyToUse);
        }
        enqueuedJobs.push(serializeJobForList(jobData));
      } catch (enqErr) {
        if (enqErr.code === "DUPLICATE_ACTIVE_JOB" || enqErr.httpStatus === 409) {
          conflicts.push({ episodeId: ep.id, existingJobId: enqErr.existingJobId, status: enqErr.status });
        } else {
          throw enqErr;
        }
      }
    }

    const skippedHealthyCount = Math.max(0, candidateEpisodes.length - episodesWithBroken.length);

    const summaryMsg =
      repairScope === "text_only"
        ? `បានដាក់ជួសជុលអត្ថបទខូច ${enqueuedJobs.length} ភាគ (${totalTextBrokenBefore} ឃ្លា)`
        : repairScope === "voice_only"
          ? `បានដាក់ជួសជុលសំឡេងខ្វះ ${enqueuedJobs.length} ភាគ (${totalVoiceBrokenBefore} ឃ្លា)`
          : `បានដាក់ជួសជុលឃ្លាខូច ${enqueuedJobs.length} ភាគ (អត្ថបទខូច: ${totalTextBrokenBefore} ឃ្លា • សំឡេងខ្វះ: ${totalVoiceBrokenBefore} ឃ្លា)`;

    return res.json({
      success: true,
      seriesId,
      repairScope,
      repairText: normalizedRepairText,
      repairVoice: normalizedRepairVoice,
      skipTts: normalizedSkipTts,
      jobs: enqueuedJobs,
      enqueuedCount: enqueuedJobs.length,
      skippedHealthyCount,
      conflicts,
      scanBefore: {
        textBrokenCount: totalTextBrokenBefore,
        voiceBrokenCount: totalVoiceBrokenBefore,
        totalBrokenCount: totalBrokenBefore,
      },
      message: summaryMsg,
    });
  } catch (err) {
    console.error("[Job Repair Broken] Error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/", (req, res) => {
  try {
    const filter = req.query.filter || req.query.status || null;
    const jobs = getAllJobs(filter).map(serializeJobForList);
    const stats = productionJobQueue.getQueueSnapshot();
    res.json({
      success: true,
      total: jobs.length,
      jobs,
      stats,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }
  if (req.socket && typeof req.socket.setKeepAlive === "function") {
    req.socket.setKeepAlive(true, 10000);
  }

  let closed = false;
  let keepAliveTimer = null;
  const stepFilters = {
    seriesId: req.query.seriesId ? String(req.query.seriesId) : '',
    episodeId: req.query.episodeId ? String(req.query.episodeId) : '',
    step: req.query.step ? String(req.query.step) : '',
  };
  const matchesStepFilters = (event) => (
    (!stepFilters.seriesId || event.seriesId === stepFilters.seriesId) &&
    (!stepFilters.episodeId || event.episodeId === stepFilters.episodeId) &&
    (!stepFilters.step || event.step === stepFilters.step)
  );

  const cleanup = (endResponse = false) => {
    if (closed) return;
    closed = true;
    activeSseClients.delete(cleanup);
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (productionJobQueue.events && typeof productionJobQueue.events.off === "function") {
      productionJobQueue.events.off("job_change", onJobChange);
      productionJobQueue.events.off("worker_settled", onWorkerSettled);
    }
    stepProgressEvents.off("step_progress", onStepProgress);
    if (endResponse && !res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch (_) {}
    }
  };

  // Live updates handler (lightweight payload without multi-MB finalResult arrays)
  const onJobChange = (eventPayload) => {
    if (closed || res.writableEnded || res.destroyed) {
      return cleanup(false);
    }
    try {
      const stats = productionJobQueue.getQueueSnapshot();
      const lightPayload = eventPayload && typeof eventPayload === "object"
        ? {
            ...eventPayload,
            ...(eventPayload.job ? { job: serializeJobForList(eventPayload.job) } : {}),
            stats,
          }
        : { stats };
      res.write(`event: job_update\ndata: ${JSON.stringify(lightPayload)}\n\n`);
    } catch (_) {
      cleanup(false);
    }
  };
  const onWorkerSettled = (settledPayload) => {
    if (closed || res.writableEnded || res.destroyed) {
      return cleanup(false);
    }
    const settledJob = settledPayload?.jobId ? getJob(settledPayload.jobId) : null;
    if (!settledJob) return;
    onJobChange({ action: "worker_settled", job: settledJob });
  };
  const onStepProgress = (eventPayload) => {
    if (closed || res.writableEnded || res.destroyed) return cleanup(false);
    if (!matchesStepFilters(eventPayload)) return;
    try {
      res.write(`event: step_progress\ndata: ${JSON.stringify(eventPayload)}\n\n`);
    } catch (_) {
      cleanup(false);
    }
  };

  activeSseClients.add(cleanup);
  stepProgressEvents.on("step_progress", onStepProgress);

  // Initial event snapshot (lightweight payload)
  try {
    const jobs = getAllJobs().map(serializeJobForList);
    const stats = productionJobQueue.getQueueSnapshot();
    res.write(`event: init\ndata: ${JSON.stringify({ jobs, stats })}\n\n`);
  } catch (err) {
    console.warn("[SSE] Error sending init event:", err.message);
  }
  for (const event of getStepProgressSnapshot(stepFilters)) {
    onStepProgress(event);
  }

  if (productionJobQueue.events && typeof productionJobQueue.events.on === "function") {
    productionJobQueue.events.on("job_change", onJobChange);
    productionJobQueue.events.on("worker_settled", onWorkerSettled);
  }

  // 15s keepalive ping
  keepAliveTimer = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) {
      return cleanup(false);
    }
    try {
      res.write(":keepalive\n\n");
    } catch (_) {
      cleanup(false);
    }
  }, 15000);
  if (typeof keepAliveTimer.unref === "function") {
    keepAliveTimer.unref();
  }

  req.on("aborted", () => cleanup(false));
  res.on("close", () => cleanup(false));
  res.on("error", () => cleanup(false));
});

router.get("/:jobId", (req, res) => {
  const { jobId } = req.params;
  const { seriesId, episodeId } = req.query;
  const job = getJob(jobId, seriesId, episodeId);
  if (!job) {
    return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
  }
  res.json({ success: true, job: serializeJobDetail(job) });
});

router.get("/:jobId/status", (req, res) => {
  const { jobId } = req.params;
  const { seriesId, episodeId } = req.query;
  const job = getJob(jobId, seriesId, episodeId);
  if (!job) {
    return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
  }
  const isExecuting = productionJobQueue.isWorkerExecuting(job.jobId);
  const isStopping = job.status === "cancelled" && isExecuting;
  res.json({
    success: true,
    jobId,
    seriesId: job.seriesId,
    episodeId: job.episodeId,
    mode: job.mode,
    config: serializeConfigSafe(job.config),
    repairStats: job.repairStats || null,
    status: job.status,
    isExecuting,
    isStopping,
    progress: job.progress,
    stage: job.currentStage,
    stageMessage: job.stageMessage,
    message: job.stageMessage,
    chunks: job.chunks,
    logs: job.logs || [],
    finalResult: job.finalResult,
    error: job.error,
    updatedAt: job.updatedAt,
  });
});

router.post("/:jobId/pause", (req, res) => {
  const { jobId } = req.params;
  try {
    const existing = getJob(jobId);
    if (!existing) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
    }
    pauseJobRenderProcess(jobId);
    const job = pauseJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
    }
    res.json({ success: true, message: `Job #${jobId} paused successfully`, job: serializeJobForList(job) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post("/:jobId/resume", (req, res) => {
  const { jobId } = req.params;
  try {
    if (req.body?.apiKey) {
      const keys = extractAllGeminiKeys(req.body.apiKey);
      if (keys.length > 0) setTransientJobApiKey(jobId, keys.join(","));
    }
    ensurePipelineWorkerRegistered(productionJobQueue);
    const job = resumeJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
    }
    res.json({ success: true, message: `Job #${jobId} resumed successfully`, job: serializeJobForList(job) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post("/:jobId/retry", (req, res) => {
  const { jobId } = req.params;
  try {
    if (req.body?.apiKey) {
      const keys = extractAllGeminiKeys(req.body.apiKey);
      if (keys.length > 0) setTransientJobApiKey(jobId, keys.join(","));
    }
    ensurePipelineWorkerRegistered(productionJobQueue);
    const job = retryJob(jobId);
    if (!job) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញ Job #${jobId} ឡើយ` });
    }
    res.json({ success: true, message: `Job #${jobId} retried successfully`, job: serializeJobForList(job) });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

function executeJobCancellation({ jobId, episodeId, seriesId, all = false }) {
  const hasJobId = Boolean(jobId && typeof jobId === "string" && jobId.trim());
  const hasEpisodeId = Boolean(episodeId && typeof episodeId === "string" && episodeId.trim());
  const hasSeriesId = Boolean(seriesId && typeof seriesId === "string" && seriesId.trim());
  const isKillAll = Boolean(all === true || all === "true");

  // Reject missing or ambiguous targets
  if (!hasJobId && !hasEpisodeId && !isKillAll) {
    return {
      status: 400,
      body: {
        success: false,
        status: "bad_request",
        error: "Missing cancellation target. Please specify jobId, episodeId, or all: true",
        cancelledCount: 0,
        cancelledJobIds: [],
        cancelledJobs: [],
      },
    };
  }

  const cancelledJobs = [];
  const cancelledJobIds = [];

  // Case 1: Specific jobId requested
  if (hasJobId) {
    const cleanJobId = jobId.trim();
    let job = getJob(cleanJobId);

    // Fallback: If cleanJobId wasn't found as a job ID, check if an episode identifier was passed as jobId
    if (!job && (cleanJobId.startsWith("ep_") || cleanJobId.startsWith("episode_") || cleanJobId.match(/^ep\d+$/i))) {
      const candidateJobs = getAllJobs();
      const activeCandidates = candidateJobs.filter((j) =>
        ["running", "queued", "processing", "recovering"].includes(j.status) &&
        String(j.episodeId) === cleanJobId &&
        (!hasSeriesId || String(j.seriesId) === seriesId.trim())
      );
      if (activeCandidates.length > 1) {
        return {
          status: 400,
          body: {
            success: false,
            status: "bad_request",
            error: `Ambiguous cancellation target: multiple active jobs match episode '${cleanJobId}'. Please specify seriesId.`,
            cancelledCount: 0,
            cancelledJobIds: [],
            cancelledJobs: [],
          },
        };
      }
      if (activeCandidates.length === 1) {
        job = activeCandidates[0];
      }
    }

    if (!job) {
      return {
        status: 404,
        body: {
          success: false,
          status: "not_found",
          error: `No active or queued job found for target #${cleanJobId}`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }

    // Strict Scope Validation: Validate supplied scope identifiers against authoritative job
    if (hasSeriesId && String(job.seriesId) !== seriesId.trim()) {
      return {
        status: 400,
        body: {
          success: false,
          status: "bad_request",
          error: `Job #${job.jobId} belongs to series '${job.seriesId}', which does not match requested series '${seriesId.trim()}'`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }
    if (hasEpisodeId && String(job.episodeId) !== episodeId.trim()) {
      return {
        status: 400,
        body: {
          success: false,
          status: "bad_request",
          error: `Job #${job.jobId} belongs to episode '${job.episodeId}', which does not match requested episode '${episodeId.trim()}'`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }

    // Terminal State Protection: Never cancel an already completed, failed, or cancelled job
    if (["completed", "failed", "partial"].includes(job.status)) {
      return {
        status: 409,
        body: {
          success: false,
          status: "conflict",
          error: `Cannot cancel job #${job.jobId} because it is already ${job.status}`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }
    if (job.status === "cancelled") {
      return {
        status: 409,
        body: {
          success: false,
          status: "conflict",
          error: `Job #${job.jobId} is already cancelled`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }

    // Only cancel FFmpeg and job after validating scope and terminal state
    cancelJobRenderProcess(job.jobId);
    const c = cancelJob(job.jobId);
    clearTransientJobApiKey(job.jobId);

    if (c) {
      cancelledJobs.push(serializeJobForList(c));
      cancelledJobIds.push(c.jobId);
    }

    return {
      status: 200,
      body: {
        success: true,
        status: "cancelled",
        cancelledCount: 1,
        count: 1,
        cancelledJobIds,
        cancelledJobs,
      },
    };
  }

  // Case 2: Scoped by episodeId and/or seriesId, or explicit Kill All
  const jobs = getAllJobs();
  const targetSeries = hasSeriesId ? seriesId.trim() : null;
  const targetEpisode = hasEpisodeId ? episodeId.trim() : null;

  // Ambiguity guard: If episodeId is given without seriesId and without all: true, check for ambiguous match across series
  if (targetEpisode && !targetSeries && !isKillAll) {
    const matchingActiveJobs = jobs.filter(
      (j) => ["running", "queued", "processing", "recovering"].includes(j.status) && String(j.episodeId) === targetEpisode
    );
    const seriesSet = new Set(matchingActiveJobs.map((j) => j.seriesId));
    if (seriesSet.size > 1) {
      return {
        status: 400,
        body: {
          success: false,
          status: "bad_request",
          error: `Ambiguous cancellation target: episode '${targetEpisode}' is active in multiple series (${Array.from(seriesSet).join(", ")}). Please specify seriesId.`,
          cancelledCount: 0,
          cancelledJobIds: [],
          cancelledJobs: [],
        },
      };
    }
  }

  for (const j of jobs) {
    if (["running", "queued", "processing", "recovering"].includes(j.status)) {
      if (targetEpisode && String(j.episodeId) !== targetEpisode) continue;
      if (targetSeries && String(j.seriesId) !== targetSeries) continue;

      cancelJobRenderProcess(j.jobId);
      const c = cancelJob(j.jobId);
      clearTransientJobApiKey(j.jobId);
      if (c) {
        cancelledJobs.push(serializeJobForList(c));
        cancelledJobIds.push(c.jobId);
      }
    }
  }

  // Clean up virtual lock if held for this episode and no worker is actively executing
  if (targetSeries && targetEpisode && !productionJobQueue.isWorkerExecutingForEpisode(targetSeries, targetEpisode)) {
    productionJobQueue.releaseEpisodeLock(targetSeries, targetEpisode, true);
  }

  if (cancelledJobIds.length === 0) {
    const targetDesc = targetEpisode ? `episode ${targetEpisode}` : (targetSeries ? `series ${targetSeries}` : "all");
    return {
      status: 200,
      body: {
        success: true,
        status: "already_stopped",
        alreadyStopped: true,
        message: `No active or queued job remaining for ${targetDesc}`,
        cancelledCount: 0,
        count: 0,
        cancelledJobIds: [],
        cancelledJobs: [],
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      status: "cancelled",
      cancelledCount: cancelledJobIds.length,
      count: cancelledJobIds.length,
      cancelledJobIds,
      cancelledJobs,
    },
  };
}

router.get("/concurrency", (req, res) => {
  try {
    return res.json({
      success: true,
      maxConcurrency: productionJobQueue.getMaxConcurrency(),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/concurrency", (req, res) => {
  try {
    const requested = req.body?.maxConcurrency ?? req.body?.episodeConcurrency ?? req.body?.concurrency;
    const parsed = Number(requested);
    if (!Number.isFinite(parsed) || parsed < 1) {
      return res.status(400).json({ success: false, error: "Invalid maxConcurrency (must be >= 1)" });
    }
    const effective = productionJobQueue.setMaxConcurrency(parsed);
    return res.json({
      success: true,
      maxConcurrency: effective,
    });
  } catch (err) {
    console.error("[Job Concurrency] Error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/cancel", (req, res) => {
  try {
    const outcome = executeJobCancellation(req.body || {});
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    console.error("[Job Cancel] Error:", err);
    return res.status(500).json({ success: false, status: "error", error: err.message, cancelledCount: 0, cancelledJobIds: [] });
  }
});

router.post("/kill", (req, res) => {
  try {
    const outcome = executeJobCancellation(req.body || {});
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    console.error("[Job Kill] Error:", err);
    return res.status(500).json({ success: false, status: "error", error: err.message, cancelledCount: 0, cancelledJobIds: [] });
  }
});

router.post("/:jobId/cancel", (req, res) => {
  try {
    const { jobId } = req.params;
    const outcome = executeJobCancellation({
      jobId,
      seriesId: req.body?.seriesId || req.query?.seriesId,
      episodeId: req.body?.episodeId || req.query?.episodeId,
    });
    if (!outcome.body.success) {
      return res.status(outcome.status).json(outcome.body);
    }
    const cancelledJob = outcome.body.cancelledJobs?.[0] || null;
    return res.status(200).json({
      success: true,
      status: "cancelled",
      cancelledCount: 1,
      cancelledJobIds: [jobId],
      message: `Job #${jobId} cancelled successfully`,
      job: cancelledJob,
      cancelledJobs: outcome.body.cancelledJobs,
    });
  } catch (err) {
    console.error("[Job Cancel] Error:", err);
    return res.status(500).json({ success: false, status: "error", error: err.message, cancelledCount: 0, cancelledJobIds: [] });
  }
});

router.executeJobCancellation = executeJobCancellation;
router.closeAllJobStreams = closeAllJobStreams;
router.resolveJobVideoPath = resolveJobVideoPath;

module.exports = router;

