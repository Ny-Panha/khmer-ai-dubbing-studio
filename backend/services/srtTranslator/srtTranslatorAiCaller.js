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
  isQuotaOrRateLimitError,
  isModelOverloadOrUnavailable,
} = require('../geminiKeyManager');
const { TRANSLATION_CASCADE_MODELS } = require('../geminiModelCatalog');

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

function buildProviderPlan({ provider = 'auto', modelName = null, apiKey = null }) {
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
    const requested = String(modelName || '').trim();
    const models = requested && requested !== 'auto' && !/^gpt-|^o[134]/i.test(requested)
      ? [requested, ...TRANSLATION_CASCADE_MODELS.filter((m) => m !== requested)]
      : [...TRANSLATION_CASCADE_MODELS];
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

function isRetryableAiError(err) {
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  if (isQuotaOrRateLimitError(err) || isModelOverloadOrUnavailable(err)) return true;
  const msg = String(err?.message || '').toLowerCase();
  return /timeout|econnreset|etimedout|fetch failed|not valid json|empty response/.test(msg);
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
      if (attempt < 2 && isRetryableAiError(err)) {
        const waitMs = 1200 * attempt;
        if (typeof onLog === 'function') {
          onLog(`⏳ [${entry.provider}/${model}] Retry #${attempt} ក្រោយ ${Math.round(waitMs / 1000)}s (${err.message.slice(0, 90)})`);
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
 * Call OpenAI / Gemini cascade for structured JSON output with graceful failover & cancellation.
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
}) {
  if (mockClient) {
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

  const plan = buildProviderPlan({ provider, modelName, apiKey });
  if (plan.length === 0) {
    const err = new Error('មិនមាន Gemini ឬ OpenAI API Key ទេ — សូមដាក់ GEMINI_API_KEY ឬ OPENAI_API_KEY ក្នុង backend/.env');
    err.status = 400;
    throw err;
  }

  let lastErr = null;
  for (const entry of plan) {
    for (const model of entry.models) {
      try {
        return await runSingleModelAttempts({
          entry,
          model,
          prompt,
          systemInstruction,
          temperature,
          timeoutMs,
          abortSignal,
          onLog,
        });
      } catch (err) {
        if (isAbortError(err, abortSignal)) throw err;
        lastErr = err;
        if (typeof onLog === 'function') {
          onLog(`⚠️ [${entry.provider}/${model}] ប្តូរ model បន្ទាប់: ${String(err.message || err).slice(0, 110)}`);
        }
      }
    }
  }

  throw lastErr || new Error('All AI providers failed to respond');
}

module.exports = {
  getProviderAvailability,
  parseStrictJsonResponse,
  callAiJsonWithCascade,
  sleepWithAbort,
};
