import { resolveInteractiveApiUrl } from './api/client.js';

const subscriptions = new Set();
const streamSubscribers = new Set();
let eventSource = null;
let lastInitPayload = null;
let directStreamFallbackUntil = 0;

const DIRECT_STREAM_FALLBACK_TTL_MS = 60000;
const TERMINAL_STATUSES = new Set(['completed', 'review_needed', 'partial', 'error', 'failed', 'cancelled']);

function resolveJobsStreamUrl() {
  if (Date.now() < directStreamFallbackUntil) return '/api/jobs/stream';
  return resolveInteractiveApiUrl('/api/jobs/stream');
}

function stopFallback(subscription) {
  if (subscription.fallbackTimer) {
    clearInterval(subscription.fallbackTimer);
    subscription.fallbackTimer = null;
  }
}

function closeEventSourceIfIdle() {
  if (subscriptions.size === 0 && streamSubscribers.size === 0 && eventSource) {
    try {
      eventSource.close();
    } catch {
      // ignore close errors
    }
    eventSource = null;
    lastInitPayload = null;
  }
}

function removeSubscription(subscription) {
  stopFallback(subscription);
  subscriptions.delete(subscription);
  closeEventSourceIfIdle();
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

function connect({ forceReconnect = false } = {}) {
  if (subscriptions.size === 0 && streamSubscribers.size === 0) return;
  if (typeof window === 'undefined' || !window.EventSource) {
    subscriptions.forEach(runFallback);
    streamSubscribers.forEach((sub) => sub.onError?.());
    return;
  }
  if (eventSource) {
    if (!forceReconnect && eventSource.readyState !== EventSource.CLOSED) {
      return;
    }
    try {
      eventSource.close();
    } catch {
      // ignore close errors
    }
    eventSource = null;
  }

  try {
    const streamUrl = resolveJobsStreamUrl();
    let hasOpened = false;
    const es = new EventSource(streamUrl);
    eventSource = es;
    es.addEventListener('open', () => {
      if (eventSource !== es) return;
      hasOpened = true;
      subscriptions.forEach(stopFallback);
      streamSubscribers.forEach((sub) => sub.onOpen?.());
    });
    es.addEventListener('step_progress', (event) => {
      if (eventSource !== es) return;
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        return;
      }
      streamSubscribers.forEach((sub) => sub.onStepProgress?.(data));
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
    es.addEventListener('init', (event) => {
      if (eventSource !== es) return;
      try {
        const data = JSON.parse(event.data);
        lastInitPayload = data;
        streamSubscribers.forEach((sub) => sub.onInit?.(data));
        notifyJobs(data.jobs);
      } catch {
        return;
      }
    });
    es.addEventListener('job_update', (event) => {
      if (eventSource !== es) return;
      try {
        const data = JSON.parse(event.data);
        streamSubscribers.forEach((sub) => sub.onJobUpdate?.(data));
        if (data.job) notifyJobs([data.job]);
      } catch {
        return;
      }
    });
    es.addEventListener('error', () => {
      if (eventSource !== es) return;
      if (eventSource && eventSource.readyState === EventSource.CLOSED) {
        eventSource = null;
      } else {
        try {
          es.close();
        } catch {
          // ignore close errors
        }
        eventSource = null;
      }
      if (!hasOpened && streamUrl !== '/api/jobs/stream') {
        directStreamFallbackUntil = Date.now() + DIRECT_STREAM_FALLBACK_TTL_MS;
        connect({ forceReconnect: true });
        return;
      }
      subscriptions.forEach(runFallback);
      streamSubscribers.forEach((sub) => sub.onError?.());
    });
  } catch {
    eventSource = null;
    subscriptions.forEach(runFallback);
    streamSubscribers.forEach((sub) => sub.onError?.());
  }
}

/**
 * Shared singleton subscriber for /api/jobs/stream so JobQueueContext and stepProgressStream
 * reuse ONE HTTP/1.1 SSE socket instead of consuming 2 of Chromium's 6 localhost connections.
 */
export function subscribeToJobsStream(handlers = {}) {
  const subscriber = {
    onOpen: handlers.onOpen,
    onInit: handlers.onInit,
    onJobUpdate: handlers.onJobUpdate,
    onStepProgress: handlers.onStepProgress,
    onError: handlers.onError,
  };
  streamSubscribers.add(subscriber);
  if (eventSource && eventSource.readyState === EventSource.OPEN) {
    subscriber.onOpen?.();
    if (lastInitPayload) subscriber.onInit?.(lastInitPayload);
  } else {
    connect();
  }
  return () => {
    streamSubscribers.delete(subscriber);
    closeEventSourceIfIdle();
  };
}

export function reconnectJobsStreamNow() {
  if (subscriptions.size === 0 && streamSubscribers.size === 0) return;
  if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
    connect({ forceReconnect: true });
  }
}

export function getSharedJobsStreamState() {
  if (!eventSource) return 'closed';
  if (eventSource.readyState === EventSource.OPEN) return 'open';
  if (eventSource.readyState === EventSource.CONNECTING) return 'connecting';
  return 'closed';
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
      minUpdatedAt: Math.max(0, startedAt - 2000),
      onProgress: (data) => {
        if (!data?.updatedAt || Number(data.updatedAt) >= startedAt - 2000) finish(data);
      },
    });
  });
}
