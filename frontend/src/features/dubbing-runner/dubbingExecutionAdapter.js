/**
 * Shared Dubbing Execution Adapter:
 * Standardizes episode identity, options mapping, and step-result contract
 * across all 7 entry points (Single Generate, Single Regenerate, Run 1-by-1,
 * Repair, Run All 3, Re-TTS, Clean BGM).
 */

import { getTranslationProvider } from '../../utils/translationProvider.js';

export const STEP_STATUS = {
  COMPLETED: 'completed',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  REVIEW_NEEDED: 'review_needed',
};

export const TRANSLATE_CONCURRENCY_OPTIONS = [1, 2];
export const TRANSLATE_BATCH_EPISODE_CONCURRENCY = 1;
export const TRANSLATE_MAX_EPISODE_CONCURRENCY = 2;
export const TRANSLATE_CONCURRENCY_STORAGE_KEY = 'dragondub_translate_episode_concurrency';

export const VOICE_CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5, 6];
export const VOICE_BATCH_EPISODE_CONCURRENCY = 3;
export const VOICE_MAX_EPISODE_CONCURRENCY = 6;
export const VOICE_CONCURRENCY_STORAGE_KEY = 'dragondub_voice_episode_concurrency';
export const VOICE_RATE_LIMIT_PAUSE_MS = 30000;

export const AUTOFIT_CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5, 6];
export const AUTOFIT_BATCH_EPISODE_CONCURRENCY = 3;
export const AUTOFIT_MAX_EPISODE_CONCURRENCY = 6;
export const AUTOFIT_CONCURRENCY_STORAGE_KEY = 'dragondub_autofit_episode_concurrency';

export const CLEAN_BGM_CONCURRENCY_OPTIONS = [1];
export const CLEAN_BGM_BATCH_EPISODE_CONCURRENCY = 1;
export const CLEAN_BGM_MAX_EPISODE_CONCURRENCY = 1;
export const CLEAN_BGM_CONCURRENCY_STORAGE_KEY = 'dragondub_clean_bgm_episode_concurrency';

export const STEP_CONCURRENCY_CONFIG = Object.freeze({
  translate: Object.freeze({
    stepType: 'translate',
    label: '1. Script ខ្មែរ',
    shortLabel: 'Script',
    options: TRANSLATE_CONCURRENCY_OPTIONS,
    defaultValue: TRANSLATE_BATCH_EPISODE_CONCURRENCY,
    min: 1,
    max: TRANSLATE_MAX_EPISODE_CONCURRENCY,
    locked: false,
    storageKey: TRANSLATE_CONCURRENCY_STORAGE_KEY,
  }),
  voice: Object.freeze({
    stepType: 'voice',
    label: '2. សំឡេង AI',
    shortLabel: 'Voice',
    options: VOICE_CONCURRENCY_OPTIONS,
    defaultValue: VOICE_BATCH_EPISODE_CONCURRENCY,
    min: 1,
    max: VOICE_MAX_EPISODE_CONCURRENCY,
    locked: false,
    storageKey: VOICE_CONCURRENCY_STORAGE_KEY,
  }),
  autofit: Object.freeze({
    stepType: 'autofit',
    label: '3. Auto-Fit',
    shortLabel: 'Auto-Fit',
    options: AUTOFIT_CONCURRENCY_OPTIONS,
    defaultValue: AUTOFIT_BATCH_EPISODE_CONCURRENCY,
    min: 1,
    max: AUTOFIT_MAX_EPISODE_CONCURRENCY,
    locked: false,
    storageKey: AUTOFIT_CONCURRENCY_STORAGE_KEY,
  }),
  clean_bgm: Object.freeze({
    stepType: 'clean_bgm',
    label: '4. Clean BGM',
    shortLabel: 'Clean BGM',
    options: CLEAN_BGM_CONCURRENCY_OPTIONS,
    defaultValue: CLEAN_BGM_BATCH_EPISODE_CONCURRENCY,
    min: 1,
    max: CLEAN_BGM_MAX_EPISODE_CONCURRENCY,
    locked: true,
    storageKey: CLEAN_BGM_CONCURRENCY_STORAGE_KEY,
  }),
});

