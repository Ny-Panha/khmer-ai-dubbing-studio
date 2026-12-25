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
  MUSE4AI_QUOTA_NOTE,
  planMuse4AIPrompts,
  preservesMuse4AIShortening,
  parseMuse4AILineResponse,
} = require('../../muse4aiClientService');
const {
  shouldSkipNonSpeechTts,
  EXPRESSIVE_KHMER_DUBBING_RULES,
  inferEpisodeRelationshipContext,
  KHMER_TRANSLATION_POLICY_VERSION,
  isGrandparentPronounMeta,
  hasLockedGrandparentRelationship,
  isSuspiciouslyShortKhmerTranslation,
  findDisallowedLatinWords,
} = require('../../../utils/translationQuality');
const {
  DIALOGUE_PROMPT_VERSION,
  buildDialogueCue,
  buildDialoguePrompt,
  dialoguePromptContext,
  dialogueSource,
  dialogueKhmer,
} = require('../../dialoguePrompt');
const { verifyDialogue } = require('../../dialogueVerifier');
const {
  normalizeGenre,
} = require('../../../utils/dramaGenreUtils');
const {
  DRAMA_DUBBING_SYSTEM_PROMPT,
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
  getSegmentEffectiveDuration,
  computeKhmerSlotBudget,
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
  if (!aiClient || aiClient.isOpenAI || aiClient.provider === 'openai' || aiClient.isMuse4AI || aiClient.provider === 'muse4ai') return false;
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
    alternatives: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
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
    const isCustomTransport = Boolean(aiClient?.isOpenAI || aiClient?.isMuse4AI);
    const effectiveConfig = {
      ...baseConfig,
      ...(useZeroThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
      ...(callAbortController ? { abortSignal: callAbortController.signal } : {}),
      ...(isCustomTransport ? { timeoutMs: safeTimeoutMs } : {}),
      ...(!isCustomTransport && !baseConfig.safetySettings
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
          if (!aiClient?.isOpenAI && !aiClient?.isMuse4AI && modelName && modelName !== 'unknown') {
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

const { spokenKhmerIssue } = require('../spokenKhmer');

const NON_BUDGET_REVIEW_CODES = new Set([
  'BOOKISH_KHMER',
  'PRONOUN_REPEATED_3PLUS',
  'REPEATED_WORD_3PLUS',
  'ACKNOWLEDGMENT_GENDER_MISMATCH',
  'INVALID_SHORT_REPLY',
  'SOUND_LABEL',
  'SPOKEN_KHMER',
]);

function evaluateDialogueCue(cue, seg, genre, isFastOcrMode) {
  const kh = dialogueKhmer(seg);
  const res = verifyDialogue(cue, kh, { genre });
  if (isFastOcrMode && !res.keepOriginal && kh) {
    const spoken = spokenKhmerIssue(cue.sourceChineseToTranslate, kh);
    if (spoken && !res.issues.includes('SPOKEN_KHMER')) {
      res.issues.push('SPOKEN_KHMER');
      res.reasons.push('SPOKEN_KHMER ' + spoken.reason);
      res.reason = res.reasons.join(' ');
      res.ok = false;
    }
  }
  return res;
}

function isStrictRepairImprovement(source, previousKhmer, prevCheck, candidate, candCheck, seg) {
  if (!candidate || isPlaceholderTranslationText(candidate, source, seg)) return false;
  const prevEmpty = !previousKhmer || isPlaceholderTranslationText(previousKhmer, source, seg);
  if (prevEmpty) return true;
  const preservesCore = preservesMuse4AIShortening(source, previousKhmer, candidate);
  if (candCheck.ok) {
    return prevCheck.meaningLoss || preservesCore;
  }
  if (candCheck.meaningLoss && !prevCheck.meaningLoss) return false;
  if (!prevCheck.meaningLoss && !preservesCore) return false;
  if (prevCheck.meaningLoss && !candCheck.meaningLoss) return true;
  if (candCheck.issues.length < prevCheck.issues.length) return true;
  const bothBudgetOnly = prevCheck.issues.length === 1 && prevCheck.issues[0] === 'OVER_DURATION_BUDGET' &&
    candCheck.issues.length === 1 && candCheck.issues[0] === 'OVER_DURATION_BUDGET';
  return bothBudgetOnly && candCheck.charCount < prevCheck.charCount;
}

function isBetterPartialCandidate(a, b) {
  if (!b) return true;
  if (a.check.meaningLoss !== b.check.meaningLoss) return !a.check.meaningLoss;
  if (a.check.issues.length !== b.check.issues.length) return a.check.issues.length < b.check.issues.length;
  return a.check.charCount < b.check.charCount;
}

function pickBestRepairCandidate(cue, seg, previousKhmer, prevCheck, rawCandidates, genre, isFastOcrMode) {
  const seen = new Set();
  let bestPartial = null;
  for (const raw of rawCandidates) {
    const cleaned = cleanKhmerDialogueText(String(raw || ''));
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    const candCheck = evaluateDialogueCue(cue, { ...seg, khmerTranslatedText: cleaned }, genre, isFastOcrMode);
    if (!isStrictRepairImprovement(cue.sourceChineseToTranslate, previousKhmer, prevCheck, cleaned, candCheck, seg)) {
      continue;
    }
    if (candCheck.ok) return { accepted: true, text: cleaned, check: candCheck };
    const item = { text: cleaned, check: candCheck };
    if (isBetterPartialCandidate(item, bestPartial)) bestPartial = item;
  }
  if (bestPartial) return { accepted: true, ...bestPartial };
  return { accepted: false, text: previousKhmer, check: prevCheck };
}

function applyRepairCandidateToSegment(seg, candidateObj, cue, previousKhmer, prevCheck, genre, isFastOcrMode) {
  const rawTexts = [];
  if (candidateObj && typeof candidateObj === 'object') {
    const primary = candidateObj.khmerText || candidateObj.khmerTranslatedText || candidateObj.khmer || candidateObj.khmer_dialogue || '';
    if (primary) rawTexts.push(primary);
    if (Array.isArray(candidateObj.alternatives)) rawTexts.push(...candidateObj.alternatives);
  }
  const best = pickBestRepairCandidate(cue, seg, previousKhmer, prevCheck, rawTexts, genre, isFastOcrMode);
  if (best.accepted) {
    seg.textKh = seg.khmerTranslatedText = seg.khmerText = seg.khmer = best.text;
    if (best.check.ok) {
      clearRescuedSegmentFailureState(seg);
      seg.translationWarning = null;
      seg.translationIssues = [];
    } else {
      seg.reviewNeeded = true;
      seg.translationIssues = best.check.reasons;
      seg.translationWarning = best.check.issues[0] || seg.translationWarning || null;
      if (best.check.meaningLoss || best.check.issues.some((c) => NON_BUDGET_REVIEW_CODES.has(c))) {
        seg.translationStatus = 'review_needed';
      } else {
        seg.translationStatus = 'translated';
      }
    }
    return { improved: true, ok: best.check.ok, check: best.check };
  }
  seg.reviewNeeded = true;
  seg.translationIssues = prevCheck.reasons;
  seg.translationWarning = seg.translationWarning || prevCheck.issues[0] || null;
  return { improved: false, ok: false, check: prevCheck };
}

function parseDialogueRespWithFallback(resp, expectedPayload, allowLineFallback = false) {
  try {
    return parseJsonResponseText(resp);
  } catch (jsonErr) {
    if (allowLineFallback) {
      const lineParsed = parseMuse4AILineResponse(resp?.text || '', expectedPayload);
      if (lineParsed) return lineParsed;
      const badErr = new Error(`Muse4AI returned unparseable output: ${jsonErr.message}`);
      badErr.code = 'MUSE4AI_BAD_OUTPUT';
      throw badErr;
    }
    throw jsonErr;
  }
}

function extractRepairMatches(parsed, sliceCues) {
  if (sliceCues.length === 1) {
    return [extractSingleLineRescueCandidate(parsed, sliceCues[0])];
  }
  return resolveBatchTranslationMatches(extractSegmentsFromParsedResponse(parsed), sliceCues);
}

function markNonSpeechSegment(seg, stampVersion = false) {
  seg.textKh = seg.khmerTranslatedText = seg.khmerText = seg.khmer = '';
  seg.skipTts = true;
  seg.keepOriginal = true;
  seg.translationStatus = 'skipped_non_speech';
  seg.ttsStatus = 'skipped_non_speech';
  seg.reviewNeeded = false;
  seg.translationIssues = [];
  if (stampVersion) seg.translationPromptVersion = DIALOGUE_PROMPT_VERSION;
}

function collectSharedRepairEntries(dialogueList, { isTarget, cueAt, effectiveGenre, isFastOcrMode }) {
  const repairEntries = [];
  for (let idx = 0; idx < dialogueList.length; idx++) {
    const seg = dialogueList[idx];
    if (!seg || !isTarget(idx) || hasManualTextOverride(seg)) continue;
    const cue = cueAt(idx);
    const check = evaluateDialogueCue(cue, seg, effectiveGenre, isFastOcrMode);
    if (check.keepOriginal || shouldSkipNonSpeechTts(seg)) {
      markNonSpeechSegment(seg, false);
      continue;
    }
    if (!check.ok) {
      repairEntries.push({ idx, seg, cue, previousKhmer: dialogueKhmer(seg), prevCheck: check });
    }
  }
  return repairEntries;
}

function applyRepairSliceResults(sliceCues, matched, entryByIndex, { effectiveGenre, isFastOcrMode, museStats }) {
  for (let i = 0; i < sliceCues.length; i++) {
    const entry = entryByIndex.get(sliceCues[i].index);
    if (!entry) continue;
    const outcome = applyRepairCandidateToSegment(
      entry.seg,
      matched[i],
      entry.cue,
      entry.previousKhmer,
      entry.prevCheck,
      effectiveGenre,
      isFastOcrMode
    );
    if (museStats && outcome.improved) {
      museStats.repairSucceeded += 1;
      if (entry.prevCheck.meaningLoss) museStats.meaningLossRepairs += 1;
    }
  }
}

async function runMuseSharedRepairSlice(slice, entryByIndex, ctx) {
  const {
    aiClient, museModelLabel, effectiveEpisodeId, signal, museStats,
    usageStats, recordTranslationUsage, logMusePrompt, effectiveGenre, isFastOcrMode,
  } = ctx;
  logMusePrompt(slice);
  console.log(`[Dialogue] provider=muse4ai mode=repair promptChars=${slice.prompt.length}`);
  usageStats.promptCharsLog.push({
    mode: 'repair',
    provider: 'muse4ai',
    label: slice.label,
    cues: slice.cues.length,
    promptChars: slice.prompt.length,
  });
  museStats.repairAttempts += 1;
  const t0 = Date.now();
  try {
    const resp = await callStage6GenerateWithTimeout(
      aiClient,
      {
        model: museModelLabel,
        contents: [slice.prompt],
        config: {
          museTitle: `DragonDub ${effectiveEpisodeId || 'ep'} ${slice.label}`,
          timeoutMs: Number(aiClient.timeoutMs) || 60000,
        },
      },
      { timeoutMs: Number(aiClient.timeoutMs) || 60000, modelName: museModelLabel, signal }
    );
    const ms = Date.now() - t0;
    museStats.repairTimingsMs.push({ label: slice.label, cues: slice.cues.length, ms, taskId: resp?.taskId || null });
    recordTranslationUsage(resp, 'retry', aiClient);
    const parsed = parseDialogueRespWithFallback(resp, slice.cues, true);
    const matched = extractRepairMatches(parsed, slice.cues);
    applyRepairSliceResults(slice.cues, matched, entryByIndex, { effectiveGenre, isFastOcrMode, museStats });
  } catch (err) {
    if (isAbortLikeError(err, signal) || err?.code === 'MUSE4AI_PROMPT_TOO_LARGE' || err?.code === 'MUSE4AI_WAITING_ACCOUNT') {
      throw err;
    }
    console.warn(`[Stage 6 Repair] Muse4AI ${slice.label} failed (no Gemini fallback): ${sanitizeStage6ErrorMsg(err)}`);
    for (const cueItem of slice.cues) {
      const entry = entryByIndex.get(cueItem.index);
      if (!entry) continue;
      entry.seg.reviewNeeded = true;
      entry.seg.translationIssues = entry.prevCheck.reasons;
      entry.seg.translationWarning = entry.seg.translationWarning || entry.prevCheck.issues[0] || null;
    }
  }
}

async function runStandardSharedRepairChunk(repairRequest, repairPayload, entryByIndex, chunkLabel, ctx) {
  const {
    geminiAiClient, provider, orderedRepairModels, effectiveRescueTimeoutMs, effectiveRecoveryBudgetMs,
    repairStartedAt, signal, usageStats, recordTranslationUsage, effectiveGenre, isFastOcrMode,
  } = ctx;
  const repairPrompt = buildDialoguePrompt(repairRequest);
  console.log(`[Dialogue] provider=${provider} mode=repair promptChars=${repairPrompt.length}`);
  usageStats.promptCharsLog.push({
    mode: 'repair',
    provider,
    label: chunkLabel,
    cues: repairPayload.length,
    promptChars: repairPrompt.length,
  });
  const schema = repairPayload.length === 1 ? STAGE6_SINGLE_RESPONSE_SCHEMA : STAGE6_RETRY_RESPONSE_SCHEMA;
  for (const candidateModel of orderedRepairModels) {
    if (signal?.aborted) throw createStage6AbortError('Stage 6 Mode A aborted during shared repair');
    const remainingMs = effectiveRecoveryBudgetMs - (Date.now() - repairStartedAt);
    if (remainingMs <= 50) break;
    const attemptTimeoutMs = Math.max(50, Math.min(effectiveRescueTimeoutMs, remainingMs));
    try {
      const resp = await callStage6GenerateWithTimeout(
        geminiAiClient,
        {
          model: candidateModel,
          contents: [repairPrompt],
          config: {
            temperature: 0.15,
            responseMimeType: 'application/json',
            ...(!geminiAiClient?.isOpenAI ? { responseSchema: schema, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE } : {}),
          },
        },
        { timeoutMs: attemptTimeoutMs, modelName: candidateModel, signal }
      );
      recordTranslationUsage(resp, 'retry', geminiAiClient);
      const parsed = parseDialogueRespWithFallback(resp, repairPayload, false);
      const matched = extractRepairMatches(parsed, repairPayload);
      applyRepairSliceResults(repairPayload, matched, entryByIndex, { effectiveGenre, isFastOcrMode, museStats: null });
      return true;
    } catch (err) {
      if (isAbortLikeError(err, signal)) throw err?.name === 'AbortError' ? err : createStage6AbortError();
      const sanitizedMsg = sanitizeStage6ErrorMsg(err);
      if (isAuthOrInvalidKeyError(err)) {
        const authErr = new Error(`[Stage 6 Repair] Gemini API Key មិនត្រឹមត្រូវ ឬផុតសុពលភាព (${sanitizedMsg})`);
        authErr.status = Number(err?.status || err?.statusCode || 401);
        authErr.code = 'INVALID_API_KEY';
        authErr.nonRetryable = true;
        throw authErr;
      }
      console.warn(`[Stage 6 Repair] ${chunkLabel} model '${candidateModel}' failed: ${sanitizedMsg}`);
    }
  }
  for (const cueItem of repairPayload) {
    const entry = entryByIndex.get(cueItem.index);
    if (!entry) continue;
    entry.seg.reviewNeeded = true;
    entry.seg.translationIssues = entry.prevCheck.reasons;
    entry.seg.translationWarning = entry.seg.translationWarning || entry.prevCheck.issues[0] || null;
  }
  return false;
}

async function runSharedRepairPass(ctx) {
  const {
    dialogueList, isTarget, cueAt, effectiveGenre, isFastOcrMode, allPass1BatchesFailed,
    promptContext, translationBatchSize, isMuse4AIClient, translationConcurrency,
    museStats, signal, emitStage6Progress, saveEpisodeTranslationCheckpoint,
  } = ctx;
  const repairEntries = collectSharedRepairEntries(dialogueList, { isTarget, cueAt, effectiveGenre, isFastOcrMode });
  if (repairEntries.length === 0 || allPass1BatchesFailed) return;

  const repairStartedAt = Date.now();
  const entryByIndex = new Map(repairEntries.map((e) => [e.cue.index, e]));
  const totalRepairChunks = Math.ceil(repairEntries.length / translationBatchSize);
  emitStage6Progress(
    0.88,
    `🔧 ផ្ទៀងផ្ទាត់ និងជួសជុលម្តង ${repairEntries.length} ឃ្លា (${ctx.provider})...`,
    { phase: 'repair_start', repairCount: repairEntries.length, provider: ctx.provider }
  );

  for (let start = 0; start < repairEntries.length; start += translationBatchSize) {
    if (signal?.aborted) throw createStage6AbortError('Stage 6 Mode A aborted during shared repair');
    const chunkEntries = repairEntries.slice(start, start + translationBatchSize);
    const chunkNum = Math.floor(start / translationBatchSize) + 1;
    const chunkLabel = `Repair ${chunkNum}/${totalRepairChunks}`;
    const repairPayload = chunkEntries.map((e) => ({
      ...e.cue,
      currentKhmer: e.previousKhmer || e.seg.currentKhmer || '',
      repairIssues: e.prevCheck.issues,
      repairFeedback: e.prevCheck.reasons.join('; '),
    }));
    const repairReasons = chunkEntries.map((e) => `#${e.cue.index}: ${e.prevCheck.reasons.join('; ')}`);
    const repairRequest = {
      ...promptContext,
      effectiveGenre,
      genreGuidelines: getGenrePromptGuidelines(effectiveGenre),
      dialoguePayload: repairPayload,
      batchNum: chunkNum,
      isRetry: true,
      repairReasons,
    };

    if (isMuse4AIClient) {
      const slices = planMuse4AIPrompts(repairRequest, chunkLabel);
      for (let s = 0; s < slices.length; s += translationConcurrency) {
        if (signal?.aborted) throw createStage6AbortError('Stage 6 Mode A aborted during Muse4AI repair');
        const wave = slices.slice(s, s + translationConcurrency);
        await Promise.all(wave.map((slice) => runMuseSharedRepairSlice(slice, entryByIndex, ctx)));
      }
    } else {
      await runStandardSharedRepairChunk(repairRequest, repairPayload, entryByIndex, chunkLabel, { ...ctx, repairStartedAt });
    }
  }

  if (museStats) museStats.repairWallMs = Date.now() - repairStartedAt;
  saveEpisodeTranslationCheckpoint();
}

function finalizeDialogueSegments(ctx) {
  const {
    dialogueList, isTarget, cueAt, effectiveGenre, isFastOcrMode,
    useTranslationCache, effectiveSeriesId, glossaryHash, translationStyle,
    effectiveCacheSchemaVersion, saveEpisodeTranslationCheckpoint,
  } = ctx;
  const overBudgetCueIds = [];

  for (let idx = 0; idx < dialogueList.length; idx++) {
    const seg = dialogueList[idx];
    if (!seg) continue;
    const srcCn = dialogueSource(seg);
    const kh = dialogueKhmer(seg);
    const cue = cueAt(idx);
    const finalCheck = evaluateDialogueCue(cue, seg, effectiveGenre, isFastOcrMode);

    if (!hasManualTextOverride(seg) && (shouldSkipNonSpeechTts(seg) || finalCheck.keepOriginal)) {
      markNonSpeechSegment(seg, true);
      continue;
    }

    if (isTarget(idx) && !hasManualTextOverride(seg)) {
      seg.translationPromptVersion = DIALOGUE_PROMPT_VERSION;
    }

    if (hasManualTextOverride(seg) || !srcCn) continue;

    if (!kh || isPlaceholderTranslationText(kh, srcCn, seg)) {
      seg.translationStatus = 'review_needed';
      seg.reviewNeeded = true;
      seg.translationIssues = finalCheck.reasons.length ? finalCheck.reasons : ['EMPTY_TRANSLATION'];
      continue;
    }

    if (finalCheck.issues.includes('OVER_DURATION_BUDGET')) {
      const cueRef = seg.sourceCueId || seg.segmentId || seg.id || (idx + 1);
      overBudgetCueIds.push(cueRef);
      seg.reviewNeeded = true;
      seg.translationWarning = seg.translationWarning || 'OVER_DURATION_BUDGET';
      const warning = `OVER_DURATION_BUDGET: អត្ថបទខ្មែរ ${finalCheck.charCount} តួអក្សរ វែងជាងដែនកំណត់ ${finalCheck.maxKhmerChars} តួ សម្រាប់រយៈពេល ${cue.slotSec ?? cue.durationSec}s`;
      seg.validationWarnings = [...new Set([...(seg.validationWarnings || []), warning])];
    }

    if (!finalCheck.ok) {
      seg.reviewNeeded = true;
      seg.translationIssues = finalCheck.reasons;
      const nonBudget = finalCheck.issues.filter((code) => code !== 'OVER_DURATION_BUDGET');
      if (nonBudget.length > 0) {
        seg.translationWarning = seg.translationWarning || nonBudget[0];
        if (finalCheck.meaningLoss || nonBudget.some((c) => NON_BUDGET_REVIEW_CODES.has(c))) {
          seg.translationStatus = 'review_needed';
        }
      }
      continue;
    }

    seg.translationIssues = [];
    if (seg.translationWarning && ['OVER_DURATION_BUDGET', 'BOOKISH_KHMER', 'MISSING_SEGMENT_TRANSLATION', 'TRANSLATION_FAILED'].includes(seg.translationWarning)) {
      seg.translationWarning = null;
    }
    if (useTranslationCache && effectiveSeriesId && isTarget(idx) && seg.translationStatus !== 'review_needed') {
      const prevSeg = idx > 0 ? dialogueList[idx - 1] : null;
      setCachedTranslation(srcCn, {
        khmerText: kh,
        speaker: seg.speaker || 'តួអង្គ',
        voiceGender: seg.voiceGender || seg.visualGender || 'unknown',
        addresseeId: seg.addresseeId || null,
        addressee: seg.addressee || null,
        relationshipType: seg.relationshipType || null,
        pronounPair: seg.pronounPair || null,
        seriesId: effectiveSeriesId,
        glossaryHash,
        mode: isFastOcrMode ? 'fast_ocr' : 'dialogue',
        prevContext: prevSeg ? dialogueSource(prevSeg) : '',
        translationStyle,
        durationSec: getSegmentEffectiveDuration(dialogueList, idx),
        schemaVersion: effectiveCacheSchemaVersion,
      });
    }
  }

  saveEpisodeTranslationCheckpoint();
  return { overBudgetCueIds };
}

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
  castRegistry = [],
  targetIndices = null,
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
  const isMuse4AIClient = Boolean(aiClient?.isMuse4AI || aiClient?.provider === 'muse4ai');
  const geminiAiClient = isMuse4AIClient ? null : aiClient;
  const museEmployee = isMuse4AIClient ? (aiClient.employee || 'translator') : null;
  const museModelLabel = isMuse4AIClient ? `muse4ai:@${museEmployee}` : null;
  const isOpenAIClient = Boolean(!isMuse4AIClient && (aiClient?.isOpenAI || aiClient?.provider === 'openai'));
  const provider = isMuse4AIClient ? 'muse4ai' : (isOpenAIClient ? 'openai' : 'gemini');
  const effectiveCacheSchemaVersion = [KHMER_TRANSLATION_POLICY_VERSION, DIALOGUE_PROMPT_VERSION, provider].join('__');
  const museStats = isMuse4AIClient
    ? {
        employee: museEmployee,
        baseUrl: aiClient.baseUrl || 'http://127.0.0.1:47821',
        quotaNote: aiClient.quotaNote || MUSE4AI_QUOTA_NOTE,
        chunksSent: 0,
        chunksSucceeded: 0,
        chunksFailed: 0,
        fallbackChunks: 0,
        repairAttempts: 0,
        repairSucceeded: 0,
        repairFallbacks: 0,
        meaningLossRepairs: 0,
        mainWallMs: 0,
        repairWallMs: 0,
        repairTimingsMs: [],
        totalChunkMs: 0,
        avgChunkMs: 0,
        chunkTimingsMs: [],
        promptSizes: [],
        fallbackReasons: [],
      }
    : null;
  const rawReqModel = String(modelName || '').trim();
  const cleanReqModel = isMuse4AIClient && rawReqModel.toLowerCase().startsWith('muse4ai:') ? '' : rawReqModel;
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
  if (isMuse4AIClient) {
    console.log(`[Stage 6] 🤖 Provider: Muse4AI @${museEmployee} (Gemini fallback=${geminiAiClient ? 'ready' : 'unavailable'}). ${museStats.quotaNote}`);
  } else if (preferFastLite) {
    console.log(`[Stage 6] ⚡ Script Fast: using fast high-quota '${resolvedInitialModel}' first (skipping 20-RPD Flash cooldown waits).`);
  } else if (!isOpenAIClient && isFlashLiteModel(candidateInitialModel)) {
    console.log(`[Stage 6] 🔒 Upgraded weak model '${candidateInitialModel}' ➜ '${resolvedInitialModel}' (standard translation starts with Flash).`);
  }
  const poolKeys = Array.isArray(geminiAiClient?.pool?.keys) ? geminiAiClient.pool.keys : [];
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
    promptCharsLog: [],
  };
  const recordTranslationUsage = (resp, kind = 'batch', client = geminiAiClient) => {
    usageStats.requests += 1;
    if (client?.isMuse4AI || client?.provider === 'muse4ai') {
      usageStats.muse4aiRequests = (usageStats.muse4aiRequests || 0) + 1;
    }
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
    const episodeRelationshipContext = inferEpisodeRelationshipContext(dialogueList, { seriesGlossary, castRegistry: Array.isArray(castRegistry) ? castRegistry : Object.values(castRegistry || {}) });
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

    // The Muse4AI planner sizes each batch and repair again after serialization.
    const defaultBatchSize = isMuse4AIClient
      ? Math.max(8, Math.min(25, Number(process.env.MUSE4AI_BATCH_SIZE) || 18))
      : 25;
    const TRANSLATION_BATCH = Number.isInteger(batchSize) && batchSize > 0
      ? batchSize
      : (Number.isInteger(translationBatchSize) && translationBatchSize > 0 ? translationBatchSize : defaultBatchSize);
    let overallSummary = 'ការសន្ទនាក្នុងរឿងភាគ (Faithful Drama Dubbing)';

    const totalBatches = Math.ceil(dialogueList.length / TRANSLATION_BATCH);
    console.log(`[Stage 6 Mode A] 🌐 ចាប់ផ្តើមបកប្រែពាក្យសន្ទនាចិនទៅជាខ្មែរសរុប ${dialogueList.length} បន្ទាត់ (ចែកជា ${totalBatches} Batches)...`);

    const effectiveSeriesId = seriesId ? String(seriesId).trim() : '';
    const effectiveEpisodeId = episodeId ? String(episodeId).trim() : '';
    const canUseCache = Boolean(useTranslationCache && !isForce && effectiveSeriesId);

    const targetSet = Array.isArray(targetIndices) ? new Set(targetIndices) : null;
    const isTarget = i => !targetSet || targetSet.has(i);
    const cueAt = i => buildDialogueCue(dialogueList, i, getSegmentEffectiveDuration(dialogueList, i), {}, seriesGlossary);
    const checkLine = (i, text) => verifyDialogue(cueAt(i), text, { genre: effectiveGenre });
    // The cache must be specific to the input, not to whichever concurrent batch finishes first.
    const glossaryHash = crypto.createHash('md5')
      .update(JSON.stringify([seriesGlossary, castRegistry, userDirection, effectiveGenre, dialogueList.map((_, i) => cueAt(i))]))
      .digest('hex')
      .substring(0, 8);

    // Resumable episode-level Stage 6 translation checkpoint keyed by ordered (sourceCueId + chineseText)
    let episodeCheckpointPath = null;
    const getCueIdentityKey = (seg, idx) => {
      const cn = String(seg?.originalChineseText || seg?.chineseText || seg?.originalText || '').trim();
      const cid = String(seg?.sourceCueId || `idx_${idx + 1}`).trim();
      return `${cid}::${cn}`;
    };
    if (effectiveEpisodeId && useTranslationCache && !targetSet) {
      try {
        const ckptDir = path.join(__dirname, '..', '..', '..', 'uploads', 'cache', 'translation_checkpoints');
        const sigRaw = dialogueList.map((s, idx) => getCueIdentityKey(s, idx)).join('\n') + `|${normMode}|${glossaryHash}|${effectiveCacheSchemaVersion}|${translationStyle}`;
        const sigHash = crypto.createHash('md5').update(sigRaw).digest('hex').slice(0, 12);
        const safeSeries = (effectiveSeriesId || 'standalone').replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeEp = effectiveEpisodeId.replace(/[^a-zA-Z0-9_-]/g, '_');
        episodeCheckpointPath = path.join(ckptDir, `tr_ckpt_${safeSeries}_${safeEp}_${sigHash}.json`);
        if (isForce && fs.existsSync(episodeCheckpointPath)) {
          fs.unlinkSync(episodeCheckpointPath);
        } else if (!isForce && useTranslationCache && fs.existsSync(episodeCheckpointPath)) {
          const epCkpt = JSON.parse(fs.readFileSync(episodeCheckpointPath, 'utf8'));
          const allowGrandparent = hasLockedGrandparentRelationship(seriesGlossary);
          if (epCkpt && epCkpt.policyVersion === effectiveCacheSchemaVersion && epCkpt.entries && typeof epCkpt.entries === 'object') {
            let epResumedCount = 0;
            dialogueList.forEach((s, idx) => {
              if (hasManualTextOverride(s)) return;
              const segCn = s.originalChineseText || s.chineseText || s.originalText || '';
              if (s.khmerTranslatedText && !isPlaceholderTranslationText(s.khmerTranslatedText, segCn, s)) return;
              const entry = epCkpt.entries[getCueIdentityKey(s, idx)];
              if (!allowGrandparent && entry && isGrandparentPronounMeta(entry)) return;
              if (entry && entry.khmerText && checkLine(idx, entry.khmerText).ok && !isPlaceholderTranslationText(entry.khmerText, segCn, s) && !isSuspiciouslyShortKhmerTranslation(segCn, entry.khmerText)) {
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
          if (!hasManualTextOverride(s) && kh && checkLine(idx, kh).ok && !isPlaceholderTranslationText(kh, s.originalChineseText || s.chineseText || s.originalText) && !isSuspiciouslyShortKhmerTranslation(s.originalChineseText || s.chineseText || s.originalText, kh) && s?.translationStatus !== 'review_needed') {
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
        const payloadJson = JSON.stringify({ policyVersion: effectiveCacheSchemaVersion, updatedAt: Date.now(), count: Object.keys(entries).length, entries });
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
            schemaVersion: effectiveCacheSchemaVersion,
          });
          const allowGrandparentCache = hasLockedGrandparentRelationship(seriesGlossary);
          if (cached && !allowGrandparentCache && isGrandparentPronounMeta(cached)) {
            continue;
          }
          if (cached && cached.khmerText && checkLine(i, cached.khmerText).ok && !isPlaceholderTranslationText(cached.khmerText, targetChinese, s)) {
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
    const translationConcurrency = isMuse4AIClient
      ? Math.min(3, Math.max(1, Number(process.env.MUSE4AI_CONCURRENCY) || 2))
      : (Number.isInteger(concurrency) && concurrency > 0
        ? concurrency
        : (Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
          ? requestedConcurrency
          : Math.min(4, Math.max(2, healthyKeyCount))));
    const mainWavesStartedAt = Date.now();
    const promptContext = dialoguePromptContext(dialogueList, {
      seriesGlossary, castRegistry, effectiveGenre, userDirection,
      genreGuidelines: getGenrePromptGuidelines(effectiveGenre),
      relationshipSummary: episodeRelationshipContext.promptSummary || '',
    });
    const logMusePrompt = ({ prompt, label, cues, originalChars, savedChars, systemSavedChars }) => {
      const promptChars = prompt.length;
      museStats.promptSizes.push({ label, cues: cues.length, promptChars, originalChars, savedChars, systemSavedChars });
      console.log(`[Stage 6] Muse4AI ${label} (${cues.length} cues) promptChars=${promptChars} original=${originalChars} saved=${savedChars} systemSaved=${systemSavedChars}`);
    };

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
        if (!isTarget(b + idx) || hasManualTextOverride(s) || shouldSkipNonSpeechTts(s)) continue;
        const segCn = s?.originalChineseText || s?.chineseText || s?.originalText || '';
        const needsTranslation =
          !s?.khmerTranslatedText ||
          isPlaceholderTranslationText(s.khmerTranslatedText, segCn, s) ||
          isForce;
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
        const cue = cueAt(globalIdx);
        const targetToTranslate = cue.sourceChineseToTranslate;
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
          ...cue,
          ...(!isFastOcrMode ? {
            startTime: formatSecondsToTimecode(s.startSec),
            endTime: formatSecondsToTimecode(s.endSec),
          } : {}),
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

      const request = { ...promptContext, dialoguePayload, batchNum };
      const modeAPrompt = isMuse4AIClient ? null : buildDialoguePrompt(request);
      for (const { seg } of pendingBatchEntries) {
        // Keep previous drafts for context, never silently return one on a missing response.
        seg.currentKhmer = dialogueKhmer(seg);
        seg.khmerTranslatedText = seg.textKh = seg.khmerText = seg.khmer = '';
        seg.translationWarning = null;
      }

      let orderedBatchModels = buildStage6OrderedModels(activePrimaryModel, effectiveFallbackModels, retiredModels, quotaDemotedModels, poolKeys, modelOrderOpts);
      if (orderedBatchModels.length === 0) {
        orderedBatchModels = buildStage6OrderedModels(effectiveInitialModel, effectiveFallbackModels, null, null, poolKeys, modelOrderOpts);
      }

      let recovered = false;
      const modelErrors = [];
      const batchStartedAt = Date.now();
      const firstBatchModel = (isMuse4AIClient)
        ? museModelLabel
        : (orderedBatchModels[0] || activePrimaryModel);
      emitStage6Progress(
        (completedBatchesCount / Math.max(1, totalBatches)) * 0.85,
        `⚡ កំពុងបកប្រែ Batch ${batchNum}/${totalBatches} (${pendingSlice.length} ឃ្លា · ${firstBatchModel})...`,
        { phase: 'batch_start', batchNum, totalBatches, modelName: firstBatchModel, provider: isMuse4AIClient ? 'muse4ai' : (isOpenAIClient ? 'openai' : 'gemini') }
      );

      if (isMuse4AIClient) {
        const parseMuseResp = (resp, expectedPayload) => {
          try {
            return parseJsonResponseText(resp);
          } catch (jsonErr) {
            const lineParsed = parseMuse4AILineResponse(resp?.text || '', expectedPayload);
            if (lineParsed) return lineParsed;
            const badErr = new Error(`Muse4AI returned unparseable output: ${jsonErr.message}`);
            badErr.code = 'MUSE4AI_BAD_OUTPUT';
            throw badErr;
          }
        };

        const runMusePayloadSlice = async (slice) => {
          const { prompt, label: sliceLabel, cues: payloadSlice } = slice;
          logMusePrompt(slice);
          console.log(`[Dialogue] provider=muse4ai mode=batch promptChars=${prompt.length}`);
          usageStats.promptCharsLog.push({
            mode: 'batch',
            provider: 'muse4ai',
            label: sliceLabel,
            cues: payloadSlice.length,
            promptChars: prompt.length,
          });
          const t0 = Date.now();
          museStats.chunksSent += 1;
          const resp = await callStage6GenerateWithTimeout(
            aiClient,
            {
              model: museModelLabel,
              contents: [prompt],
              config: {
                museTitle: `DragonDub ${effectiveEpisodeId || 'ep'} ${sliceLabel}`,
                timeoutMs: Number(aiClient.timeoutMs) || 60000,
              },
            },
            {
              timeoutMs: Number(aiClient.timeoutMs) || 60000,
              modelName: museModelLabel,
              signal,
            }
          );
          const chunkMs = Date.now() - t0;
          museStats.totalChunkMs += chunkMs;
          museStats.chunkTimingsMs.push({ batch: batchNum, label: sliceLabel, cues: payloadSlice.length, ms: chunkMs, taskId: resp?.taskId || null });
          recordTranslationUsage(resp, 'batch', aiClient);
          const parsedSlice = parseMuseResp(resp, payloadSlice);
          return extractSegmentsFromParsedResponse(parsedSlice);
        };

        try {
            const slices = planMuse4AIPrompts(request, 'Batch ' + batchNum + '/' + totalBatches);
            const combinedSegments = [];
            for (let start = 0; start < slices.length; start += translationConcurrency) {
              const wave = slices.slice(start, start + translationConcurrency);
              combinedSegments.push(...(await Promise.all(wave.map(runMusePayloadSlice))).flat());
            }
            const parsed = { segments: combinedSegments };
            const { missingLocalIndices } = applyBatchTranslations({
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
            for (const missIdx of missingLocalIndices) {
              const targetSeg = dialogueList[b + missIdx];
              const targetCn = targetSeg ? (targetSeg.originalChineseText || targetSeg.chineseText || targetSeg.originalText || '') : '';
              if (targetSeg && isPlaceholderTranslationText(targetSeg.khmerTranslatedText, targetCn, targetSeg)) {
                targetSeg.khmerTranslatedText = '';
                targetSeg.reviewNeeded = true;
                targetSeg.translationStatus = 'review_needed';
                targetSeg.translationWarning = targetSeg.translationWarning || 'MISSING_SEGMENT_TRANSLATION';
              }
            }
            museStats.chunksSucceeded += 1;
            recovered = true;
            completedBatchesCount += 1;
            if (totalBatches > 1 || missingLocalIndices.length > 0) {
              saveEpisodeTranslationCheckpoint();
            }
            const lastTiming = museStats.chunkTimingsMs[museStats.chunkTimingsMs.length - 1];
            emitStage6Progress(
              (completedBatchesCount / Math.max(1, totalBatches)) * 0.85,
              `⚡ បកប្រែរួច Batch ${completedBatchesCount}/${totalBatches} (Muse4AI @${museEmployee}${lastTiming ? ` · ${(lastTiming.ms / 1000).toFixed(1)}s` : ''})`,
              { phase: 'batch_done', batchNum, totalBatches, completedBatches: completedBatchesCount, modelName: museModelLabel, provider: 'muse4ai' }
            );
            return true;
        } catch (err) {
          museStats.chunksFailed += 1;
          if (err.code !== 'MUSE4AI_BAD_OUTPUT') throw err;
          console.warn('[Dialogue] Invalid Muse response, scheduling one repair.', err.code);
          return true;
        }
      }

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
            console.log(`[Dialogue] provider=${provider} mode=batch promptChars=${modeAPrompt.length}`);
            usageStats.promptCharsLog.push({
              mode: 'batch',
              provider,
              label: `Batch ${batchNum}/${totalBatches}`,
              cues: dialoguePayload.length,
              promptChars: modeAPrompt.length,
            });
            const resp = await callStage6GenerateWithTimeout(
              geminiAiClient,
              {
                model: candidateModel,
                contents: [modeAPrompt],
                config: {
                  temperature: 0.2,
                  responseMimeType: 'application/json',
                  ...(!geminiAiClient?.isOpenAI ? { responseSchema: STAGE6_BATCH_RESPONSE_SCHEMA, safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE } : {}),
                },
              },
              { timeoutMs: thisAttemptTimeoutMs, modelName: candidateModel, signal }
            );
            recordTranslationUsage(resp, 'batch');

            const parsed = parseJsonResponseText(resp);
            const { missingLocalIndices } = applyBatchTranslations({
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

            if (parsed.summary && b === 0) overallSummary = parsed.summary;
            if (parsed.detectedGenre && normRequestedGenre === 'auto' && b === 0) {
              effectiveGenre = normalizeGenre(parsed.detectedGenre);
              promptContext.effectiveGenre = effectiveGenre;
              promptContext.genreGuidelines = getGenrePromptGuidelines(effectiveGenre);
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

    if (museStats) {
      museStats.mainWallMs = Date.now() - mainWavesStartedAt;
    }

    const translatedAfterPass1 = dialogueList.filter((s) => (
      (s.skipTts && s.keepOriginal && s.translationStatus === 'skipped_non_speech') ||
      (!isPlaceholderTranslationText(s.khmerTranslatedText, dialogueSource(s), s) && s.translationStatus !== 'review_needed')
    )).length;
    const allPass1BatchesFailed = batchFailures.length > 0 && translatedAfterPass1 === 0;
    let orderedRepairModels = isMuse4AIClient
      ? []
      : buildStage6OrderedModels(activePrimaryModel, effectiveFallbackModels, retiredModels, quotaDemotedModels, poolKeys, modelOrderOpts);
    if (!isMuse4AIClient && orderedRepairModels.length === 0) {
      orderedRepairModels = buildStage6OrderedModels(effectiveInitialModel, effectiveFallbackModels, null, null, poolKeys, modelOrderOpts);
    }

    await runSharedRepairPass({
      dialogueList,
      isTarget,
      cueAt,
      effectiveGenre,
      isFastOcrMode,
      allPass1BatchesFailed,
      promptContext,
      translationBatchSize: TRANSLATION_BATCH,
      isMuse4AIClient,
      provider,
      aiClient,
      geminiAiClient,
      museModelLabel,
      effectiveEpisodeId,
      translationConcurrency,
      museStats,
      usageStats,
      recordTranslationUsage,
      logMusePrompt,
      orderedRepairModels,
      effectiveRescueTimeoutMs,
      effectiveRecoveryBudgetMs,
      signal,
      emitStage6Progress,
      saveEpisodeTranslationCheckpoint,
    });

    const isResolvedDialogueSeg = (s) => (
      (s.skipTts && s.keepOriginal && s.translationStatus === 'skipped_non_speech') ||
      (!isPlaceholderTranslationText(s.khmerTranslatedText, s.originalChineseText || s.chineseText || s.originalText || '', s) &&
        s.translationStatus !== 'review_needed')
    );
    const translatedSegmentsCount = dialogueList.filter(isResolvedDialogueSeg).length;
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

    const { overBudgetCueIds } = finalizeDialogueSegments({
      dialogueList,
      isTarget,
      cueAt,
      effectiveGenre,
      isFastOcrMode,
      useTranslationCache,
      effectiveSeriesId,
      glossaryHash,
      translationStyle,
      effectiveCacheSchemaVersion,
      saveEpisodeTranslationCheckpoint,
    });

    const scriptSegments = dialogueList.map((s, idx) => createCanonicalSegment(s, idx, normMode));
    const finalTranslatedCount = scriptSegments.filter(isResolvedDialogueSeg).length;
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
          .filter((s) => !isResolvedDialogueSeg(s))
          .map((s) => s.sourceCueId || s.segmentId);

    const translationCompletenessPct = verifiedSourceCuesCount > 0
      ? parseFloat(((Math.min(finalTranslatedCount, verifiedSourceCuesCount) / verifiedSourceCuesCount) * 100).toFixed(2))
      : 0;
    const oneToOneMappingValid = strictMapping
      ? Boolean(strictMapping.valid && finalUntranslatedCount === 0 && scriptSegments.length === verifiedSourceCuesCount)
      : Boolean(scriptSegments.length === verifiedSourceCuesCount && finalUntranslatedCount === 0);

    if (museStats && museStats.chunksSucceeded > 0) {
      museStats.avgChunkMs = Math.round(museStats.totalChunkMs / museStats.chunksSucceeded);
    }
    const resolvedModelUsed = isMuse4AIClient ? museModelLabel : activePrimaryModel;
    const resolvedProviderUsed = provider;

    return {
      mode: normMode,
      genre: normRequestedGenre,
      detectedGenre: effectiveGenre,
      summary: overallSummary,
      requestedProvider: isMuse4AIClient ? 'muse4ai' : (isOpenAIClient ? 'openai' : 'gemini'),
      providerUsed: resolvedProviderUsed,
      modelUsed: resolvedModelUsed,
      fallbackUsed: false,
      ...(museStats ? { museStats, quotaNote: museStats.quotaNote } : {}),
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
        providerUsed: resolvedProviderUsed,
        fallbackUsed: false,
        ...(museStats ? { museStats } : {}),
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
        recordTranslationUsage(resp, 'batch', aiClient);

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
        if (err?.code === 'MUSE4AI_PROMPT_TOO_LARGE') throw err;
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
