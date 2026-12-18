/**
 * Gemini Multi-Key Pool & Auto-Rotation Manager
 * Automatically detects multiple keys and seamlessly rotates on 429 / Rate Limit / Quota Exhaustion.
 */

const fs = require('fs');
const dotenv = require('dotenv');
const { GoogleGenAI } = require('@google/genai');
const { geminiQuotaTracker } = require('./geminiQuotaTracker');

const GEMINI_KEY_ENV_REGEX = /^GEMINI_API_KEYS?$|^GEMINI_API_KEY_?\d+$/;
const GEMINI_SAFETY_SETTINGS_BLOCK_NONE = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
];
let liveDotenvPaths = [];
let liveDotenvStatCache = new Map();
let managedEnvKeys = new Set();

function isGeminiKeyEnvName(name) {
  return GEMINI_KEY_ENV_REGEX.test(String(name || ''));
}

/**
 * Registers .env files for lightweight mtime-based key hot-reload in running server mode.
 * Kept opt-in (called by server.js on boot) so unit tests remain completely isolated from real .env files.
 */
function registerLiveDotenvFiles(filePaths = []) {
  liveDotenvPaths = Array.isArray(filePaths) ? filePaths.filter(Boolean) : [];
  liveDotenvStatCache = new Map();
  managedEnvKeys = new Set();
  return syncGeminiKeysFromEnvFilesIfChanged();
}

function resetLiveDotenvFiles() {
  liveDotenvPaths = [];
  liveDotenvStatCache = new Map();
  managedEnvKeys = new Set();
}

/**
 * Re-parses registered .env files only when mtime/size changes, updating GEMINI_API_KEY* vars
 * in process.env without restarting Node or interrupting active dubbing/TTS/Demucs jobs.
 */
function syncGeminiKeysFromEnvFilesIfChanged(pathsOverride = null) {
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

  const mergedGeminiVars = {};
  for (const envPath of targetPaths) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const parsed = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
      for (const [key, val] of Object.entries(parsed || {})) {
        if (isGeminiKeyEnvName(key)) {
          mergedGeminiVars[key] = String(val ?? '');
        }
      }
    } catch (_) {}
  }

  for (const prevKey of managedEnvKeys) {
    if (!Object.prototype.hasOwnProperty.call(mergedGeminiVars, prevKey)) {
      delete process.env[prevKey];
    }
  }

  for (const [key, val] of Object.entries(mergedGeminiVars)) {
    process.env[key] = val;
    managedEnvKeys.add(key);
  }

  liveDotenvStatCache = nextStats;
  return true;
}

/**
 * Parses all available Gemini API keys from various sources:
 * - Passed string (single or comma/newline-separated)
 * - process.env.GEMINI_API_KEYS (comma-separated)
 * - process.env.GEMINI_API_KEY (comma or single)
 * - process.env.GEMINI_API_KEY_1, GEMINI_API_KEY_2, GEMINI_API_KEY_3, ...
 */
function extractAllGeminiKeys(customInput = null) {
  if (!customInput && liveDotenvPaths.length > 0) {
    syncGeminiKeysFromEnvFilesIfChanged();
  }

  const rawList = [];

  // 1. From custom input (e.g. from UI or argument)
  if (customInput && typeof customInput === 'string') {
    rawList.push(...customInput.split(/[\n,;]+/));
  }

  // 2. From GEMINI_API_KEYS (plural)
  if (process.env.GEMINI_API_KEYS) {
    rawList.push(...process.env.GEMINI_API_KEYS.split(/[\n,;]+/));
  }

  // 3. From GEMINI_API_KEY (can be comma-separated or single)
  if (process.env.GEMINI_API_KEY) {
    rawList.push(...process.env.GEMINI_API_KEY.split(/[\n,;]+/));
  }

  // 4. From numbered keys GEMINI_API_KEY1, GEMINI_API_KEY2, or GEMINI_API_KEY_1, GEMINI_API_KEY_2, etc.
  for (let i = 1; i <= 20; i++) {
    const k1 = process.env[`GEMINI_API_KEY_${i}`];
    if (k1) rawList.push(k1);
    const k2 = process.env[`GEMINI_API_KEY${i}`];
    if (k2) rawList.push(k2);
  }

  // Clean, trim, and filter unique valid keys
  const cleaned = [];
  const seen = new Set();
  for (const item of rawList) {
    const k = String(item || '').trim();
    if (k && k.length >= 8 && !seen.has(k)) {
      seen.add(k);
      cleaned.push(k);
    }
  }

  return cleaned;
}

