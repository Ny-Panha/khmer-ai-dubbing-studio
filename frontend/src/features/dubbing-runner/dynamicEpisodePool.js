/**
 * Dynamic Episode Concurrency Pool:
 * Runs a queue of episodes with a live-adjustable concurrency limit and
 * support for temporary dispatch pauses (e.g. 30s Edge TTS 429/503 cooldown).
 *
 * Guarantees:
 * - Increasing concurrency while running immediately launches queued episodes up to the new limit.
 * - Decreasing concurrency while running NEVER aborts or kills already-running episodes.
 * - Pausing dispatch prevents starting NEW episodes until the pause window expires while
 *   allowing already-running episodes to complete their in-flight work.
 * - Aborting via AbortSignal immediately clears any pause timer and stops dispatching.
 */

export function createDynamicEpisodePool({
  items = [],
  initialConcurrency = 3,
  minConcurrency = 1,
  maxConcurrency = 6,
  signal = null,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onDispatchPauseChange = null,
  worker,
}) {
  const queue = Array.isArray(items) ? items : [];
  const safeMin = Math.max(1, Number.isFinite(Number(minConcurrency)) ? Math.floor(Number(minConcurrency)) : 1);
  const safeMax = Math.max(safeMin, Number.isFinite(Number(maxConcurrency)) ? Math.floor(Number(maxConcurrency)) : 6);
  const parsedInitial = Number(initialConcurrency);
  const defaultLimit = Number.isFinite(parsedInitial)
    ? Math.max(safeMin, Math.min(safeMax, Math.floor(parsedInitial)))
    : Math.max(safeMin, Math.min(safeMax, 3));
  const clamp = (value) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return defaultLimit;
    return Math.max(safeMin, Math.min(safeMax, Math.floor(parsed)));
  };

  let limit = clamp(initialConcurrency);
  let nextIndex = 0;
  let activeCount = 0;
  let stopDispatching = false;
  let fatalError = null;
  let pausedUntil = 0;
  let pauseTimer = null;
  let settled = false;
  let resolveRun = null;
  let rejectRun = null;

  const clearPauseTimer = () => {
    if (pauseTimer !== null) {
      clearTimer(pauseTimer);
      pauseTimer = null;
    }
  };

  const notifyPauseState = (until) => {
    try {
      onDispatchPauseChange?.(until);
    } catch (_) {
      // Ignore UI callback errors
    }
  };

  const maybeFinish = () => {
    if (settled) return;
    const aborted = Boolean(signal?.aborted);
    const noMoreToStart = aborted || stopDispatching || nextIndex >= queue.length;
    if (noMoreToStart && activeCount === 0) {
      settled = true;
      clearPauseTimer();
      if (pausedUntil > 0) {
        pausedUntil = 0;
        notifyPauseState(0);
      }
      signal?.removeEventListener('abort', onAbort);
      if (fatalError) {
        rejectRun?.(fatalError);
      } else {
        resolveRun?.();
      }
    }
  };

  const pump = () => {
    if (settled) return;
    if (signal?.aborted || stopDispatching) {
      clearPauseTimer();
      maybeFinish();
      return;
    }

    const currentNow = now();
    if (pausedUntil > currentNow) {
      if (pauseTimer === null && nextIndex < queue.length) {
        const waitMs = Math.max(1, pausedUntil - currentNow);
        pauseTimer = setTimer(() => {
          pauseTimer = null;
          if (now() >= pausedUntil) {
            pausedUntil = 0;
            notifyPauseState(0);
          }
          pump();
        }, waitMs);
      }
      maybeFinish();
      return;
    }

    if (pausedUntil > 0) {
      pausedUntil = 0;
      notifyPauseState(0);
    }

    while (
      !settled &&
      !signal?.aborted &&
      !stopDispatching &&
      activeCount < limit &&
      nextIndex < queue.length &&
      pausedUntil <= now()
    ) {
      const idx = nextIndex;
      nextIndex += 1;
      const item = queue[idx];
      activeCount += 1;

      Promise.resolve()
        .then(() => worker(item, idx, {
          getNextQueueIndex: () => nextIndex,
          getActiveCount: () => activeCount,
          getLimit: () => limit,
          pauseDispatch,
          stop: requestStopDispatching,
        }))
        .catch((err) => {
          fatalError = fatalError || err;
          stopDispatching = true;
        })
        .finally(() => {
          activeCount = Math.max(0, activeCount - 1);
          pump();
        });
    }

    maybeFinish();
  };

  const onAbort = () => {
    stopDispatching = true;
    clearPauseTimer();
    if (pausedUntil > 0) {
      pausedUntil = 0;
      notifyPauseState(0);
    }
    maybeFinish();
  };

  function setConcurrency(nextLimit) {
    const clamped = clamp(nextLimit);
    limit = clamped;
    // Immediately dispatch additional queued items if increased; never kill active ones if decreased.
    pump();
    return limit;
  }

  function pauseDispatch(durationMs = 30000, explicitUntil = null) {
    if (settled || signal?.aborted || stopDispatching) return pausedUntil;
    const currentNow = now();
    const targetUntil = Number.isFinite(explicitUntil) && explicitUntil > currentNow
      ? explicitUntil
      : currentNow + Math.max(0, Number(durationMs) || 0);
    if (targetUntil <= currentNow) return pausedUntil;
    if (targetUntil > pausedUntil) {
      pausedUntil = targetUntil;
      clearPauseTimer();
      notifyPauseState(pausedUntil);
      const waitMs = Math.max(1, pausedUntil - currentNow);
      pauseTimer = setTimer(() => {
        pauseTimer = null;
        if (now() >= pausedUntil) {
          pausedUntil = 0;
          notifyPauseState(0);
        }
        pump();
      }, waitMs);
    }
    return pausedUntil;
  }

  function requestStopDispatching() {
    stopDispatching = true;
    clearPauseTimer();
    maybeFinish();
  }

  function run() {
    if (queue.length === 0) return Promise.resolve();
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve, reject) => {
      resolveRun = resolve;
      rejectRun = reject;
      signal?.addEventListener('abort', onAbort, { once: true });
      pump();
    });
  }

  return {
    run,
    setConcurrency,
    pauseDispatch,
    stop: requestStopDispatching,
    getState: () => ({
      limit,
      activeCount,
      nextIndex,
      remaining: Math.max(0, queue.length - nextIndex),
      pausedUntil,
    }),
  };
}
