const subscriptions = new Set();
let eventSource = null;

const TERMINAL_STATUSES = new Set(['completed', 'partial', 'error', 'failed', 'cancelled']);

function stopFallback(subscription) {
  if (subscription.fallbackTimer) {
    clearInterval(subscription.fallbackTimer);
    subscription.fallbackTimer = null;
  }
}

function removeSubscription(subscription) {
  stopFallback(subscription);
  subscriptions.delete(subscription);
  if (subscriptions.size === 0 && eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function notify(subscription, data) {
  if (!data || subscription.closed) return;
  if (Number(data.updatedAt) < subscription.minUpdatedAt) return;
  subscription.onProgress?.(data);
  if (TERMINAL_STATUSES.has(data.status)) {
    subscription.closed = true;
    removeSubscription(subscription);
  }
}

function runFallback(subscription) {
  if (subscription.closed || subscription.fallbackTimer || !subscription.poll) return;
  const pollOnce = async () => {
    try {
      const data = await subscription.poll();
      notify(subscription, data ? (data.updatedAt ? data : { ...data, updatedAt: Date.now() }) : null);
    } catch {
      // Fallback polling is best-effort while the SSE connection is unavailable.
    }
  };
  pollOnce();
  subscription.fallbackTimer = setInterval(pollOnce, 5000);
}

function connect() {
  if (eventSource || subscriptions.size === 0) return;
  if (typeof window === 'undefined' || !window.EventSource) {
    subscriptions.forEach(runFallback);
    return;
  }

  try {
    eventSource = new EventSource('/api/jobs/stream');
    eventSource.addEventListener('open', () => {
      subscriptions.forEach(stopFallback);
    });
    eventSource.addEventListener('step_progress', (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      subscriptions.forEach((subscription) => {
        if (
          subscription.kind === 'step' &&
          data.step === subscription.step &&
          data.seriesId === subscription.seriesId &&
          data.episodeId === subscription.episodeId
        ) {
          notify(subscription, data);
        }
      });
    });
    const notifyJobs = (jobs) => {
      if (!Array.isArray(jobs)) return;
      jobs.forEach((job) => {
        subscriptions.forEach((subscription) => {
          if (subscription.kind === 'job' && String(job.jobId || job.id) === subscription.jobId) {
            notify(subscription, job);
          }
        });
      });
    };
    eventSource.addEventListener('init', (event) => {
      try {
        notifyJobs(JSON.parse(event.data).jobs);
      } catch {
        return;
      }
    });
    eventSource.addEventListener('job_update', (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.job) notifyJobs([data.job]);
      } catch {
        return;
      }
    });
    eventSource.addEventListener('error', () => {
      subscriptions.forEach(runFallback);
    });
  } catch {
    eventSource = null;
    subscriptions.forEach(runFallback);
  }
}

export function subscribeToStepProgress({
  step,
  seriesId,
  episodeId,
  onProgress,
  poll,
  minUpdatedAt = 0,
}) {
  if (!step || !seriesId || !episodeId || typeof onProgress !== 'function') {
    return () => {};
  }

  const subscription = {
    step: String(step),
    kind: 'step',
    seriesId: String(seriesId),
    episodeId: String(episodeId),
    minUpdatedAt: Number(minUpdatedAt) || 0,
    onProgress,
    poll,
    fallbackTimer: null,
    closed: false,
  };
  subscriptions.add(subscription);
  connect();

  return () => {
    if (subscription.closed) return;
    subscription.closed = true;
    removeSubscription(subscription);
  };
}

export function subscribeToJobProgress({ jobId, onProgress, poll }) {
  if (!jobId || typeof onProgress !== 'function') return () => {};
  const subscription = {
    kind: 'job',
    jobId: String(jobId),
    onProgress,
    poll,
    minUpdatedAt: 0,
    fallbackTimer: null,
    closed: false,
  };
  subscriptions.add(subscription);
  connect();

  return () => {
    if (subscription.closed) return;
    subscription.closed = true;
    removeSubscription(subscription);
  };
}

export function waitForStepProgress(options = {}) {
  const { timeoutMs = 5000, signal } = options;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', handleAbort);
      unsubscribe();
      resolve(data || null);
    };
    const handleAbort = () => finish(null);
    const timeout = setTimeout(() => finish(null), timeoutMs);
    if (signal?.aborted) {
      finish(null);
      return;
    }
    signal?.addEventListener('abort', handleAbort, { once: true });
    unsubscribe = subscribeToStepProgress({
      ...options,
      minUpdatedAt: startedAt,
      onProgress: (data) => {
        if (Number(data.updatedAt) >= startedAt) finish(data);
      },
    });
  });
}