let globalStaggerIndex = 0;
const globalInvalidKeys = new Set();

/**
 * Checks if an error is an authentication / invalid key error (401 / 403).
 */
function isAuthOrInvalidKeyError(err) {
  if (!err) return false;
  const status = err.status || err.statusCode;
  const msg = String(err.message || err.toString() || '').toLowerCase();

  // Explicit quota and rate limit errors must NEVER be treated as invalid keys
  if (
    msg.includes('quota') ||
    msg.includes('resource_exhausted') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('high demand')
  ) {
    return false;
  }

  return (
    status === 401 ||
    status === 403 ||
    msg.includes('unauthenticated') ||
    msg.includes('api key not valid') ||
    msg.includes('api_key_invalid') ||
    msg.includes('access_token_type_unsupported') ||
    msg.includes('permission_denied')
  );
}

/**
 * Checks if an error is a model-level overload, service outage, or gateway timeout
 * (503 Service Unavailable / High Demand, 504 Deadline Exceeded / Gateway Timeout).
 * NOTE: Model overload is MODEL-SPECIFIC, NOT key-specific.
 * Rotating API keys within the same model is useless and will only trigger false key cooldowns.
 * The system must fast-fail out of the key pool immediately so the caller's model cascade
 * can switch to a different model (e.g. from gemini-3.5-flash-lite to gemini-3.1-flash-lite).
 */
function isModelOverloadOrUnavailable(err) {
  if (!err) return false;
  const status = err.status || err.statusCode;
  const msg = String(err.message || err.toString() || '').toLowerCase();
  return (
    status === 503 ||
    status === 504 ||
    err.name === 'TimeoutError' ||
    err.code === 'ETIMEDOUT' ||
    msg.includes('503') ||
    msg.includes('504') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('deadline exceeded') ||
    msg.includes('deadline_exceeded') ||
    msg.includes('deadline expired') ||
    msg.includes('gateway timeout') ||
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('etimedout') ||
    msg.includes('overloaded') ||
    msg.includes('service unavailable')
  );
}

/**
 * Checks if an error is a temporary rate limit or quota error (429 RESOURCE_EXHAUSTED).
 * Note: 401/403 are explicitly NOT treated as quota/rate limits.
 * Model-level 503/504 overloads are handled separately to avoid useless key rotation loops.
 */
function isQuotaOrRateLimitError(err) {
  if (!err) return false;
  if (isAuthOrInvalidKeyError(err)) return false;
  if (isModelOverloadOrUnavailable(err)) return false;
  const status = err.status || err.statusCode;
  const msg = String(err.message || err.toString() || '').toLowerCase();
  return (
    status === 429 ||
    msg.includes('429') ||
    msg.includes('resource_exhausted') ||
    msg.includes('quota') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up')
  );
}

function markKeyAsInvalid(key, _statusOrReason = 401) {
  if (!key) return;
  globalInvalidKeys.add(key);
}

function isKeyInvalid(key) {
  return globalInvalidKeys.has(key);
}

function getGlobalInvalidKeys() {
  return globalInvalidKeys;
}

function resetInvalidKeys() {
  globalInvalidKeys.clear();
}