export const DEFAULT_STEP_CONCURRENCIES = Object.freeze({
  translate: TRANSLATE_BATCH_EPISODE_CONCURRENCY,
  voice: VOICE_BATCH_EPISODE_CONCURRENCY,
  autofit: AUTOFIT_BATCH_EPISODE_CONCURRENCY,
  clean_bgm: CLEAN_BGM_BATCH_EPISODE_CONCURRENCY,
});

export function getStepConcurrencyConfig(stepType) {
  return STEP_CONCURRENCY_CONFIG[stepType] || null;
}

export function normalizeStepConcurrencyOption(stepType, value) {
  const cfg = getStepConcurrencyConfig(stepType);
  if (!cfg) return 1;
  if (cfg.locked) return cfg.defaultValue;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return cfg.defaultValue;
  const rounded = Math.floor(parsed);
  if (cfg.options.includes(rounded)) return rounded;
  return cfg.defaultValue;
}

export function readPersistedStepConcurrency(stepType, storage = null) {
  const cfg = getStepConcurrencyConfig(stepType);
  if (!cfg) return 1;
  if (cfg.locked) return cfg.defaultValue;
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store || typeof store.getItem !== 'function') return cfg.defaultValue;
    const raw = store.getItem(cfg.storageKey);
    if (raw === null || raw === undefined || raw === '') return cfg.defaultValue;
    return normalizeStepConcurrencyOption(stepType, raw);
  } catch (_) {
    return cfg.defaultValue;
  }
}

export function writePersistedStepConcurrency(stepType, value, storage = null) {
  const cfg = getStepConcurrencyConfig(stepType);
  const normalized = normalizeStepConcurrencyOption(stepType, value);
  if (!cfg || cfg.locked) return normalized;
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    if (store && typeof store.setItem === 'function') {
      store.setItem(cfg.storageKey, String(normalized));
    }
  } catch (_) {
    // Ignore storage errors (private browsing / quota exceeded)
  }
  return normalized;
}

export function readAllPersistedStepConcurrencies(storage = null) {
  return {
    translate: readPersistedStepConcurrency('translate', storage),
    voice: readPersistedStepConcurrency('voice', storage),
    autofit: readPersistedStepConcurrency('autofit', storage),
    clean_bgm: readPersistedStepConcurrency('clean_bgm', storage),
  };
}

export function normalizeVoiceConcurrencyOption(value) {
  return normalizeStepConcurrencyOption('voice', value);
}

export function readPersistedVoiceConcurrency(storage = null) {
  return readPersistedStepConcurrency('voice', storage);
}

export function writePersistedVoiceConcurrency(value, storage = null) {
  return writePersistedStepConcurrency('voice', value, storage);
}

export function resolveEpisodeConcurrency(stepType, options = {}) {
  const cfg = getStepConcurrencyConfig(stepType);
  if (!cfg) return 1;
  if (cfg.locked) return cfg.defaultValue;
  const requested = options?.episodeConcurrency;
  if (requested === undefined || requested === null || requested === '') {
    return cfg.defaultValue;
  }
  const parsed = Number(requested);
  return Number.isFinite(parsed)
    ? Math.max(cfg.min, Math.min(cfg.max, Math.floor(parsed)))
    : cfg.defaultValue;
}

/**
 * Normalizes options for any step into a canonical execution payload.
 *
 * @param {object} ep - Episode object
 * @param {string} stepType - 'translate' | 'voice' | 'clean_bgm' | 'autofit' | 'all3' | 'repair'
 * @param {object} options - Input options from UI or runner
 * @param {object} context - Context containing activeSeries and seriesId
 * @returns {object} Canonical execution options
 */
