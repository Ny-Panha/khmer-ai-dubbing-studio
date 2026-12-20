'use strict';

/**
 * Unified AI JSON Caller for SRT Translator
 * Reuses DragonDub's multi-key OpenAI GPT & Gemini Flash rotation pools with
 * strict translation-grade model cascades (no weak flash-lite fallback),
 * automatic backoff on 429/503/timeout, and tolerant JSON extraction.
 */

const {
  extractAllOpenAIKeys,
  resolveOpenAICascadeModels,
  resolveTranslationProvider,
  createSmartOpenAIClient,
} = require('../openaiClientService');
const {
  extractAllGeminiKeys,
  createSmartGenAIClient,
  isModelOverloadOrUnavailable,
} = require('../geminiKeyManager');
const { TRANSLATION_CASCADE_MODELS, STEP1_TRANSLATION_CASCADE_MODELS, isFlashLiteModel } = require('../geminiModelCatalog');
const { geminiQuotaTracker } = require('../geminiQuotaTracker');

const STEP1_TRANSLATION_TASK = 'step1_translation';

const QUOTA_DAILY_EXHAUSTED_CODE = 'QUOTA_DAILY_EXHAUSTED';
const DEFAULT_MAX_QUOTA_WAIT_ROUNDS = 12;
const DEFAULT_MIN_WAIT_MS = 5000;
const DEFAULT_MAX_WAIT_MS = 65000;
const DEFAULT_JITTER_MS = 1500;
const DEFAULT_OVERLOAD_COOLDOWN_SEC = 20;
const DEFAULT_RPM_COOLDOWN_SEC = 60;
const DEFAULT_DAILY_COOLDOWN_SEC = 3600;

// Module-level shared memory across all concurrent workers
const lastGoodModelByProvider = new Map(); // provider -> modelName
const modelCooldowns = new Map(); // `${provider}:${model}` -> { until, isDaily, retryAfterSec }
const loggedSkipForUntil = new Map(); // `${provider}:${model}` -> until
let sharedQuotaGate = null; // { promise, until } | null

function resetAiCallerState() {
  lastGoodModelByProvider.clear();
  modelCooldowns.clear();
  loggedSkipForUntil.clear();
  sharedQuotaGate = null;
}

function getAiCallerStateSnapshot() {
  return {
    lastGoodModelByProvider: Object.fromEntries(lastGoodModelByProvider.entries()),
    modelCooldowns: Object.fromEntries(modelCooldowns.entries()),
    hasActiveGate: Boolean(sharedQuotaGate && sharedQuotaGate.until > Date.now()),
  };
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Translation job cancelled');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    function onAbort() {
      clearTimeout(timer);
      const err = new Error('Translation job cancelled');
      err.name = 'AbortError';
      reject(err);
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function getProviderAvailability() {
  const openaiKeys = extractAllOpenAIKeys();
  const geminiKeys = extractAllGeminiKeys();
  const defaultProvider = resolveTranslationProvider();
  return {
    defaultProvider,
    openai: {
      available: openaiKeys.length > 0,
      keyCount: openaiKeys.length,
      models: resolveOpenAICascadeModels(),
    },
    gemini: {
      available: geminiKeys.length > 0,
      keyCount: geminiKeys.length,
      models: [...TRANSLATION_CASCADE_MODELS],
    },
  };
}

/**
 * Tolerant JSON parser that extracts the outermost JSON object from LLM output,
 * handling code fences and minor trailing commentary cleanly.
 */
function parseStrictJsonResponse(rawText = '') {
  const cleaned = String(rawText || '')
    .replace(/^\uFEFF/, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();

  if (!cleaned) {
    throw new Error('AI returned empty response');
  }

  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      const slice = cleaned.slice(firstBrace, lastBrace + 1);
      return JSON.parse(slice);
    }
    throw new Error('AI response is not valid JSON');
  }
}

/**
 * Gemini model list for a task. Step 1 translation/repair ('step1_translation'): strong Flash first,
 * Flash-Lite LAST as fallback only. A requested model or the UI "Use First" pin (tracker
 * preferredModel) goes first. Every other task (e.g. story profile / cast sheet) keeps the
 * strong-Flash-only list with no Lite fallback.
 */