class GeminiKeyPool {
  constructor(initialKeyInput = null) {
    const rawKeys = extractAllGeminiKeys(initialKeyInput);
    this.allKeysWithIndex = rawKeys.map((k, idx) => ({ key: k, originalNum: idx + 1 }));
    this.clientCache = new Map(); // key -> GoogleGenAI instance
    this.currentIndex = 0;

    const active = this.getActiveKeys();
    if (active.length > 0 && !initialKeyInput) {
      this.currentIndex = (globalStaggerIndex++) % active.length;
    } else {
      this.currentIndex = 0;
    }

    if (active.length > 0) {
      console.log(`[GeminiKeyPool] 🔑 Loaded ${active.length} active Gemini API key(s) in pool (Active: Key #${active[this.currentIndex].originalNum}).`);
    } else if (this.allKeysWithIndex.length > 0) {
      console.warn(`[GeminiKeyPool] ⚠️ All ${this.allKeysWithIndex.length} Gemini API keys are marked invalid.`);
    }
  }

  getActiveKeys() {
    return this.allKeysWithIndex.filter((item) => !globalInvalidKeys.has(item.key));
  }

  get keys() {
    return this.getActiveKeys().map((item) => item.key);
  }

  getKeyCount() {
    return this.getActiveKeys().length;
  }

  getTotalKeyCount() {
    return this.allKeysWithIndex.length;
  }

  getCurrentIndex() {
    return this.currentIndex;
  }

  getCurrentKeyInfo() {
    const active = this.getActiveKeys();
    if (active.length === 0) return null;
    if (this.currentIndex >= active.length) {
      this.currentIndex = 0;
    }
    return active[this.currentIndex];
  }

  getCurrentKey() {
    const info = this.getCurrentKeyInfo();
    return info ? info.key : null;
  }

  getCurrentClient() {
    const key = this.getCurrentKey();
    if (!key) {
      if (this.allKeysWithIndex.length > 0 && this.getActiveKeys().length === 0) {
        throw new Error('[GeminiKeyPool] 🚨 All Gemini API keys in pool are INVALID (401/403 Unauthenticated/Forbidden). Cannot proceed.');
      }
      throw new Error('មិនរកឃើញ GEMINI_API_KEY ទេ! សូមបញ្ចូលក្នុង .env ឬក្នុង Settings នៃកម្មវិធី។');
    }

    if (!this.clientCache.has(key)) {
      const client = new GoogleGenAI({
        apiKey: key,
        httpOptions: { timeout: 45000 },
      });
      this.clientCache.set(key, client);
    }

    return this.clientCache.get(key);
  }

  markKeyInvalid(key, statusOrReason = 401) {
    if (!key) return;
    const isNew = !globalInvalidKeys.has(key);
    globalInvalidKeys.add(key);

    const item = this.allKeysWithIndex.find((i) => i.key === key);
    const keyNum = item ? item.originalNum : '?';
    const active = this.getActiveKeys();
    const remaining = active.length;

    if (isNew) {
      console.warn(`[GeminiKeyPool] ❌ Key #${keyNum} invalid (${statusOrReason || 401}) — removed from pool, ${remaining} keys remaining`);
    }

    if (active.length > 0) {
      this.currentIndex = this.currentIndex % active.length;
    } else {
      this.currentIndex = 0;
    }

    return remaining;
  }

  rotateKey(reason = 'Rate limit / 429') {
    const active = this.getActiveKeys();
    if (active.length === 0) return null;
    if (active.length === 1) return active[0].key;

    const oldKeyInfo = active[this.currentIndex % active.length];
    this.currentIndex = (this.currentIndex + 1) % active.length;
    const newKeyInfo = active[this.currentIndex];

    console.warn(
      `[GeminiKeyPool] 🔄 Key #${oldKeyInfo.originalNum} hit quota or limit (${reason}). ` +
      `Switched to Key #${newKeyInfo.originalNum} of ${this.allKeysWithIndex.length} (${active.length} active remaining).`
    );

    return newKeyInfo.key;
  }
}

/**
 * Creates a smart GenAI client wrapper that transparently auto-rotates
 * to the next key when a 429 / Quota / Resource Exhausted error occurs,
 * and permanently disables invalid 401/403 keys from the rotation.
 */