export function normalizeDubbingOptions(ep, stepType, options = {}, context = {}) {
  const activeSeries = context.activeSeries || null;
  const seriesId = context.seriesId || ep?.seriesId || activeSeries?.id || 'drama_project';
  const episodeId = ep?.id || 'ep_1';

  const videoRef = ep?.videoPath || ep?.sourceVideoPath || ep?.videoFile ||
    (typeof ep?.video === 'string' ? ep.video : ep?.video?.videoPath) ||
    ep?.video?.videoUrl || ep?.videoUrl || '';
  const videoId = ep?.videoId || ep?.video?.videoId || videoRef;

  // Determine generation mode: 'standard' (10-Step Full), 'fast_ocr', or 'ocr_only' (.SRT only) without silent fallback
  const rawGenMode = options.ocrOnly ? 'ocr_only' : (options.generationMode || options.pipelineMode);
  const epSavedGenMode = ep?.generationMode || ep?.scriptData?.generationMode;
  const generationMode = rawGenMode === 'ocr_only'
    ? 'ocr_only'
    : (rawGenMode === 'fast_ocr'
      ? 'fast_ocr'
      : (rawGenMode === 'standard'
        ? 'standard'
        : (['standard', 'fast_ocr', 'ocr_only'].includes(epSavedGenMode) ? epSavedGenMode : 'standard')));
  const pipelineMode = generationMode;
  const ocrOnly = Boolean(options.ocrOnly || generationMode === 'ocr_only');

  // Determine dubbing mode: 'dialogue' or 'recap'
  const rawDubbingMode = options.dubbingMode || ep?.scriptData?.mode;
  const dubbingMode = rawDubbingMode === 'recap' ? 'recap' : 'dialogue';

  // Effective mode for backend pipeline (ocrOnly runs 10-step OCR+ASR+Reconcile, stopping before Stage 6 translate)
  const mode = ocrOnly
    ? (dubbingMode === 'recap' ? 'recap' : 'dialogue')
    : (dubbingMode === 'recap'
      ? 'recap'
      : (generationMode === 'fast_ocr' ? 'fast_ocr' : 'dialogue'));

  const recapStyle = options.recapStyle || ep?.scriptData?.recapStyle || 'story_recap';
  const genre = options.genre || ep?.scriptData?.genre || ep?.scriptData?.detectedGenre || activeSeries?.genre || 'auto';
  const narratorGender = options.narratorGender || 'male';
  const customPrompt = options.customPrompt || options.customDirection || '';
  const translationProvider = options.translationProvider || getTranslationProvider(activeSeries, seriesId);

  const force = Boolean(options.force || options.forceRegen);
  const confirmed = Boolean(options.force || options.confirmed || options.forceRegen);
  const fillMissing = Boolean(options.fillMissing);
  const overwriteEditedClips = !fillMissing && Boolean(
    options.overwriteEditedClips !== undefined
      ? options.overwriteEditedClips
      : (force || confirmed)
  );
  const autoDeduplicate = options.autoDeduplicate !== undefined
    ? Boolean(options.autoDeduplicate)
    : fillMissing;

  // Authoritative character voices & settings for TTS
  const voiceId = options.voiceId || ep?.voiceSettings?.voiceId || activeSeries?.voiceSettings?.voiceId || 'km-KH-PisethNeural';
  const speed = options.speed || ep?.voiceSettings?.speed || 'normal';

  // Clean BGM separation speed preset: 'turbo' (default 3x-4x multi-core Demucs) | 'ffmpeg_fast' (5s instant) | 'studio' | 'fight_sfx'
  const rawSepPreset = options.separationPreset || ep?.separationPreset || 'turbo';
  const separationPreset = ['turbo', 'studio', 'ffmpeg_fast', 'fight_sfx'].includes(String(rawSepPreset).toLowerCase())
    ? String(rawSepPreset).toLowerCase()
    : 'turbo';
  const rawCleanBgmMode = String(options.cleanBgmMode || 'smart').trim().toLowerCase();
  const cleanBgmMode = separationPreset === 'fight_sfx'
    ? 'full'
    : (rawCleanBgmMode === 'full' ? 'full' : 'smart');

  // Build merged speakerMap with strict priority:
  // 1. Explicit options.speakerMap
  // 2. Episode speakerRegistry
  // 3. Series glossary characters
  const speakerMap = { ...(options.speakerMap || {}) };
  const seriesChars = Array.isArray(activeSeries?.glossary?.characters) ? activeSeries.glossary.characters : [];
  seriesChars.forEach((c) => {
    const k = c.id || c.speakerId || c.name;
    const v = c.voiceId || c.khmerVoiceId;
    if (k && v && !speakerMap[k]) speakerMap[k] = v;
    if (c.khmerName && v && !speakerMap[c.khmerName]) speakerMap[c.khmerName] = v;
  });

  const spkReg = ep?.speakerRegistry || ep?.scriptData?.speakerRegistry || {};
  Object.values(spkReg).forEach((spk) => {
    const v = spk.voiceId || spk.khmerVoiceId;
    if (v) {
      if (spk.id) speakerMap[spk.id] = v;
      if (spk.name && spk.name !== 'តួអង្គ' && String(spk.name).toLowerCase() !== 'speaker') {
        speakerMap[spk.name] = v;
      }
      if (spk.speakerName) speakerMap[spk.speakerName] = v;
    }
  });

  return {
    seriesId,
    episodeId,
    videoId,
    videoPath: videoRef,
    generationMode,
    pipelineMode,
    ocrOnly,
    dubbingMode,
    mode,
    recapStyle,
    genre,
    narratorGender,
    translationProvider,
    customPrompt,
    customDirection: customPrompt,
    force,
    forceRegen: force,
    confirmed,
    overwriteEditedClips,
    fillMissing,
    autoDeduplicate,
    voiceId,
    speed,
    speakerMap,
    separationPreset,
    cleanBgmMode,
    seriesGlossary: options.seriesGlossary || activeSeries?.glossary,
  };
}

