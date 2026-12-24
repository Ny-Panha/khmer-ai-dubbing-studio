'use strict';

const DEFAULT_MAX_BUCKETS = 2000;
const WINDOW_MS = 60 * 1000;

function readPositiveIntEnv(name, fallback, min = 1, max = 10000) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function createWindowStore({ windowMs = WINDOW_MS, maxEntries = DEFAULT_MAX_BUCKETS } = {}) {
  const buckets = new Map();

  function prune(now) {
    for (const [key, entry] of buckets) {
      if (now >= entry.resetAt) buckets.delete(key);
    }
    if (buckets.size > maxEntries) {
      const overflow = buckets.size - maxEntries;
      let removed = 0;
      for (const key of buckets.keys()) {
        buckets.delete(key);
        removed += 1;
        if (removed >= overflow) break;
      }
    }
  }

  function peek(key, limit, now = Date.now()) {
    const entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      return {
        allowed: true,
        limit,
        remaining: limit,
        resetAt: now + windowMs,
        retryAfterSec: 0,
      };
    }
    const remaining = Math.max(0, limit - entry.count);
    const retryAfterSec = entry.count >= limit ? Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) : 0;
    return {
      allowed: entry.count < limit,
      limit,
      remaining,
      resetAt: entry.resetAt,
      retryAfterSec,
    };
  }

  function consume(key, limit, now = Date.now()) {
    if (buckets.size >= maxEntries) prune(now);
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    const allowed = entry.count <= limit;
    const remaining = Math.max(0, limit - entry.count);
    const retryAfterSec = allowed ? 0 : Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return {
      allowed,
      limit,
      remaining,
      resetAt: entry.resetAt,
      retryAfterSec,
    };
  }

  function clear() {
    buckets.clear();
  }

  return { peek, consume, prune, clear, size: () => buckets.size };
}

function setRateLimitHeaders(res, result) {
  res.setHeader('X-RateLimit-Limit', String(result.limit));
  res.setHeader('X-RateLimit-Remaining', String(result.remaining));
  res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
  if (!result.allowed && result.retryAfterSec > 0) {
    res.setHeader('Retry-After', String(result.retryAfterSec));
  }
}

function createVoiceRateLimiter(options = {}) {
  const windowMs = Number(options.windowMs) > 0 ? Number(options.windowMs) : WINDOW_MS;
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : DEFAULT_MAX_BUCKETS;
  const store = createWindowStore({ windowMs, maxEntries });

  const getSubmitLimit = () => options.submitLimit ?? readPositiveIntEnv('VOICE_RATE_LIMIT_SUBMIT_PER_MIN', 12, 1, 600);
  const getGeneralLimit = () => options.generalLimit ?? readPositiveIntEnv('VOICE_RATE_LIMIT_PER_MIN', 120, 1, 3000);
  const getAuthFailLimit = () => options.authFailLimit ?? readPositiveIntEnv('VOICE_AUTH_FAIL_LIMIT_PER_MIN', 20, 1, 600);

  return {
    consumeSubmit(clientId, now = Date.now()) {
      return store.consume(`submit:${clientId}`, getSubmitLimit(), now);
    },
    consumeGeneral(clientId, now = Date.now()) {
      return store.consume(`general:${clientId}`, getGeneralLimit(), now);
    },
    checkAuthFail(clientId, now = Date.now()) {
      return store.peek(`authfail:${clientId}`, getAuthFailLimit(), now);
    },
    recordAuthFail(clientId, now = Date.now()) {
      return store.consume(`authfail:${clientId}`, getAuthFailLimit(), now);
    },
    clear() {
      store.clear();
    },
    getConfig() {
      return {
        windowMs,
        submitPerMin: getSubmitLimit(),
        generalPerMin: getGeneralLimit(),
        authFailPerMin: getAuthFailLimit(),
      };
    },
  };
}

module.exports = {
  createVoiceRateLimiter,
  setRateLimitHeaders,
  readPositiveIntEnv,
};
