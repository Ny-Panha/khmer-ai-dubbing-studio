'use strict';

const crypto = require('node:crypto');
const { createVoiceRateLimiter, setRateLimitHeaders } = require('./voiceRateLimit');

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_FORWARDING_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'cf-connecting-ip',
  'true-client-ip',
  'x-render-origin-server',
  'x-forwarded-host',
  'x-forwarded-proto',
];

const REMOTE_VOICE_ALLOWED_PREFIXES = [
  '/api/voice-jobs',
  '/api/voices',
  '/api/generate-audio',
  '/api/preview-voice',
  '/api/tts/preview',
  '/api/tts/progress',
  '/api/tts/kill',
];

function isTruthyEnv(name) {
  const val = String(process.env[name] || '').trim().toLowerCase();
  return val === 'true' || val === '1' || val === 'yes';
}

function getConfiguredVoiceApiKey() {
  return String(process.env.VOICE_API_KEY || '').trim();
}

function getConfiguredAllowedOrigins() {
  return String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
}

function isLoopbackAddress(remoteAddress) {
  if (!remoteAddress || typeof remoteAddress !== 'string') return false;
  return LOOPBACK_ADDRESSES.has(remoteAddress.trim().toLowerCase());
}

function hasProxyForwardingHeaders(req) {
  const headers = req?.headers || {};
  return PROXY_FORWARDING_HEADERS.some((header) => {
    const val = headers[header];
    return val !== undefined && val !== null && String(val).trim() !== '';
  });
}

function isRemoteAuthEnforced(req) {
  if (isTruthyEnv('VOICE_AUTH_REQUIRED') || isTruthyEnv('RENDER')) return true;
  if (hasProxyForwardingHeaders(req)) return true;
  const remoteAddr = req?.socket?.remoteAddress;
  if (!remoteAddr) return true; // Fail closed if socket metadata is absent
  return !isLoopbackAddress(remoteAddr);
}

function isRemoteVoiceOnlyMode() {
  return isTruthyEnv('REMOTE_VOICE_ONLY');
}

function normalizeRequestPath(reqPath) {
  const raw = String(reqPath || '/').split('?')[0].split('#')[0];
  if (!raw || raw.includes('\0')) return '';
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch (_) {
    return '';
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return '';
  if (/(?:^|\/)\.\.(?:\/|$)/.test(decoded)) return '';
  const collapsed = decoded.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
}

function isPublicHealthRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const normalized = normalizeRequestPath(req.originalUrl || req.path);
  return normalized === '/api/health' || normalized === '/health';
}

function isAllowedRemoteVoicePath(reqPath) {
  const normalized = normalizeRequestPath(reqPath);
  if (!normalized) return false;
  if (normalized === '/api/health' || normalized === '/health') return true;
  return REMOTE_VOICE_ALLOWED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}

function isVoiceSubmitRequest(method, reqPath) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  const normalized = normalizeRequestPath(reqPath);
  return (
    normalized === '/api/voice-jobs' ||
    normalized === '/api/generate-audio' ||
    normalized === '/api/preview-voice' ||
    normalized === '/api/tts/preview'
  );
}

function extractApiKeyFromRequest(req) {
  const headers = req?.headers || {};
  const xApiKey = headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  const authHeader = headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function verifyApiKeyConstantTime(providedKey, configuredKey) {
  if (typeof providedKey !== 'string' || typeof configuredKey !== 'string') return false;
  if (!providedKey.trim() || !configuredKey.trim()) return false;
  const providedDigest = crypto.createHash('sha256').update(providedKey.trim(), 'utf8').digest();
  const configuredDigest = crypto.createHash('sha256').update(configuredKey.trim(), 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, configuredDigest);
}

function getClientIdentifier(req) {
  if (isTruthyEnv('RENDER') || isTruthyEnv('VOICE_AUTH_REQUIRED')) {
    const cfIp = req?.headers?.['cf-connecting-ip'] || req?.headers?.['true-client-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return cfIp.trim().slice(0, 64);
    }
    const xff = req?.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const hops = xff.split(',').map((h) => h.trim()).filter(Boolean);
      if (hops.length > 0) return hops[hops.length - 1].slice(0, 64);
    }
    const realIp = req?.headers?.['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim().slice(0, 64);
    }
  }
  return String(req?.socket?.remoteAddress || 'unknown').trim().toLowerCase().slice(0, 64);
}