/**
 * Standardizes step execution result contract.
 *
 * @param {object} params
 * @returns {object} Canonical step result object
 */
export function createStepResult({
  status = STEP_STATUS.COMPLETED,
  data = null,
  error = null,
  jobId = null,
  reason = null,
  count = 0,
  ...extra
} = {}) {
  const isSuccess = status === STEP_STATUS.COMPLETED || status === STEP_STATUS.SKIPPED;
  return {
    ...extra,
    success: isSuccess,
    status,
    completed: status === STEP_STATUS.COMPLETED,
    skipped: status === STEP_STATUS.SKIPPED,
    failed: status === STEP_STATUS.FAILED,
    cancelled: status === STEP_STATUS.CANCELLED,
    reviewNeeded: status === STEP_STATUS.REVIEW_NEEDED,
    data,
    error: error ? (error.message || String(error)) : null,
    jobId,
    reason,
    count,
  };
}

const TRANSIENT_RUNNER_ERROR_RE = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|429|500|502|503|504|timeout|timed out|temporarily unreachable|Failed to fetch|network|ended unexpectedly|temporarily interrupted/i;
const EDGE_RATE_LIMIT_OR_503_RE = /\b429\b|\b503\b|TTS_RATE_LIMIT|TTS_BUSY|TTS_EMPTY_STREAM|too many requests|rate limit|service unavailable/i;
const SYSTEMIC_BACKEND_DOWN_RE = /ECONNREFUSED|Failed to fetch|temporarily unreachable|NetworkError/i;

export function isTransientRunnerError(errOrText) {
  const text = typeof errOrText === 'string'
    ? errOrText
    : String(errOrText?.message || errOrText || '');
  return Boolean(text && TRANSIENT_RUNNER_ERROR_RE.test(text));
}

