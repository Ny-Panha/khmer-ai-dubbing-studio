const fs = require('fs');
const { extractAllGeminiKeys } = require('../geminiKeyManager');
const { extractAllOpenAIKeys, resolveTranslationProvider } = require('../openaiClientService');
const { isMuse4AIConfigured } = require('../muse4aiClientService');
const { runDubbingPipeline } = require('./dubbingPipeline');
const { runRepairBrokenSegmentsJob } = require('../repairBrokenService');
const { JOB_STATUS, productionJobQueue } = require('./productionJobQueue');

/**
 * In-memory transient store for per-job API keys submitted from the UI.
 * Keys are NEVER serialized into job manifest files or series.json on disk.
 */
const transientApiKeys = new Map();
const queuesWithCleanup = new WeakSet();

// The provider is fixed at dispatch so a queued translation cannot switch on retry.
function resolveJobTranslationProvider(requested, seriesProvider) {
  const choice = String(requested || '').trim().toLowerCase();
  return resolveTranslationProvider({ requestedProvider: !choice || choice === 'auto' ? seriesProvider : choice });
}

async function loadSeriesProviderFallback(seriesId, requestedProvider, projectsDir = null) {
  const choice = String(requestedProvider || '').trim().toLowerCase();
  if ((choice && choice !== 'auto') || !seriesId) return null;
  try {
    const { readSeriesManifestAsync } = require('../episodeService');
    const manifest = await readSeriesManifestAsync(seriesId, projectsDir ? { projectsDir } : {});
    return manifest?.translationProvider || null;
  } catch (_) {
    return null;
  }
}

function translationConfigError(provider, geminiKeys) {
  if (provider === 'muse4ai') return isMuse4AIConfigured() ? null : 'MUSE4AI_API_KEY មិនទាន់បានកំណត់ក្នុង backend/.env ទេ';
  if (provider === 'openai') return extractAllOpenAIKeys().length ? null : 'OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)';
  return geminiKeys?.length ? null : 'Gemini API Key មិនទាន់បានកំណត់ទេ';
}

function setTransientJobApiKey(jobId, apiKey) {
  if (!jobId || !apiKey || typeof apiKey !== 'string') return;
  const trimmed = apiKey.trim();
  if (trimmed) {
    transientApiKeys.set(jobId, trimmed);
  }
}

function getTransientJobApiKey(jobId) {
  if (!jobId) return null;
  return transientApiKeys.get(jobId) || null;
}

function clearTransientJobApiKey(jobId) {
  if (!jobId) return;
  transientApiKeys.delete(jobId);
}

function attachTransientKeyCleanup(queue) {
  if (!queue || !queue.events || queuesWithCleanup.has(queue)) return;
  queuesWithCleanup.add(queue);

  queue.events.on('job_change', ({ job }) => {
    if (!job || !job.jobId) return;
    if (
      job.status === JOB_STATUS.COMPLETED ||
      job.status === JOB_STATUS.PARTIAL ||
      job.status === JOB_STATUS.CANCELLED ||
      job.status === JOB_STATUS.FAILED
    ) {
      transientApiKeys.delete(job.jobId);
    }
  });
}

/**
 * Creates the canonical worker handler executed inside ProductionJobQueue slots.
 * Runs the 10-stage dubbing pipeline with full AbortSignal propagation.
 */
