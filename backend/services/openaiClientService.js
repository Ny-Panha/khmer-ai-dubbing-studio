/**
 * OpenAI GPT Multi-Key Client & Auto-Rotation Adapter
 * Exposes a Gemini-compatible `models.generateContent({ model, contents, config })`
 * interface so Stage 6, Repair, Batch SRT Translation, and Single-Line Translation
 * can use OpenAI GPT models seamlessly with zero duplicated prompt/parser logic.
 */

const fs = require('fs');
const dotenv = require('dotenv');

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODELS = ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o'];
const OPENAI_KEY_ENV_REGEX = /^OPENAI_API_KEYS?$|^OPENAI_API_KEY_?\d+$|^OPENAI_MODEL$|^OPENAI_CASCADE_MODELS$|^OPENAI_BASE_URL$|^TRANSLATION_PROVIDER$/;

let liveDotenvPaths = [];
let liveDotenvStatCache = new Map();
let managedEnvKeys = new Set();

function isOpenAIEnvName(name) {
  return OPENAI_KEY_ENV_REGEX.test(String(name || ''));
}

function registerOpenAIDotenvFiles(filePaths = []) {
  liveDotenvPaths = Array.isArray(filePaths) ? filePaths.filter(Boolean) : [];
  liveDotenvStatCache = new Map();
  managedEnvKeys = new Set();
  return syncOpenAIKeysFromEnvFilesIfChanged();
}

function syncOpenAIKeysFromEnvFilesIfChanged(pathsOverride = null) {
  const targetPaths = Array.isArray(pathsOverride) ? pathsOverride : liveDotenvPaths;
  if (!targetPaths || targetPaths.length === 0) return false;

  let changed = false;
  const nextStats = new Map();
  for (const envPath of targetPaths) {
    let sig = 'missing';
    try {
      const st = fs.statSync(envPath);
      sig = `${st.mtimeMs}:${st.size}`;
    } catch (_) {}
    nextStats.set(envPath, sig);
    if (liveDotenvStatCache.get(envPath) !== sig) {
      changed = true;
    }
  }
  if (!changed) return false;

  const mergedVars = {};
  for (const envPath of targetPaths) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
      for (const [key, val] of Object.entries(parsed || {})) {
        if (isOpenAIEnvName(key)) {
          mergedVars[key] = String(val ?? '');
        }
      }
    } catch (_) {}
  }

  for (const prevKey of managedEnvKeys) {
    if (!Object.prototype.hasOwnProperty.call(mergedVars, prevKey)) {
      delete process.env[prevKey];
    }
  }
  for (const [key, val] of Object.entries(mergedVars)) {
    process.env[key] = val;
    managedEnvKeys.add(key);
  }

  liveDotenvStatCache = nextStats;
  return true;
}

const warnedInvalidOpenAIKeys = new Set();

/**
 * Rejects non-ASCII (e.g., Khmer placeholder text that crashes fetch ByteString headers),
 * whitespace, and obvious placeholder templates while keeping test mock keys (sk-test-*) valid.
 */
function isValidOpenAIKey(rawKey) {
  const clean = String(rawKey || '').trim();
  if (!clean || clean.length < 8) return false;
  if (clean === 'your_openai_api_key_here' || clean === 'undefined' || clean === 'null') {
    return false;
  }
  // HTTP Authorization header requires ISO-8859-1 / ASCII printable characters (no Unicode/spaces)
  if (/[^\x21-\x7E]/.test(clean)) {
    return false;
  }
  // Reject template placeholders like sk-xxxx_key_..., your_openai_key, <OPENAI_KEY>
  if (/(?:xxxx|your[_-]?openai|placeholder|replace[_-]?me|put[_-]?your|<[^>]+>)/i.test(clean)) {
    return false;
  }
  return true;
}

