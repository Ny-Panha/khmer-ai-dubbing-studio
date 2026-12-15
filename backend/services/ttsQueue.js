'use strict';

const DEFAULT_TTS_CONCURRENCY = 3;
const MAX_TTS_CONCURRENCY = 3;

function getConfiguredTtsConcurrency() {
  const configured = process.env.TTS_CONCURRENCY ?? process.env.EDGE_TTS_CONCURRENCY;
  const parsed = Number(configured);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.max(1, Math.min(MAX_TTS_CONCURRENCY, Math.floor(parsed)))
    : DEFAULT_TTS_CONCURRENCY;
}

// One process-wide upstream scheduler. Cache lookup happens before enqueueing.
// Interactive jobs have priority over waiting batch jobs, not over an active socket.
function createTtsQueue({
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  getCooldownError = () => null, onTiming = () => {},
  maxPending = 32, interactiveWaitMs = 8000, batchWaitMs = 120000,
  concurrency = DEFAULT_TTS_CONCURRENCY, maxCap = MAX_TTS_CONCURRENCY,
  recoverySuccesses = 3, isNetworkError = () => false,
} = {}) {
  const pending = [];
  const activeJobs = new Set();
  const hardCap = Number.isFinite(Number(maxCap)) && Number(maxCap) > 0
    ? Math.max(1, Math.floor(Number(maxCap)))
    : MAX_TTS_CONCURRENCY;
  const clampConcurrency = (value, fallback = DEFAULT_TTS_CONCURRENCY) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0
      ? Math.max(1, Math.min(hardCap, Math.floor(parsed)))
      : Math.max(1, Math.min(hardCap, fallback));
  };
  let maxConcurrency = clampConcurrency(concurrency, DEFAULT_TTS_CONCURRENCY);
  let limit = maxConcurrency;
  let active = 0;
  let successes = 0;
  let networkErrors = 0;
  let pressureEpoch = 0;
  let rateLimited = false;
  let wake = null;
  const busy = () => Object.assign(new Error('TTS queue busy'), { code: 'TTS_BUSY', status: 503, retryAfterSec: 2 });
  const cancelled = () => Object.assign(new Error('TTS job cancelled'), { code: 'TTS_CANCELLED' });
  const finish = (job, err, value) => {
    if (job.done) return;
    job.done = true;
    clearTimer(job.timer);
    job.signal?.removeEventListener('abort', job.abort);
    if (err) job.reject(err); else job.resolve(value);
  };
  const remove = job => {
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
    return i >= 0;
  };
  const insert = job => {
    const i = job.interactive ? pending.findIndex(p => !p.interactive) : -1;
    if (i < 0) pending.push(job); else pending.splice(i, 0, job);
  };
  function drain() {
    if (wake !== null) { clearTimer(wake); wake = null; }
    if (!pending.length) return;
    const cooldown = getCooldownError();
    if (cooldown) {
      for (const job of pending.slice()) {
        if (job.interactive) { remove(job); finish(job, cooldown); }
      }
      if (pending.length) wake = setTimer(drain, Math.max(1, Math.min(2147483647, cooldown.retryAfterSec * 1000)));
      return;
    }
    while (active < limit && pending.length) {
      const job = pending.shift();
      if (job.done || job.signal?.aborted || now() >= job.deadline) {
        finish(job, job.signal?.aborted ? cancelled() : busy());
        continue;
      }
      // Only this scheduler owns provider slots. A provider that timed out
      // can defer release until its actual socket/process has settled.
      active++;
      activeJobs.add(job);
      const epoch = pressureEpoch;
      const holds = [];
      const holdUntil = promise => { holds.push(Promise.resolve(promise).catch(() => {})); };
      const started = now();
      const queueMs = started - job.queuedAt;
      Promise.resolve().then(() => job.work({ holdUntil })).then(value => {
        // Old in-flight successes must not undo a newer throttling event.
        if (epoch === pressureEpoch && !getCooldownError()) {
          networkErrors = 0;
          if (++successes >= recoverySuccesses) {
            limit = Math.min(maxConcurrency, limit + 1);
            successes = 0;
            if (limit === maxConcurrency) rateLimited = false;
          }
        }
        finish(job, null, value);
      }, err => {
        const is429 = err?.code === 'TTS_RATE_LIMIT' || Number(err?.status || err?.statusCode) === 429;
        if (is429) {
          limit = 1;
          rateLimited = true;
          successes = 0;
          networkErrors = 0;
          pressureEpoch++;
        } else if (isNetworkError(err)) {
          successes = 0;
          pressureEpoch++;
          if (++networkErrors >= 2 && !rateLimited) {
            limit = Math.min(maxConcurrency, Math.max(1, Math.min(limit, Math.floor(limit / 2))));
          }
        } else {
          successes = 0;
        }
        // A batch gets one confirmed-429 retry through the same shared gate.
        if (!job.interactive && is429 && job.retries === 0 &&
            !job.done && !job.signal?.aborted && now() + (err.retryAfterSec || 0) * 1000 < job.deadline) {
          job.retries++;
          job.queuedAt = now();
          insert(job);
        } else finish(job, err);
      }).finally(async () => {
        if (holds.length) await Promise.allSettled(holds);
        activeJobs.delete(job);
        active--;
        try { onTiming({ interactive: job.interactive, queueMs, providerMs: now() - started, retryCount: job.retries, active, limit, maxConcurrency, rateLimited }); } catch (_) {}
        drain();
      });
    }
  }
  function run(work, { interactive = true, signal } = {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    const cooldown = getCooldownError();
    if (interactive && cooldown) return Promise.reject(cooldown);
    if (pending.length >= maxPending) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const waitMs = interactive ? interactiveWaitMs : batchWaitMs;
      const job = { work, interactive, signal, resolve, reject, retries: 0, queuedAt: now(), deadline: now() + waitMs, done: false };
      job.abort = () => {
        if (remove(job)) { finish(job, cancelled()); drain(); }
      };
      job.timer = setTimer(() => {
        // The queue deadline only applies to waiting work, never active synthesis.
        if (remove(job)) { finish(job, busy()); drain(); }
      }, waitMs);
      signal?.addEventListener('abort', job.abort, { once: true });
      insert(job);
      drain();
    });
  }
  function setConcurrency(nextConcurrency) {
    const nextMax = clampConcurrency(nextConcurrency, maxConcurrency);
    maxConcurrency = nextMax;
    if (!rateLimited) {
      limit = nextMax;
    } else if (limit > nextMax) {
      limit = nextMax;
    }
    drain();
    return { limit, maxConcurrency };
  }
  return {
    run,
    setConcurrency,
    stats: () => ({ active, pending: pending.length, limit, maxConcurrency }),
    hasInteractiveWork: () => Array.from(activeJobs).some(job => job.interactive) || pending.some(job => job.interactive),
  };
}

module.exports = { createTtsQueue, getConfiguredTtsConcurrency };