function resolveGeminiModelsForTask(task, requestedModel = null) {
  const requested = String(requestedModel || '').trim();
  const hasRequested = Boolean(requested) && requested !== 'auto' && !/^gpt-|^o[134]/i.test(requested);
  if (task !== STEP1_TRANSLATION_TASK) {
    return hasRequested
      ? [requested, ...TRANSLATION_CASCADE_MODELS.filter((m) => m !== requested)]
      : [...TRANSLATION_CASCADE_MODELS];
  }
  let pinned = hasRequested ? requested : null;
  if (!pinned) {
    const uiPin = String(geminiQuotaTracker.getSettings?.()?.preferredModel || '').trim();
    if (uiPin && uiPin !== 'auto' && STEP1_TRANSLATION_CASCADE_MODELS.includes(uiPin)) pinned = uiPin;
  }
  return pinned
    ? [pinned, ...STEP1_TRANSLATION_CASCADE_MODELS.filter((m) => m !== pinned)]
    : [...STEP1_TRANSLATION_CASCADE_MODELS];
}

function buildProviderPlan({ provider = 'auto', modelName = null, apiKey = null, task = null }) {
  const norm = String(provider || 'auto').trim().toLowerCase();
  const openaiKeys = extractAllOpenAIKeys(norm === 'openai' ? apiKey : null);
  const geminiKeys = extractAllGeminiKeys(norm === 'gemini' ? apiKey : null);
  const plan = [];

  const pushOpenAI = () => {
    if (openaiKeys.length === 0) return;
    plan.push({
      provider: 'openai',
      client: createSmartOpenAIClient(norm === 'openai' ? apiKey : null, { timeoutMs: 90000 }),
      models: resolveOpenAICascadeModels(modelName),
    });
  };
  const pushGemini = () => {
    if (geminiKeys.length === 0) return;
    const models = resolveGeminiModelsForTask(task, modelName);
    plan.push({
      provider: 'gemini',
      client: createSmartGenAIClient(norm === 'gemini' ? apiKey : null),
      models,
    });
  };

  if (norm === 'openai' || norm === 'gpt') {
    pushOpenAI();
  } else if (norm === 'gemini') {
    pushGemini();
  } else {
    const preferred = resolveTranslationProvider();
    if (preferred === 'openai') {
      pushOpenAI();
      pushGemini();
    } else {
      pushGemini();
      pushOpenAI();
    }
  }
  return plan;
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR');
}

function collectErrorSignals(err) {
  const statuses = [];
  const codes = [];
  const names = [];
  const messages = [];
  let cur = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    const status = Number(cur?.status || cur?.statusCode || 0);
    if (status) statuses.push(status);
    if (cur?.code !== undefined && cur?.code !== null && cur?.code !== '') codes.push(cur.code);
    if (cur?.name) names.push(String(cur.name));
    if (cur?.message) messages.push(String(cur.message));
    cur = cur?.cause;
  }
  const message = messages.join(' | ');
  // JSON error bodies often carry the code only inside the message: {"code":503}
  const jsonCodeMatch = message.match(/"code"\s*:\s*(429|503|504)\b/);
  if (jsonCodeMatch) statuses.push(Number(jsonCodeMatch[1]));
  for (const code of codes) {
    const numeric = Number(code);
    if (numeric === 429 || numeric === 503 || numeric === 504) statuses.push(numeric);
  }
  return { statuses, codes: codes.map((c) => String(c)), names, message: message.toLowerCase() };
}

function isRateLimitOrQuotaStatus(err) {
  if (!err) return false;
  if (
    err?.code === 'QUOTA_EXHAUSTED_COOLDOWN' ||
    err?.skippedByCooldown === true ||
    err?.allKeysDailyExhausted === true
  ) {
    return true;
  }
  const sig = collectErrorSignals(err);
  if (sig.statuses.includes(429)) return true;
  return /\b429\b|resource_exhausted|quota|rate limit|too many requests/.test(sig.message);
}

function isOverloadOrTimeoutStatus(err) {
  if (!err) return false;
  const sig = collectErrorSignals(err);
  if (sig.statuses.includes(503) || sig.statuses.includes(504)) return true;
  if (sig.codes.some((c) => /^(ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|DEADLINE_EXCEEDED|UNAVAILABLE)$/i.test(c))) return true;
  if (sig.names.some((n) => /^(TimeoutError|DeadlineExceededError)$/i.test(n))) return true;
  if (/\b503\b|\b504\b|etimedout|timed out|timeout|deadline|high demand|unavailable|overloaded|gateway timeout|service unavailable/.test(sig.message)) {
    return true;
  }
  try {
    return Boolean(isModelOverloadOrUnavailable(err));
  } catch (_) {
    return false;
  }
}