function extractAllOpenAIKeys(customInput = null) {
  if (!customInput && liveDotenvPaths.length > 0) {
    syncOpenAIKeysFromEnvFilesIfChanged();
  }

  const rawList = [];
  if (customInput && typeof customInput === 'string') {
    rawList.push(...customInput.split(/[\n,;]+/));
  }
  if (process.env.OPENAI_API_KEYS) {
    rawList.push(...process.env.OPENAI_API_KEYS.split(/[\n,;]+/));
  }
  if (process.env.OPENAI_API_KEY) {
    rawList.push(...process.env.OPENAI_API_KEY.split(/[\n,;]+/));
  }
  for (let i = 1; i <= 20; i++) {
    const k1 = process.env[`OPENAI_API_KEY_${i}`];
    const k2 = process.env[`OPENAI_API_KEY${i}`];
    if (k1) rawList.push(k1);
    if (k2) rawList.push(k2);
  }

  const seen = new Set();
  const keys = [];
  for (const raw of rawList) {
    const clean = String(raw || '').trim();
    if (!clean || clean === 'your_openai_api_key_here' || clean === 'undefined' || clean === 'null') {
      continue;
    }
    if (!isValidOpenAIKey(clean)) {
      if (!warnedInvalidOpenAIKeys.has(clean)) {
        warnedInvalidOpenAIKeys.add(clean);
        console.warn('[OpenAIClient] ⚠️ Ignoring invalid/placeholder OPENAI_API_KEY (contains non-ASCII or placeholder text). Falling back to Gemini.');
      }
      continue;
    }
    if (!seen.has(clean)) {
      seen.add(clean);
      keys.push(clean);
    }
  }
  return keys;
}

function isOpenAIModel(modelName = '') {
  const m = String(modelName || '').trim().toLowerCase();
  return /^(?:gpt-|o1|o3|o4|chatgpt-)/.test(m);
}

function resolveOpenAIPrimaryModel(requestedModel = null) {
  if (liveDotenvPaths.length > 0) {
    syncOpenAIKeysFromEnvFilesIfChanged();
  }
  const req = String(requestedModel || '').trim();
  if (req && req !== 'auto' && isOpenAIModel(req)) {
    return req;
  }
  const envModel = String(process.env.OPENAI_MODEL || '').trim();
  if (envModel && isOpenAIModel(envModel)) {
    return envModel;
  }
  return DEFAULT_OPENAI_MODELS[0];
}

function resolveOpenAICascadeModels(requestedModel = null) {
  const primary = resolveOpenAIPrimaryModel(requestedModel);
  const envCascade = String(process.env.OPENAI_CASCADE_MODELS || '')
    .split(/[\n,;]+/)
    .map((m) => m.trim())
    .filter((m) => m && isOpenAIModel(m));
  const merged = [primary, ...envCascade, ...DEFAULT_OPENAI_MODELS];
  const seen = new Set();
  const out = [];
  for (const m of merged) {
    if (!seen.has(m)) {
      seen.add(m);
      out.push(m);
    }
  }
  return out;
}

/**
 * Resolve effective translation provider ('muse4ai' | 'openai' | 'gemini').
 * 'auto' uses OpenAI GPT automatically whenever OPENAI_API_KEY is configured (unless TRANSLATION_PROVIDER=gemini).
 */
function resolveTranslationProvider({
  requestedProvider = null,
  openaiKeyInput = null,
} = {}) {
  if (liveDotenvPaths.length > 0) {
    syncOpenAIKeysFromEnvFilesIfChanged();
  }
  const normReq = String(requestedProvider || '').trim().toLowerCase();
  if (normReq === 'muse4ai' || normReq === 'muse') return 'muse4ai';
  if (normReq === 'openai' || normReq === 'gpt') return 'openai';
  if (normReq === 'gemini') return 'gemini';

  const envPref = String(process.env.TRANSLATION_PROVIDER || 'auto').trim().toLowerCase();
  if (envPref === 'muse4ai' || envPref === 'muse') return 'muse4ai';
  if (envPref === 'openai' || envPref === 'gpt') return 'openai';
  if (envPref === 'gemini') return 'gemini';

  return extractAllOpenAIKeys(openaiKeyInput).length > 0 ? 'openai' : 'gemini';
}

