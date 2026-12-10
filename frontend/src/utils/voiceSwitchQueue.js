/**
 * Non-blocking per-clip background queue with bounded parallelism and automatic retry
 * for single-clip Voice Switching (Piseth <-> Sreymom).
 */

export const VOICE_SWITCH_MAX_CONCURRENCY = 2;
export const VOICE_SWITCH_ATTEMPT_TIMEOUT_MS = 30000;
export const VOICE_SWITCH_MAX_ATTEMPTS = 10;
export const VOICE_SWITCH_RETRY_DELAYS_MS = Object.freeze([800, 1500, 3000, 5000, 8000]);

const RETRYABLE_TTS_CODES = new Set([
  'TTS_BUSY',
  'TTS_EMPTY_STREAM',
  'TTS_RATE_LIMIT',
  'TTS_TIMEOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'EPIPE',
  'ETIMEDOUT',
]);

export function isRetryableVoiceSwitchError(error) {
  if (!error || error.name === 'AbortError') return false;
  const code = String(error.code || error.data?.code || '').toUpperCase();
  if (code === 'TTS_CANCELLED') return false;
  if (RETRYABLE_TTS_CODES.has(code)) return true;

  const status = Number(error.status || error.statusCode || error.data?.status || 0);
  if ([408, 425, 429, 502, 503, 504].includes(status)) return true;

  const message = String(error.message || '').toLowerCase();
  return /failed to fetch|fetch failed|network error|socket hang up|socket closed|connection reset|econnreset|econnrefused|eai_again|epipe|etimedout|timed?\s*out/.test(message);
}

export function getVoiceSwitchRetryDelayMs(
  retryNumber,
  retryDelaysMs = VOICE_SWITCH_RETRY_DELAYS_MS,
  error = null
) {
  const retryAfterSec = Number(error?.retryAfterSec ?? error?.data?.retryAfterSec);
  if (Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
    return Math.min(2147483647, Math.ceil(retryAfterSec * 1000));
  }

  const schedule = Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0
    ? retryDelaysMs
    : VOICE_SWITCH_RETRY_DELAYS_MS;
  const idx = Math.max(0, Math.min(schedule.length - 1, (Number(retryNumber) || 1) - 1));
  return schedule[idx];
}

function toPublicEntry(entry) {
  return {
    segmentId: entry.segmentId,
    targetVoiceId: entry.targetVoiceId,
    requestSeq: entry.requestSeq,
    status: entry.status,
    attempt: entry.attempt,
    maxAttempts: entry.maxAttempts,
    retryCount: entry.retryCount,
    nextRetryAt: entry.nextRetryAt,
    lastError: entry.lastError,
  };
}

