const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Type } = require('@google/genai');
const {
  GENERATION_MODES,
  formatSecondsToTimecode,
  validateStrictSourceCueMapping,
} = require('../pipelineTypes');
const {
  isAuthOrInvalidKeyError,
  isQuotaOrRateLimitError,
  GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
} = require('../../geminiKeyManager');
const { isFlashLiteModel } = require('../../geminiModelCatalog');
const { geminiQuotaTracker } = require('../../geminiQuotaTracker');
const {
  resolveOpenAIPrimaryModel,
  resolveOpenAICascadeModels,
} = require('../../openaiClientService');
const {
  shouldSkipNonSpeechTts,
  EXPRESSIVE_KHMER_DUBBING_RULES,
  KHMER_SEMANTIC_FIDELITY_RULES,
  KHMER_PRONOUN_MATRIX_RULES,
  inferEpisodeRelationshipContext,
  ENGLISH_BRAND_AND_PINYIN_NAME_RULES,
  KHMER_TRANSLATION_POLICY_VERSION,
  isGrandparentPronounMeta,
  hasLockedGrandparentRelationship,
  isSuspiciouslyShortKhmerTranslation,
  validateKhmerTranslationQuality,
  findDisallowedLatinWords,
} = require('../../../utils/translationQuality');
const {
  toSpacedAsciiPinyin,
  hasChineseCharacters,
} = require('../../../utils/pinyinSpeakerUtils');
const {
  isPlaceholderSpeakerName,
  isGenericSpeakerName,
  isEpisodicRoleSpeakerName,
  normalizeRelationships,
} = require('../../../models/speakerRegistry');
const {
  normalizeGenre,
} = require('../../../utils/dramaGenreUtils');
const {
  DRAMA_DUBBING_SYSTEM_PROMPT,
  computeHardKhmerCharBudget,
  detectBookishKhmerIssues,
  formatBookishRepairFeedback,
} = require('../../../utils/dubbingPromptRules');
const {
  getTranslationCacheKey,
  getCachedTranslation,
  setCachedTranslation,
  STAGE6_CASCADE_MODELS,
  sanitizeStage6ErrorMsg,
  isModelNotFoundError,
  isAbortLikeError,
  createStage6AbortError,
  isPlaceholderTranslationText,
  cleanKhmerSpokenText,
  cleanKhmerDialogueText,
  condenseKhmerDialogue,
  computeKhmerSimilarity,
  detectDuplicateTranslations,
  detectDramaGenre,
  getGenrePromptGuidelines,
  deriveVoiceFromGender,
  buildSafeSpeakerId,
  createCanonicalSegment,
  hasManualTextOverride,
  applyTranslatedSegmentResult,
  enforceEpisodeCharacterConsistency,
  enforceFastOcrCharacterConsistency,
  splitLongDialogueSegment,
  isTimeoutLikeError,
  buildStage6OrderedModels,
  parseJsonResponseText,
  extractSegmentsFromParsedResponse,
  resolveBatchTranslationMatches,
  applyBatchTranslations,
  MAX_TTS_FIT_SPEED,
  countInternalPauseStops,
  computeMaxFitKhmerChars,
  getSegmentEffectiveDuration,
  computeKhmerSlotBudget,
  buildRetrySegmentPayload,
  clearRescuedSegmentFailureState,
  extractSingleLineRescueCandidate,
} = require('./stage6PromptAndConsistency');
const {
  classifyTextEvent,
  isIntroductionCategory,
  areContinuousIntroductionEvents,
  computeChineseCharSimilarity,
} = require('../../../utils/textEventClassifier');
const {
  mergeMissingSegments,
  deduplicateMergedSegmentsSync,
  deduplicateMergedSegments,
  mergeAndDeduplicateScriptSegments,
} = require('../scriptMergeAndDedup');

const STAGE6_BATCH_TIMEOUT_MS = Number(process.env.STAGE6_BATCH_TIMEOUT_MS) || 22000;
const STAGE6_RESCUE_TIMEOUT_MS = Number(process.env.STAGE6_RESCUE_TIMEOUT_MS) || 18000;
const STAGE6_BATCH_TOTAL_BUDGET_MS = Number(process.env.STAGE6_BATCH_TOTAL_BUDGET_MS) || 75000;
const STAGE6_RECOVERY_TOTAL_BUDGET_MS = Number(process.env.STAGE6_RECOVERY_TOTAL_BUDGET_MS) || 60000;
const STAGE6_TRANSIENT_BACKOFF_MS = [400, 800, 1500];
const STAGE6_FAST_MODEL_CACHE_TTL_MS = 10 * 60 * 1000;
const STAGE6_FAST_OCR_STRONG_TIMEOUT_CAP_MS = 10000;

let lastSuccessfulStage6FastModel = null;
const modelsRejectingStage6Thinking = new Set();

function resetStage6ModelCache() {
  lastSuccessfulStage6FastModel = null;
  modelsRejectingStage6Thinking.clear();
}

function shouldDisableStage6Thinking(aiClient, modelName) {
  if (!aiClient || aiClient.isOpenAI || aiClient.provider === 'openai') return false;
  const clean = String(modelName || '').trim().toLowerCase();
  if (!clean || clean === 'unknown') return false;
  if (modelsRejectingStage6Thinking.has(clean)) return false;
  if (!clean.includes('gemini')) return false;
  if (/\bpro\b|transcribe/.test(clean)) return false;
  return true;
}

function isThinkingConfigUnsupportedError(err) {
  const status = Number(err?.status || err?.statusCode || err?.error?.code);
  if (status === 400) return true;
  const errStatus = String(err?.error?.status || err?.code || '').toUpperCase();
  if (errStatus === 'INVALID_ARGUMENT') return true;
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('invalid_argument') ||
    msg.includes('invalid argument') ||
    /\b400\b/.test(msg)
  );
}

function isStage6UnavailableError(err) {
  const status = Number(err?.status || err?.statusCode);
  const message = String(err?.message || err || '');
  return status === 503 || /\b503\b|service unavailable|high demand|overloaded/i.test(message);
}

function isStage6DeadlineError(err) {
  const status = Number(err?.status || err?.statusCode);
  const message = String(err?.message || err || '');
  return status === 408 || status === 504 ||
    err?.name === 'TimeoutError' ||
    err?.code === 'ETIMEDOUT' ||
    /deadline_exceeded|deadline expired|gateway timeout|timed out|timeout|etimedout/i.test(message);
}

function sleepWithAbort(ms, signal, abortMessage = 'Stage 6 aborted during backoff sleep') {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createStage6AbortError(abortMessage));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createStage6AbortError(abortMessage));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

const STAGE6_BATCH_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    summary: { type: Type.STRING },
    detectedGenre: { type: Type.STRING },
    castRegistry: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          speakerId: { type: Type.STRING },
          speakerLabelKh: { type: Type.STRING },
          voiceGender: { type: Type.STRING },
          roleArchetype: { type: Type.STRING },
          selfPronounKh: { type: Type.STRING },
          addressPronounKh: { type: Type.STRING },
        },
      },
    },
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          index: { type: Type.INTEGER },
          segmentId: { type: Type.INTEGER },
          sourceCueId: { type: Type.STRING },
          sourceChinese: { type: Type.STRING },
          speakerId: { type: Type.STRING },
          speaker: { type: Type.STRING },
          gender: { type: Type.STRING },
          voiceGender: { type: Type.STRING },
          addressee: { type: Type.STRING },
          relationshipType: { type: Type.STRING },
          pronounPair: {
            type: Type.OBJECT,
            properties: {
              self: { type: Type.STRING },
              other: { type: Type.STRING },
            },
          },
          khmerText: { type: Type.STRING },
        },
        required: ['index', 'khmerText'],
      },
    },
  },
  required: ['segments'],
};

const STAGE6_RETRY_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          index: { type: Type.INTEGER },
          segmentId: { type: Type.INTEGER },
          sourceCueId: { type: Type.STRING },
          speaker: { type: Type.STRING },
          gender: { type: Type.STRING },
          addressee: { type: Type.STRING },
          relationshipType: { type: Type.STRING },
          pronounPair: {
            type: Type.OBJECT,
            properties: {
              self: { type: Type.STRING },
              other: { type: Type.STRING },
            },
          },
          khmerText: { type: Type.STRING },
        },
        required: ['index', 'khmerText'],
      },
    },
  },
  required: ['segments'],
};

const STAGE6_SINGLE_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    speaker: { type: Type.STRING },
    gender: { type: Type.STRING },
    khmerText: { type: Type.STRING },
  },
  required: ['khmerText'],
};

/**
 * Race an AI generateContent call against a hard deadline + AbortController + optional external AbortSignal
 * so a hung model endpoint (silent stall) aborts its underlying HTTP fetch & key-pool loop immediately,
 * records 504 telemetry in geminiQuotaTracker, and cascades cleanly without freezing for 3-5 minutes.
 */
