'use strict';

// One process-wide upstream scheduler. Cache lookup happens before enqueueing.
// Interactive jobs have priority over waiting batch jobs, not over an active socket.
function createTtsQueue({
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
  getCooldownError = () => null, onTiming = () => {},
  maxPending = 32, interactiveWaitMs = 8000, batchWaitMs = 120000,
} = {}) {
  const pending = [];
  let active = false;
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
    if (active || !pending.length) return;
    const cooldown = getCooldownError();
    if (cooldown) {
      for (const job of pending.slice()) {
        if (job.interactive) { remove(job); finish(job, cooldown); }
      }
      if (pending.length) wake = setTimer(drain, Math.max(1, cooldown.retryAfterSec * 1000));
      return;
    }
    const job = pending.shift();
    if (job.done || job.signal?.aborted || now() >= job.deadline) {
      finish(job, job.signal?.aborted ? cancelled() : busy());
      drain();
      return;
    }
    active = true;
    const started = now();
    const queueMs = started - job.queuedAt;
    Promise.resolve().then(job.work).then(value => finish(job, null, value), err => {
      // Batch jobs get one bounded retry, through the same gate. Interactive
      // confirmed 429s are returned to the editor's existing countdown.
      if (!job.interactive && err?.code === 'TTS_RATE_LIMIT' && job.retries === 0 &&
          !job.done && !job.signal?.aborted && now() + (err.retryAfterSec || 0) * 1000 < job.deadline) {
        job.retries++;
        job.queuedAt = now();
        insert(job);
      } else finish(job, err);
    }).finally(() => {
      active = false;
      try { onTiming({ interactive: job.interactive, queueMs, providerMs: now() - started, retryCount: job.retries }); } catch (_) {}
      drain();
    });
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
  return { run, stats: () => ({ active: Number(active), pending: pending.length }) };
}

module.exports = { createTtsQueue };