function flattenGeminiContentsToText(contents) {
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    const parts = [];
    for (const item of contents) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (item && typeof item.text === 'string') {
        parts.push(item.text);
      } else if (item && Array.isArray(item.parts)) {
        const inner = item.parts
          .map((p) => (typeof p === 'string' ? p : (p?.text || '')))
          .filter(Boolean)
          .join('\n');
        if (inner) parts.push(inner);
      }
    }
    return parts.join('\n\n');
  }
  if (contents && typeof contents === 'object') {
    if (typeof contents.text === 'string') return contents.text;
    if (Array.isArray(contents.parts)) {
      return contents.parts.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).filter(Boolean).join('\n');
    }
  }
  return String(contents || '');
}

function flattenSystemInstruction(sysInst) {
  if (!sysInst) return '';
  if (typeof sysInst === 'string') return sysInst.trim();
  if (Array.isArray(sysInst.parts)) {
    return sysInst.parts.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).filter(Boolean).join('\n').trim();
  }
  if (typeof sysInst.text === 'string') return sysInst.text.trim();
  return '';
}

function isRetryableOpenAIHttpStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isReasoningStyleModel(modelName = '') {
  const m = String(modelName || '').toLowerCase();
  return /^(?:o1|o3|o4|gpt-5)/.test(m);
}

/**
 * Create a Gemini-API-compatible OpenAI client wrapper with multi-key rotation.
 */