function isCooldownFailure(err) {
  return isRateLimitOrQuotaStatus(err) || isOverloadOrTimeoutStatus(err);
}

function isSecondAttemptAllowed(err) {
  if (!err || isCooldownFailure(err)) return false;
  const sig = collectErrorSignals(err);
  if (sig.statuses.includes(500) || sig.statuses.includes(502)) return true;
  const msg = String(err?.message || '').toLowerCase();
  return /not valid json|empty response|econnreset|fetch failed|socket hang up|network/.test(msg);
}

const MAX_NON_DAILY_COOLDOWN_SEC = 900;

function extractCooldownSec(err) {
  const cap = (sec) => (err?.allKeysDailyExhausted ? Math.ceil(sec) : Math.min(MAX_NON_DAILY_COOLDOWN_SEC, Math.ceil(sec)));
  const fromRetryAfter = Number(err?.retryAfterSec ?? err?.cause?.retryAfterSec);
  if (Number.isFinite(fromRetryAfter) && fromRetryAfter > 0) {
    return cap(fromRetryAfter);
  }
  const fromMinCooldown = Number(err?.minCooldownSec ?? err?.cause?.minCooldownSec);
  if (Number.isFinite(fromMinCooldown) && fromMinCooldown > 0) {
    return cap(fromMinCooldown);
  }
  return isOverloadOrTimeoutStatus(err) ? DEFAULT_OVERLOAD_COOLDOWN_SEC : DEFAULT_RPM_COOLDOWN_SEC;
}

function orderModelsWithMemory(provider, models, { demoteLiteMemory = false } = {}) {
  const list = Array.isArray(models) ? [...models] : [];
  const lastGood = lastGoodModelByProvider.get(provider);
  // Step 1: a Flash-Lite model that served as fallback must not stay sticky above strong Flash models.
  const skipLitePromotion = demoteLiteMemory && isFlashLiteModel(lastGood) && list.some((m) => !isFlashLiteModel(m));
  if (lastGood && !skipLitePromotion && list.includes(lastGood)) {
    return [lastGood, ...list.filter((m) => m !== lastGood)];
  }
  return list;
}