function createPipelineWorkerHandler(queue = productionJobQueue, deps = {}) {
  const executePipeline = deps.runDubbingPipeline || runDubbingPipeline;
  const executeRepairBroken = deps.runRepairBrokenSegmentsJob || runRepairBrokenSegmentsJob;
  const resolveKeys = deps.extractAllGeminiKeys || extractAllGeminiKeys;

  return async function pipelineWorker(job) {
    if (!job || !job.jobId) {
      const err = new Error('Invalid job payload passed to pipeline worker');
      err.nonRetryable = true;
      throw err;
    }

    const abortSignal = typeof queue.getJobSignal === 'function'
      ? queue.getJobSignal(job.jobId)
      : null;

    if (abortSignal?.aborted || job.status === JOB_STATUS.CANCELLED) {
      const abortErr = new Error('Pipeline execution was cancelled by user');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const cfg = job.config || {};

    if (job.mode === 'repair_broken' || cfg.isRepairBroken === true) {
      const transientKey = getTransientJobApiKey(job.jobId);
      const seriesProv = await loadSeriesProviderFallback(job.seriesId, cfg.translationProvider, deps.projectsDir);
      const repairProvider = resolveJobTranslationProvider(cfg.translationProvider, seriesProv);
      return await executeRepairBroken(job, {
        queue,
        signal: abortSignal,
        transientApiKey: transientKey,
        translationProvider: repairProvider,
        ...(deps.projectsDir ? { projectsDir: deps.projectsDir } : {}),
        ...(deps.baseUploadsDir ? { baseUploadsDir: deps.baseUploadsDir } : {}),
        ...(deps.aiClient ? { aiClient: deps.aiClient } : {}),
        ...(deps.translateBatchFn ? { translateBatchFn: deps.translateBatchFn } : {}),
        ...(deps.generateBatchTtsFn ? { generateBatchTtsFn: deps.generateBatchTtsFn } : {}),
        ...(deps.generateSingleTtsFn ? { generateSingleTtsFn: deps.generateSingleTtsFn } : {}),
        ...(deps.syncNarrationFn ? { syncNarrationFn: deps.syncNarrationFn } : {}),
      });
    }

    const videoPath = job.videoPath || cfg.videoPath;

    if (!videoPath || !fs.existsSync(videoPath)) {
      const err = new Error(`Video file not found: ${videoPath || 'missing videoPath'}`);
      err.nonRetryable = true;
      throw err;
    }

    const isOcrOnly = Boolean(cfg.ocrOnly || cfg.generationMode === 'ocr_only' || job.mode === 'ocr_only');
    const seriesProv = await loadSeriesProviderFallback(job.seriesId, cfg.translationProvider, deps.projectsDir);
    const translationProvider = resolveJobTranslationProvider(cfg.translationProvider, seriesProv);
    const transientKey = getTransientJobApiKey(job.jobId);
    const availableKeys = resolveKeys(transientKey);
    const configError = !isOcrOnly && translationConfigError(translationProvider, availableKeys);
    if (configError) {
      const err = new Error(configError);
      err.nonRetryable = true;
      throw err;
    }

    const retryAttempt = Number(job?.retryPolicy?.retryCount || 0);
    const requestedForce = Boolean(cfg.force || job.force || cfg.forceRegen);
    const requestedConfirmed = Boolean(cfg.confirmed || job.confirmed || requestedForce);
    const isFillMissing = Boolean(cfg.fillMissing || job.fillMissing);
    const overwriteEditedClips = !isFillMissing && (
      cfg.overwriteEditedClips !== undefined
        ? Boolean(cfg.overwriteEditedClips)
        : (job.overwriteEditedClips !== undefined ? Boolean(job.overwriteEditedClips) : requestedConfirmed)
    );
    const isAutoDeduplicate = cfg.autoDeduplicate !== undefined
      ? Boolean(cfg.autoDeduplicate)
      : (job.autoDeduplicate !== undefined ? Boolean(job.autoDeduplicate) : isFillMissing);
    // On auto-recovery retries (attempt >= 1), reuse Stage 3 OCR & Stage 4 ASR disk checkpoints
    // saved by earlier attempts instead of rescanning hundreds of frames from scratch.
    const effectiveForce = retryAttempt > 0 ? false : requestedForce;
    const forceFreshScan = isFillMissing && retryAttempt === 0;
    if (retryAttempt > 0 && requestedForce) {
      console.log(`[JobWorker] ♻️ Auto-retry attempt #${retryAttempt} for ${job.jobId}: clearing force=true to reuse cached OCR/ASR checkpoints.`);
    }

    const result = await executePipeline({
      videoPath,
      mode: job.mode || cfg.mode || 'dialogue',
      seriesId: job.seriesId || 'series_default',
      episodeId: job.episodeId || 'ep_1',
      apiKey: availableKeys && availableKeys.length > 0 ? availableKeys.join(',') : null,
      modelName: cfg.modelName || process.env.GEMINI_MODEL,
      translationProvider,
      customPrompt: cfg.customPrompt || '',
      narratorGender: cfg.narratorGender || 'male',
      seriesGlossary: cfg.seriesGlossary,
      genre: cfg.genre || 'auto',
      jobId: job.jobId,
      force: effectiveForce,
      forceRegen: effectiveForce,
      confirmed: requestedConfirmed,
      overwriteEditedClips,
      fillMissing: isFillMissing,
      autoDeduplicate: isAutoDeduplicate,
      forceFreshScan,
      ocrMode: cfg.ocrMode || job.ocrMode || null,
      ocrOnly: isOcrOnly,
      ocrRegion: cfg.ocrRegion || cfg.ocrZone || job.ocrRegion || job.ocrZone || null,
      signal: abortSignal,
    });

    return result;
  };
}

/**
 * Registers the default pipeline worker onto the queue idempotently.
 * Avoids overriding custom worker handlers injected by tests unless force=true.
 */
function ensurePipelineWorkerRegistered(queue = productionJobQueue, options = {}) {
  if (!queue) return false;
  attachTransientKeyCleanup(queue);

  if (options.force || !queue.workerHandler) {
    queue.registerWorkerHandler(createPipelineWorkerHandler(queue, options.deps));
    return true;
  }

  return false;
}

module.exports = {
  resolveJobTranslationProvider,
  translationConfigError,
  setTransientJobApiKey,
  getTransientJobApiKey,
  clearTransientJobApiKey,
  createPipelineWorkerHandler,
  ensurePipelineWorkerRegistered,
};