export function isEdgeRateLimitOr503Error(errOrText) {
  if (!errOrText) return false;
  if (typeof errOrText === 'object') {
    const status = Number(errOrText.status || errOrText.statusCode || 0);
    const code = String(errOrText.code || errOrText.data?.code || '').toUpperCase();
    if (status === 429 || status === 503 || code === 'TTS_RATE_LIMIT' || code === 'TTS_BUSY') {
      return true;
    }
  }
  const text = typeof errOrText === 'string'
    ? errOrText
    : String(errOrText?.message || errOrText?.error || errOrText || '');
  return Boolean(text && EDGE_RATE_LIMIT_OR_503_RE.test(text));
}

export function isSystemicBackendDownError(errOrText) {
  const text = typeof errOrText === 'string'
    ? errOrText
    : String(errOrText?.message || errOrText || '');
  return Boolean(text && SYSTEMIC_BACKEND_DOWN_RE.test(text));
}

/**
 * Decides how `runSequentialStep` should proceed after a single episode finishes.
 * - Returns `'abort'` when explicitly cancelled/stopped by user.
 * - Returns `'continue_review'` when an episode returns REVIEW_NEEDED on steps that support continuing
 *   (`translate`, `repair`, `voice`, `autofit`).
 * - Returns `'continue_failed'` for recoverable Auto-Fit/Clean BGM errors or opted-in transient
 *   translation/voice failures so remaining queued episodes can keep running.
 * - Returns `'halt_failed'` for fatal errors on other steps, or `'completed'` on success/skip.
 */
export function resolveSequentialStepContinuation(stepType, stepResult, aborted = false, opts = {}) {
  if (
    aborted ||
    stepResult?.aborted ||
    stepResult?.cancelled ||
    stepResult?.status === STEP_STATUS.CANCELLED ||
    stepResult?.status === 'cancelled'
  ) {
    return 'abort';
  }
  if (
    stepResult?.reviewNeeded &&
    (stepType === 'translate' || stepType === 'repair' || stepType === 'voice' || stepType === 'autofit' || stepType === 'all3')
  ) {
    return 'continue_review';
  }
  if ((stepType === 'translate' || stepType === 'voice') && opts?.continueTransientFailure) {
    const consecutiveBackendDown = Number(opts?.consecutiveBackendDown || 0);
    return consecutiveBackendDown >= 3 ? 'halt_failed' : 'continue_failed';
  }
  if (stepResult && !stepResult.success && !stepResult.skipped) {
    if (stepType === 'autofit' || stepType === 'clean_bgm') {
      const consecutiveBackendDown = Number(opts?.consecutiveBackendDown || 0);
      return consecutiveBackendDown >= 3 ? 'halt_failed' : 'continue_failed';
    }
    return 'halt_failed';
  }
  return 'completed';
}

function formatReviewCuePreview(reviewCues, maxItems = 4) {
  if (!Array.isArray(reviewCues) || reviewCues.length === 0) return '';
  const shown = reviewCues
    .slice(0, maxItems)
    .map((c) => {
      if (c && typeof c === 'object') {
        const idLabel = c.id !== undefined && c.id !== null ? `#${c.id}` : '';
        const reasons = Array.isArray(c.reasons) && c.reasons.length > 0 ? ` ${c.reasons.join('+')}` : '';
        return `${idLabel}${reasons}`.trim();
      }
      return `#${c}`;
    })
    .filter(Boolean);
  if (shown.length === 0) return '';
  const extra = reviewCues.length > maxItems ? `, +${reviewCues.length - maxItems}` : '';
  return `${shown.join(', ')}${extra}`;
}

/**
 * Classifies a Voice step `REVIEW_NEEDED` result so logs/UI never falsely claim
 * "Re-TTS ឃ្លាដែលខ្វះ" when 100% of TTS clips succeeded and only slot-fit review is required.
 */