function waitOnSharedGate(gatePromise, signal) {
  if (!gatePromise) return Promise.resolve();
  if (signal?.aborted) {
    const err = new Error('Translation job cancelled');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  if (!signal || typeof signal.addEventListener !== 'function') {
    return gatePromise;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    function onAbort() {
      if (settled) return;
      settled = true;
      const err = new Error('Translation job cancelled');
      err.name = 'AbortError';
      reject(err);
    }
    signal.addEventListener('abort', onAbort, { once: true });
    gatePromise.then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function createOrJoinSharedQuotaGate(waitMs, signal) {
  const now = Date.now();
  if (sharedQuotaGate && sharedQuotaGate.until > now) {
    return {
      waitSec: Math.max(1, Math.ceil((sharedQuotaGate.until - now) / 1000)),
      promise: waitOnSharedGate(sharedQuotaGate.promise, signal),
    };
  }
  const safeWaitMs = Math.max(10, Math.round(waitMs));
  const gateUntil = now + safeWaitMs;
  const gatePromise = new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (sharedQuotaGate && sharedQuotaGate.promise === gatePromise) {
        sharedQuotaGate = null;
      }
      resolve();
    }, safeWaitMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  sharedQuotaGate = { promise: gatePromise, until: gateUntil };
  return {
    waitSec: Math.max(1, Math.ceil(safeWaitMs / 1000)),
    promise: waitOnSharedGate(gatePromise, signal),
  };
}

async function runSingleModelAttempts({ entry, model, prompt, systemInstruction, temperature, timeoutMs, abortSignal, onLog }) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (abortSignal?.aborted) {
      const abortErr = new Error('Translation job cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    try {
      const response = await entry.client.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction,
          temperature,
          responseMimeType: 'application/json',
          timeoutMs,
          abortSignal,
        },
      });
      const text = typeof response?.text === 'function' ? response.text() : (response?.text || '');
      const parsed = parseStrictJsonResponse(text);
      return {
        data: parsed,
        provider: entry.provider,
        model,
        usage: response?.usageMetadata || null,
      };
    } catch (err) {
      if (isAbortError(err, abortSignal)) throw err;
      lastErr = err;
      // 429/503/504 -> 1 attempt per model per round; move to next model immediately
      if (attempt < 2 && isSecondAttemptAllowed(err)) {
        const waitMs = 1200 * attempt;
        if (typeof onLog === 'function') {
          onLog(`⏳ [${entry.provider}/${model}] Retry #${attempt} ក្រោយ ${Math.round(waitMs / 1000)}s (${String(err.message || err).slice(0, 90)})`);
        }
        await sleepWithAbort(waitMs, abortSignal);
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

/**
 * Call OpenAI / Gemini cascade for structured JSON output with model memory,
 * per-model cooldown skipping, shared quota gate, wait-and-retry rounds, and graceful cancellation.
 */
async function callAiJsonWithCascade({
  prompt,
  systemInstruction,
  provider = 'auto',
  modelName = null,
  apiKey = null,
  temperature = 0.45,
  timeoutMs = 90000,
  abortSignal = null,
  onLog = null,
  mockClient = null,
  mockPlan = null,
  quotaWaitConfig = null,
  task = null,
}) {
  if (mockClient && !mockPlan) {
    const response = await mockClient.models.generateContent({
      model: modelName || 'mock-model',
      contents: prompt,
      config: { systemInstruction, temperature, responseMimeType: 'application/json', timeoutMs, abortSignal },
    });
    const text = typeof response?.text === 'function' ? response.text() : (response?.text || '');
    return {
      data: parseStrictJsonResponse(text),
      provider: 'mock',
      model: modelName || 'mock-model',
      usage: response?.usageMetadata || null,
    };
  }

  const plan = Array.isArray(mockPlan) && mockPlan.length > 0
    ? mockPlan
    : buildProviderPlan({ provider, modelName, apiKey, task });
  if (plan.length === 0) {
    const err = new Error('មិនមាន Gemini ឬ OpenAI API Key ទេ — សូមដាក់ GEMINI_API_KEY ឬ OPENAI_API_KEY ក្នុង backend/.env');
    err.status = 400;
    throw err;
  }

  const maxWaitRounds = Number.isFinite(Number(quotaWaitConfig?.maxWaitRounds))
    ? Math.max(0, Number(quotaWaitConfig.maxWaitRounds))
    : DEFAULT_MAX_QUOTA_WAIT_ROUNDS;
  const minWaitMs = Number.isFinite(Number(quotaWaitConfig?.minWaitMs))
    ? Math.max(10, Number(quotaWaitConfig.minWaitMs))
    : DEFAULT_MIN_WAIT_MS;
  const maxWaitMs = Number.isFinite(Number(quotaWaitConfig?.maxWaitMs))
    ? Math.max(minWaitMs, Number(quotaWaitConfig.maxWaitMs))
    : DEFAULT_MAX_WAIT_MS;
  const jitterMs = Number.isFinite(Number(quotaWaitConfig?.jitterMs))
    ? Math.max(0, Number(quotaWaitConfig.jitterMs))
    : DEFAULT_JITTER_MS;

  let waitRound = 0;
  let lastErr = null;

  while (true) {
    if (abortSignal?.aborted) {
      const abortErr = new Error('Translation job cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    // If another concurrent worker is already in a quota wait round, wait on the shared gate first
    if (sharedQuotaGate && sharedQuotaGate.until > Date.now()) {
      await waitOnSharedGate(sharedQuotaGate.promise, abortSignal);
    }

    let totalModelsInPlan = 0;
    let dailyExhaustedCount = 0;
    let hasRecoverableCooldown = false;
    let earliestRecoverableUntil = Infinity;

    for (const entry of plan) {
      const orderedModels = orderModelsWithMemory(entry.provider, entry.models, {
        demoteLiteMemory: task === STEP1_TRANSLATION_TASK,
      });
      for (const model of orderedModels) {
        totalModelsInPlan++;
        const modelKey = `${entry.provider}:${model}`;
        const now = Date.now();
        const activeCd = modelCooldowns.get(modelKey);

        if (activeCd && activeCd.until > now) {
          if (activeCd.isDaily) {
            dailyExhaustedCount++;
          } else {
            hasRecoverableCooldown = true;
            if (activeCd.until < earliestRecoverableUntil) {
              earliestRecoverableUntil = activeCd.until;
            }
          }
          if (loggedSkipForUntil.get(modelKey) !== activeCd.until) {
            loggedSkipForUntil.set(modelKey, activeCd.until);
            const remSec = Math.max(1, Math.ceil((activeCd.until - now) / 1000));
            if (typeof onLog === 'function') {
              onLog(
                activeCd.isDaily
                  ? `⏭️ [${entry.provider}/${model}] អស់ Quota ប្រចាំថ្ងៃ — រំលងដោយមិនហៅ API`
                  : `⏭️ [${entry.provider}/${model}] កំពុង cooldown (${remSec}s) — រំលងដោយមិនហៅ API`
              );
            }
          }
          continue;
        } else if (activeCd) {
          modelCooldowns.delete(modelKey);
          loggedSkipForUntil.delete(modelKey);
        }

        try {
          const result = await runSingleModelAttempts({
            entry,
            model,
            prompt,
            systemInstruction,
            temperature,
            timeoutMs,
            abortSignal,
            onLog,
          });
          lastGoodModelByProvider.set(entry.provider, model);
          modelCooldowns.delete(modelKey);
          loggedSkipForUntil.delete(modelKey);
          return result;
        } catch (err) {
          if (isAbortError(err, abortSignal)) throw err;
          lastErr = err;

          if (isCooldownFailure(err)) {
            const isDaily = Boolean(err?.allKeysDailyExhausted);
            const cdSec = isDaily ? DEFAULT_DAILY_COOLDOWN_SEC : extractCooldownSec(err);
            const until = Date.now() + cdSec * 1000;
            modelCooldowns.set(modelKey, { until, isDaily, retryAfterSec: cdSec });
            loggedSkipForUntil.delete(modelKey);
            if (isDaily) {
              dailyExhaustedCount++;
            } else {
              hasRecoverableCooldown = true;
              if (until < earliestRecoverableUntil) {
                earliestRecoverableUntil = until;
              }
            }
          }

          if (typeof onLog === 'function') {
            onLog(`⚠️ [${entry.provider}/${model}] ប្តូរ model បន្ទាប់: ${String(err.message || err).slice(0, 110)}`);
          }
        }
      }
    }

    // All models in plan failed or were skipped this round
    if (totalModelsInPlan > 0 && dailyExhaustedCount >= totalModelsInPlan) {
      const dailyErr = new Error(
        'អស់ Quota ប្រចាំថ្ងៃ (Daily RPD) គ្រប់ Model និងគ្រប់ Key ហើយ — Job ត្រូវបានផ្អាកដោយសុវត្ថិភាព'
      );
      dailyErr.code = QUOTA_DAILY_EXHAUSTED_CODE;
      dailyErr.status = 429;
      dailyErr.allKeysDailyExhausted = true;
      throw dailyErr;
    }

    if (hasRecoverableCooldown && waitRound < maxWaitRounds) {
      waitRound++;
      const now = Date.now();
      const rawWaitMs = Number.isFinite(earliestRecoverableUntil)
        ? Math.max(0, earliestRecoverableUntil - now)
        : minWaitMs;
      const jitter = jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0;
      const clampedWaitMs = Math.min(maxWaitMs, Math.max(minWaitMs, rawWaitMs + jitter));
      const gate = createOrJoinSharedQuotaGate(clampedWaitMs, abortSignal);
      if (typeof onLog === 'function') {
        onLog(`⏸ Quota cooldown — រង់ចាំ ${gate.waitSec}s ហើយបន្តខ្លួនឯង (round ${waitRound})`);
      }
      await gate.promise;
      continue;
    }

    throw lastErr || new Error('All AI providers failed to respond');
  }
}

module.exports = {
  QUOTA_DAILY_EXHAUSTED_CODE,
  STEP1_TRANSLATION_TASK,
  resolveGeminiModelsForTask,
  getProviderAvailability,
  parseStrictJsonResponse,
  callAiJsonWithCascade,
  sleepWithAbort,
  resetAiCallerState,
  getAiCallerStateSnapshot,
};