async function callStage6GenerateWithTimeout(aiClient, args, {
  timeoutMs = STAGE6_BATCH_TIMEOUT_MS,
  modelName = args?.model || 'unknown',
  signal = null,
} = {}) {
  if (signal?.aborted) {
    throw createStage6AbortError(`Stage 6 aborted before calling '${modelName}'`);
  }
  const safeTimeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : STAGE6_BATCH_TIMEOUT_MS;
  const callAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  let onAbort = null;
  let timedOut = false;
  let timeoutErrRef = null;
  try {
    const baseConfig = args && typeof args === 'object' && args.config && typeof args.config === 'object'
      ? args.config
      : {};
    const useZeroThinking = shouldDisableStage6Thinking(aiClient, modelName) && !baseConfig.thinkingConfig;
    const effectiveConfig = {
      ...baseConfig,
      ...(useZeroThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      ...(callAbortController ? { abortSignal: callAbortController.signal } : {}),
      ...(aiClient?.isOpenAI ? { timeoutMs: safeTimeoutMs } : {}),
      ...(!aiClient?.isOpenAI && !baseConfig.safetySettings
        ? { safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE }
        : {}),
    };
    const effectiveArgs =
      args && typeof args === 'object'
        ? { ...args, config: effectiveConfig }
        : args;

    const reqPromise = Promise.resolve()
      .then(() => aiClient.models.generateContent(effectiveArgs))
      .catch(async (err) => {
        if (timedOut && !signal?.aborted && timeoutErrRef) {
          throw timeoutErrRef;
        }
        if (useZeroThinking && isThinkingConfigUnsupportedError(err) && !signal?.aborted && !timedOut) {
          const cleanModel = String(modelName || '').trim().toLowerCase();
          if (cleanModel) {
            modelsRejectingStage6Thinking.add(cleanModel);
          }
          const { thinkingConfig: _dropThinking, ...fallbackConfig } = effectiveConfig;
          return await aiClient.models.generateContent({ ...effectiveArgs, config: fallbackConfig });
        }
        throw err;
      });
    // Prevent unhandledRejection if the underlying request rejects after timeout wins Promise.race
    reqPromise.catch(() => {});

    const racePromises = [
      reqPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const timeoutSecLabel = safeTimeoutMs >= 1000
            ? `${Math.max(1, Math.round(safeTimeoutMs / 1000))}s`
            : `${Math.max(1, Math.round(safeTimeoutMs))}ms`;
          const timeoutErr = new Error(`Timeout: Stage 6 request on '${modelName}' exceeded ${timeoutSecLabel} deadline`);
          timeoutErr.name = 'TimeoutError';
          timeoutErr.status = 504;
          timeoutErr.statusCode = 504;
          timeoutErrRef = timeoutErr;
          if (callAbortController && !callAbortController.signal.aborted) {
            try { callAbortController.abort(timeoutErr); } catch (_) {}
          }
          if (!aiClient?.isOpenAI && modelName && modelName !== 'unknown') {
            try {
              geminiQuotaTracker.recordModelProbeStatus(modelName, {
                statusCode: 504,
                message: timeoutErr.message,
                latencyMs: safeTimeoutMs,
              });
            } catch (_) {}
          }
          reject(timeoutErr);
        }, safeTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ];
    if (signal && typeof signal.addEventListener === 'function') {
      racePromises.push(
        new Promise((_, reject) => {
          onAbort = () => {
            if (callAbortController && !callAbortController.signal.aborted) {
              try { callAbortController.abort(); } catch (_) {}
            }
            reject(createStage6AbortError(`Stage 6 aborted while waiting for '${modelName}'`));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      );
    }
    return await Promise.race(racePromises);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function buildStage6SeriesGlossaryPrompt(seriesGlossary = {}) {
  let out = '';
  const glossaryEntriesByKey = new Map();
  const registerGlossaryChar = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const rawPrimary = String(entry.pinyinName || entry.name || entry.speakerName || entry.khmerName || '').trim();
    if (!rawPrimary || isPlaceholderSpeakerName(rawPrimary) || isGenericSpeakerName(rawPrimary) || isEpisodicRoleSpeakerName(rawPrimary)) return;
    const canonicalPinyin = toSpacedAsciiPinyin(rawPrimary);
    if (!canonicalPinyin || isPlaceholderSpeakerName(canonicalPinyin)) return;
    const mapKey = canonicalPinyin.toLowerCase();
    const existing = glossaryEntriesByKey.get(mapKey) || { canonical: canonicalPinyin, aliases: new Set() };
    const candidateAliases = [
      entry.chineseName,
      entry.chineseAlias,
      entry.name,
      entry.speakerName,
      ...(Array.isArray(entry.aliases) ? entry.aliases : []),
    ];
    for (const al of candidateAliases) {
      const cleanAl = String(al || '').trim();
      if (cleanAl && cleanAl !== canonicalPinyin && !isPlaceholderSpeakerName(cleanAl)) {
        existing.aliases.add(cleanAl);
      }
    }
    glossaryEntriesByKey.set(mapKey, existing);
  };
  if (Array.isArray(seriesGlossary?.characters)) {
    seriesGlossary.characters.forEach(registerGlossaryChar);
  }
  if (seriesGlossary?.seriesSpeakerMap && typeof seriesGlossary.seriesSpeakerMap === 'object') {
    Object.values(seriesGlossary.seriesSpeakerMap).forEach(registerGlossaryChar);
  }
  if (glossaryEntriesByKey.size > 0) {
    const charNames = Array.from(glossaryEntriesByKey.values())
      .map(({ canonical, aliases }) => {
        const cnAliases = [...aliases].filter((a) => hasChineseCharacters(a));
        return cnAliases.length > 0
          ? `${cnAliases.join('/')} -> "${canonical}"`
          : `"${canonical}"`;
      })
      .join(', ');
    out += `\n[SERIES CHARACTER GLOSSARY (LOCKED PINYIN — USE EXACTLY ACROSS ALL EPISODES)]: ${charNames}`;
  }
  if (seriesGlossary?.terms?.length > 0) {
    const termList = seriesGlossary.terms
      .map((t) => `${t.term || t.key}${t.khmer ? ` -> "${t.khmer}"` : ''}`)
      .join(', ');
    out += `\n[SERIES TERMS GLOSSARY]: ${termList}`;
  }
  const normalizedRels = normalizeRelationships(seriesGlossary?.relationships || []);
  if (normalizedRels.length > 0) {
    const relList = normalizedRels
      .slice(0, 25)
      .map((r) => {
        const rev = (r.reverseSelfKh || r.reverseOtherKh)
          ? ` (rev: ${r.reverseSelfKh || '?'}/${r.reverseOtherKh || '?'})`
          : '';
        return `${r.from} -> ${r.to} [${r.relationshipType}: ${r.selfKh || '?'}/${r.otherKh || '?'}]${rev}`;
      })
      .join('; ');
    out += `\n[SERIES RELATIONSHIP PRONOUN LOCKS]: ${relList}`;
  }
  return out;
}

const { spokenKhmerIssue } = require('../spokenKhmer');

function buildSingleLineRescueFeedback(qualityRes = null, candidateKhmer = '', sourceChinese = '', speaker = {}) {
  if (!qualityRes || qualityRes.valid) return '';
  const code = String(qualityRes.code || 'VALIDATION_FAILED');
  const reason = String(qualityRes.reason || '').trim();
  const prevSnippet = String(candidateKhmer || '').trim().slice(0, 120);
  const disallowed = candidateKhmer ? findDisallowedLatinWords(candidateKhmer, sourceChinese, speaker) : [];
  const disallowedStr = disallowed.length > 0 ? disallowed.map((w) => JSON.stringify(w)).join(', ') : '';

  if (code === 'FOREIGN_LATIN_LEAK') {
    return (
      `CRITICAL RETRY CORRECTION: Your previous output (${JSON.stringify(prevSnippet)}) was REJECTED because ${reason}. ` +
      `${disallowedStr ? `BANNED Latin word(s): ${disallowedStr}. ` : ''}` +
      `You MUST translate EVERY English verb/slang into natural Khmer (e.g., 没加 ➜ អត់ទាន់បានបន្ថែមគ្នាទេ, NEVER "add") ` +
      `and rewrite EVERY foreign/Western/Japanese/cartoon character name, hotel, brand, fabric, or loanword phonetically in PURE KHMER SCRIPT with ZERO English/Latin letters ` +
      `(e.g., 乌萨奇/Usagi ➜ អ៊ូសាហ្គី, 汤姆/Tom ➜ ថម, 杰瑞/Jerry ➜ ជេរី, 斯帕克/Spike ➜ ស្ប៉ៃក៍, 科尔顿大饭店 ➜ សណ្ឋាគារកូលតុន, 莫代尔 ➜ ក្រណាត់ម៉ូដាល់). ` +
      `NEVER split foreign names into fake Pinyin (NEVER "U sa gi") and NEVER swap to another English word (NEVER "Spark").`
    );
  }
  if (code === 'NO_KHMER_LETTERS_FOR_DIALOGUE') {
    if (disallowed.length > 0) {
      return (
        `CRITICAL RETRY CORRECTION: Your previous output (${JSON.stringify(prevSnippet)}) was REJECTED because it contained ZERO Khmer letters AND used disallowed Latin word(s) (${disallowedStr}). ` +
        `Rewrite the entire cue in PURE KHMER SCRIPT with ZERO English/Latin letters (e.g., "乌萨奇" ➜ "អ៊ូសាហ្គី?", "汤姆" ➜ "ថម?" ឬ "ថមមែនទេ?"). ` +
        `NEVER keep or split foreign names in Latin.`
      );
    }
    return (
      `CRITICAL RETRY CORRECTION: Your previous output (${JSON.stringify(prevSnippet)}) was REJECTED because it contained ZERO Khmer letters. ` +
      `Because the Chinese source includes a dialogue word/particle (such as 呢, 吧, 吗, 我, 你) alongside a name, you MUST include at least one natural spoken Khmer word ` +
      `(e.g., "呢夜辰" ➜ "នែ! Ye Chen" or "ចុះ Ye Chen?", "林峰吧" ➜ "Lin Feng មែនទេ?") — NEVER output Latin-only without Khmer letters.`
    );
  }
  if (code === 'OVER_DURATION_BUDGET') {
    const curLen = Number(qualityRes.currentLength) || String(candidateKhmer || '').trim().length;
    const targetChars = Number(qualityRes.maxKhmerChars) || 0;
    const fitChars = Number(qualityRes.maxFitKhmerChars) || targetChars;
    const internalPauses = Number(qualityRes.internalPauseStops) || 0;
    const pauseNote = internalPauses > 0
      ? ` Remove internal sentence-stop pause(s) (!/?/។) inside the line (e.g. "អ្នកណាមានកូន?" instead of "អ្នកណា? មានកូន?") because each internal pause adds ~0.7s in Edge TTS.`
      : '';
    const durLabel = Number.isFinite(Number(qualityRes.durationSec)) ? `${Number(qualityRes.durationSec).toFixed(2)}s` : 'this slot';
    return (
      `CRITICAL SHORTEN CORRECTION (OVER_DURATION_BUDGET): Your previous line (${JSON.stringify(prevSnippet)}, ${curLen} chars) is TOO LONG for ${durLabel} ` +
      `(target <= ${targetChars} chars at 13 ch/s, hard <=1.25x ceiling ${fitChars} chars).${pauseNote} ` +
      `Tighten it into short, punchy live spoken Khmer <= ${targetChars} chars (MUST be strictly shorter than ${curLen} chars and <= ${fitChars} chars). ` +
      `Cut filler/redundant particles first; preserve core meaning, negation, degree words, subjects, names, numbers, and natural spoken Khmer (use '។' instead of trailing ASCII '.').`
    );
  }
  if (code === 'BOOKISH_KHMER') {
    return (
      `CRITICAL RETRY CORRECTION: Your previous output (${JSON.stringify(prevSnippet)}) was REJECTED because it used stiff/bookish written Khmer (${reason}). ` +
      `Rewrite it into short, live spoken Cambodian dubbing Khmer (zero គឺ...តើ, zero តើអ្នក, zero trailing ឬ?, zero ellipsis .../…, zero mid-dialogue ។, zero textbook connectors).`
    );
  }
  return (
    `CRITICAL RETRY CORRECTION: Your previous output (${JSON.stringify(prevSnippet)}) was REJECTED (${code}${reason ? `: ${reason}` : ''}). ` +
    `Fix that exact issue and return ONE complete, natural spoken Khmer line.`
  );
}

async function generateModeSpecificScript({
  mode = GENERATION_MODES.MODE_A_DIALOGUE,
  generationMode = '',
  reconciledSegments = [],
  durationSec = 0,
  aiClient,
  modelName = null,
  userDirection = '',
  narratorGender = 'male',
  seriesGlossary = {},
  seriesId = null,
  episodeId = null,
  genre = 'auto',
  translationStyle = 'compact',
  force = false,
  forceRegen = false,
  useTranslationCache = true,
  signal = null,
  fallbackModels = STAGE6_CASCADE_MODELS,
  retryDelayMs = 1500,
  batchSize = null,
  translationBatchSize = null,
  concurrency = null,
  translationConcurrency: requestedConcurrency = null,
  onProgress = null,
  batchTimeoutMs = null,
  rescueTimeoutMs = null,
  batchTotalBudgetMs = null,
  recoveryBudgetMs = null,
}) {
  if (signal?.aborted) {
    throw createStage6AbortError();
  }

  const effectiveBatchTimeoutMs = Number.isFinite(Number(batchTimeoutMs)) && Number(batchTimeoutMs) > 0
    ? Number(batchTimeoutMs)
    : STAGE6_BATCH_TIMEOUT_MS;
  const effectiveRescueTimeoutMs = Number.isFinite(Number(rescueTimeoutMs)) && Number(rescueTimeoutMs) > 0
    ? Number(rescueTimeoutMs)
    : STAGE6_RESCUE_TIMEOUT_MS;
  const effectiveBatchTotalBudgetMs = Number.isFinite(Number(batchTotalBudgetMs)) && Number(batchTotalBudgetMs) > 0
    ? Number(batchTotalBudgetMs)
    : STAGE6_BATCH_TOTAL_BUDGET_MS;
  const requestedRecoveryBudgetMs = Number.isFinite(Number(recoveryBudgetMs)) && Number(recoveryBudgetMs) > 0
    ? Number(recoveryBudgetMs)
    : STAGE6_RECOVERY_TOTAL_BUDGET_MS;
  const effectiveRecoveryBudgetMs = Math.min(requestedRecoveryBudgetMs, effectiveBatchTotalBudgetMs);

  const emitStage6Progress = (fraction, message, extra = {}) => {
    if (typeof onProgress !== 'function') return;
    const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
    try {
      onProgress({ fraction: clamped, message, ...extra });
    } catch (_) {}
  };

  const isFastOcrMode = generationMode === GENERATION_MODES.FAST_OCR;
  const isOpenAIClient = Boolean(aiClient?.isOpenAI || aiClient?.provider === 'openai');
  const cleanReqModel = String(modelName || '').trim();
  const preferFastLite = !isOpenAIClient && isFastOcrMode && (!cleanReqModel || cleanReqModel === 'auto' || isFlashLiteModel(cleanReqModel));
  const candidateInitialModel = isOpenAIClient
    ? resolveOpenAIPrimaryModel(cleanReqModel)
    : (preferFastLite
      ? (isFlashLiteModel(cleanReqModel) ? cleanReqModel : 'gemini-3.5-flash-lite')
      : ((cleanReqModel && cleanReqModel !== 'auto')
        ? cleanReqModel
        : geminiQuotaTracker.getPreferredPrimaryModel(STAGE6_CASCADE_MODELS[0])));
  const resolvedInitialModel = (!isOpenAIClient && !preferFastLite && isFlashLiteModel(candidateInitialModel))
    ? STAGE6_CASCADE_MODELS[0]
    : candidateInitialModel;
  if (preferFastLite) {
    console.log(`[Stage 6] ⚡ Script Fast: using fast high-quota '${resolvedInitialModel}' first (skipping 20-RPD Flash cooldown waits).`);
  } else if (!isOpenAIClient && isFlashLiteModel(candidateInitialModel)) {
    console.log(`[Stage 6] 🔒 Upgraded weak model '${candidateInitialModel}' ➜ '${resolvedInitialModel}' (standard translation starts with Flash).`);
  }
  const poolKeys = Array.isArray(aiClient?.pool?.keys) ? aiClient.pool.keys : [];
  let effectiveInitialModel = resolvedInitialModel;
  if (
    preferFastLite &&
    lastSuccessfulStage6FastModel &&
    Date.now() - lastSuccessfulStage6FastModel.updatedAt < STAGE6_FAST_MODEL_CACHE_TTL_MS &&
    lastSuccessfulStage6FastModel.fallbackFrom === resolvedInitialModel &&
    geminiQuotaTracker.models.get(resolvedInitialModel)?.lastErrorAt > 0
  ) {
    const cachedAvail = poolKeys.length > 0
      ? geminiQuotaTracker.getModelAvailabilityTier(lastSuccessfulStage6FastModel.model, poolKeys)
      : { tier: 'ready' };
    if (cachedAvail.tier === 'ready') {
      effectiveInitialModel = lastSuccessfulStage6FastModel.model;
      console.log(`[Stage 6] ⚡ Script Fast: reusing healthy cached Lite model '${effectiveInitialModel}' (skipping degraded '${resolvedInitialModel}').`);
    }
  }
  const effectiveFallbackModels = isOpenAIClient
    ? resolveOpenAICascadeModels(effectiveInitialModel)
    : fallbackModels;
  const modelOrderOpts = {
    preferFlashLite: preferFastLite,
    ...(preferFastLite ? { maxStrongFallbacks: 2 } : {}),
  };

  const isForce = Boolean(force || forceRegen);
  const normMode = (mode === GENERATION_MODES.MODE_B_RECAP || mode === 'cinematic_recap' || mode === 'recap')
    ? GENERATION_MODES.MODE_B_RECAP
    : GENERATION_MODES.MODE_A_DIALOGUE;

  const usageStats = {
    requests: 0,
    attempts: 0,
    retryRequests: 0,
    rescueRequests: 0,
    cooldownCount: 0,
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  const recordGeminiUsage = (resp, kind = 'batch') => {
    usageStats.requests += 1;
    usageStats.attempts += 1;
    if (kind === 'retry') usageStats.retryRequests += 1;
    if (kind === 'rescue') usageStats.rescueRequests += 1;
    const um = resp?.usageMetadata || resp?.response?.usageMetadata || null;
    if (um) {
      usageStats.promptTokens += Number(um.promptTokenCount ?? um.inputTokens ?? 0) || 0;
      usageStats.outputTokens += Number(um.candidatesTokenCount ?? um.outputTokens ?? 0) || 0;
      usageStats.totalTokens += Number(um.totalTokenCount ?? 0) || 0;
    }
  };

  if (normMode === GENERATION_MODES.MODE_A_DIALOGUE) {
    // ==========================================
    // MODE A: FAITHFUL LINE-BY-LINE DIALOGUE
    // ==========================================
    let dialogueList = [];
    for (const seg of reconciledSegments) {
      const segCat = classifyTextEvent({
        text: seg?.originalChineseText || seg?.chineseText || '',
        textCategory: seg?.textCategory,
        position: seg?.position,
        orientation: seg?.orientation,
        textRegion: seg?.textRegion,
        deliveryType: seg?.deliveryType,
      });
      const isIntroSeg = isIntroductionCategory(segCat);
      if (isFastOcrMode || seg?.sourceCueId || isIntroSeg) {
        dialogueList.push(seg);
      } else {
        const pieces = splitLongDialogueSegment(seg);
        dialogueList.push(...pieces);
      }
    }

    // Reconcile un-locked spoken ASR narration vs equivalent on-screen introduction pair
    // (only when NOT protected by distinct Stage 3 visual sourceCueIds so 1:1 cue mapping stays intact)
    const dedupedDialogueList = [];
    for (const item of dialogueList) {
      const prev = dedupedDialogueList[dedupedDialogueList.length - 1];
      if (prev) {
        const curCat = classifyTextEvent({ ...item, text: item?.originalChineseText || item?.chineseText || '' });
        const prevCat = classifyTextEvent({ ...prev, text: prev?.originalChineseText || prev?.chineseText || '' });
        const hasIntro = isIntroductionCategory(curCat) || isIntroductionCategory(prevCat);
        const curIsAsr = String(item?.evidenceSource || '').includes('asr') || String(item?.sourceCueId || '').startsWith('cue_asr_');
        const prevIsAsr = String(prev?.evidenceSource || '').includes('asr') || String(prev?.sourceCueId || '').startsWith('cue_asr_');
        const distinctVisualIds = Boolean(prev.sourceCueId && item.sourceCueId && prev.sourceCueId !== item.sourceCueId && !curIsAsr && !prevIsAsr);
        const sim = computeChineseCharSimilarity(prev.originalChineseText || '', item.originalChineseText || '');
        const overlapsOrAdjacent = Number(item.startSec ?? 0) <= Number(prev.endSec ?? 0) + 0.75;
        if (hasIntro && !distinctVisualIds && overlapsOrAdjacent && (sim >= 0.58 || areContinuousIntroductionEvents(prev, item, { maxGapSec: 0.75 }))) {
          prev.endSec = parseFloat(Math.max(Number(prev.endSec || 0), Number(item.endSec || 0)).toFixed(2));
          prev.duration = parseFloat(Math.max(0.35, prev.endSec - Number(prev.startSec || 0)).toFixed(2));
          prev.deliveryType = 'narration';
          prev.textCategory = isIntroductionCategory(curCat) ? curCat : prevCat;
          if ((item.originalChineseText || '').length > (prev.originalChineseText || '').length) {
            prev.originalChineseText = item.originalChineseText;
            prev.chineseText = item.originalChineseText;
          }
          continue;
        }
      }
      dedupedDialogueList.push(item);
    }

    // Re-index strictly sequential IDs across all dialogue items
    dialogueList = dedupedDialogueList.map((seg, idx) => ({
      ...seg,
      id: idx + 1,
      segmentId: idx + 1,
    }));

    // Fast deterministic Episode Scene & Kinship Relationship Pre-Pass (runs once before cache & batching)
    const episodeRelationshipContext = inferEpisodeRelationshipContext(dialogueList, { seriesGlossary });
    dialogueList = episodeRelationshipContext.enrichedSegments;

    if (dialogueList.length === 0) {
      const normRequested = normalizeGenre(genre);
      return {
        mode: normMode,
        genre: normRequested,
        detectedGenre: normRequested !== 'auto' ? normRequested : 'auto',
        summary: 'គ្មានការសន្ទនាក្នុងវីដេអូនេះទេ (Genuine Silence/No Dialogue Detected)',
        scriptSegments: [],
      };
    }

    // Sample dialogue text for automatic genre detection
    const sampleText = dialogueList.slice(0, 40).map(s => s.originalChineseText || '').join(' ');
    const normRequestedGenre = normalizeGenre(genre);
    let effectiveGenre = normRequestedGenre !== 'auto'
      ? normRequestedGenre
      : detectDramaGenre(sampleText, userDirection);
    if (effectiveGenre === 'ceo') effectiveGenre = 'modern';

    // Process translations in high-fidelity batches of 25 lines (prevents off-by-one row shifts
    // and keeps Khmer translation quality sharp even on emergency Flash-Lite fallback)
    const TRANSLATION_BATCH = Number.isInteger(batchSize) && batchSize > 0
      ? batchSize
      : (Number.isInteger(translationBatchSize) && translationBatchSize > 0 ? translationBatchSize : 25);
    let overallSummary = 'ការសន្ទនាក្នុងរឿងភាគ (Faithful Drama Dubbing)';

    const totalBatches = Math.ceil(dialogueList.length / TRANSLATION_BATCH);
    console.log(`[Stage 6 Mode A] 🌐 ចាប់ផ្តើមបកប្រែពាក្យសន្ទនាចិនទៅជាខ្មែរសរុប ${dialogueList.length} បន្ទាត់ (ចែកជា ${totalBatches} Batches)...`);

    const effectiveSeriesId = seriesId ? String(seriesId).trim() : '';
    const effectiveEpisodeId = episodeId ? String(episodeId).trim() : '';
    const canUseCache = Boolean(useTranslationCache && !isForce && effectiveSeriesId);

    const glossaryHash = crypto.createHash('md5')
      .update(JSON.stringify(seriesGlossary || {}))
      .digest('hex')
      .substring(0, 8);

    // Resumable episode-level Stage 6 translation checkpoint keyed by ordered (sourceCueId + chineseText)
    let episodeCheckpointPath = null;
    const getCueIdentityKey = (seg, idx) => {
      const cn = String(seg?.originalChineseText || seg?.chineseText || seg?.originalText || '').trim();
      const cid = String(seg?.sourceCueId || `idx_${idx + 1}`).trim();
      return `${cid}::${cn}`;
    };
    if (effectiveEpisodeId) {
      try {
        const ckptDir = path.join(__dirname, '..', '..', '..', 'uploads', 'cache', 'translation_checkpoints');
        const sigRaw = dialogueList.map((s, idx) => getCueIdentityKey(s, idx)).join('\n') + `|${normMode}|${glossaryHash}|${KHMER_TRANSLATION_POLICY_VERSION}|${translationStyle}`;
        const sigHash = crypto.createHash('md5').update(sigRaw).digest('hex').slice(0, 12);
        const safeSeries = (effectiveSeriesId || 'standalone').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeEp = effectiveEpisodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
        episodeCheckpointPath = path.join(ckptDir, `tr_ckpt_${safeSeries}_${safeEp}_${sigHash}.json`);
        if (isForce && fs.existsSync(episodeCheckpointPath)) {
          fs.unlinkSync(episodeCheckpointPath);
        } else if (!isForce && useTranslationCache && fs.existsSync(episodeCheckpointPath)) {
          const epCkpt = JSON.parse(fs.readFileSync(episodeCheckpointPath, 'utf8'));
          const allowGrandparent = hasLockedGrandparentRelationship(seriesGlossary);
          if (epCkpt && epCkpt.policyVersion === KHMER_TRANSLATION_POLICY_VERSION && epCkpt.entries && typeof epCkpt.entries === 'object') {
            let epResumedCount = 0;
            dialogueList.forEach((s, idx) => {
              if (hasManualTextOverride(s)) return;
              const segCn = s.originalChineseText || s.chineseText || s.originalText || '';
              if (s.khmerTranslatedText && !isPlaceholderTranslationText(s.khmerTranslatedText, segCn, s)) return;
              const entry = epCkpt.entries[getCueIdentityKey(s, idx)];
              if (!allowGrandparent && entry && isGrandparentPronounMeta(entry)) return;
              if (entry && entry.khmerText && !isPlaceholderTranslationText(entry.khmerText, segCn, s) && !isSuspiciouslyShortKhmerTranslation(segCn, entry.khmerText)) {
                s.textKh = entry.khmerText;
                s.khmerTranslatedText = entry.khmerText;
                s.khmerText = entry.khmerText;
                s.khmer = entry.khmerText;
                const hasStep1State = Boolean(s.speakerStatus === 'verified' || s.speakerStatus === 'review_needed' || s.speakerVerified || s.voiceAssignmentSource === 'multimodal_verified' || s.voiceAssignmentSource === 'series_glossary');
                if (!hasStep1State && entry.speaker && (!s.speaker || s.speaker === 'តួអង្គ')) s.speaker = entry.speaker;
                if (!hasStep1State && entry.voiceGender && (!s.voiceGender || s.voiceGender === 'unknown')) s.voiceGender = entry.voiceGender;
                s.translationStatus = 'translated';
                s.isTranslationCached = true;
                epResumedCount++;
              }
            });
            if (epResumedCount > 0) {
              console.log(`[Stage 6 Checkpoint] ⚡ Resumed ${epResumedCount}/${dialogueList.length} verified translations from ${path.basename(episodeCheckpointPath)}.`);
            }
          }
        }
      } catch (_) {
        episodeCheckpointPath = null;
      }
    }
    const saveEpisodeTranslationCheckpoint = () => {
      if (!episodeCheckpointPath || !useTranslationCache) return;
      try {
        const dir = path.dirname(episodeCheckpointPath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const entries = {};
        dialogueList.forEach((s, idx) => {
          const kh = String(s?.khmerTranslatedText || '').trim();
          if (!hasManualTextOverride(s) && kh && !isPlaceholderTranslationText(kh, s.originalChineseText || s.chineseText || s.originalText) && !isSuspiciouslyShortKhmerTranslation(s.originalChineseText || s.chineseText || s.originalText, kh) && s?.translationStatus !== 'review_needed') {
            entries[getCueIdentityKey(s, idx)] = {
              khmerText: kh,
              speaker: s.speaker || 'តួអង្គ',
              voiceGender: s.voiceGender || s.visualGender || 'unknown',
              ...(s.addressee ? { addressee: s.addressee } : {}),
              ...(s.relationshipType ? { relationshipType: s.relationshipType } : {}),
              ...(s.pronounPair ? { pronounPair: s.pronounPair } : {}),
            };
          }
        });
        const payloadJson = JSON.stringify({ policyVersion: KHMER_TRANSLATION_POLICY_VERSION, updatedAt: Date.now(), count: Object.keys(entries).length, entries });
        const tmpCheckpointPath = `${episodeCheckpointPath}.tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        fs.writeFileSync(tmpCheckpointPath, payloadJson, 'utf8');
        try {
          fs.renameSync(tmpCheckpointPath, episodeCheckpointPath);
        } catch (_renameErr) {
          fs.copyFileSync(tmpCheckpointPath, episodeCheckpointPath);
          try { fs.unlinkSync(tmpCheckpointPath); } catch (_) {}
        }
      } catch (_) {}
    };

    // Resolve sound-only cues locally before cache lookup and every model batch.
    for (const s of dialogueList) {
      if (hasManualTextOverride(s) || !shouldSkipNonSpeechTts(s)) continue;
      Object.assign(s, {
        textKh: '',
        khmerTranslatedText: '',
        khmerText: '',
        khmer: '',
        skipTts: true,
        keepOriginal: true,
        translationStatus: 'skipped_non_speech',
        ttsStatus: 'skipped_non_speech',
        reviewNeeded: false,
      });
    }

    // Smart Translation Cache: reuse verified translations for unchanged Chinese dialogue
    let cachedHitsCount = 0;
    if (canUseCache) {
      for (let i = 0; i < dialogueList.length; i++) {
        const s = dialogueList[i];
        if (hasManualTextOverride(s)) continue; // User manual text edits are strictly protected (manual voice/speaker overrides still translate missing text)
        const targetChinese = String(s.originalChineseText || s.chineseText || s.originalText || '').trim();
        if (!targetChinese) continue;

        if (!s.khmerTranslatedText || isPlaceholderTranslationText(s.khmerTranslatedText, targetChinese, s)) {
          const prevSeg = i > 0 ? dialogueList[i - 1] : null;
          const prevContext = prevSeg ? (prevSeg.originalChineseText || prevSeg.chineseText || prevSeg.originalText || '') : '';
          const segDur = getSegmentEffectiveDuration(dialogueList, i);
          const segBudget = computeKhmerSlotBudget(segDur);
          const cached = getCachedTranslation(targetChinese, {
            seriesId: effectiveSeriesId,
            glossaryHash,
            mode: isFastOcrMode ? 'fast_ocr' : 'dialogue',
            speaker: s.speaker || '',
            voiceGender: s.voiceGender || s.visualGender || '',
            addresseeId: s.addresseeId || '',
            addressee: s.addressee || '',
            relationshipType: s.relationshipType || '',
            pronounPair: s.pronounPair || null,
            prevContext,
            translationStyle,
            durationSec: segDur,
            maxKhmerChars: segBudget.maxKhmerChars,
            maxFitKhmerChars: segBudget.maxFitKhmerChars,
          });
          const allowGrandparentCache = hasLockedGrandparentRelationship(seriesGlossary);
          if (cached && !allowGrandparentCache && isGrandparentPronounMeta(cached)) {
            continue;
          }
          if (cached && cached.khmerText && !isPlaceholderTranslationText(cached.khmerText, targetChinese, s)) {
            s.textKh = cached.khmerText;
            s.khmerTranslatedText = cached.khmerText;
            const hasStep1State = Boolean(s.speakerStatus === 'verified' || s.speakerStatus === 'review_needed' || s.speakerVerified || s.voiceAssignmentSource === 'multimodal_verified' || s.voiceAssignmentSource === 'series_glossary');
            if (!hasStep1State && cached.speaker && (!s.speaker || s.speaker === 'តួអង្គ')) s.speaker = cached.speaker;
            if (!hasStep1State && cached.voiceGender && (!s.voiceGender || s.voiceGender === 'unknown')) s.voiceGender = cached.voiceGender;
            s.translationStatus = 'translated';
            s.isTranslationCached = true;
            cachedHitsCount++;
          }
        }
      }
      if (cachedHitsCount > 0) {
        console.log(`[Stage 6 Smart Cache] ⚡ Reused ${cachedHitsCount}/${dialogueList.length} verified cached Khmer translations for series "${effectiveSeriesId}".`);
      }
    }

    const batchFailures = [];
    const rejectedByGlobalIdx = new Map();
    const retiredModels = new Set();
    const quotaDemotedModels = new Set();
    let activePrimaryModel = effectiveInitialModel;
    let consecutiveFailures = 0;
    let completedBatchesCount = 0;

    const healthyKeyCount = Array.isArray(poolKeys) && poolKeys.length > 0
      ? poolKeys.length
      : (aiClient?.pool?.keys?.length || 4);
    const translationConcurrency = Number.isInteger(concurrency) && concurrency > 0
      ? concurrency
      : (Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
        ? requestedConcurrency
        : Math.min(4, Math.max(2, healthyKeyCount)));

    const batchDescriptors = [];
    for (let b = 0; b < dialogueList.length; b += TRANSLATION_BATCH) {
      batchDescriptors.push({
        b,
        batchNum: Math.floor(b / TRANSLATION_BATCH) + 1,
        batchSlice: dialogueList.slice(b, b + TRANSLATION_BATCH),
      });
    }

    async function processBatch(item) {
      const { b, batchNum, batchSlice } = item;
      if (signal?.aborted) {
        throw createStage6AbortError(`Stage 6 Mode A aborted before batch ${batchNum}/${totalBatches}`);
      }

      // Only send cues that actually need translation (never re-translate completed valid cached/resumed/manual cues)
      const pendingBatchEntries = [];
      for (let idx = 0; idx < batchSlice.length; idx++) {
        const s = batchSlice[idx];
        if (shouldSkipNonSpeechTts(s) && !hasManualTextOverride(s)) continue;
        const segCn = s?.originalChineseText || s?.chineseText || s?.originalText || '';
        const needsTranslation =
          !s?.khmerTranslatedText ||
          isPlaceholderTranslationText(s.khmerTranslatedText, segCn, s) ||
          (isForce && !hasManualTextOverride(s));
        if (needsTranslation) {
          pendingBatchEntries.push({ seg: s, globalIdx: b + idx });
        }
      }
      if (pendingBatchEntries.length === 0) {
        completedBatchesCount += 1;
        console.log(`[Stage 6 Mode A] ⚡ Batch ${batchNum}/${totalBatches} already 100% translated (Reusing verified cache).`);
        emitStage6Progress(
          (completedBatchesCount / Math.max(1, totalBatches)) * 0.85,
          `⚡ Batch ${batchNum}/${totalBatches} ប្រើ Cache រួចរាល់ (${completedBatchesCount}/${totalBatches})`,
          { phase: 'batch_cached', batchNum, totalBatches, completedBatches: completedBatchesCount }
        );
        return true;
      }

      const pendingSlice = pendingBatchEntries.map((e) => e.seg);
      const pendingGlobalIndices = pendingBatchEntries.map((e) => e.globalIdx);
      console.log(`[Stage 6 Mode A] ⏳ កំពុងបកប្រែ Batch ទី ${batchNum}/${totalBatches} (${pendingSlice.length}/${batchSlice.length} ឃ្លាត្រូវបកប្រែ, បន្ទាត់ ${b + 1} -> ${Math.min(dialogueList.length, b + TRANSLATION_BATCH)})...`);
      const dialoguePayload = pendingBatchEntries.map(({ seg: s, globalIdx }) => {
        // គណនា Slot ទំនេរពិតប្រាកដមុនពេលឃ្លាបន្ទាប់ចាប់ផ្តើម ដើម្បីការពារ Audio Timing Drift
        const effectiveDur = getSegmentEffectiveDuration(dialogueList, globalIdx);

        // កំហិតពាក្យ និងតួអក្សរខ្មែរសមស្របនឹងល្បឿនអានពិតរបស់ Edge TTS Khmer (~13 តួអក្សរ/វិនាទី, min 6, max 78)
        const slotBudget = computeKhmerSlotBudget(effectiveDur);
        const maxWords = slotBudget.maxKhmerWords;
        const maxChars = slotBudget.maxKhmerChars;

        const segmentChinese = String(s.originalChineseText || s.chineseText || s.originalText || '').trim();
        const audioTranscript = String(s.spokenAudioText || '').trim();
        const targetToTranslate = segmentChinese || audioTranscript;
        const isCompactAudioContext = Boolean(
          audioTranscript &&
          audioTranscript !== targetToTranslate &&
          audioTranscript.length <= Math.max(targetToTranslate.length * 1.8, 22)
        );
        const audioContext = isCompactAudioContext ? audioTranscript : null;
        // Short colloquial cues are especially context-dependent. Include their
        // immediate Chinese neighbors even when those neighbors are cache hits
        // and therefore absent from this request's translation targets.
        const hanziCount = (targetToTranslate.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
        const shortContext = hanziCount > 0 && hanziCount <= 10
          ? buildRetrySegmentPayload(dialogueList, globalIdx)
          : null;

        const hasRealAcousticPitch = Boolean((s.pitchHz && s.pitchHz > 0) || (s.acousticF0 && s.acousticF0 > 0));
        const pitchVal = isFastOcrMode && (s.pitchContext || s.acousticAmbiguous || s.bgmSuspected)
          ? null : s.pitchHz || s.acousticF0 || null;
        const resolvedAcousticGender = s.acousticGender || (pitchVal ? (pitchVal >= 170 ? 'female' : (pitchVal <= 155 ? 'male' : 'unknown')) : 'unknown');
        const pitchConf = typeof s.acousticConfidence === 'number' ? s.acousticConfidence : (pitchVal ? 0.80 : 0.0);
        const cueVoicePitchTag = pitchVal
          ? `${resolvedAcousticGender.toUpperCase()} (${Math.round(pitchVal)}Hz, conf=${pitchConf.toFixed(2)})`
          : 'UNKNOWN (no pitch)';
        const cueVisualFaceTag = s.visualGender || 'unknown';

        const isOcrSegment = isFastOcrMode || s.speakerSource === 'ocr_only';
        const fallbackGender = isOcrSegment ? 'unknown' : (s.voiceGender || 'unknown');
        const resolvedDetectedGender = s.speakerStatus === 'verified' && s.voiceGender && s.voiceGender !== 'unknown'
          ? s.voiceGender
          : (hasRealAcousticPitch ? resolvedAcousticGender : fallbackGender);
        const resolvedAcousticHint = hasRealAcousticPitch ? resolvedAcousticGender : fallbackGender;
        const cleanOcrSubtitleText = s.ocrSubtitleText && s.ocrSubtitleText !== targetToTranslate ? s.ocrSubtitleText : '';
        const cleanOrigChineseText = s.originalChineseText && s.originalChineseText !== targetToTranslate ? s.originalChineseText : '';

        return {
          index: globalIdx + 1,
          segmentId: s.segmentId || s.id || (globalIdx + 1),
          ...(s.sourceCueId ? { sourceCueId: s.sourceCueId } : {}),
          ...(!isFastOcrMode ? {
            startTime: formatSecondsToTimecode(s.startSec),
            endTime: formatSecondsToTimecode(s.endSec),
          } : {}),
          durationSec: slotBudget.durationSec,
          maxKhmerWords: maxWords,
          maxKhmerChars: maxChars,
          hardMaxKhmerChars: computeHardKhmerCharBudget(slotBudget.durationSec),
          sourceChineseToTranslate: targetToTranslate,
          ...(shortContext?.prevContext ? { prevContext: shortContext.prevContext } : {}),
          ...(shortContext?.nextContext ? { nextContext: shortContext.nextContext } : {}),
          ...(audioContext ? { surroundingAudioContext: audioContext } : {}),
          ...(cleanOcrSubtitleText ? { ocrSubtitleText: cleanOcrSubtitleText } : {}),
          ...(cleanOrigChineseText ? { originalChineseText: cleanOrigChineseText } : {}),
          ...(cueVisualFaceTag !== 'unknown' ? { visualGender: cueVisualFaceTag, cueVisualFaceTag } : {}),
          ...(s.speakerVisualHint ? { speakerVisualHint: s.speakerVisualHint } : {}),
          ...(s.listenerVisualHint ? { listenerVisualHint: s.listenerVisualHint } : {}),
          ...(s.sceneRelationHint ? { sceneRelationHint: s.sceneRelationHint } : {}),
          ...(s.addresseeId ? { addresseeId: s.addresseeId } : {}),
          ...(s.addressee ? { addressee: s.addressee } : {}),
          ...(s.relationshipType ? { relationshipType: s.relationshipType } : {}),
          ...(s.pronounPair ? { pronounPair: s.pronounPair } : {}),
          ...(s.deliveryType && s.deliveryType !== 'out_loud' ? { deliveryType: s.deliveryType } : {}),
          ...(s.textCategory && (!isFastOcrMode || s.textCategory !== 'dialogue') ? { textCategory: s.textCategory } : {}),
          ...(s.orientation && (!isFastOcrMode || s.orientation !== 'horizontal') ? { orientation: s.orientation } : {}),
          ...(s.speakerStatus === 'verified' ? {
            verifiedSpeakerLocked: true,
            verifiedSpeakerName: s.speakerName || s.speaker || '',
            verifiedSpeakerGender: s.speakerGender || 'UNKNOWN',
            verifiedSpeakerId: s.speakerId || '',
            speakerStatus: s.speakerStatus,
          } : {}),
          ...(resolvedDetectedGender !== 'unknown' ? { detectedGender: resolvedDetectedGender } : {}),
          ...((hasRealAcousticPitch || (!isFastOcrMode && resolvedAcousticHint !== 'unknown')) ? { acousticGenderHint: resolvedAcousticHint } : {}),
          ...(s.pitchContext?.startsWith('raised_') ? { pitchNote: 'Raised voice, pitch unreliable. Use dialogue and speaker continuity.' } : {}),
          ...(s.pitchContext === 'possible_joint_reply' ? { pitchNote: 'Possible joint reply. Do not infer a single speaker from the pronoun or pitch.' } : {}),
          ...(s.pitchContext === 'high_continuation' ? { pitchNote: 'Possible continuation of higher voice, verify from dialogue.' } : {}),
          ...(pitchVal ? {
            acousticPitchHz: Math.round(pitchVal),
            acousticConfidence: pitchConf,
            cueVoicePitchTag,
          } : {}),
        };
      });

      // Context Window: provide surrounding context lines so Gemini translates connected thoughts
      const previousContext = b > 0
        ? dialogueList.slice(Math.max(0, b - 5), b).map((p, pIdx) => {
            const gLabel = p.voiceGender && p.voiceGender !== 'unknown' ? ` (${p.voiceGender})` : '';
            const khmerPart = p.khmerTranslatedText ? ` ➜ "${p.khmerTranslatedText}"` : '';
            return `[#${b - 5 + pIdx + 1} ${p.speaker || 'តួ'}${gLabel}] ${p.originalChineseText}${khmerPart}`;
          }).join('\n')
        : '(ដើមភាគដំបូង គ្មានបរិបទមុន)';

      const upcomingContext = dialogueList.slice(b + TRANSLATION_BATCH, b + TRANSLATION_BATCH + 5)
        .map((u, uIdx) => `[#${b + TRANSLATION_BATCH + uIdx + 1}] ${u.originalChineseText}`).join('\n') || '(ចុងបញ្ចប់ភាគ)';

      // Series-Isolated Glossary (ចងឈ្មោះ Pinyin តួអង្គ និងពាក្យពិសេសឱ្យថេរគ្រប់ភាគក្នុង Series ដដែល)
      let customGlossaryPrompt = buildStage6SeriesGlossaryPrompt(seriesGlossary);

      const genreGlossarySection = '';

      const modeAPrompt = `
${DRAMA_DUBBING_SYSTEM_PROMPT}

អ្នកគឺជាអ្នកបកប្រែ និងសម្រួលសាច់រឿងចិនទៅជាភាសាខ្មែរសម្រាប់ DragonDub AI (Master Theatrical Drama Dubbing Translator & Script Director).
MODE A - FAITHFUL DIALOGUE TRANSLATION (ការបកប្រែពាក្យសន្ទនាតាមបន្ទាត់អក្សរចិនដើម ១០០% Line-by-Line Chinese Dialogue).

0. MANDATORY OCR TYPO AUTO-CORRECTION (កែអក្សរចិន OCR ចាប់ខុសដោយស្វ័យប្រវត្តិមុនបកប្រែ — TOP PRIORITY):
- មុននឹងបកប្រែឃ្លានីមួយៗ ត្រូវពិនិត្យមើលអក្សរចិនក្នុង "sourceChineseToTranslate" ដែលទំនងជា Stage 3 OCR ចាប់ច្រឡំរូបរាង ឬសំឡេង ដោយផ្អែកលើបរិបទប្រយោគមុខ-ក្រោយ (prevContext, nextContext, surroundingAudioContext, [Previous Lines], [Upcoming Lines Preview])។
- កែអក្សរចិនខុសទាំងនោះក្នុងចិត្តឱ្យត្រូវជាមុនសិន រួចបកប្រែតាម **អត្ថន័យពិតត្រឹមត្រូវ** ជាភាសាខ្មែរ (ហាមដាច់ខាតបកប្រែត្រង់ៗតាមអក្សរ OCR ខុសដែលធ្វើឱ្យបាត់ន័យ ឬឆ្គង)៖
  * ឧទាហរណ៍ OCR ខុសរូបរាង៖ "哦不我是望說" ➜ OCR ចាប់ 想 ច្រឡំជា 望 (ពាក្យពិតគឺ "哦不我是想说") ➜ បកប្រែថា "អត់ទេ ខ្ញុំចង់ថា"
  * ឧទាហរណ៍ OCR ខុសតួអក្សរ៖ "20方" ➜ "20万", "生目" ➜ "生日", "憨了什么坏" ➜ "憋了什么坏"។

1. MANDATORY PRE-TRANSLATION CAST REGISTRY & GENRE LOCKING:
- មុននឹងបកប្រែ "segments" អ្នកត្រូវតែកំណត់ "detectedGenre" ("ancient" | "ceo" | "modern" | "action" | "comedy") និងបង្កើត "castRegistry" (បញ្ជីតួអង្គដែលមាន speakerId, speakerLabelKh, voiceGender, roleArchetype, selfPronounKh, addressPronounKh) ដើម្បីចាក់សោភេទ (male/female) និងសព្វនាមឱ្យថេរ!
${getGenrePromptGuidelines(effectiveGenre)}
${genreGlossarySection}
${customGlossaryPrompt}
${episodeRelationshipContext.promptSummary ? `\n${episodeRelationshipContext.promptSummary}\n` : ''}
${KHMER_PRONOUN_MATRIX_RULES}

${KHMER_SEMANTIC_FIDELITY_RULES}

2. MANDATORY DUBBING TRANSLATION STYLE: 📝 ខ្លីចំអត្ថន័យ (COMPACT & PUNCHY SUBTITLE STYLE — SHORT & NATURAL SPOKEN KHMER):
- ត្រូវបកប្រែតាមបែប **ខ្លីចំអត្ថន័យ (Short Spoken Subtext)**៖ បកយកតែខ្លឹមសារពិតដែលតួអង្គចង់និយាយ ជាភាសាខ្មែរនិយាយធម្មជាតិខ្លីៗ ច្បាស់ ស្តាប់យល់ភ្លាម (សម្រាប់ឃ្លាសន្ទនាធម្មតា ព្យាយាមឱ្យនៅត្រឹម ៤–៨ ពាក្យខ្មែរ ក្នុងការបកប្រែលើកដំបូងតែម្តង / single-pass internal tightening)។
- ហាមដាច់ខាតបកត្រង់ពាក្យចិនមួយទល់មួយ (Word-for-Word Literal Chinese) ឬសរសេរវែងអន្លាយ! មុននឹងបញ្ចេញ JSON សម្រាប់ឃ្លានីមួយៗ ត្រូវកាត់ពាក្យអូសបន្លាយ/ពាក្យតភ្ជាប់ឥតប្រយោជន៍ចេញ (ឧ. "និងត្រូវ...", "ថែមទាំង...របាយការណ៍...", "ដែលមាន...") ហើយផ្ទៀងផ្ទាត់ឡើងវិញថាអត្ថន័យដើមមិនបាត់បង់ឡើយ៖
  * "你太物质了" ➜ "អ្នកឱ្យតម្លៃលុយពេកហើយ" (ហាមបកត្រង់ពាក្យចិនថា "អ្នកសម្ភារៈពេកហើយ"!)
  * "哦不我是望說" (OCR typo for 哦不我是想说) ➜ "អត់ទេ ខ្ញុំចង់ថា"
  * "另外每人300字检讨" ➜ "ម្នាក់ៗសរសេរសារភាពកំហុស ៣០០ អក្សរទៀត"
  * "全市公开通报" ➜ "ប្រកាសជាសាធារណៈទូទាំងក្រុង"
  * "預估47分鐘" ➜ "ប៉ាន់ស្មានថាសល់ ៤៧ នាទី"
  * "每种50分" ➜ "មួយប្រភេទ ៥០ពិន្ទុ" (ហាមបកវែង "ប្រភេទនីមួយៗបាន ៥០ពិន្ទុ")
  * "全是合体大佬" ➜ "សុទ្ធតែកំពូលអ្នកក្បាច់គុន!"
- hardMaxKhmerChars = 13 Khmer chars/sec (min 6, max 78) — កាត់ពាក្យអូសបន្លាយ/ពាក្យបំពេញដំបូង ដើម្បីឱ្យសំឡេង TTS អានចប់ក្នុង Slot នៅល្បឿន <= 1.25x (គោលដៅ <= 1.18x) មិនជាន់ឃ្លាបន្ទាប់! maxKhmerChars / hardMaxKhmerChars គឺជាដែនកំណត់រយៈពេលពិតប្រាកដ (HARD DURATION BUDGET) — រក្សាអត្ថន័យស្នូល ពាក្យបដិសេធ ពាក្យកម្រិត និងឈ្មោះតួអង្គឱ្យគ្រប់គ្រាន់, ជៀសវាងសញ្ញា ! / ? / ។ នៅកណ្តាលឃ្លាខ្លី (ឧ. "អ្នកណាមានកូន?" កុំដាក់ "អ្នកណា? មានកូន?" ព្រោះ Edge TTS ឈប់ ~0.7s) និងជៀសវាងសញ្ញាចុច "." នៅចុងប្រយោគខ្មែរ (ប្រើ "។" ជំនួស)។

3. GENRE-SPECIFIC KHMER VOCABULARY & LIP-SYNC PACING RULE (<= 5.5 syllables/sec):
- រឿងបុរាណ / រាជវាំង / គុណនិយម (ancient)៖ ប្រើរាជស័ព្ទ និងពាក្យគុណនិយមខ្មែរពិតប្រាកដ (ព្រះអង្គ, ព្រះនាង, ទូលបង្គំ, ខ្ញុំម្ចាស់, ម្ចាស់បង, សិស្សប្អូន, គ្រូពេទ្យទេព, បក្ស, ថាមពលធាតុ)។
- រឿងសម័យទំនើប / អគ្គនាយក (ceo / modern)៖ ប្រើភាសាសន្ទនាទំនើបច្បាស់ៗ (លោកប្រធាន, អ្នកនាង, លេខា, អគ្គនាយក, បង, អូន, ខ្ញុំ)។ ហាមយកពាក្យគុណនិយមទៅប្រើក្នុងរឿងសម័យទំនើប!
- រឿង Action / ប្រយុទ្ធ (action)៖ ប្រើឃ្លាបញ្ជាខ្លីៗ មុតមាំ (បញ្ឈប់ភ្លាម!, ថយក្រោយ!, ហ៊ានណាស់!)។
- រឿងកំប្លែង (comedy)៖ ប្រើពាក្យសន្ទនារស់រវើក (ណ៎ា, ហ្នឹងណា, ងាប់ហើយ, ម៉េចចឹង)។
- Advisory Lip-Sync Pacing (<= 5.5 syllables/sec when feasible): aim to fit the available duration without sacrificing source meaning. Timing is secondary to fidelity.

3. ប្រភពអត្ថបទចិន និងបរិបទសំឡេង (SOURCE CHINESE VS AUDIO CONTEXT):
- "sourceChineseToTranslate" គឺជាអត្ថបទចិនគោលដៅតែមួយគត់ដែលត្រូវបកប្រែសម្រាប់ Segment នេះ (THE SOLE TRANSLATION TARGET)។
- "prevContext" and "nextContext" are reference-only neighboring Chinese lines, including already translated/cache-hit cues. Resolve short idioms, speaker intent and implied subjects from them; translate ONLY sourceChineseToTranslate. Never copy a neighbor's meaning.
- "surroundingAudioContext" (បើមាន) គឺសម្រាប់តែជាបរិបទជួយយល់ន័យឱ្យកាន់តែច្បាស់ប៉ុណ្ណោះ។ ហាមដាច់ខាតកុំយក "surroundingAudioContext" ទាំងមូលមកបកប្រែជំនួស "sourceChineseToTranslate"!
- ហាមដាច់ខាតកុំបកប្រែប្រយោគផ្សំ ASR ពេញលេញមួយ ដដែលៗលើ Segment ជាច្រើនដែលជាឃ្លាតូចៗនៃប្រយោគនោះ។

4. រក្សាឈ្មោះ Pinyin និងពាក្យ Brand/Tech ជា English តាមរឿងនីមួយៗ (SERIES GLOSSARY + BRAND/PINYIN RULES):
- English Brands & Tech Terms: ឈ្មោះ App, Brand និងពាក្យបច្ចេកវិទ្យាសកល (微信 ➜ WeChat, 抖音 ➜ TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email) ត្រូវសរសេរជា English ត្រឹមត្រូវក្នុង "khmerText" (ឧ. "你加一下我的微信" ➜ "បន្ថែម WeChat ខ្ញុំផង។", "我在抖音开直播了" ➜ "ខ្ញុំបើក Live លើ TikTok ហើយ។")។
- Character Names in Spaced Hanyu Pinyin: ឈ្មោះតួអង្គចិនទាំងអស់ក្នុង "khmerText" ត្រូវសរសេរជា Spaced Hanyu Pinyin ផ្តើមដោយអក្សរធំ (ដកឃ្លាចន្លោះនាមត្រកូលនិងឈ្មោះ ដូចជា 林峰 ➜ Lin Feng, 苏梅 ➜ Su Mei, 章菁菁 ➜ Zhang Jingjing — ហាមសរសេរជាប់ Linfeng ដើម្បីឱ្យ TTS អានច្បាស់តាមព្យាង្គ)។ ចំណែកគោរមងារ/ឋានៈ ត្រូវបកជាខ្មែរភ្ជាប់ជាមួយ Pinyin (ឧ. 林总 ➜ លោកប្រធាន Lin, 林峰哥哥 ➜ បងប្រុស Lin Feng, 师兄 ➜ សិស្សច្បង)។
- រក្សាអក្ខរាវិរុទ្ធ Pinyin របស់តួអង្គនីមួយៗឱ្យដូចគ្នាបេះបិទគ្រប់ភាគតាម [SERIES CHARACTER GLOSSARY] (ឧ. ភាគ ១ សរសេរ Lin Feng ភាគ ២ ត្រូវតែ Lin Feng ដដែល ហាមដូរទៅ Lin Fong)!
- កុំយកវចនានុក្រមរបស់ Series មួយទៅប្រើលើ Series ផ្សេងដោយស្វ័យប្រវត្តិ។

${isFastOcrMode ? 'អានមួយឃ្លាម្តងដូចជាកំពុងនិយាយទៅកាន់អ្នកនៅមុខ។ រក្សាអ្នកធ្វើ សកម្មភាព កម្មបទ និងពាក្យបដិសេធក្នុងឃ្លាដើម។ កុំខ្ចីសកម្មភាពពីឃ្លាជាប់គ្នា។ ប្រើពាក្យសាមញ្ញដូចជា «គេចេះតែថាខ្ញុំលួច» សម្រាប់ 非说我偷 និង «មករកដល់កន្លែងដោយខ្លួនឯង» សម្រាប់ 主动送上门 តាមបរិបទ។ រក្សាឈ្មោះម្ហូប (火锅 ស៊ុបឆ្នាំងក្ដៅ) និងកម្មបទក្នុងសំណួរ 谁…谁的…។ 专门 មិនមែន «បម្រុង» ទេ។ ពិនិត្យស្រៈជាន់គ្នាមុនឆ្លើយ។' : ''}

5. បកប្រែសម្រាប់សំឡេង DUBBING & កំហិតពាក្យតាម DURATIONS (ADVISORY WORD BUDGET FOR TTS):
- ប្រើភាសាខ្មែរដែលមនុស្សនិយាយពិតៗ។ បកប្រែឱ្យខ្លី ចំខ្លឹមសារ រក្សាអត្ថន័យ អារម្មណ៍ និងទំនាក់ទំនងរបស់តួអង្គ។
- ប្រើ maxKhmerWords ជាគោលដៅ មិនមែនជាកំហិតដាច់ខាត។ ហាមលុបព័ត៌មានសំខាន់ដើម្បីឱ្យសំឡេងខ្លី។
- ប្រសិនបើឃ្លាចិនដើមជាឃ្លាមិនទាន់ចប់ន័យ (Incomplete Clause, ឧ. បញ្ចប់ដោយសញ្ញាក្បៀស ，) ត្រូវបកប្រែត្រឹមឃ្លានោះ (Incomplete Clause) ដោយរក្សាភាពស៊ីសង្វាក់ជាមួយឃ្លាបន្ទាប់ ហាមខ្ចីន័យ ឬប្រយោគពីឃ្លាបន្ទាប់មកបញ្ចប់ប្រយោគដោយខ្លួនឯងជាដាច់ខាត!

6. អ្វីដែលត្រូវជៀសវាង (STRICT AVOIDANCE RULES):
- SPEAKER/TEXT SEPARATION (MANDATORY): "speaker" is metadata only. Never copy or substitute a role, speaker label, speaker number, or tag (e.g. "តួប្រុស 3:", "តួប្រុស 6", "តួស្រី 1", "តួស្រី 2:", "Speaker 3:") ANYWHERE inside "khmerText" — neither at the start NOR mid-sentence in place of a character's name or title. Put role tags only in "speaker"; start "khmerText" with spoken words, and always translate/transliterate real character names or titles from "sourceChineseToTranslate" (such as Xiao Hei, Chen Jian, Jiàn Ge, Li Wan'er, ព្រះមហាក្សត្រិយានី).
- ហាមដាច់ខាតបកប្រែពាក្យតាមពាក្យ (Literal / robotic Google Translate)។
- ហាមដាច់ខាតកុំឱ្យសល់តួអក្សរចិន (Chinese Characters / Hanzi 汉字), ប្រយោគអង់គ្លេសទូទៅ (general English sentences/words), ឬអក្សរខ្មែរសរសេរឡាតាំង (Romanized Khmer ដូចជា soursdey, Koman, bong, oun) នៅក្នុង "khmerText"! អនុញ្ញាតអក្សរឡាតាំងតែ **ពាក្យ Brand/Tech ជា English** (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram...) និង **ឈ្មោះតួអង្គជា Spaced Hanyu Pinyin** (Lin Feng, Su Mei, Zhang Jingjing) ប៉ុណ្ណោះ។ ចំណែកពាក្យកម្រិតថាមពល/ក្បាច់គុន (ឧ. 金丹 ➜ ជីនតាន, 化神 ➜ ហ្វាស៊ិន, 元神 ➜ យានស៊ិន, 灵根 ➜ ឫសវិញ្ញាណ) ត្រូវសរសេរជាខ្មែរ!
- សម្រាប់ផ្ទាំងណែនាំ និងប្រវត្តិសាច់រឿង ("textCategory": "monster_introduction" / "character_introduction" / "location_introduction" / "story_lore"): ត្រូវបកប្រែឱ្យចេញជាសំឡេងនិទានរឿងខ្មែរធម្មជាតិ (Natural Khmer Narration) ដោយរក្សាកម្រិតថាមពល ឋានៈ ឈ្មោះទីកន្លែង ឬប្រវត្តិសាច់រឿងឱ្យត្រឹមត្រូវ ១០០% ប្រើ "speaker": "អ្នករៀបរាប់" និង "speakerId": "spk_narrator" (ហាមចាត់ទុកផ្ទាំងណែនាំជាតួអង្គនិយាយ ឬប្រឌិតឈ្មោះតួអង្គក្រៅពីភស្តុតាង)!
- សម្រាប់ពាក្យសន្ទនា ("dialogue"): រក្សាអារម្មណ៍ពិត ការសើច ការភ្ញាក់ផ្អើល ការស្ទាក់ស្ទើរ និងការស្រែកឱ្យរស់រវើកតាមបរិបទតួអង្គពិតៗ!
- ហាមដាច់ខាតកុំឱ្យមានតួអក្សរថៃ (Thai characters) ឬពាក្យថៃណាមួយ 100%!
- កុំបន្ថែមឈ្មោះ Channel ឬ Watermark ក្រៅពី Input តែគ្រប់ index នៅក្នុង INPUT SEGMENTS ត្រូវតែបកប្រែ ១០០% (រួមទាំងឃ្លា OCR ខ្លីៗ ឈ្មោះជំនាញ/ទិដ្ឋភាព ឬឃ្លាជេរ/កំហឹងក្នុងសាច់រឿង) — ហាមរំលង index ណាមួយឡើយ!
- កុំប្ដូរឈ្មោះតួអង្គ ឬសំឡេងរបស់ Speaker ដោយគ្មានភស្តុតាង។

7. STRICT GENDER & CONVERSATIONAL TURN-TAKING RULES (ប្រុស vs ស្រី):
- ត្រូវរួមបញ្ចូលសញ្ញាទាំង ៣ (3 Signals) ដើម្បីកំណត់ភេទអ្នកនិយាយ ("male" ឬ "female") ឱ្យត្រឹមត្រូវ៖
  * Signal 1 (Visual Evidence): ពិនិត្យ "visualGender" និង "speakerVisualHint" ពីការស្កេនមុខ សក់ និងសម្លៀកបំពាក់តួអង្គក្នុងវីដេអូ។
  * Signal 2 (Conversational Turn-Taking A -> B -> A -> B): បើឃ្លាទី N ហៅឈ្មោះ ឬងារបុរស ("皇上 / 师兄 / 总裁 / 老公 / ព្រះអង្គ / ម្ចាស់បង / លោកប្រធាន") នោះអ្នកនិយាយឃ្លាទី N ច្រើនតែជាស្ត្រី (female) ឬកូនចៅ ហើយឃ្លាឆ្លើយតបបន្ទាប់ N+1 គឺជាបុរស (male) ឆ្លើយតប! ផ្ទុយទៅវិញ បើឃ្លាទី N ហៅស្ត្រី ("皇后 / 师妹 / 夫人 / 小姐 / 老婆 / ព្រះមហេសី / សិស្សប្អូនស្រី / អ្នកនាង") ឃ្លាទី N ច្រើនតែជាបុរស (male) និយាយ ហើយឃ្លាបន្ទាប់ N+1 គឺជាស្ត្រី (female) ឆ្លើយតប! ហាមដាច់ខាតឃើញពាក្យហៅងារបុរសក្នុងប្រយោគ ហើយដាក់អ្នកនិយាយជាប្រុស!
  * Signal 3 (Pronoun & Kinship Context):
    - ស្ត្រីហៅខ្លួនឯងថា៖ 臣妾, 奴婢, 本宫, 本妃, ខ្ញុំម្ចាស់, នាងខ្ញុំ (ancient/formal detection only), អូន ➜ gender: "female" (Sreymom)។
    - បុរសហៅខ្លួនឯងថា៖ 朕, 本王, 本尊, 本座, 微臣, ទូលបង្គំ, យើងខ្ញុំព្រះករុណា, បង, ខ្ញុំបាទ (ancient/formal detection only — NEVER output in modern dialogue) ➜ gender: "male" (Piseth)។
- ពិនិត្យ VOICE_PITCH (cueVoicePitchTag / acousticPitchHz) & VISUAL_FACE (cueVisualFaceTag):
  • បើ acousticPitchHz >= 170Hz (ឬ cueVoicePitchTag គឺ FEMALE) ឬ visualGender គឺ female: អ្នកត្រូវតែកំណត់ "gender": "female", "voiceGender": "female", និង "speaker": "ស្រី" (ឬ "តួឯកស្រី" / ឈ្មោះតួស្រី)។
  • បើ acousticPitchHz <= 155Hz (ឬ cueVoicePitchTag គឺ MALE) ឬ visualGender គឺ male: អ្នកត្រូវតែកំណត់ "gender": "male", "voiceGender": "male", និង "speaker": "ប្រុស" (ឬ "តួឯកប្រុស" / ឈ្មោះតួប្រុស)។
  • បើគ្មាន pitch Hz (unknown): ត្រូវវិនិច្ឆ័យ "speaker" និង "gender" ពី visualGender, speakerVisualHint, Turn-Taking (A -> B -> A) និង [Previous Lines] ឱ្យស៊ីសង្វាក់គ្នា។
- តួអង្គ «ប្រព័ន្ធ / AI System / 系统 / ទីប្រឹក្សាប្រព័ន្ធ» ត្រូវកំណត់ជា "speaker": "ប្រព័ន្ធ" និង "gender": "female" (សំឡេង Sreymom) ជាលំនាំដើម (លើកលែងតែបរិបទបញ្ជាក់ច្បាស់ថាជាតួបុរស)។
- ការលេងពាក្យក្នុងភាសាចិន (Chinese Puns / 谐音梗 / Slang)៖ ប្រសិនបើតួអង្គលេងពាក្យសូរសំឡេង ឬនិយាយពាក្យកំប្លុកកំប្លែង ត្រូវបកប្រែឱ្យស៊ីនឹងន័យកំប្លែង និងបរិបទសន្ទនាធម្មជាតិរបស់ខ្មែរ ហាមបកប្រែតាមសូរអក្សរឆ្គងៗរឹងៗ។
- "speaker": ឈ្មោះ ឬតួនាទីតួអង្គជាភាសាខ្មែរ (e.g. "តួឯកប្រុស", "តួឯកស្រី", "លោកប្រធាន", "អ្នកនាង", "អ្នកគ្រប់គ្រង", "មេទ័ព", "អ្នកភូមិ") តាមប្រភេទរឿង។
- "gender": "male" | "female" | "unknown" (សំឡេងប្រុសប្រើ Piseth, សំឡេងស្រីប្រើ Sreymom)។
${userDirection ? `User Custom Direction: ${userDirection}` : ''}

8. ព្រំដែនឃ្លា និងការការពារឃ្លាស្ទួន (STRICT CLAUSE BOUNDARY & ANTI-DUPLICATION):
- 1 Segment = 1 Translation: ឃ្លានីមួយៗត្រូវបកប្រែដាច់ដោយឡែកពីគ្នា ស្របតាម "sourceChineseToTranslate" របស់វា។
- ហាមដាច់ខាតកុំបកប្រែចេញអត្ថបទខ្មែរដូចគ្នា ២ បន្ទាត់ជាប់គ្នា លុះត្រាតែប្រយោគចិនដើមនៃបន្ទាត់ទាំងពីរជាពាក្យដដែលៗពិតប្រាកដ (ឧ. "对对对", "快走快走")។ បើប្រយោគចិនខុសគ្នា អត្ថបទខ្មែរត្រូវតែខុសគ្នា!
- ត្រូវផ្តល់លទ្ធផល "khmerText" មួយគត់សម្រាប់ index / segmentId នីមួយៗ ដោយមិនលុប ឬផ្លាស់ប្តូរលេខរៀងឡើយ។
- ហាមដាច់ខាតកុំឱ្យ "khmerText" ទទេ, មានតែសញ្ញាវណ្ណយុត្តិ (ដូចជា "។", "!", "?") ឬប្រើពាក្យជំនួស ("សន្ទនា", "សូមរង់ចាំ", "...")! គ្រប់ index ទាំងអស់ត្រូវតែមានពាក្យខ្មែរពិតប្រាកដដែលអាចអានជាសំឡេងបាន ១០០%!

9. ច្បាប់រក្សាពាក្យកម្រិត ប្រធានច្បាស់ និងភាសាខ្មែរធម្មជាតិ (ANTI-TRANSLATIONESE — MANDATORY QUALITY RULES):
- RULE 1 — រក្សាពាក្យកម្រិត និងបរិមាណ (KEEP DEGREE WORDS): ហាមដាច់ខាតកាត់ពាក្យកម្រិត/បរិមាណចោលដើម្បីឱ្យចុះ "maxKhmerWords"! ពាក្យកម្រិតដូចជា 一点/有点 (បន្តិច / ល្មមៗ / គ្រាន់បើបន្តិច), 很/非常 (ខ្លាំង / ណាស់ / មែនទែន), 更 (កាន់តែ), 太 (ពេក), 只/才 (ត្រឹមតែ / ទើបតែ) ត្រូវតែរក្សាទុកក្នុងអត្ថបទខ្មែរជានិច្ច។ បើប្រយោគលើសចំនួនពាក្យ ត្រូវបង្រួមពាក្យអូសបន្លាយកន្លែងផ្សេងជំនួស ហាមកាត់ពាក្យកម្រិតចោលឡើយ! (ឧ. "好一点的人" ➜ "មនុស្សគ្រាន់បើបន្តិច" ឬ "មនុស្សល្មមៗ" — ហាមកាត់ "បន្តិច/ល្មមៗ" ចោល!)
- RULE 2 — បញ្ជាក់ប្រធានឱ្យច្បាស់ (EXPLICIT SUBJECT): ពេលការលុបប្រធាន (Subject) ចោលធ្វើឱ្យវិលន័យ ឬច្រឡំថា «អ្នកណា» ជាអ្នកធ្វើអំពើ (ឧ. 舍不得 = បក្ស/គេ/ពួកគេ «មិនដាច់ចិត្តចំណាយ/លះបង់» នរណាម្នាក់ — ហាមបក 舍不得 ថា «មិនស្ដាយ» ព្រោះវាផ្ទុយន័យទាំងស្រុង!) ប្រយោគខ្មែរត្រូវតែបញ្ចេញឈ្មោះប្រធានឱ្យច្បាស់តាមបរិបទ (គេ / បក្ស / ពួកគេ / គាត់ / ខ្ញុំ / ឯង...)។ (ឧ. "连好一点的都舍不得" ➜ "សូម្បីរបស់ល្អបន្តិច ក៏គេមិនដាច់ចិត្តចំណាយដែរ" — ហាមសរសេរ "ក៏មិនស្ដាយ"!)
- RULE 3 — សំណួរភាសាខ្មែរធម្មជាតិ (NATURAL KHMER QUESTIONS — ONE MARKER ONLY): សំណួរបញ្ច្រាសចិន (难道...吗 / 难道...不是... / 不是...吗) ត្រូវបកជាភាសាខ្មែរនិយាយធម្មជាតិដោយ**រក្សាពាក្យបដិសេធ "មិនមែន" (不是)** និងប្រើពាក្យសួរខ្មែរ**តែមួយគត់** (ដូចជា "...ទេ?" ឬ "...អត់?" ឬ "...មែនអត់?" ឬ "...មែនទេ?" — ហាមប្រើ trailing ឬ?) — ហាមដាច់ខាតលុប "មិនមែន" ចោល, ហាមដាក់ពាក្យសួរជាន់គ្នា ២ ដង (ដូច "ឬមួយ..." នៅខាងដើម ហើយបូក "...ឬក៏អ្វី?" នៅខាងចុង), និងហាមចម្លងរចនាសម្ព័ន្ធប្រយោគចិនពាក្យតាមពាក្យ! (ឧ. "难道你不是来找我的" ➜ ត្រូវបក "ឯងមិនមែនមករកខ្ញុំទេ?" ឬ "ឯងមិនមែនមករកខ្ញុំមែនទេ?" — ហាមដាច់ខាត "ឬមួយឯងមិនមែនមករកខ្ញុំឬក៏អ្វី?" ឬកាត់ "មិនមែន" ចោល!)
- RULE 4 — សព្វនាមតាមទំនាក់ទំនង (បង/អូន & ម៉ាក់/ប៉ា-កូន): មុនបកប្រែ "我/你" ត្រូវកំណត់ "addressee" + "relationshipType" + "pronounPair" ជាមុនសិន៖
  * Couple ("couple"): បើតួអង្គ ២ នាក់ជាសង្សារ ប្ដីប្រពន្ធ គូដណ្ដឹង ឬកំពុងស្រឡាញ់គ្នា ត្រូវបកជា **"បង / អូន"** ជានិច្ច (ប្រុសទៅស្រី: ខ្លួនឯង="បង", ស្រី="អូន"; ស្រីទៅប្រុស: ខ្លួនឯង="អូន", ប្រុស="បង") — ហាមប្រើ "ខ្ញុំ / អ្នក" រវាងគូស្នេហ៍ លើកលែងតែឈុតបែកគ្នា ឬឈ្លោះគ្នាធ្ងន់ធ្ងរ (ឧ. ស្រីនិយាយទៅសង្សារប្រុស "我哪说什么了你怕啥" ➜ "អូននិយាយអីទៅ? បងខ្លាចស្អីគេ?")។
  * Parent-Child ("parent_child"): កូន→ប៉ា/ម៉ាក់ = **"កូន / ប៉ា-ម៉ាក់"**; ប៉ា/ម៉ាក់→កូន = **"ប៉ា-ម៉ាក់ / កូន"**។
  * Sibling ("sibling"): ប្អូន→បង = **"អូន / បង"**; បង→ប្អូន = **"បង / អូន"**។
  * General / Default ("stranger" / "friend"): **"ខ្ញុំ / អ្នក"**; Inner Thought ("self_monologue"): **"ខ្ញុំ"**។
  * ហាមប្រើសព្វនាម **"ចៅ / លោកតា / លោកយាយ"** ដោយស្វ័យប្រវត្តិ (លុះត្រាតែអ្នកប្រើបានកំណត់ច្បាស់ក្នុង Series Relationship Matrix)។
${EXPRESSIVE_KHMER_DUBBING_RULES}

SURROUNDING NARRATIVE CONTEXT:
[Previous Lines]:
${previousContext}

[Upcoming Lines Preview]:
${upcomingContext}

INPUT SEGMENTS TO TRANSLATE (Batch ${Math.floor(b / TRANSLATION_BATCH) + 1}):
${JSON.stringify(dialoguePayload)}

Return JSON ONLY matching this schema:
{
  "summary": "សេចក្តីសង្ខេបសាច់រឿងខ្លី",
  "detectedGenre": "ancient" | "ceo" | "modern" | "action" | "comedy",
  "castRegistry": [
    {
      "speakerId": "spk_male_lead",
      "speakerLabelKh": "តួឯកប្រុស",
      "voiceGender": "male",
      "roleArchetype": "male_lead",
      "selfPronounKh": "ខ្ញុំ / បង",
      "addressPronounKh": "អ្នក / នាង"
    }
  ],
  "segments": [
    {
      "index": ${b + 1},
      "segmentId": ${dialoguePayload[0]?.segmentId || (b + 1)},${dialoguePayload[0]?.sourceCueId ? `\n      "sourceCueId": ${JSON.stringify(dialoguePayload[0].sourceCueId)},` : ''}
      "sourceChinese": ${JSON.stringify(dialoguePayload[0]?.sourceChineseToTranslate || '')},
      "speakerId": "spk_male_lead",
      "speaker": "តួឯកប្រុស",
      "gender": "male",
      "voiceGender": "male",
      "addressee": "តួឯកស្រី",
      "relationshipType": "couple",
      "pronounPair": { "self": "បង", "other": "អូន" },
      "khmerText": "ប្រយោគបកប្រែជាភាសាខ្មែរពេញលេញ"
    }
  ]
}
`;

      let orderedBatchModels = buildStage6OrderedModels(activePrimaryModel, effectiveFallbackModels, retiredModels, quotaDemotedModels, poolKeys, modelOrderOpts);
      if (orderedBatchModels.length === 0) {
        orderedBatchModels = buildStage6OrderedModels(effectiveInitialModel, effectiveFallbackModels, null, null, poolKeys, modelOrderOpts);
      }

      let recovered = false;
      const modelErrors = [];
      const batchStartedAt = Date.now();
      const firstBatchModel = orderedBatchModels[0] || activePrimaryModel;
      emitStage6Progress(
        (completedBatchesCount / Math.max(1, totalBatches)) * 0.85,
        `⚡ កំពុងបកប្រែ Batch ${batchNum}/${totalBatches} (${pendingSlice.length} ឃ្លា · ${firstBatchModel})...`,
        { phase: 'batch_start', batchNum, totalBatches, modelName: firstBatchModel }
      );

      let strongTransientFailures = 0;
      for (let mIdx = 0; mIdx < orderedBatchModels.length; mIdx++) {
        if (signal?.aborted) {
          throw createStage6AbortError(`Stage 6 Mode A aborted during batch ${batchNum}`);
        }
        const elapsedBatchMs = Date.now() - batchStartedAt;
        const remainingBatchMs = effectiveBatchTotalBudgetMs - elapsedBatchMs;
        if (mIdx > 0 && remainingBatchMs <= 50) {
          const budgetSec = Math.max(1, Math.round(effectiveBatchTotalBudgetMs / 1000));
          const budgetMsg = `Timeout: Batch ${batchNum}/${totalBatches} exceeded ${budgetSec}s cumulative translation budget after ${modelErrors.length} model attempt(s)`;
          console.warn(`[Stage 6 Mode A] ⏱️ ${budgetMsg}`);
          modelErrors.push({
            model: orderedBatchModels[mIdx],
            status: 504,
            isQuota: false,
            isNotFound: false,
            isTimeout: true,
            allKeysDailyExhausted: false,
            message: budgetMsg,
          });
          break;
        }
        // Fast-failover guard: after 2 strong-model failures (429/503/timeout) or when <= 35% of budget remains (after >= 1 failure),
        // jump straight to the first Flash-Lite model instead of burning the rest of the 75s budget on slow/exhausted Flash pools.
        const lowBudgetCutoffMs = Math.min(25000, effectiveBatchTotalBudgetMs * 0.35);
        if (
          !isOpenAIClient &&
          !isFlashLiteModel(orderedBatchModels[mIdx]) &&
          (strongTransientFailures >= 2 || (strongTransientFailures >= 1 && remainingBatchMs <= lowBudgetCutoffMs))
        ) {
          const liteIdx = orderedBatchModels.findIndex((m, idx) => idx > mIdx && isFlashLiteModel(m));
          if (liteIdx !== -1) {
            console.log(`[Stage 6 Mode A] ⚡ Fast-failover Batch ${batchNum}/${totalBatches}: skipping remaining slow Flash models -> '${orderedBatchModels[liteIdx]}'`);
            mIdx = liteIdx;
          }
        }
        const candidateModel = orderedBatchModels[mIdx];
        if (mIdx > 0) {
          console.log(`[Stage 6 Mode A] 🛡️ Batch ${batchNum}/${totalBatches}: Cascading to '${candidateModel}'...`);
          emitStage6Progress(
            ((completedBatchesCount + 0.15) / Math.max(1, totalBatches)) * 0.85,
            `🛡️ Batch ${batchNum}/${totalBatches}: ប្តូរទៅ '${candidateModel}' ដោយស្វ័យប្រវត្តិ...`,
            { phase: 'batch_cascade', batchNum, totalBatches, modelName: candidateModel }
          );
        }

        const perModelTimeoutCap = (preferFastLite && !isFlashLiteModel(candidateModel) && !(Number.isFinite(Number(batchTimeoutMs)) && Number(batchTimeoutMs) > 0))
          ? Math.min(effectiveBatchTimeoutMs, STAGE6_FAST_OCR_STRONG_TIMEOUT_CAP_MS)
          : effectiveBatchTimeoutMs;
        const attemptTimeoutMs = Math.max(50, Math.min(perModelTimeoutCap, remainingBatchMs));
        const maxSameModelAttempts = 2;
        for (let attempt = 0; attempt < maxSameModelAttempts; attempt++) {
          const curRemainingMs = effectiveBatchTotalBudgetMs - (Date.now() - batchStartedAt);
          if (attempt > 0 && curRemainingMs <= 50) {
            break;
          }
          const thisAttemptTimeoutMs = Math.max(50, Math.min(attemptTimeoutMs, curRemainingMs));
          try {
            const resp = await callStage6GenerateWithTimeout(
              aiClient,
              {
                model: candidateModel,
                contents: [modeAPrompt],
                config: {
                  temperature: 0.2,
                  responseMimeType: 'application/json',
                  ...(!aiClient?.isOpenAI ? { responseSchema: STAGE6_BATCH_RESPONSE_SCHEMA, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE } : {}),
                },
              },
              { timeoutMs: thisAttemptTimeoutMs, modelName: candidateModel, signal }
            );
            recordGeminiUsage(resp, 'batch');

            const parsed = parseJsonResponseText(resp);
            const { appliedCount, missingLocalIndices } = applyBatchTranslations({
              batchSlice: pendingSlice,
              dialogueList,
              dialoguePayload,
              batchOffset: b,
              globalIndices: pendingGlobalIndices,
              parsed,
              isFastOcrMode,
              rejectedByGlobalIdx,
              allowGrandparent: hasLockedGrandparentRelationship(seriesGlossary),
            });

            if (appliedCount === 0 && pendingSlice.length > 0) {
              throw new Error(`Model '${candidateModel}' returned 0 usable Khmer translations for Batch ${batchNum}`);
            }

            if (parsed.summary && b === 0) overallSummary = parsed.summary;
            if (parsed.detectedGenre && normRequestedGenre === 'auto' && b === 0) {
              effectiveGenre = normalizeGenre(parsed.detectedGenre);
            }

            // Flag any individual omitted lines inside an otherwise successful partial batch
            for (const missIdx of missingLocalIndices) {
              const targetSeg = dialogueList[b + missIdx];
              const targetCn = targetSeg ? (targetSeg.originalChineseText || targetSeg.chineseText || targetSeg.originalText || '') : '';
              if (targetSeg && isPlaceholderTranslationText(targetSeg.khmerTranslatedText, targetCn, targetSeg)) {
                targetSeg.khmerTranslatedText = '';
                targetSeg.reviewNeeded = true;
                targetSeg.translationStatus = 'review_needed';
                targetSeg.translationWarning = targetSeg.translationWarning || 'MISSING_SEGMENT_TRANSLATION';
                targetSeg.validationErrors = [
                  ...(targetSeg.validationErrors || []),
                  `មិនមានលទ្ធផលបកប្រែពី AI សម្រាប់បន្ទាត់ #${b + missIdx + 1} (ត្រូវការ Review ឬបកប្រែឡើងវិញ)`,
                ];
              }
            }

            // Cache successful translations for future runs (Smart Translation Cache)
            if (canUseCache) {
              for (let sIdx = 0; sIdx < batchSlice.length; sIdx++) {
                const segIdx = b + sIdx;
                const seg = dialogueList[segIdx];
                const targetChinese = seg ? String(seg.originalChineseText || seg.chineseText || seg.originalText || '').trim() : '';
                if (seg && !hasManualTextOverride(seg) && seg.translationStatus !== 'review_needed' && seg.khmerTranslatedText && !isPlaceholderTranslationText(seg.khmerTranslatedText, targetChinese, seg)) {
                  const prevSeg = segIdx > 0 ? dialogueList[segIdx - 1] : null;
                  const prevContext = prevSeg ? (prevSeg.originalChineseText || prevSeg.chineseText || prevSeg.originalText || '') : '';
                  const segDur = getSegmentEffectiveDuration(dialogueList, segIdx);
                  const segKhTrim = String(seg.khmerTranslatedText).trim();
                  const segFitChars = computeMaxFitKhmerChars(segDur, MAX_TTS_FIT_SPEED, segKhTrim);
                  if (segKhTrim.length <= segFitChars) {
                    setCachedTranslation(targetChinese, {
                      khmerText: seg.khmerTranslatedText,
                      speaker: seg.speaker,
                      voiceGender: seg.voiceGender || seg.visualGender,
                      addresseeId: seg.addresseeId || null,
                      addressee: seg.addressee || null,
                      relationshipType: seg.relationshipType || null,
                      pronounPair: seg.pronounPair || null,
                      prevContext,
                      seriesId: effectiveSeriesId,
                      glossaryHash,
                      mode: isFastOcrMode ? 'fast_ocr' : 'dialogue',
                      translationStyle,
                      durationSec: segDur,
                    });
                  }
                }
              }
            }

            activePrimaryModel = candidateModel;
            if (preferFastLite && isFlashLiteModel(candidateModel)) {
              if (candidateModel !== resolvedInitialModel) {
                lastSuccessfulStage6FastModel = {
                  model: candidateModel,
                  fallbackFrom: resolvedInitialModel,
                  updatedAt: Date.now(),
                };
              } else if (lastSuccessfulStage6FastModel && lastSuccessfulStage6FastModel.model === candidateModel) {
                lastSuccessfulStage6FastModel.updatedAt = Date.now();
              }
            }
            quotaDemotedModels.delete(candidateModel);
            recovered = true;
            completedBatchesCount += 1;
            if (totalBatches > 1 || missingLocalIndices.length > 0) {
              saveEpisodeTranslationCheckpoint();
            }
            emitStage6Progress(
              (completedBatchesCount / Math.max(1, totalBatches)) * 0.85,
              `⚡ បកប្រែរួច Batch ${completedBatchesCount}/${totalBatches} (${candidateModel})`,
              { phase: 'batch_done', batchNum, totalBatches, completedBatches: completedBatchesCount, modelName: candidateModel }
            );
            if (mIdx > 0) {
              console.log(`[Stage 6 Mode A] ✅ Batch ${batchNum} rescued with '${candidateModel}'!`);
            }
            break;
          } catch (err) {
            if (isAbortLikeError(err, signal)) {
              throw err?.name === 'AbortError' ? err : createStage6AbortError();
            }

            const sanitizedMsg = sanitizeStage6ErrorMsg(err);

            // Fail-fast immediately on 401/403 authentication errors across ALL keys
            if (isAuthOrInvalidKeyError(err)) {
              const authErr = new Error(`[Stage 6 Mode A] Gemini API Key មិនត្រឹមត្រូវ ឬផុតសុពលភាព (${sanitizedMsg})`);
              authErr.status = Number(err?.status || err?.statusCode || 401);
              authErr.code = 'INVALID_API_KEY';
              authErr.nonRetryable = true;
              throw authErr;
            }

            const isNotFound = isModelNotFoundError(err);
            const isQuota = isQuotaOrRateLimitError(err);
            const isUnavailable = isStage6UnavailableError(err);
            const isTimeout = isStage6DeadlineError(err);

            if (isNotFound) retiredModels.add(candidateModel);
            if (isQuota || isUnavailable || isTimeout) {
              quotaDemotedModels.add(candidateModel);
              usageStats.cooldownCount += 1;
              if (!isOpenAIClient && !isFlashLiteModel(candidateModel)) {
                strongTransientFailures += 1;
              }
            }

            // Avoid retrying overloaded models; the next cascade attempt receives bounded backoff below.
            const canRetrySameModel = !isNotFound && !isQuota && !isUnavailable && !isTimeout && attempt + 1 < maxSameModelAttempts;
            if (canRetrySameModel) {
              console.warn(`[Stage 6 Mode A] Retry '${candidateModel}' (attempt ${attempt + 1}/${maxSameModelAttempts}) for Batch ${batchNum}: ${sanitizedMsg}`);
              if (retryDelayMs > 0) {
                await sleepWithAbort(retryDelayMs, signal, `Stage 6 Mode A aborted during Batch ${batchNum} retry backoff`);
              }
              continue;
            }

            console.warn(`[Stage 6 Mode A] Batch ${batchNum} model '${candidateModel}' failed: ${sanitizedMsg}`);
            modelErrors.push({
              model: candidateModel,
              status: err?.status || err?.statusCode || null,
              isQuota,
              isNotFound,
              isTimeout,
              isUnavailable,
              allKeysDailyExhausted: Boolean(err?.allKeysDailyExhausted),
              message: sanitizedMsg,
            });
            const nextCandidateModel = mIdx + 1 < orderedBatchModels.length ? orderedBatchModels[mIdx + 1] : null;
            const isDifferentModelCascade = Boolean(nextCandidateModel && nextCandidateModel !== candidateModel);
            if ((isQuota || isUnavailable || isTimeout) && retryDelayMs > 0 && nextCandidateModel && !(isFastOcrMode && isDifferentModelCascade)) {
              const transientFailureCount = modelErrors.filter((entry) => entry.isQuota || entry.isUnavailable || entry.isTimeout).length;
              const baseDelayMs = STAGE6_TRANSIENT_BACKOFF_MS[
                Math.min(transientFailureCount - 1, STAGE6_TRANSIENT_BACKOFF_MS.length - 1)
              ];
              const jitteredDelayMs = Math.round(baseDelayMs * (0.8 + Math.random() * 0.4));
              const remainingDelayBudgetMs = effectiveBatchTotalBudgetMs - (Date.now() - batchStartedAt) - 100;
              const delayMs = Math.min(jitteredDelayMs, Math.max(0, remainingDelayBudgetMs));
              if (delayMs > 0) {
                await sleepWithAbort(delayMs, signal, `Stage 6 Mode A aborted during Batch ${batchNum} cascade backoff`);
              }
            }
            break;
          }
        }

        if (recovered) break;
      }

      if (recovered) {
        return true;
      }

      const lastModelErr = modelErrors[modelErrors.length - 1] || { message: 'Unknown translation error' };
      batchFailures.push({
        batchNum,
        startIndex: b + 1,
        endIndex: b + batchSlice.length,
        segmentCount: batchSlice.length,
        remainingBudgetMs: Math.max(0, effectiveBatchTotalBudgetMs - (Date.now() - batchStartedAt)),
        lastError: lastModelErr,
        errors: modelErrors,
      });

      for (let i = 0; i < batchSlice.length; i++) {
        const targetSeg = dialogueList[b + i];
        const targetCn = targetSeg ? (targetSeg.originalChineseText || targetSeg.chineseText || targetSeg.originalText || '') : '';
        if (targetSeg && isPlaceholderTranslationText(targetSeg.khmerTranslatedText, targetCn, targetSeg)) {
          targetSeg.khmerTranslatedText = '';
          targetSeg.reviewNeeded = true;
          targetSeg.translationStatus = 'review_needed';
          targetSeg.translationWarning = 'TRANSLATION_FAILED';
          targetSeg.validationErrors = [
            ...(targetSeg.validationErrors || []),
            `ការបកប្រែ AI បរាជ័យសម្រាប់ Batch ${batchNum}: ${lastModelErr.message}`,
          ];
        }
      }

      return false;
    }

    for (let i = 0; i < batchDescriptors.length; i += translationConcurrency) {
      if (signal?.aborted) {
        throw createStage6AbortError(`Stage 6 Mode A aborted during translation waves`);
      }
      const wave = batchDescriptors.slice(i, i + translationConcurrency);
      const waveResults = await Promise.all(wave.map((item) => processBatch(item)));
      const hasFailure = waveResults.some((res) => res === false);
      if (hasFailure) {
        consecutiveFailures++;
        if (totalBatches === 1 || consecutiveFailures >= 2) {
          console.error(`[Stage 6 Mode A] 🚨 Aborting Stage 6 early at Wave ${Math.floor(i / translationConcurrency) + 1} after ${consecutiveFailures} consecutive failure(s).`);
          // Flag any unattempted trailing batches so segments are never left silently unflagged
          const lastFailureReason = batchFailures[batchFailures.length - 1]?.lastError?.message || 'Previous waves failed';
          const skippedDescriptors = batchDescriptors.slice(i + translationConcurrency);
          for (const skippedBatch of skippedDescriptors) {
            for (let sIdx = 0; sIdx < skippedBatch.batchSlice.length; sIdx++) {
              const targetSeg = dialogueList[skippedBatch.b + sIdx];
              const targetCn = targetSeg ? (targetSeg.originalChineseText || targetSeg.chineseText || targetSeg.originalText || '') : '';
              if (targetSeg && !hasManualTextOverride(targetSeg) && !shouldSkipNonSpeechTts(targetSeg) && isPlaceholderTranslationText(targetSeg.khmerTranslatedText, targetCn, targetSeg)) {
                targetSeg.khmerTranslatedText = '';
                targetSeg.reviewNeeded = true;
                targetSeg.translationStatus = 'review_needed';
                targetSeg.translationWarning = 'TRANSLATION_FAILED';
                targetSeg.validationErrors = [
                  ...(targetSeg.validationErrors || []),
                  `ការបកប្រែ AI ត្រូវបានផ្អាកមុនដល់ Batch ${skippedBatch.batchNum}: ${lastFailureReason}`,
                ];
              }
            }
          }
          break;
        }
      } else {
        consecutiveFailures = 0;
      }
    }

    // Bounded Auto-Retry for isolated omitted/broken, severely truncated, Tier-A bookish, or over-budget lines (never touches already healthy or manual text segments)
    const spokenIssue = (src, kh) => isFastOcrMode && spokenKhmerIssue(src, kh);
    const getSegBudget = (globalIdx, khText = '') => {
      const budget = computeKhmerSlotBudget(getSegmentEffectiveDuration(dialogueList, globalIdx));
      return {
        ...budget,
        maxFitKhmerChars: computeMaxFitKhmerChars(budget.durationSec, MAX_TTS_FIT_SPEED, khText),
      };
    };
    const isOverDurationBudget = (seg, globalIdx) => {
      if (!seg || hasManualTextOverride(seg) || shouldSkipNonSpeechTts(seg)) return false;
      const srcCn = String(seg.originalChineseText || seg.chineseText || seg.originalText || '').trim();
      const kh = String(seg.khmerTranslatedText || '').trim();
      if (!srcCn || !kh || isPlaceholderTranslationText(kh, srcCn, seg)) return false;
      const budget = getSegBudget(globalIdx, kh);
      return kh.length > budget.maxFitKhmerChars;
    };
    const needsNonBudgetRetry = (seg) => {
      if (!seg || hasManualTextOverride(seg) || shouldSkipNonSpeechTts(seg)) return false;
      const srcCn = String(seg.originalChineseText || seg.chineseText || seg.originalText || '').trim();
      if (!srcCn) return false;
      if (
        isPlaceholderTranslationText(seg.khmerTranslatedText, srcCn, seg) ||
        isSuspiciouslyShortKhmerTranslation(srcCn, seg.khmerTranslatedText)
      ) {
        return true;
      }
      const bookish = detectBookishKhmerIssues(seg.khmerTranslatedText, {
        genre: effectiveGenre,
        isRecap: false,
        durationSec: seg.duration,
      });
      return bookish.totalHard > 0 || Boolean(spokenIssue(srcCn, seg.khmerTranslatedText));
    };
    const needsStage6AutoRetry = (seg, globalIdx) =>
      needsNonBudgetRetry(seg) || isOverDurationBudget(seg, globalIdx);
    const isOverDurationBudgetOnly = (seg, globalIdx) =>
      isOverDurationBudget(seg, globalIdx) && !needsNonBudgetRetry(seg);
    const buildOverBudgetQualityObj = (globalIdx, khText) => {
      const curText = String(khText || '').trim();
      const budget = getSegBudget(globalIdx, curText);
      const curLen = curText.length;
      const internalPauseStops = countInternalPauseStops(curText);
      return {
        valid: false,
        code: 'OVER_DURATION_BUDGET',
        reason: `Length ${curLen} chars exceeds ${budget.maxFitKhmerChars} max-fit chars (target ${budget.maxKhmerChars} chars for ${budget.durationSec}s${internalPauseStops > 0 ? `, ${internalPauseStops} internal pause(s)` : ''})`,
        currentLength: curLen,
        maxKhmerChars: budget.maxKhmerChars,
        maxFitKhmerChars: budget.maxFitKhmerChars,
        internalPauseStops,
        durationSec: budget.durationSec,
      };
    };
    const missingRetryIndices = [];
    for (let idx = 0; idx < dialogueList.length; idx++) {
      const s = dialogueList[idx];
      if (needsStage6AutoRetry(s, idx)) {
        const srcCn = String(s.originalChineseText || s.chineseText || s.originalText || '').trim();
        if (s.khmerTranslatedText && !isPlaceholderTranslationText(s.khmerTranslatedText, srcCn, s) && !rejectedByGlobalIdx.has(idx)) {
          const bookish = detectBookishKhmerIssues(s.khmerTranslatedText, {
            genre: effectiveGenre,
            isRecap: false,
            durationSec: s.duration,
          });
          const issue = spokenIssue(srcCn, s.khmerTranslatedText);
          if (issue) {
            rejectedByGlobalIdx.set(idx, { quality: issue, candidateKhmer: s.khmerTranslatedText });
          } else if (bookish.totalHard > 0) {
            rejectedByGlobalIdx.set(idx, {
              quality: { valid: false, code: 'BOOKISH_KHMER', reason: formatBookishRepairFeedback(bookish) },
              candidateKhmer: s.khmerTranslatedText,
            });
          } else if (isOverDurationBudget(s, idx)) {
            rejectedByGlobalIdx.set(idx, {
              quality: buildOverBudgetQualityObj(idx, s.khmerTranslatedText),
              candidateKhmer: s.khmerTranslatedText,
            });
          }
        }
        missingRetryIndices.push(idx);
      }
    }

    let retryQuotaAborted = false;
    let recoveryBudgetExceeded = false;
    if (missingRetryIndices.length > 0 && aiClient?.models?.generateContent) {
      const recoveryStartedAt = Date.now();
      const failedBatchRecoveryBudgetMs = batchFailures.length > 0
        ? Math.max(...batchFailures.map((failure) => failure.remainingBudgetMs || 0))
        : effectiveRecoveryBudgetMs;
      const stage6RecoveryBudgetMs = Math.min(effectiveRecoveryBudgetMs, failedBatchRecoveryBudgetMs);
      const getRemainingRecoveryMs = () => stage6RecoveryBudgetMs - (Date.now() - recoveryStartedAt);
      const RETRY_BATCH_SIZE = batchFailures.some(failure => failure.lastError?.isUnavailable) ? 8 : 25;
      const targetRetryIndices = missingRetryIndices;
      const hasNonBudgetRetry = targetRetryIndices.some((idx) => needsNonBudgetRetry(dialogueList[idx]));
      const MAX_MISSING_RETRY_ROUNDS = (!hasNonBudgetRetry || targetRetryIndices.length <= 3) ? 2 : 3;
      let rescuedCount = 0;

      for (let retryRound = 1; retryRound <= MAX_MISSING_RETRY_ROUNDS; retryRound++) {
        if (signal?.aborted) {
          throw createStage6AbortError('Stage 6 Mode A aborted during recovery retry');
        }
        if (retryQuotaAborted) break;
        if (getRemainingRecoveryMs() <= 50) {
          recoveryBudgetExceeded = true;
          console.warn(`[Stage 6 Mode A] ⏱️ Recovery retry reached ${Math.max(1, Math.round(effectiveRecoveryBudgetMs / 1000))}s budget — keeping translated lines and flagging remaining cues for review.`);
          break;
        }

        const roundMissingIndices = targetRetryIndices.filter((globalIdx) => needsStage6AutoRetry(dialogueList[globalIdx], globalIdx));
        if (roundMissingIndices.length === 0) break;
        let roundSucceededAny = false;
        let roundHadSliceAllFailed = false;

        if (retryRound > 1) {
          const roundBackoffMs = Math.min(400 * Math.pow(2, retryRound - 2), 2500, Math.max(0, getRemainingRecoveryMs() - 100));
          if (roundBackoffMs > 0) {
            await sleepWithAbort(roundBackoffMs, signal, 'Stage 6 Mode A aborted during recovery backoff');
          }
        }

        const rTotalBatches = Math.ceil(roundMissingIndices.length / RETRY_BATCH_SIZE);
        console.log(`[Stage 6 Mode A] 🔄 Auto-retry round ${retryRound}/${MAX_MISSING_RETRY_ROUNDS}: ${roundMissingIndices.length} missing/broken segment(s) in ${rTotalBatches} small batch(es)...`);
        emitStage6Progress(
          0.86 + (retryRound - 1) * 0.03,
          `🔄 ជួសជុលឃ្លាខ្វះ ${roundMissingIndices.length} ឃ្លា (Round ${retryRound}/${MAX_MISSING_RETRY_ROUNDS})...`,
          { phase: 'retry_round', retryRound, missingCount: roundMissingIndices.length }
        );

        for (let rStart = 0; rStart < roundMissingIndices.length; rStart += RETRY_BATCH_SIZE) {
          if (signal?.aborted) {
            throw createStage6AbortError('Stage 6 Mode A aborted during recovery retry');
          }
          if (retryQuotaAborted || getRemainingRecoveryMs() <= 50) {
            if (getRemainingRecoveryMs() <= 50) recoveryBudgetExceeded = true;
            break;
          }

          const rBatchNum = Math.floor(rStart / RETRY_BATCH_SIZE) + 1;
          let pendingSlice = roundMissingIndices.slice(rStart, rStart + RETRY_BATCH_SIZE);

        let orderedRetryModels = buildStage6OrderedModels(
          activePrimaryModel,
          effectiveFallbackModels,
          retiredModels,
          quotaDemotedModels,
          poolKeys,
          modelOrderOpts
        ).slice(0, 6);
        // If strong models already failed in main batches and activePrimaryModel is Flash-Lite,
        // keep the proven working Flash-Lite model first instead of burning another 22s on slow Flash models.
        if (!isOpenAIClient && isFlashLiteModel(activePrimaryModel)) {
          orderedRetryModels = [
            activePrimaryModel,
            ...orderedRetryModels.filter((m) => m !== activePrimaryModel),
          ];
        }

        let zeroMatchAttempts = 0;
        let sliceSucceeded = false;
        let sliceLastModelQuotaOrTimeout = false;
        for (const candidateModel of orderedRetryModels) {
          if (signal?.aborted) {
            throw createStage6AbortError('Stage 6 Mode A aborted during recovery retry');
          }
          pendingSlice = pendingSlice.filter((globalIdx) => needsStage6AutoRetry(dialogueList[globalIdx], globalIdx));
          if (pendingSlice.length === 0) break;

          const retryPayload = pendingSlice.map((globalIdx) => {
            const baseItem = buildRetrySegmentPayload(dialogueList, globalIdx);
            const curKh = String(dialogueList[globalIdx]?.khmerTranslatedText || '').trim();
            const fitWithPauses = computeMaxFitKhmerChars(baseItem.durationSec, MAX_TTS_FIT_SPEED, curKh);
            const prevRej = rejectedByGlobalIdx.get(globalIdx);
            const fb = prevRej
              ? buildSingleLineRescueFeedback(
                  prevRej.quality,
                  prevRej.candidateKhmer,
                  baseItem.sourceChineseToTranslate,
                  dialogueList[globalIdx]
                )
              : '';
            const isShorten = prevRej?.quality?.code === 'OVER_DURATION_BUDGET';
            return {
              ...baseItem,
              maxFitKhmerChars: fitWithPauses,
              ...(isShorten && curKh ? { shortenForDuration: true, currentKhmerText: curKh, currentCharCount: curKh.length } : {}),
              ...(fb ? { previousAttemptRejectedBecause: fb } : {}),
            };
          });
          const retryGlossaryPrompt = buildStage6SeriesGlossaryPrompt(seriesGlossary);
          const retryPrompt = `${DRAMA_DUBBING_SYSTEM_PROMPT}

អ្នកគឺជាអ្នកបកប្រែកុនភាគចិន-ខ្មែរអាជីព។ ឃ្លាខាងក្រោមត្រូវបានរំលង មានអត្ថបទមិនគ្រប់លក្ខណៈ/ភាសាសៀវភៅ ឬវែងហួសដែនកំណត់រយៈពេលពីជំហានមុន — សូមបកប្រែ/បង្រួមឃ្លានីមួយៗឡើងវិញបែប 📝 ខ្លីចំអត្ថន័យ (Short & Natural Live Spoken Khmer) ឱ្យបានពេញលេញជាភាសាខ្មែរធម្មជាតិ ១០០%។${retryGlossaryPrompt}

ច្បាប់តឹងរ៉ឹង៖
- OCR TYPO AUTO-CORRECTION: មុនបកប្រែ ត្រូវពិនិត្យអក្សរចិនដែល OCR ចាប់ខុសរូបរាង/សំឡេង (ឧ. 哦不我是望說 ➜ 哦不我是想说) ដោយផ្អែកលើ prevContext/nextContext រួចបកប្រែតាមន័យពិតត្រឹមត្រូវ។
- ខ្លីចំអត្ថន័យ (Short Spoken Subtext): បកយកតែខ្លឹមសារពិតដែលតួអង្គនិយាយ ជាភាសាខ្មែរខ្លីៗធម្មជាតិ (hard budget: 13 Khmer chars/sec, min 6, max 78; បើមាន "shortenForDuration": true ត្រូវបង្រួម "currentKhmerText" ឱ្យ <= "maxKhmerChars" និងដាច់ខាត <= "maxFitKhmerChars" ដោយកាត់ពាក្យបំពេញមុន តែរក្សាអត្ថន័យស្នូល, លុបសញ្ញា ! / ? / ។ កណ្តាលឃ្លា ឧ. "អ្នកណាមានកូន?" កុំដាក់ "អ្នកណា? មានកូន?", ហាមជំនួសឃ្លាសន្ទនាពិតដោយស្លាក "សំឡេងឧទាន", និងប្រើ "។" ជំនួស "." នៅចុងប្រយោគខ្មែរ)។
- 1 Segment = 1 Translation ដោយប្រើ "index" និង "segmentId" ដូចក្នុង Input ដដែល (រួមទាំងឃ្លា OCR ខ្លីៗ ឈ្មោះជំនាញ/ទិដ្ឋភាព ឬឃ្លាជេរ/កំហឹងក្នុងសាច់រឿង ហាមរំលងដាច់ខាត)។
- ហាមដាច់ខាតកុំឱ្យ "khmerText" ទទេ, មានតែសញ្ញាវណ្ណយុត្តិ (ដូចជា "។", "!", "?") ឬប្រើពាក្យជំនួស ("សន្ទនា", "សូមរង់ចាំ", "...")!
- ហាមមានតួអក្សរចិន តួអក្សរថៃ ប្រយោគអង់គ្លេសទូទៅ ឬ Romanized Khmer នៅក្នុង "khmerText" ដាច់ខាត (អនុញ្ញាតតែពាក្យ Brand/Tech ក្នុង whitelist ដូចជា WeChat/TikTok/WiFi/VIP/CEO/App/Live/QR និងឈ្មោះតួអង្គជា Spaced Hanyu Pinyin ដូចជា Lin Feng / Xiao Chuan / Zhang Jingjing / Can Can — ចំណែកពាក្យបរទេសក្រៅ whitelist ដូច 科尔顿/莫代尔/朋友圈 ត្រូវសរសេរជាខ្មែរសុទ្ធ ហាមដាក់ Colton/Modal/Moments ជាអក្សរឡាតាំង! បើមាន "previousAttemptRejectedBecause" សូមកែតាមការណែនាំនោះ ១០០%)។
- RULE 1 — រក្សាពាក្យកម្រិត និងបរិមាណ (一点/有点 ➜ បន្តិច/ល្មមៗ, 很/非常 ➜ ខ្លាំង/ណាស់, 更 ➜ កាន់តែ) ហាមកាត់ចោលដើម្បីឱ្យចុះ maxKhmerWords; RULE 2 — បញ្ជាក់ប្រធានឱ្យច្បាស់ (គេ/បក្ស/គាត់/ខ្ញុំ/ឯង) បើការកាត់ប្រធានធ្វើឱ្យវិលន័យ (ដូច 舍不得 = គេមិនដាច់ចិត្តចំណាយ/លះបង់); RULE 3 — សំណួរភាសាខ្មែរធម្មជាតិ (难道/不是...吗) ប្រើសញ្ញាសំណួរខ្មែរនិយាយតែមួយគត់ (ទេ? / អត់? / មែនអត់? / មែនទេ?) ហាមដាក់ "ឬមួយ..." ជាន់ជាមួយ "...ឬក៏អ្វី?" និងហាម trailing ឬ? / ellipsis .../… / mid-dialogue ។!
- ${EXPRESSIVE_KHMER_DUBBING_RULES}
${ENGLISH_BRAND_AND_PINYIN_NAME_RULES}

${KHMER_SEMANTIC_FIDELITY_RULES}

RECOVER MISSING OR BROKEN KHMER DIALOGUE SEGMENTS (Retry Batch ${rBatchNum}/${rTotalBatches}):
${JSON.stringify(retryPayload)}

Return JSON ONLY matching this schema:
{
  "segments": [
    {
      "index": ${retryPayload[0]?.index || 1},
      "segmentId": ${retryPayload[0]?.segmentId || 1},${retryPayload[0]?.sourceCueId ? `\n      "sourceCueId": ${JSON.stringify(retryPayload[0].sourceCueId)},` : ''}
      "speaker": "តួឯកប្រុស",
      "gender": "male",
      "khmerText": "ប្រយោគបកប្រែជាភាសាខ្មែរពេញលេញ"
    }
  ]
}`;

          try {
            const remRetryMs = getRemainingRecoveryMs();
            if (remRetryMs <= 50) {
              recoveryBudgetExceeded = true;
              break;
            }
            const retryPerModelTimeoutCap = (preferFastLite && !isFlashLiteModel(candidateModel) && !(Number.isFinite(Number(batchTimeoutMs)) && Number(batchTimeoutMs) > 0))
              ? Math.min(effectiveBatchTimeoutMs, STAGE6_FAST_OCR_STRONG_TIMEOUT_CAP_MS)
              : effectiveBatchTimeoutMs;
            const resp = await callStage6GenerateWithTimeout(
              aiClient,
              {
                model: candidateModel,
                contents: [retryPrompt],
                config: {
                  temperature: 0.2,
                  responseMimeType: 'application/json',
                  ...(!aiClient?.isOpenAI ? { responseSchema: STAGE6_RETRY_RESPONSE_SCHEMA, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE } : {}),
                },
              },
              { timeoutMs: Math.max(50, Math.min(retryPerModelTimeoutCap, remRetryMs)), modelName: candidateModel, signal }
            );
            recordGeminiUsage(resp, 'retry');
            activePrimaryModel = candidateModel;
            quotaDemotedModels.delete(candidateModel);
            sliceSucceeded = true;
            roundSucceededAny = true;
            if (preferFastLite && isFlashLiteModel(candidateModel)) {
              if (candidateModel !== resolvedInitialModel) {
                lastSuccessfulStage6FastModel = {
                  model: candidateModel,
                  fallbackFrom: resolvedInitialModel,
                  updatedAt: Date.now(),
                };
              } else if (lastSuccessfulStage6FastModel && lastSuccessfulStage6FastModel.model === candidateModel) {
                lastSuccessfulStage6FastModel.updatedAt = Date.now();
              }
            }
            const parsed = parseJsonResponseText(resp);
            const translations = extractSegmentsFromParsedResponse(parsed);
            const matchedTranslations = resolveBatchTranslationMatches(translations, retryPayload);

            const allPendingBudgetOnly = pendingSlice.every((globalIdx) => isOverDurationBudgetOnly(dialogueList[globalIdx], globalIdx));
            let batchApplied = 0;
            for (let k = 0; k < pendingSlice.length; k++) {
              const globalIdx = pendingSlice[k];
              const payloadItem = retryPayload[k];
              const t = matchedTranslations[k];
              const targetSeg = dialogueList[globalIdx];
              if (!t || !targetSeg) continue;
              const srcCn = String(targetSeg.originalChineseText || targetSeg.chineseText || targetSeg.originalText || '').trim();
              const prevKhmer = targetSeg.khmerTranslatedText;
              const wasOnlyShort = Boolean(
                prevKhmer &&
                !isPlaceholderTranslationText(prevKhmer, srcCn, targetSeg) &&
                isSuspiciouslyShortKhmerTranslation(srcCn, prevKhmer)
              );
              const prevBookish = prevKhmer ? detectBookishKhmerIssues(prevKhmer, { genre: effectiveGenre, isRecap: false, durationSec: targetSeg.duration }) : { totalHard: 0 };
              const wasOverBudgetOnly = isOverDurationBudgetOnly(targetSeg, globalIdx);
              const prevCleanLen = String(prevKhmer || '').trim().length;
              const candKhmer = cleanKhmerDialogueText(t.khmerText || t.khmerTranslatedText || t.khmer || t.khmer_dialogue || '');
              const candBookish = candKhmer ? detectBookishKhmerIssues(candKhmer, { genre: effectiveGenre, isRecap: false, durationSec: targetSeg.duration }) : { totalHard: 0 };
              const issue = spokenIssue(srcCn, candKhmer);
              if (issue) {
                rejectedByGlobalIdx.set(globalIdx, { quality: issue, candidateKhmer: candKhmer });
                continue;
              }
              if (wasOnlyShort && (!candKhmer || isSuspiciouslyShortKhmerTranslation(srcCn, candKhmer))) {
                continue;
              }
              if (prevBookish.totalHard > 0 && candBookish.totalHard > 0) {
                rejectedByGlobalIdx.set(globalIdx, {
                  quality: { valid: false, code: 'BOOKISH_KHMER', reason: formatBookishRepairFeedback(candBookish) },
                  candidateKhmer: candKhmer,
                });
                continue;
              }
              if (wasOverBudgetOnly) {
                const candQuality = validateKhmerTranslationQuality(candKhmer, srcCn, targetSeg);
                if (!candQuality.valid || candBookish.totalHard > 0 || isSuspiciouslyShortKhmerTranslation(srcCn, candKhmer)) {
                  rejectedByGlobalIdx.set(globalIdx, { quality: buildOverBudgetQualityObj(globalIdx, prevKhmer), candidateKhmer: prevKhmer });
                  continue;
                }
                if (candKhmer.length >= prevCleanLen) {
                  rejectedByGlobalIdx.set(globalIdx, { quality: buildOverBudgetQualityObj(globalIdx, prevKhmer), candidateKhmer: prevKhmer });
                  continue;
                }
              }
              const ok = applyTranslatedSegmentResult(targetSeg, t, payloadItem.maxKhmerWords, globalIdx, {
                isFastOcrMode,
                allowGrandparent: hasLockedGrandparentRelationship(seriesGlossary),
              });
              if (ok) {
                if (isOverDurationBudget(targetSeg, globalIdx)) {
                  rejectedByGlobalIdx.set(globalIdx, {
                    quality: buildOverBudgetQualityObj(globalIdx, targetSeg.khmerTranslatedText),
                    candidateKhmer: targetSeg.khmerTranslatedText,
                  });
                  if (wasOverBudgetOnly) {
                    batchApplied++;
                  }
                } else {
                  rejectedByGlobalIdx.delete(globalIdx);
                  clearRescuedSegmentFailureState(targetSeg);
                  batchApplied++;
                  rescuedCount++;
                }
              } else {
                const qRes = validateKhmerTranslationQuality(candKhmer, srcCn, targetSeg);
                rejectedByGlobalIdx.set(globalIdx, { quality: qRes, candidateKhmer: candKhmer });
              }
            }

            if (batchApplied === pendingSlice.length || (allPendingBudgetOnly && matchedTranslations.some(Boolean))) {
              break;
            }
            if (batchApplied > 0) {
              zeroMatchAttempts = 0;
              continue;
            }
            zeroMatchAttempts++;
            if (zeroMatchAttempts >= 2) {
              break;
            }
          } catch (retryErr) {
            if (isAbortLikeError(retryErr, signal)) {
              throw retryErr?.name === 'AbortError' ? retryErr : createStage6AbortError();
            }
            if (isAuthOrInvalidKeyError(retryErr)) {
              const sanitizedMsg = sanitizeStage6ErrorMsg(retryErr);
              const authErr = new Error(`[Stage 6 Mode A Retry] Gemini API Key មិនត្រឹមត្រូវ ឬផុតសុពលភាព (${sanitizedMsg})`);
              authErr.status = Number(retryErr?.status || retryErr?.statusCode || 401);
              authErr.code = 'INVALID_API_KEY';
              authErr.nonRetryable = true;
              throw authErr;
            }
            if (isModelNotFoundError(retryErr)) retiredModels.add(candidateModel);
            if (isQuotaOrRateLimitError(retryErr) || isTimeoutLikeError(retryErr)) {
              quotaDemotedModels.add(candidateModel);
              if (candidateModel === orderedRetryModels[orderedRetryModels.length - 1]) {
                sliceLastModelQuotaOrTimeout = true;
              }
            }
            console.warn(`[Stage 6 Mode A] Recovery retry batch ${rBatchNum}/${rTotalBatches} notice on '${candidateModel}': ${sanitizeStage6ErrorMsg(retryErr)}`);
          }
        }
        if (!sliceSucceeded && sliceLastModelQuotaOrTimeout) {
          roundHadSliceAllFailed = true;
        }
      }
      if (!roundSucceededAny && roundHadSliceAllFailed) {
        retryQuotaAborted = true;
      }
      }

      if (rescuedCount > 0) {
        console.log(`[Stage 6 Mode A] ✅ Auto-retry rescued ${rescuedCount}/${targetRetryIndices.length} missing/broken segment(s)!`);
        saveEpisodeTranslationCheckpoint();
      }

      // Stage 3 Bounded Final Rescue: isolate any remaining omitted or severely truncated line (1-by-1 without batch index drift)
      const stillMissingPrioritized = [];
      const stillMissingFailed = [];
      for (let idx = 0; idx < dialogueList.length; idx++) {
        const s = dialogueList[idx];
        const srcCn = String(s?.originalChineseText || s?.chineseText || s?.originalText || s?.spokenAudioText || '').trim();
        if (!s || !needsNonBudgetRetry(s)) continue;
        if (!srcCn) continue;
        if (s.translationWarning === 'TRANSLATION_FAILED') {
          stillMissingFailed.push(idx);
        } else {
          stillMissingPrioritized.push(idx);
        }
      }

      const singleLineTargets = [...stillMissingPrioritized, ...stillMissingFailed];
      const allowFinalSingleLineRescue = !recoveryBudgetExceeded && getRemainingRecoveryMs() > 50 && singleLineTargets.length > 0 && (!retryQuotaAborted || singleLineTargets.length <= 10);
      if (allowFinalSingleLineRescue) {
        if (retryQuotaAborted && retryDelayMs > 0) {
          await sleepWithAbort(Math.min(retryDelayMs, 1200), signal, 'Stage 6 Mode A aborted during single-line rescue backoff');
        }
        let singleRescuedCount = 0;
        let consecAllFailedLines = 0;
        console.log(`[Stage 6 Mode A] 🎯 Single-line final rescue for ${singleLineTargets.length} remaining omitted segment(s)...`);
        emitStage6Progress(
          0.95,
          `🎯 ជួសជុលឃ្លាបន្ទាត់ដាច់ដោយឡែក ${singleLineTargets.length} ឃ្លា...`,
          { phase: 'single_line_rescue', missingCount: singleLineTargets.length }
        );

        for (const globalIdx of singleLineTargets) {
          if (signal?.aborted) {
            throw createStage6AbortError('Stage 6 Mode A aborted during single-line rescue');
          }
          if (consecAllFailedLines >= 3) break;
          if (getRemainingRecoveryMs() <= 50) {
            recoveryBudgetExceeded = true;
            console.warn(`[Stage 6 Mode A] ⏱️ Single-line rescue reached ${Math.max(1, Math.round(effectiveRecoveryBudgetMs / 1000))}s budget — completing Stage 6 cleanly.`);
            break;
          }

          const payloadItem = buildRetrySegmentPayload(dialogueList, globalIdx);
          const singleGlossaryPrompt = buildStage6SeriesGlossaryPrompt(seriesGlossary);
          const singlePrompt = `${DRAMA_DUBBING_SYSTEM_PROMPT}

អ្នកគឺជាអ្នកបកប្រែកុនភាគចិន-ខ្មែរអាជីព។ នេះជាការបកប្រែឃ្លាសន្ទនារឿងភាគសម្រាប់ Dubbing បែប 📝 ខ្លីចំអត្ថន័យ (Short & Natural Live Spoken Khmer) — ទោះបីជាឃ្លាកំហឹង/ជេរប្រមាថក្នុងសាច់រឿង ពាក្យ OCR ខ្លីៗ (ឧ. ឈ្មោះទីតាំង/ជំនាញ/មុំមើល) ឬឃ្លាមិនទាន់ចប់ន័យ ក៏ត្រូវបកប្រែជាភាសាខ្មែរធម្មជាតិ ១០០% ហាមរំលង ឬទុកទទេជាដាច់ខាត។${singleGlossaryPrompt}
- OCR TYPO AUTO-CORRECTION: មុនបកប្រែ ត្រូវពិនិត្យអក្សរចិនដែល OCR ចាប់ខុសរូបរាង/សំឡេង (ឧ. 哦不我是望說 ➜ 哦不我是想说) ដោយផ្អែកលើ prevContext/nextContext រួចបកប្រែតាមន័យពិតត្រឹមត្រូវ។
- ខ្លីចំអត្ថន័យ: បកយកតែខ្លឹមសារពិតជាភាសាខ្មែរខ្លីៗធម្មជាតិ (hard budget: 13 Khmer chars/sec, min 6, max 78; ឧ. 你太物质了 ➜ អ្នកឱ្យតម្លៃលុយពេកហើយ) ហាមបកត្រង់ពាក្យចិនមួយៗ ឬសរសេរវែងអន្លាយ។
ច្បាប់គុណភាព៖ រក្សាពាក្យកម្រិត (一点/有点 ➜ បន្តិច/ល្មមៗ, 很/非常 ➜ ខ្លាំង/ណាស់, 更 ➜ កាន់តែ) ហាមកាត់ចោល; ដាក់ប្រធានច្បាស់ (គេ/បក្ស/គាត់/ខ្ញុំ/ឯង) បើបាត់ប្រធានធ្វើឱ្យវិលន័យ (ដូច 舍不得 = គេមិនដាច់ចិត្តចំណាយ/លះបង់); សំណួរបញ្ច្រាសចិន (难道/不是...吗) ប្រើពាក្យសួរខ្មែរនិយាយតែមួយគត់ (ទេ? / អត់? / មែនអត់? / មែនទេ?) ហាមដាក់ "ឬមួយ..." ជាន់ជាមួយ "...ឬក៏អ្វី?" និងហាម trailing ឬ? / ellipsis .../… / mid-dialogue ។!
${EXPRESSIVE_KHMER_DUBBING_RULES}

${KHMER_SEMANTIC_FIDELITY_RULES}

RECOVER SINGLE MISSING KHMER LINE (#${payloadItem.index}):
- sourceChineseToTranslate: ${JSON.stringify(payloadItem.sourceChineseToTranslate)}
${payloadItem.prevContext ? `- prevContext: ${JSON.stringify(payloadItem.prevContext)}` : ''}
${payloadItem.nextContext ? `- nextContext: ${JSON.stringify(payloadItem.nextContext)}` : ''}
- maxKhmerWords: ${payloadItem.maxKhmerWords}
- maxKhmerChars: ${payloadItem.maxKhmerChars} (ហាមមានតួអក្សរចិន/ថៃ/ប្រយោគអង់គ្លេសទូទៅ/Romanized Khmer — ពាក្យបរទេស ឈ្មោះសណ្ឋាគារ ឬឈ្មោះសាច់ក្រណាត់ដូច 科尔顿/莫代尔 ត្រូវសរសេរជាអក្សរខ្មែរសុទ្ធ ១០០% ដូច កូលតុន/ម៉ូដាល់ ហាមសរសេរជាអក្សរឡាតាំង; អនុញ្ញាតតែ Tech/App ល្បីៗដូច WeChat/WiFi/VIP និងឈ្មោះតួអង្គ Hanyu Pinyin ក្នុង Glossary ប៉ុណ្ណោះ)
- speakerHint: ${JSON.stringify(payloadItem.speaker)}
- detectedGender: ${JSON.stringify(payloadItem.detectedGender)}

Return ONE JSON object ONLY (no array, no extra commentary):
{
  "speaker": "តួឯកប្រុស",
  "gender": "male",
  "khmerText": "ប្រយោគបកប្រែជាភាសាខ្មែរពេញលេញ"
}`;

          const orderedSingleModels = buildStage6OrderedModels(
            activePrimaryModel,
            effectiveFallbackModels,
            retiredModels,
            quotaDemotedModels,
            poolKeys,
            modelOrderOpts
          ).slice(0, 6);
          const rescueModelQueue = orderedSingleModels.length === 1
            ? [orderedSingleModels[0], orderedSingleModels[0]]
            : orderedSingleModels;

          const initialRej = rejectedByGlobalIdx.get(globalIdx);
          let lineRescued = false;
          let lastRejectCode = initialRej?.quality?.code || '';
          let lastRejectFeedback = initialRej
            ? buildSingleLineRescueFeedback(
                initialRej.quality,
                initialRej.candidateKhmer,
                payloadItem.sourceChineseToTranslate,
                dialogueList[globalIdx]
              )
            : '';
          for (let rescueAttemptIdx = 0; rescueAttemptIdx < rescueModelQueue.length; rescueAttemptIdx++) {
            const candidateModel = rescueModelQueue[rescueAttemptIdx];
            if (signal?.aborted) {
              throw createStage6AbortError('Stage 6 Mode A aborted during single-line rescue');
            }
            try {
              const remRescueMs = getRemainingRecoveryMs();
              if (remRescueMs <= 50) {
                recoveryBudgetExceeded = true;
                break;
              }
              const escalatePureKhmer =
                rescueAttemptIdx > 0 &&
                (lastRejectCode === 'FOREIGN_LATIN_LEAK' || lastRejectCode === 'NO_KHMER_LETTERS_FOR_DIALOGUE');
              const effectiveSinglePrompt = escalatePureKhmer
                ? `${DRAMA_DUBBING_SYSTEM_PROMPT}

RECOVER SINGLE MISSING KHMER LINE (#${payloadItem.index}) — STRICT PURE KHMER SCRIPT ONLY (ZERO A-Z LATIN LETTERS ALLOWED):
- sourceChineseToTranslate: ${JSON.stringify(payloadItem.sourceChineseToTranslate)}
${payloadItem.prevContext ? `- prevContext: ${JSON.stringify(payloadItem.prevContext)}` : ''}
${payloadItem.nextContext ? `- nextContext: ${JSON.stringify(payloadItem.nextContext)}` : ''}
- speakerHint: ${JSON.stringify(payloadItem.speaker)}
- detectedGender: ${JSON.stringify(payloadItem.detectedGender)}

${lastRejectFeedback}

STRICT RULE: Output 100% PURE KHMER SCRIPT in "khmerText" with ZERO English/Latin A-Z letters (translate English verbs into Khmer and write foreign/cartoon/hotel/fabric names phonetically in Khmer script).
Return ONE JSON object ONLY:
{
  "speaker": "តួឯកប្រុស",
  "gender": "male",
  "khmerText": "ប្រយោគបកប្រែជាអក្សរខ្មែរសុទ្ធ ១០០%"
}`
                : (lastRejectFeedback ? `${singlePrompt}\n\n${lastRejectFeedback}` : singlePrompt);
              const rescuePerModelTimeoutCap = (preferFastLite && !isFlashLiteModel(candidateModel) && !(Number.isFinite(Number(rescueTimeoutMs)) && Number(rescueTimeoutMs) > 0))
                ? Math.min(effectiveRescueTimeoutMs, STAGE6_FAST_OCR_STRONG_TIMEOUT_CAP_MS)
                : effectiveRescueTimeoutMs;
              const resp = await callStage6GenerateWithTimeout(
                aiClient,
                {
                  model: candidateModel,
                  contents: [effectiveSinglePrompt],
                  config: {
                    temperature: lastRejectFeedback ? 0.15 : 0.25,
                    responseMimeType: 'application/json',
                    ...(!aiClient?.isOpenAI ? { responseSchema: STAGE6_SINGLE_RESPONSE_SCHEMA, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE } : {}),
                  },
                },
                { timeoutMs: Math.max(50, Math.min(rescuePerModelTimeoutCap, remRescueMs)), modelName: candidateModel, signal }
              );
              recordGeminiUsage(resp, 'rescue');
              const parsed = parseJsonResponseText(resp);
              const candidate = extractSingleLineRescueCandidate(parsed, payloadItem);
              const targetSeg = dialogueList[globalIdx];
              if (candidate && targetSeg) {
                const srcCn = payloadItem.sourceChineseToTranslate;
                const prevKh = targetSeg.khmerTranslatedText;
                const wasOnlyShort = Boolean(
                  prevKh &&
                  !isPlaceholderTranslationText(prevKh, srcCn, targetSeg) &&
                  isSuspiciouslyShortKhmerTranslation(srcCn, prevKh)
                );
                const candKh = cleanKhmerDialogueText(candidate.khmerText || candidate.khmerTranslatedText || candidate.khmer || candidate.khmer_dialogue || '');
                if (wasOnlyShort && (!candKh || isSuspiciouslyShortKhmerTranslation(srcCn, candKh))) {
                  lastRejectCode = 'TOO_SHORT';
                  lastRejectFeedback = buildSingleLineRescueFeedback(
                    { valid: false, code: 'TOO_SHORT', reason: 'Translation was too short compared to source Chinese dialogue' },
                    candKh,
                    srcCn,
                    targetSeg
                  );
                  continue;
                }
                const preQuality = candKh
                  ? spokenIssue(srcCn, candKh) || validateKhmerTranslationQuality(candKh, srcCn, targetSeg)
                  : { valid: false, code: 'EMPTY_TRANSLATION', reason: 'Empty Khmer translation' };
                if (!preQuality.valid) {
                  lastRejectCode = preQuality.code || 'INVALID';
                  lastRejectFeedback = buildSingleLineRescueFeedback(preQuality, candKh, srcCn, targetSeg);
                  console.warn(`[Stage 6 Mode A] Single-line rescue #${payloadItem.index} rejected on '${candidateModel}' (${preQuality.code || 'INVALID'}) — retrying with explicit correction.`);
                  continue;
                }
                const ok = applyTranslatedSegmentResult(targetSeg, candidate, payloadItem.maxKhmerWords, globalIdx, {
                  isFastOcrMode,
                  allowGrandparent: hasLockedGrandparentRelationship(seriesGlossary),
                });
                if (ok) {
                  clearRescuedSegmentFailureState(targetSeg);
                  if (canUseCache) {
                    const prevSeg = globalIdx > 0 ? dialogueList[globalIdx - 1] : null;
                    const prevContext = prevSeg ? (prevSeg.originalChineseText || prevSeg.chineseText || prevSeg.originalText || '') : '';
                    const rescueDur = Number.isFinite(Number(targetSeg.duration)) && Number(targetSeg.duration) > 0
                      ? Number(targetSeg.duration)
                      : Math.max(0.6, (Number(targetSeg.endSec) || 0) - (Number(targetSeg.startSec) || 0));
                    setCachedTranslation(payloadItem.sourceChineseToTranslate, {
                      khmerText: targetSeg.khmerTranslatedText,
                      speaker: targetSeg.speaker,
                      voiceGender: targetSeg.voiceGender || targetSeg.visualGender,
                      prevContext,
                      seriesId: effectiveSeriesId,
                      glossaryHash,
                      mode: isFastOcrMode ? 'fast_ocr' : 'dialogue',
                      translationStyle,
                      durationSec: rescueDur,
                    });
                  }
                  lineRescued = true;
                  singleRescuedCount++;
                  break;
                }
              }
            } catch (singleErr) {
              if (isAbortLikeError(singleErr, signal)) {
                throw singleErr?.name === 'AbortError' ? singleErr : createStage6AbortError();
              }
              if (isAuthOrInvalidKeyError(singleErr)) {
                const sanitizedMsg = sanitizeStage6ErrorMsg(singleErr);
                const authErr = new Error(`[Stage 6 Mode A Single-Line Rescue] Gemini API Key មិនត្រឹមត្រូវ ឬផុតសុពលភាព (${sanitizedMsg})`);
                authErr.status = Number(singleErr?.status || singleErr?.statusCode || 401);
                authErr.code = 'INVALID_API_KEY';
                authErr.nonRetryable = true;
                throw authErr;
              }
              if (isModelNotFoundError(singleErr)) retiredModels.add(candidateModel);
              if (isQuotaOrRateLimitError(singleErr) || isTimeoutLikeError(singleErr)) {
                quotaDemotedModels.add(candidateModel);
              }
            }
          }

          if (lineRescued) {
            consecAllFailedLines = 0;
          } else {
            consecAllFailedLines++;
          }
        }

        if (singleRescuedCount > 0) {
          console.log(`[Stage 6 Mode A] ✅ Single-line rescue recovered ${singleRescuedCount}/${singleLineTargets.length} stubborn segment(s)!`);
        }
      }
      saveEpisodeTranslationCheckpoint();
    }

    const translatedSegmentsCount = dialogueList.filter((s) => (
      !isPlaceholderTranslationText(s.khmerTranslatedText, s.originalChineseText || s.chineseText || s.originalText || '', s) &&
      s.translationStatus !== 'review_needed'
    )).length;
    if (batchFailures.length > 0 && translatedSegmentsCount === 0) {
      const allErrors = batchFailures.flatMap((bf) => bf.errors || []);
      const lastModelErr = batchFailures[batchFailures.length - 1]?.lastError || {};
      const allDailyExhausted = allErrors.length > 0 && allErrors.every((e) => e.allKeysDailyExhausted);
      const hasNotFoundOnly = allErrors.length > 0 && allErrors.every((e) => e.isNotFound);
      const firstFailedBatch = batchFailures[0]?.batchNum || 1;
      const untranslatedCount = dialogueList.length;
      const lastMsg = lastModelErr.message || 'All cascade models failed';

      let errCode = 'TRANSLATION_FAILED';
      let errStatus = Number(lastModelErr.status) || 502;
      let errMessage = `[Stage 6 Mode A] ការបកប្រែ AI បរាជ័យ (${errCode}) នៅ Batch ${firstFailedBatch}/${totalBatches} (បរាជ័យ ${untranslatedCount}/${dialogueList.length} ឃ្លា): ${lastMsg}`;

      if (Number(lastModelErr.status) === 429 || lastModelErr.isQuota) {
        errCode = 'QUOTA_EXCEEDED';
        errStatus = 429;
        errMessage = `[Stage 6 Mode A] Gemini API Rate Limit/Quota (429) នៅ Batch ${firstFailedBatch}/${totalBatches} (បរាជ័យ ${untranslatedCount}/${dialogueList.length} ឃ្លា): ${lastMsg}`;
      } else if (Number(lastModelErr.status) === 503 || lastModelErr.isUnavailable) {
        errCode = 'UPSTREAM_UNAVAILABLE';
        errStatus = 503;
        errMessage = `[Stage 6 Mode A] Gemini API មិនអាចប្រើបានបណ្ដោះអាសន្ន (503 UNAVAILABLE) នៅ Batch ${firstFailedBatch}/${totalBatches} (បរាជ័យ ${untranslatedCount}/${dialogueList.length} ឃ្លា): ${lastMsg}`;
      } else if (Number(lastModelErr.status) === 504 || lastModelErr.isTimeout) {
        errCode = 'TRANSLATION_TIMEOUT';
        errStatus = 504;
        errMessage = `[Stage 6 Mode A] ការបកប្រែ AI ហួសពេលកំណត់ (504 Timeout) នៅ Batch ${firstFailedBatch}/${totalBatches} (បរាជ័យ ${untranslatedCount}/${dialogueList.length} ឃ្លា): ${lastMsg}`;
      } else if (hasNotFoundOnly) {
        errCode = 'MODEL_UNAVAILABLE';
        errStatus = 404;
        errMessage = `[Stage 6 Mode A] ម៉ូដែល Gemini មិនអាចប្រើបាន (404 Model Unavailable) នៅ Batch ${firstFailedBatch}/${totalBatches}: ${lastMsg}`;
      }

      const stage6Err = new Error(errMessage);
      stage6Err.code = errCode;
      stage6Err.status = errStatus;
      if (allDailyExhausted) {
        stage6Err.allKeysDailyExhausted = true;
        stage6Err.nonRetryable = true;
      }
      stage6Err.translationReport = {
        totalSegments: dialogueList.length,
        translatedCount: translatedSegmentsCount,
        untranslatedCount,
        totalBatches,
        failedBatches: batchFailures.length,
        isPartial: false,
      };
      throw stage6Err;
    }

    // Phase 1: Non-destructive duplicate detection pass (flags warnings, never auto-deletes)
    dialogueList = detectDuplicateTranslations(dialogueList);

    // Whole-episode character gender consistency & voice re-derivation pass (both Fast OCR & Standard Dialogue)
    const consistencyRes = enforceEpisodeCharacterConsistency(dialogueList, {
      defaultGender: narratorGender,
      isFastOcrMode,
    });
    dialogueList = consistencyRes.segments;
    const consistencySummary = consistencyRes.stats;

    // Honest duration-budget review pass (runs AFTER consistency pass so reviewNeeded is never erased).
    // Keeps shortest valid meaning-preserving text and never drops/truncates lines or mutates manual text edits.
    const overBudgetCueIds = [];
    for (let idx = 0; idx < dialogueList.length; idx++) {
      const seg = dialogueList[idx];
      if (!seg || hasManualTextOverride(seg) || shouldSkipNonSpeechTts(seg)) continue;
      const srcCn = String(seg.originalChineseText || seg.chineseText || seg.originalText || '').trim();
      const kh = String(seg.khmerTranslatedText || '').trim();
      if (!srcCn || !kh || isPlaceholderTranslationText(kh, srcCn, seg)) continue;
      const budget = getSegBudget(idx, kh);
      if (kh.length > budget.maxFitKhmerChars) {
        const cueRef = seg.sourceCueId || seg.segmentId || seg.id || (idx + 1);
        overBudgetCueIds.push(cueRef);
        seg.reviewNeeded = true;
        seg.translationWarning = seg.translationWarning || 'OVER_DURATION_BUDGET';
        const warning = `OVER_DURATION_BUDGET: អត្ថបទខ្មែរ ${kh.length} តួអក្សរ វែងជាងដែនកំណត់ ${budget.maxFitKhmerChars} តួ (គោលដៅ ${budget.maxKhmerChars} តួ) សម្រាប់រយៈពេល ${budget.durationSec}s`;
        seg.validationWarnings = [...new Set([...(seg.validationWarnings || []), warning])];
      }
    }

    const scriptSegments = dialogueList.map((s, idx) => createCanonicalSegment(s, idx, normMode));
    const finalTranslatedCount = scriptSegments.filter((s) => !isPlaceholderTranslationText(s.khmerTranslatedText, s.originalChineseText || s.chineseText || s.originalText || '', s) && s.translationStatus !== 'review_needed').length;
    const finalUntranslatedCount = scriptSegments.length - finalTranslatedCount;
    const verifiedSourceCuesCount = reconciledSegments.length;
    const mappingBaseline = (reconciledSegments.every((s) => Boolean(s?.sourceCueId)) && (isFastOcrMode || dialogueList.length === reconciledSegments.length))
      ? reconciledSegments
      : dialogueList;
    const hasBaselineCueIds = mappingBaseline.some((s) => Boolean(s?.sourceCueId));
    const strictMapping = hasBaselineCueIds
      ? validateStrictSourceCueMapping(mappingBaseline, scriptSegments)
      : null;

    const missingCueIds = strictMapping
      ? [...new Set([...strictMapping.missingSourceCueIds, ...strictMapping.invalidTranslationCueIds])]
      : scriptSegments
          .filter((s) => isPlaceholderTranslationText(s.khmerTranslatedText, s.originalChineseText || s.chineseText || s.originalText || '', s) || s.translationStatus === 'review_needed')
          .map((s) => s.sourceCueId || s.segmentId);

    const translationCompletenessPct = verifiedSourceCuesCount > 0
      ? parseFloat(((Math.min(finalTranslatedCount, verifiedSourceCuesCount) / verifiedSourceCuesCount) * 100).toFixed(2))
      : 0;
    const oneToOneMappingValid = strictMapping
      ? Boolean(strictMapping.valid && finalUntranslatedCount === 0 && scriptSegments.length === verifiedSourceCuesCount)
      : Boolean(scriptSegments.length === verifiedSourceCuesCount && finalUntranslatedCount === 0);

    return {
      mode: normMode,
      genre: normRequestedGenre,
      detectedGenre: effectiveGenre,
      summary: overallSummary,
      ...(consistencySummary ? { consistencySummary } : {}),
      usage: usageStats,
      translationReport: {
        totalSegments: scriptSegments.length,
        verifiedSourceCuesCount,
        translatedCount: finalTranslatedCount,
        untranslatedCount: finalUntranslatedCount,
        missingCueIds,
        duplicateCueIds: strictMapping ? strictMapping.duplicateSourceCueIds : [],
        unexpectedCueIds: strictMapping ? strictMapping.unexpectedSourceCueIds : [],
        mismatchedCueIds: strictMapping ? strictMapping.mismatchedOrderCueIds : [],
        invalidTranslationCueIds: strictMapping ? strictMapping.invalidTranslationCueIds : [],
        overBudgetCount: overBudgetCueIds.length,
        overBudgetCueIds,
        exactCueIdSetMatch: strictMapping ? strictMapping.exactCueIdSetMatch : null,
        translationCompletenessPct,
        oneToOneMappingValid,
        totalBatches,
        failedBatches: batchFailures.length,
        isPartial: !oneToOneMappingValid || finalUntranslatedCount > 0,
        usage: usageStats,
      },
      scriptSegments,
    };
  } else {
    // ==========================================
    // MODE B: CINEMATIC DRAMA RECAP / NARRATION
    // ==========================================
    const normNarratorGender = String(narratorGender || 'male').toLowerCase() === 'female' ? 'female' : 'male';
    const totalDurStr = formatSecondsToTimecode(durationSec);

    const contextHints = reconciledSegments
      .slice(0, 80)
      .map((s) => `[${formatSecondsToTimecode(s.startSec)}]: ${s.originalChineseText}`)
      .join('\n');

    const modeBPrompt = `${DRAMA_DUBBING_SYSTEM_PROMPT}

(MODE B RECAP NOTE: Keep engaging Khmer storytelling narration connectors like «ពេលនោះឯង», «រំពេចនោះ», «ស្រាប់តែ», «បន្ទាប់មក» — they are intentionally allowed for Mode B cinematic recap voice!)

You are a master Khmer video storytelling recap narrator (អ្នកសម្រាយរឿងបែបកុនភាគខ្មែរ).
MODE B - CINEMATIC DRAMA RECAP (សម្រាយសាច់រឿងកុនរស់រវើក).
Keep narrator/speaker labels in the "speaker" metadata only; never prepend a role or speaker tag to spoken "khmerText".

TASK (MODE B - CINEMATIC DRAMA RECAP / NARRATION):
Craft an engaging, dramatic, theatrical storytelling narration in Khmer covering the story progression.

VIDEO DURATION: ${durationSec}s (${totalDurStr})
SPEAKER GENDER: ${normNarratorGender}
ORIGINAL CHINESE CONTEXT HINTS:
${contextHints || '(គ្មានពាក្យសន្ទនាចិន - ផ្អែកលើការនិទានសាច់រឿង)'}
${userDirection ? `Special Instructions: ${userDirection}` : ''}

RULES:
1. Divide the video duration into natural narrative segments (each 6.0s - 14.0s).
2. "khmerText": Cinematic, theatrical Khmer narration with engaging hooks (zero ellipsis .../…).
3. Keep segments non-overlapping, in chronological order spanning the video duration.
4. "speaker": "អ្នកសម្រាយរឿង"
5. Absolutely forbid Thai characters or loanwords.
6. KEEP DEGREE WORDS: Never drop degree/quantity modifiers from Chinese context (一点/有点 -> បន្តិច/ល្មមៗ, 很/非常 -> ខ្លាំង/ណាស់, 更 -> កាន់តែ). Compress filler elsewhere instead of dropping degree words.
7. EXPLICIT SUBJECT: Always name the subject clearly (គេ/បក្ស/គាត់/តួឯក) whenever omitting the subject would flip or blur WHO performs the action (e.g. 舍不得 = the sect/they unwilling to part with someone).
8. NATURAL KHMER QUESTIONS: Render rhetorical questions (难道...吗 / 不是...吗) in natural spoken Khmer with ONE question marker only (ទេ? / មែនអត់? / មែនទេ?) — never stack "ឬមួយ..." at the start with "...ឬក៏អ្វី?" at the end, never trailing ឬ?, and never copy Chinese sentence skeletons word-for-word.
${EXPRESSIVE_KHMER_DUBBING_RULES}

Return JSON ONLY:
{
  "summary": "សេចក្តីសង្ខេបសាច់រឿងទាំងមូល 1-2 ប្រយោគ",
  "segments": [
    {
      "startSec": 0.5,
      "endSec": 8.0,
      "khmerText": "ស្វាគមន៍មកកាន់ការសម្រាយរឿង"
    }
  ]
}
`;

    let summary = 'សម្រាយរឿងបែបកុនភាគខ្មែរ';
    let segmentsOut = [];

    const modeBModels = buildStage6OrderedModels(resolvedInitialModel, effectiveFallbackModels, null, null, poolKeys, modelOrderOpts);
    let lastModeBErr = null;
    const modeBStartedAt = Date.now();

    for (let mIdx = 0; mIdx < modeBModels.length; mIdx++) {
      if (signal?.aborted) {
        throw createStage6AbortError('Stage 6 Mode B aborted by user signal');
      }
      const remModeBMs = effectiveBatchTotalBudgetMs - (Date.now() - modeBStartedAt);
      if (mIdx > 0 && remModeBMs <= 50) {
        break;
      }
      const candidateModel = modeBModels[mIdx];
      try {
        const resp = await callStage6GenerateWithTimeout(
          aiClient,
          {
            model: candidateModel,
            contents: [modeBPrompt],
            config: {
              temperature: 0.3,
              responseMimeType: 'application/json',
            },
          },
          { timeoutMs: Math.max(50, Math.min(effectiveBatchTimeoutMs, remModeBMs)), modelName: candidateModel, signal }
        );
        recordGeminiUsage(resp, 'batch');

        const parsed = parseJsonResponseText(resp);
        if (parsed.summary) summary = parsed.summary;
        const rawSegs = Array.isArray(parsed.segments) ? parsed.segments : [];
        segmentsOut = rawSegs.map((s) => ({
          ...s,
          khmerText: cleanKhmerDialogueText(s.khmerText || ''),
          speaker: 'អ្នកសម្រាយរឿង',
          speakerId: 'narrator',
          voiceGender: normNarratorGender,
          voiceId: normNarratorGender === 'female' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural',
          evidenceType: 'cinematic_recap',
        }));
        break;
      } catch (err) {
        if (isAbortLikeError(err, signal)) {
          throw err?.name === 'AbortError' ? err : createStage6AbortError();
        }
        const sanitizedMsg = sanitizeStage6ErrorMsg(err);
        if (isAuthOrInvalidKeyError(err)) {
          const authErr = new Error(`[Stage 6 Mode B] Gemini API Key មិនត្រឹមត្រូវ ឬផុតសុពលភាព (${sanitizedMsg})`);
          authErr.status = Number(err?.status || err?.statusCode || 401);
          authErr.code = 'INVALID_API_KEY';
          authErr.nonRetryable = true;
          throw authErr;
        }
        lastModeBErr = err;
        console.warn(`[Stage 6 Mode B] Recap model '${candidateModel}' failed:`, sanitizedMsg);
        const canCascade = isQuotaOrRateLimitError(err) || isModelNotFoundError(err) || isTimeoutLikeError(err);
        if (!canCascade) break;
      }
    }

    if (segmentsOut.length === 0 && lastModeBErr) {
      const sanitizedMsg = sanitizeStage6ErrorMsg(lastModeBErr);
      const recapErr = new Error(`[Stage 6 Mode B] Recap generation call error: ${sanitizedMsg}`);
      recapErr.isPartial = false;
      recapErr.code = isQuotaOrRateLimitError(lastModeBErr) ? 'QUOTA_EXCEEDED' : 'RECAP_FAILED';
      recapErr.status = lastModeBErr?.status || lastModeBErr?.statusCode || (recapErr.code === 'QUOTA_EXCEEDED' ? 429 : 502);
      throw recapErr;
    }

    if (segmentsOut.length === 0) {
      throw new Error('[Stage 6 Mode B] Recap generation produced 0 segments');
    }

    const normRequestedGenre = normalizeGenre(genre);
    const modeBEffectiveGenre = normRequestedGenre !== 'auto'
      ? normRequestedGenre
      : detectDramaGenre('', userDirection);
    const scriptSegments = segmentsOut.map((s, idx) => createCanonicalSegment(s, idx, normMode));
    return {
      mode: normMode,
      genre: normRequestedGenre,
      detectedGenre: modeBEffectiveGenre,
      summary,
      usage: usageStats,
      scriptSegments,
    };
  }
}


module.exports = {
  generateModeSpecificScript,
  resetStage6ModelCache,
  buildSingleLineRescueFeedback,
  callStage6GenerateWithTimeout,
  STAGE6_BATCH_TIMEOUT_MS,
  STAGE6_RESCUE_TIMEOUT_MS,
  STAGE6_BATCH_TOTAL_BUDGET_MS,
  STAGE6_RECOVERY_TOTAL_BUDGET_MS,
  createCanonicalSegment,
  deriveVoiceFromGender,
  enforceEpisodeCharacterConsistency,
  enforceFastOcrCharacterConsistency,
  applyTranslatedSegmentResult,
  buildSafeSpeakerId,
  splitLongDialogueSegment,
  condenseKhmerDialogue,
  detectDramaGenre,
  getGenrePromptGuidelines,
  cleanKhmerSpokenText,
  computeKhmerSimilarity,
  detectDuplicateTranslations,
  mergeMissingSegments,
  deduplicateMergedSegmentsSync,
  deduplicateMergedSegments,
  mergeAndDeduplicateScriptSegments,
  isPlaceholderTranslationText,
  getCachedTranslation,
  setCachedTranslation,
  getTranslationCacheKey,
  STAGE6_CASCADE_MODELS,
};