export function createVoiceSwitchQueue({
  maxConcurrency = VOICE_SWITCH_MAX_CONCURRENCY,
  attemptTimeoutMs = VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
  maxAttempts = VOICE_SWITCH_MAX_ATTEMPTS,
  retryDelaysMs = VOICE_SWITCH_RETRY_DELAYS_MS,
  onStateChange = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  now = () => Date.now(),
} = {}) {
  const safeConcurrency = Math.max(1, Number(maxConcurrency) || VOICE_SWITCH_MAX_CONCURRENCY);
  const safeTimeoutMs = Math.max(1, Number(attemptTimeoutMs) || VOICE_SWITCH_ATTEMPT_TIMEOUT_MS);
  const safeMaxAttempts = Math.max(1, Number(maxAttempts) || VOICE_SWITCH_MAX_ATTEMPTS);

  const entries = new Map();
  const waitingQueue = [];
  const activeControllers = new Map();
  const attemptTimers = new Map();
  const retryTimers = new Map();
  const activeAttemptIds = new Set();
  const latestRequestSeqBySegment = new Map();
  let nextAttemptToken = 1;
  let generation = 0;

  const getSnapshot = () => {
    const map = new Map();
    for (const [key, entry] of entries.entries()) {
      map.set(key, toPublicEntry(entry));
    }
    return map;
  };

  const emit = () => {
    onStateChange(getSnapshot());
  };

  const removeFromWaitingQueue = (segKey) => {
    const idx = waitingQueue.indexOf(segKey);
    if (idx !== -1) {
      waitingQueue.splice(idx, 1);
    }
  };

  const clearEntryTimersAndAbort = (segKey, { resolveNull = true } = {}) => {
    const existing = entries.get(segKey);
    if (existing) {
      existing.cancelled = true;
      entries.delete(segKey);
      if (resolveNull && existing.resolve) {
        const resolveFn = existing.resolve;
        existing.resolve = null;
        resolveFn(null);
      }
    }
    removeFromWaitingQueue(segKey);

    const retryTimer = retryTimers.get(segKey);
    if (retryTimer !== undefined) {
      clearTimer(retryTimer);
      retryTimers.delete(segKey);
    }

    const attemptTimer = attemptTimers.get(segKey);
    if (attemptTimer !== undefined) {
      clearTimer(attemptTimer);
      attemptTimers.delete(segKey);
    }

    const controller = activeControllers.get(segKey);
    if (controller) {
      activeControllers.delete(segKey);
      try {
        controller.abort();
      } catch (_) {}
    }
  };

  const isEntryCurrent = (entry) => (
    !entry.cancelled &&
    entry.generation === generation &&
    entries.get(entry.segmentId) === entry
  );

  const runEntryAttempt = async (entry) => {
    const segKey = entry.segmentId;
    const attemptToken = nextAttemptToken++;
    activeAttemptIds.add(attemptToken);
    entry.status = entry.retryCount > 0 ? 'retrying' : 'generating';
    entry.nextRetryAt = null;
    emit();
    try {
      entry.onAttemptUpdate?.(toPublicEntry(entry));
    } catch (_) {}

    const attemptController = new AbortController();
    activeControllers.set(segKey, attemptController);
    let timedOut = false;
    const timeoutId = setTimer(() => {
      if (attemptTimers.get(segKey) === timeoutId) {
        attemptTimers.delete(segKey);
      }
      timedOut = true;
      try {
        attemptController.abort();
      } catch (_) {}
    }, safeTimeoutMs);
    attemptTimers.set(segKey, timeoutId);

    const clearAttemptTimer = () => {
      clearTimer(timeoutId);
      if (attemptTimers.get(segKey) === timeoutId) {
        attemptTimers.delete(segKey);
      }
    };

    try {
      const result = await entry.runAttempt({
        signal: attemptController.signal,
        attempt: entry.attempt,
        retryCount: entry.retryCount,
        maxAttempts: entry.maxAttempts,
      });

      clearAttemptTimer();
      if (activeControllers.get(segKey) === attemptController) {
        activeControllers.delete(segKey);
      }

      if (!isEntryCurrent(entry)) {
        return;
      }

      entries.delete(segKey);
      const finalSnapshot = toPublicEntry({
        ...entry,
        status: 'ready',
        nextRetryAt: null,
        lastError: null,
      });
      emit();

      try {
        entry.onSuccess?.(result, finalSnapshot);
      } catch (_) {}

      if (entry.resolve) {
        const resolveFn = entry.resolve;
        entry.resolve = null;
        resolveFn(result);
      }
    } catch (err) {
      clearAttemptTimer();
      if (activeControllers.get(segKey) === attemptController) {
        activeControllers.delete(segKey);
      }

      if (!isEntryCurrent(entry)) {
        return;
      }

      const errMsg = timedOut
        ? `TTS request timed out after ${Math.round(safeTimeoutMs / 1000)}s`
        : (err?.message || 'TTS voice switch failed');

      if (entry.attempt < entry.maxAttempts && (timedOut || isRetryableVoiceSwitchError(err))) {
        entry.retryCount += 1;
        entry.attempt += 1;
        const delayMs = getVoiceSwitchRetryDelayMs(entry.retryCount, retryDelaysMs, err);
        entry.status = 'retrying';
        entry.nextRetryAt = now() + delayMs;
        entry.lastError = errMsg;
        emit();
        try {
          entry.onAttemptUpdate?.(toPublicEntry(entry));
        } catch (_) {}

        const timerId = setTimer(() => {
          retryTimers.delete(segKey);
          if (!isEntryCurrent(entry)) return;
          entry.nextRetryAt = null;
          if (!waitingQueue.includes(segKey)) {
            waitingQueue.push(segKey);
          }
          emit();
          pump();
        }, delayMs);
        retryTimers.set(segKey, timerId);
      } else {
        entries.delete(segKey);
        const exhaustedSnapshot = toPublicEntry({
          ...entry,
          status: 'failed',
          nextRetryAt: null,
          lastError: errMsg,
        });
        emit();

        try {
          entry.onExhausted?.(timedOut ? Object.assign(new Error(errMsg), { code: 'TTS_TIMEOUT' }) : err, exhaustedSnapshot);
        } catch (_) {}

        if (entry.resolve) {
          const resolveFn = entry.resolve;
          entry.resolve = null;
          resolveFn(null);
        }
      }
    } finally {
      activeAttemptIds.delete(attemptToken);
      pump();
    }
  };

  function pump() {
    while (activeAttemptIds.size < safeConcurrency && waitingQueue.length > 0) {
      const segKey = waitingQueue.shift();
      const entry = entries.get(segKey);
      if (!entry || !isEntryCurrent(entry)) continue;
      void runEntryAttempt(entry);
    }
  }

  const enqueue = ({
    segmentId,
    targetVoiceId,
    requestSeq,
    runAttempt,
    onAttemptUpdate = null,
    onSuccess = null,
    onExhausted = null,
  }) => {
    const segKey = String(segmentId);
    const requestSeqNumber = Number(requestSeq);
    const latestRequestSeq = latestRequestSeqBySegment.get(segKey);
    if (
      Number.isFinite(requestSeqNumber) &&
      Number.isFinite(latestRequestSeq) &&
      requestSeqNumber < latestRequestSeq
    ) {
      return Promise.resolve(null);
    }
    if (Number.isFinite(requestSeqNumber)) {
      latestRequestSeqBySegment.set(segKey, requestSeqNumber);
    }
    // Cancel any existing in-flight request or retry timer for this same segment (latest-wins)
    clearEntryTimersAndAbort(segKey, { resolveNull: true });

    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const entry = {
      segmentId: segKey,
      targetVoiceId,
      requestSeq,
      status: 'queued',
      attempt: 1,
      maxAttempts: safeMaxAttempts,
      retryCount: 0,
      nextRetryAt: null,
      lastError: null,
      generation,
      cancelled: false,
      runAttempt,
      onAttemptUpdate,
      onSuccess,
      onExhausted,
      resolve: resolvePromise,
    };

    entries.set(segKey, entry);
    waitingQueue.push(segKey);
    emit();
    pump();

    return promise;
  };

  const cancel = (segmentId) => {
    const segKey = String(segmentId);
    const hadEntry = entries.has(segKey) || retryTimers.has(segKey) || activeControllers.has(segKey);
    clearEntryTimersAndAbort(segKey, { resolveNull: true });
    if (hadEntry) {
      emit();
    }
  };

  const cancelAll = () => {
    generation += 1;
    const hadAny = entries.size > 0 || retryTimers.size > 0 || activeControllers.size > 0 || waitingQueue.length > 0;

    for (const timerId of retryTimers.values()) {
      clearTimer(timerId);
    }
    retryTimers.clear();

    for (const timerId of attemptTimers.values()) {
      clearTimer(timerId);
    }
    attemptTimers.clear();

    for (const controller of activeControllers.values()) {
      try {
        controller.abort();
      } catch (_) {}
    }
    activeControllers.clear();
    activeAttemptIds.clear();

    for (const entry of entries.values()) {
      entry.cancelled = true;
      if (entry.resolve) {
        const resolveFn = entry.resolve;
        entry.resolve = null;
        resolveFn(null);
      }
    }
    entries.clear();
    waitingQueue.length = 0;

    if (hadAny) {
      emit();
    }
  };

  return {
    enqueue,
    cancel,
    cancelAll,
    getSnapshot,
    getActiveCount: () => activeAttemptIds.size,
    getPendingCount: () => entries.size,
  };
}