function createSmartOpenAIClient(initialKeyInput = null, options = {}) {
  const keys = extractAllOpenAIKeys(initialKeyInput);
  if (keys.length === 0) {
    const err = new Error('OpenAI API Key មិនទាន់បានកំណត់ទេ (សូមដាក់ OPENAI_API_KEY ក្នុង backend/.env)');
    err.status = 401;
    err.nonRetryable = true;
    throw err;
  }

  const baseUrl = String(options.baseUrl || process.env.OPENAI_BASE_URL || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('Global fetch is unavailable in this Node runtime for OpenAI GPT requests');
  }

  let keyCursor = 0;

  return {
    provider: 'openai',
    isOpenAI: true,
    pool: { keys: [...keys] },
    models: {
      async generateContent({ model, contents, config = {} } = {}) {
        const targetModel = resolveOpenAIPrimaryModel(model);
        const userText = flattenGeminiContentsToText(contents);
        let sysText = flattenSystemInstruction(config?.systemInstruction);

        const wantsJson = String(config?.responseMimeType || '').toLowerCase() === 'application/json';
        // OpenAI json_object requires top-level JSON Object (never Array) and the word "json" in messages.
        const asksForArray = /json\s+array|array\s+of\s+objects|\[\s*\{/i.test(userText) && !/"segments"\s*:/i.test(userText);
        const useJsonObjectFormat = wantsJson && !asksForArray;
        if (useJsonObjectFormat && !/json/i.test(sysText) && !/json/i.test(userText)) {
          sysText = sysText ? `${sysText}\nReturn valid JSON.` : 'Return valid JSON.';
        }

        const messages = [];
        if (sysText) {
          messages.push({ role: 'system', content: sysText });
        }
        messages.push({ role: 'user', content: userText });

        const bodyPayload = {
          model: targetModel,
          messages,
        };
        if (!isReasoningStyleModel(targetModel) && typeof config?.temperature === 'number') {
          bodyPayload.temperature = config.temperature;
        }
        if (useJsonObjectFormat) {
          bodyPayload.response_format = { type: 'json_object' };
        }

        const externalSignal = config?.abortSignal || null;
        if (externalSignal?.aborted) {
          const abortErr = new Error(`[OpenAI GPT ${targetModel}] Request aborted`);
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          throw abortErr;
        }

        const requestedTimeout = Number(config?.timeoutMs);
        const defaultTimeout = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 45000;
        const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
          ? Math.min(requestedTimeout, defaultTimeout)
          : defaultTimeout;
        let lastErr = null;
        const startCursor = keyCursor;

        for (let attempt = 0; attempt < keys.length; attempt++) {
          if (externalSignal?.aborted) {
            const abortErr = new Error(`[OpenAI GPT ${targetModel}] Request aborted`);
            abortErr.name = 'AbortError';
            abortErr.code = 'ABORT_ERR';
            throw abortErr;
          }
          const idx = (startCursor + attempt) % keys.length;
          const activeKey = keys[idx];
          const controller = new AbortController();
          let timedOut = false;
          const onExternalAbort = () => controller.abort();
          if (externalSignal && typeof externalSignal.addEventListener === 'function') {
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
          const timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();

          try {
            const resp = await fetchFn(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${activeKey}`,
              },
              body: JSON.stringify(bodyPayload),
              signal: controller.signal,
            });
            clearTimeout(timer);
            if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
              externalSignal.removeEventListener('abort', onExternalAbort);
            }

            const rawBody = await resp.text().catch(() => '');
            let data = null;
            try {
              data = rawBody ? JSON.parse(rawBody) : null;
            } catch (_) {}

            if (!resp.ok) {
              const apiMsg = data?.error?.message || rawBody || `OpenAI HTTP ${resp.status}`;
              const err = new Error(`[OpenAI GPT ${targetModel}] ${apiMsg}`);
              err.status = resp.status;
              err.statusCode = resp.status;
              lastErr = err;
              if (resp.status === 401 || resp.status === 403 || isRetryableOpenAIHttpStatus(resp.status)) {
                keyCursor = (idx + 1) % keys.length;
                continue;
              }
              throw err;
            }

            const text = String(data?.choices?.[0]?.message?.content || '').trim();
            if (!text) {
              const emptyErr = new Error(`[OpenAI GPT ${targetModel}] Empty response content`);
              emptyErr.status = 502;
              lastErr = emptyErr;
              continue;
            }

            keyCursor = (idx + 1) % keys.length;
            return {
              text,
              usageMetadata: {
                promptTokenCount: Number(data?.usage?.prompt_tokens || 0),
                candidatesTokenCount: Number(data?.usage?.completion_tokens || 0),
                totalTokenCount: Number(data?.usage?.total_tokens || 0),
              },
            };
          } catch (err) {
            clearTimeout(timer);
            if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
              externalSignal.removeEventListener('abort', onExternalAbort);
            }
            if (externalSignal?.aborted) {
              const abortErr = new Error(`[OpenAI GPT ${targetModel}] Request aborted`);
              abortErr.name = 'AbortError';
              abortErr.code = 'ABORT_ERR';
              throw abortErr;
            }
            if (err?.name === 'AbortError' || timedOut) {
              const timeoutErr = new Error(`[OpenAI GPT ${targetModel}] Request timeout after ${Math.round(timeoutMs / 1000)}s`);
              timeoutErr.name = 'TimeoutError';
              timeoutErr.status = 504;
              timeoutErr.statusCode = 504;
              lastErr = timeoutErr;
              keyCursor = (idx + 1) % keys.length;
              continue;
            }
            lastErr = err;
            const status = Number(err?.status || err?.statusCode || 0);
            if (status === 401 || status === 403 || isRetryableOpenAIHttpStatus(status) || status === 0) {
              keyCursor = (idx + 1) % keys.length;
              continue;
            }
            throw err;
          }
        }

        throw lastErr || new Error(`[OpenAI GPT ${targetModel}] All OpenAI API key attempts failed`);
      },
    },
  };
}

module.exports = {
  DEFAULT_OPENAI_MODELS,
  registerOpenAIDotenvFiles,
  syncOpenAIKeysFromEnvFilesIfChanged,
  isValidOpenAIKey,
  extractAllOpenAIKeys,
  isOpenAIModel,
  resolveOpenAIPrimaryModel,
  resolveOpenAICascadeModels,
  resolveTranslationProvider,
  createSmartOpenAIClient,
};