function createSmartGenAIClient(initialKeyInput = null) {
  const pool = new GeminiKeyPool(initialKeyInput);
  if (pool.getKeyCount() === 0) {
    if (pool.getTotalKeyCount() > 0) {
      throw new Error('[GeminiKeyPool] 🚨 All Gemini API keys in pool are INVALID (401/403 Unauthenticated/Forbidden). Cannot proceed.');
    }
    throw new Error('មិនរកឃើញ GEMINI_API_KEY ទេ! សូមបញ្ចូលក្នុង .env ឬក្នុង Settings នៃកម្មវិធី។');
  }

  function createAbortError(message = 'Gemini request aborted') {
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
  }

  function isAbortedError(err, signal = null) {
    if (signal?.aborted) return true;
    return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
  }

  function sleepWithAbort(ms, signal = null) {
    const waitMs = Math.max(0, Number(ms) || 0);
    if (waitMs <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
      let timer = null;
      let onAbort = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };
      onAbort = () => {
        cleanup();
        reject(createAbortError());
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        cleanup();
        resolve();
      }, waitMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
  }

  function selectReadyKeyIfAvailable(modelName = null, triedKeys = null) {
    const activeCount = pool.getKeyCount();
    if (activeCount === 0) {
      return { key: null, foundReady: false, allInCooldown: false, allDailyExhausted: false, minCooldownSec: 0 };
    }
    const now = Date.now();
    let inCooldownCount = 0;
    let dailyExhaustedCount = 0;
    let minCooldownSec = Infinity;

    for (let step = 0; step < activeCount; step++) {
      const candidate = pool.getCurrentKey();
      if (!candidate) break;
      const cd = modelName
        ? geminiQuotaTracker.isKeyInCooldown(candidate, now, modelName)
        : { inCooldown: false, cooldownSec: 0, cooldownType: null };
      if (cd.inCooldown) {
        inCooldownCount += 1;
        if (cd.cooldownType === 'rpd_limit') dailyExhaustedCount += 1;
        if (cd.cooldownSec < minCooldownSec) minCooldownSec = cd.cooldownSec;
      }
      const alreadyTried = Boolean(triedKeys && triedKeys.has(candidate));
      if (!cd.inCooldown && !alreadyTried) {
        return {
          key: candidate,
          foundReady: true,
          allInCooldown: false,
          allDailyExhausted: false,
          minCooldownSec: 0,
        };
      }
      if (activeCount > 1 && step + 1 < activeCount) {
        pool.rotateKey(
          cd.inCooldown
            ? `Skip ${modelName || 'key'} cooldown (${cd.cooldownSec}s left)`
            : `Skip already-tried key for ${modelName || 'request'}`
        );
      }
    }

    return {
      key: pool.getCurrentKey(),
      foundReady: false,
      allInCooldown: Boolean(modelName && inCooldownCount >= activeCount),
      allDailyExhausted: Boolean(modelName && dailyExhaustedCount >= activeCount),
      minCooldownSec: Number.isFinite(minCooldownSec) ? minCooldownSec : 0,
    };
  }

  async function runWithPool(execFn, { getModel = () => null, errorLabel = 'Quota Exceeded', signal = null } = {}) {
    let lastErr = null;
    let quotaAttempts = 0;
    const triedKeys = new Set();

    while (pool.getKeyCount() > 0) {
      if (signal?.aborted) {
        throw createAbortError('Gemini request aborted before execution');
      }
      const modelName = getModel();
      const selection = selectReadyKeyIfAvailable(modelName, triedKeys);
      const currentKey = selection.key;

      // Fast-fail in 0ms when every active key is ALREADY known in cooldown for this model
      // instead of burning 15s looping over doomed 429 HTTP requests.
      if (
        modelName &&
        !selection.foundReady &&
        selection.allInCooldown &&
        (selection.allDailyExhausted || pool.getKeyCount() > 1)
      ) {
        const reasonKind = selection.allDailyExhausted ? 'daily RPD' : 'RPM';
        const skipErr = new Error(
          `429 RESOURCE_EXHAUSTED: All ${pool.getKeyCount()} active key(s) are already in ${reasonKind} cooldown for '${modelName}' (retry in ${selection.minCooldownSec}s)`
        );
        skipErr.status = 429;
        skipErr.statusCode = 429;
        skipErr.code = 'QUOTA_EXHAUSTED_COOLDOWN';
        skipErr.skippedByCooldown = true;
        skipErr.allKeysDailyExhausted = selection.allDailyExhausted;
        skipErr.minCooldownSec = selection.minCooldownSec;
        skipErr.retryAfterSec = selection.minCooldownSec;
        console.warn(`[GeminiKeyPool] ⚡ Skipping '${modelName}' at 0ms: all ${pool.getKeyCount()} key(s) in ${reasonKind} cooldown (${selection.minCooldownSec}s left).`);
        throw skipErr;
      }

      if (!currentKey) break;
      const pacingDelay = geminiQuotaTracker.getRecommendedPacingDelayMs(currentKey, Date.now(), modelName);
      if (pacingDelay > 0) {
        await sleepWithAbort(pacingDelay, signal);
      }

      const startedAt = Date.now();
      try {
        const client = pool.getCurrentClient();
        const result = await execFn(client);
        try {
          const totalTokens = result?.usageMetadata?.totalTokenCount || 0;
          geminiQuotaTracker.recordSuccess(currentKey, {
            model: modelName,
            totalTokens,
            latencyMs: Date.now() - startedAt,
          });
        } catch (_) {}
        return result;
      } catch (err) {
        lastErr = err;

        // 0. Abort / Cancellation (must never be misclassified as 429/503 or trigger retries)
        if (isAbortedError(err, signal)) {
          throw err?.name === 'AbortError' ? err : createAbortError(err?.message || 'Gemini request aborted');
        }

        // 1. Permanent Auth/Invalid Key Failure (401 / 403)
        if (isAuthOrInvalidKeyError(err)) {
          const status = err.status || err.statusCode || 401;
          try {
            geminiQuotaTracker.recordInvalid(currentKey, status, err.message, {
              latencyMs: Date.now() - startedAt,
            });
          } catch (_) {}
          const remaining = pool.markKeyInvalid(currentKey, status);
          if (remaining === 0) {
            throw new Error(`[GeminiKeyPool] 🚨 All Gemini API keys in pool are INVALID (${status} Unauthenticated/Forbidden). Cannot proceed.`);
          }
          continue;
        }

        // 2. Model Overload / 503 High Demand / 504 Timeout
        // Fast-fail immediately without rotating keys so caller model cascade can switch models at 0ms delay!
        if (isModelOverloadOrUnavailable(err)) {
          if (modelName) {
            try {
              geminiQuotaTracker.recordModelProbeStatus(modelName, {
                statusCode: err.status || err.statusCode || 503,
                message: err.message,
                latencyMs: Date.now() - startedAt,
              });
            } catch (_) {}
          }
          console.warn(`[GeminiKeyPool] ⚡ Model "${modelName || 'current'}" hit 503/504 high demand/timeout. Fast-failing immediately to caller cascade...`);
          throw err;
        }

        // 3. Temporary Per-Key Quota / Rate Limit (429 RESOURCE_EXHAUSTED)
        if (isQuotaOrRateLimitError(err)) {
          triedKeys.add(currentKey);
          let rateDetails = null;
          try {
            rateDetails = geminiQuotaTracker.recordRateLimit(currentKey, err, {
              model: modelName,
              latencyMs: Date.now() - startedAt,
            });
          } catch (_) {}

          if (pool.getKeyCount() > 1) {
            quotaAttempts++;
            if (quotaAttempts >= pool.getKeyCount()) {
              const tierInfo = modelName ? geminiQuotaTracker.getModelAvailabilityTier(modelName, pool.keys) : null;
              if (tierInfo?.tier === 'daily_exhausted') {
                err.allKeysDailyExhausted = true;
              }
              const cdSec = tierInfo?.cooldownSec || rateDetails?.retryAfterSec || 0;
              if (cdSec > 0) {
                err.minCooldownSec = cdSec;
                err.retryAfterSec = cdSec;
              }
              throw err;
            }
            pool.rotateKey(err.message || `429 ${errorLabel}`);
            const nextAvail = selectReadyKeyIfAvailable(modelName, triedKeys);
            if (!nextAvail.foundReady) {
              // No remaining untried non-cooldown key for this model -> cascade to next model at 0ms
              const tierInfo = modelName ? geminiQuotaTracker.getModelAvailabilityTier(modelName, pool.keys) : null;
              if (nextAvail.allDailyExhausted || tierInfo?.tier === 'daily_exhausted') {
                err.allKeysDailyExhausted = true;
              }
              const cdSec = nextAvail.minCooldownSec || tierInfo?.cooldownSec || rateDetails?.retryAfterSec || 0;
              if (cdSec > 0) {
                err.minCooldownSec = cdSec;
                err.retryAfterSec = cdSec;
              }
              throw err;
            }
            // Different API key has independent rate limit: short jitter only (<= 250ms, never 3.2s)
            const backoffMs = Math.min(100 * quotaAttempts, 250);
            await sleepWithAbort(backoffMs, signal);
            continue;
          } else {
            if (rateDetails?.retryAfterSec) {
              err.minCooldownSec = rateDetails.retryAfterSec;
              err.retryAfterSec = rateDetails.retryAfterSec;
            }
            if (rateDetails?.isDaily) {
              err.allKeysDailyExhausted = true;
              throw err;
            }
            quotaAttempts++;
            if (quotaAttempts <= 2) {
              const backoffMs = 300 * Math.pow(2, quotaAttempts - 1);
              await sleepWithAbort(backoffMs, signal);
              continue;
            }
          }
        }

        throw err;
      }
    }
    throw lastErr || new Error('[GeminiKeyPool] 🚨 All Gemini API keys in pool are INVALID (401/403). Cannot proceed.');
  }

  // Dynamic Models Proxy
  const modelsProxy = {
    async generateContent(args) {
      const effectiveArgs =
        args && typeof args === 'object' && !args?.config?.safetySettings
          ? {
              ...args,
              config: {
                ...(args.config || {}),
                safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
              },
            }
          : args;
      const callSignal = effectiveArgs?.config?.abortSignal || null;
      return await runWithPool((client) => client.models.generateContent(effectiveArgs), {
        getModel: () => effectiveArgs?.model || null,
        errorLabel: 'Quota Exceeded',
        signal: callSignal,
      });
    },
  };

  // Dynamic Files Proxy
  const filesProxy = {
    async upload(args) {
      return await runWithPool((client) => client.files.upload(args), {
        getModel: () => 'files.upload',
        errorLabel: 'Quota on file upload',
      });
    },
    async delete(args) {
      const client = pool.getCurrentClient();
      return await client.files.delete(args);
    },
  };

  // Dynamic Interactions Proxy (e.g. gemini-3.5-transcribe)
  const interactionsProxy = {
    async create(args) {
      return await runWithPool(
        (client) => {
          if (client.interactions && typeof client.interactions.create === 'function') {
            return client.interactions.create(args);
          }
          throw new Error('Interactions API not available on native client instance');
        },
        {
          getModel: () => args?.model || 'interactions',
          errorLabel: 'Quota on interactions',
        }
      );
    },
  };

  return {
    models: modelsProxy,
    files: filesProxy,
    interactions: interactionsProxy,
    get pool() {
      return pool;
    },
    get activeKey() {
      return pool.getCurrentKey();
    },
    rotateKey(reason) {
      return pool.rotateKey(reason);
    },
  };
}

module.exports = {
  GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
  extractAllGeminiKeys,
  registerLiveDotenvFiles,
  resetLiveDotenvFiles,
  syncGeminiKeysFromEnvFilesIfChanged,
  GeminiKeyPool,
  createSmartGenAIClient,
  isAuthOrInvalidKeyError,
  isQuotaOrRateLimitError,
  isModelOverloadOrUnavailable,
  markKeyAsInvalid,
  isKeyInvalid,
  getGlobalInvalidKeys,
  resetInvalidKeys,
};