export function classifyVoiceReviewResult(stepResult) {
  const data = stepResult?.data && typeof stepResult.data === 'object' ? stepResult.data : {};
  const failedCount = Number(data.failedCount || 0);
  const reviewCues = Array.isArray(data.reviewCues)
    ? data.reviewCues
    : (Array.isArray(data.autoFitRuntime?.reviewCues) ? data.autoFitRuntime.reviewCues : []);
  const tooLongCount = Number(data.tooLongCount ?? data.autoFitRuntime?.tooLongCount ?? 0);
  const slotCount = reviewCues.length || tooLongCount;
  const hasSlotReview = slotCount > 0 || (Boolean(data.placementChecked) && failedCount === 0);
  const cuePreview = formatReviewCuePreview(reviewCues);

  if (failedCount > 0 && hasSlotReview) {
    return {
      kind: 'mixed',
      failedCount,
      slotCount,
      cuePreview,
      actionLabel: 'Re-TTS ឃ្លាបរាជ័យ និងពិនិត្យឃ្លាលើស slot',
      detailText: `បរាជ័យ ${failedCount} ឃ្លា • លើស slot ${slotCount} ឃ្លា${cuePreview ? ` (${cuePreview})` : ''}`,
    };
  }
  if (hasSlotReview) {
    return {
      kind: 'slot_review',
      failedCount: 0,
      slotCount,
      cuePreview,
      actionLabel: 'ពិនិត្យសំឡេងលើស slot',
      detailText: slotCount > 0
        ? `${slotCount} ឃ្លា${cuePreview ? `: ${cuePreview}` : ''}`
        : String(data.summaryMessage || stepResult?.error || 'លើសប្រវែង slot'),
    };
  }
  return {
    kind: 'missing_tts',
    failedCount,
    slotCount: 0,
    cuePreview: '',
    actionLabel: 'Re-TTS ឃ្លាដែលខ្វះ',
    detailText: failedCount > 0 ? `${failedCount} ឃ្លាបរាជ័យ` : String(stepResult?.error || ''),
  };
}

export function formatRunnerReviewLog(stepType, epLabel, stepResult) {
  if (stepType === 'voice') {
    const info = classifyVoiceReviewResult(stepResult);
    if (info.kind === 'slot_review') {
      return `[1-by-1 Runner] ⚠️ [${epLabel}] សំឡេង TTS រួចរាល់ តែមានឃ្លាត្រូវការ ${info.actionLabel}${info.detailText ? ` (${info.detailText})` : ''} — បន្តទៅភាគបន្ទាប់...`;
    }
    return `[1-by-1 Runner] ⚠️ [${epLabel}] មានឃ្លាត្រូវការ ${info.actionLabel}${info.detailText ? ` (${info.detailText})` : ''} — បន្តទៅភាគបន្ទាប់...`;
  }
  const actionLabel = stepType === 'autofit' ? 'ពិនិត្យ Auto-Fit ឃ្លាលើស' : 'ជួសជុល';
  const detail = stepResult?.error ? ` (${stepResult.error})` : '';
  return `[1-by-1 Runner] ⚠️ [${epLabel}] មានឃ្លាត្រូវការ ${actionLabel}${detail} — បន្តទៅភាគបន្ទាប់...`;
}

export function resolveRunnerReviewSummaryLabel(stepType, reviewKinds = null) {
  if (stepType === 'voice') {
    const kinds = reviewKinds instanceof Set ? reviewKinds : new Set(Array.isArray(reviewKinds) ? reviewKinds : []);
    if (kinds.size > 0 && !kinds.has('missing_tts') && !kinds.has('mixed')) {
      return 'ពិនិត្យសំឡេងលើស slot';
    }
    if (kinds.has('slot_review') || kinds.has('mixed')) {
      return 'Re-TTS ឃ្លាខ្វះ / ពិនិត្យឃ្លាលើស slot';
    }
    return 'Re-TTS ឃ្លាដែលខ្វះ';
  }
  return stepType === 'autofit' ? 'ពិនិត្យ Auto-Fit ឃ្លាលើស' : 'ចុច "ជួសជុល"';
}