function enforceApiKey(req, res, rateLimiter) {
  const clientId = getClientIdentifier(req);
  if (rateLimiter) {
    const lockCheck = rateLimiter.checkAuthFail(clientId);
    if (!lockCheck.allowed) {
      setRateLimitHeaders(res, lockCheck);
      res.status(429).json({
        success: false,
        code: 'TOO_MANY_AUTH_FAILURES',
        error: 'Too many failed authentication attempts. Please retry later.',
        retryAfterSec: lockCheck.retryAfterSec,
      });
      return false;
    }
  }

  const configuredKey = getConfiguredVoiceApiKey();
  if (!configuredKey) {
    res.status(401).json({
      success: false,
      code: 'VOICE_API_KEY_NOT_CONFIGURED',
      error: 'Remote API key authentication is not configured (set VOICE_API_KEY env var).',
    });
    return false;
  }

  const providedKey = extractApiKeyFromRequest(req);
  if (!verifyApiKeyConstantTime(providedKey, configuredKey)) {
    if (rateLimiter) {
      const failState = rateLimiter.recordAuthFail(clientId);
      if (!failState.allowed) {
        setRateLimitHeaders(res, failState);
      }
    }
    res.status(401).json({
      success: false,
      code: 'UNAUTHORIZED',
      error: 'Valid API key required via x-api-key or Authorization: Bearer <key>.',
    });
    return false;
  }

  return true;
}

function applyVoiceRateLimit(req, res, rateLimiter) {
  if (!rateLimiter) return true;
  const clientId = getClientIdentifier(req);
  const fullPath = req.originalUrl || req.path;
  const result = isVoiceSubmitRequest(req.method, fullPath)
    ? rateLimiter.consumeSubmit(clientId)
    : rateLimiter.consumeGeneral(clientId);
  setRateLimitHeaders(res, result);
  if (!result.allowed) {
    res.status(429).json({
      success: false,
      code: 'RATE_LIMITED',
      error: `Rate limit exceeded. Retry in ${result.retryAfterSec}s.`,
      retryAfterSec: result.retryAfterSec,
    });
    return false;
  }
  return true;
}

function createRemoteVoiceGuard({ rateLimiter = createVoiceRateLimiter() } = {}) {
  function remoteVoiceGuard(req, res, next) {
    // Let unauthenticated health check through for Render liveness probes
    if (isPublicHealthRequest(req)) {
      return next();
    }

    const remoteEnforced = isRemoteAuthEnforced(req);
    const voiceOnly = isRemoteVoiceOnlyMode();

    // Pure localhost studio dev/tests remain 100% unchanged unless explicitly enabled via env
    if (!remoteEnforced && !voiceOnly) {
      if (isTruthyEnv('VOICE_RATE_LIMIT_FORCE')) {
        if (!applyVoiceRateLimit(req, res, rateLimiter)) return;
      }
      return next();
    }

    // Handle CORS preflight strictly: allow only explicitly configured origins
    if (req.method === 'OPTIONS') {
      const origin = String(req.headers.origin || '').trim();
      const allowedOrigins = getConfiguredAllowedOrigins();
      if (origin && (allowedOrigins.includes(origin) || allowedOrigins.includes('*'))) {
        return next();
      }
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Valid API key required.',
      });
    }

    // Require VOICE_API_KEY (fail-closed 401 when unset, missing, or mismatched)
    if (!enforceApiKey(req, res, rateLimiter)) return;

    // In remote voice-only mode, block non-voice routes even with a valid key
    const reqPath = req.originalUrl || req.path;
    if (voiceOnly && !isAllowedRemoteVoicePath(reqPath)) {
      return res.status(403).json({
        success: false,
        code: 'ROUTE_DISABLED_REMOTE_VOICE_ONLY',
        error: 'This endpoint is disabled in remote voice-only mode.',
      });
    }

    // Rate-limit authenticated remote traffic
    if (!applyVoiceRateLimit(req, res, rateLimiter)) return;

    req.voiceAuthenticated = true;
    return next();
  }

  function requireVoiceJobsAuth(req, res, next) {
    if (req.voiceAuthenticated) return next();
    const shouldRequireKey = isRemoteAuthEnforced(req) || Boolean(getConfiguredVoiceApiKey());
    if (shouldRequireKey) {
      if (!enforceApiKey(req, res, rateLimiter)) return;
      if (!applyVoiceRateLimit(req, res, rateLimiter)) return;
      req.voiceAuthenticated = true;
      return next();
    }
    if (isTruthyEnv('VOICE_RATE_LIMIT_FORCE')) {
      if (!applyVoiceRateLimit(req, res, rateLimiter)) return;
    }
    return next();
  }

  return {
    remoteVoiceGuard,
    requireVoiceJobsAuth,
    rateLimiter,
  };
}

module.exports = {
  isLoopbackAddress,
  hasProxyForwardingHeaders,
  isRemoteAuthEnforced,
  isRemoteVoiceOnlyMode,
  isPublicHealthRequest,
  isAllowedRemoteVoicePath,
  isVoiceSubmitRequest,
  extractApiKeyFromRequest,
  verifyApiKeyConstantTime,
  normalizeRequestPath,
  getClientIdentifier,
  createRemoteVoiceGuard,
};
