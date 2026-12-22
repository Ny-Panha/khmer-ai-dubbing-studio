/**
 * Isolated HTMLAudio pool & in-memory Blob prefetcher utilities for Live Preview playback.
 *
 * Eliminates:
 * 1. HTTP range-stream socket contention across Chrome's 6-connection pool by prefetching
 *    upcoming small MP3 segments once into bounded LRU blob: ObjectURLs with auto-pumping.
 * 2. Outgoing-clip cleanup mutating/pausing incoming/overlapping clips via strict segKey ownership.
 * 3. Cold <audio> race conditions (metadata head seeks, stale ended flags, dropped play() promises).
 */

function isPrefetchableMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return false;
  return true;
}

export class SegmentAudioBlobCache {
  constructor({
    maxEntries = 48,
    retryCooldownMs = 2000,
    priorityRetryCooldownMs = 500,
    fetchFn = null,
    createObjectURLFn = null,
    revokeObjectURLFn = null,
    createAbortControllerFn = null,
    nowFn = null,
    getProtectedUrls = null,
  } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || 48);
    this.retryCooldownMs = retryCooldownMs;
    this.priorityRetryCooldownMs = priorityRetryCooldownMs;
    this.fetchFn = fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.createObjectURLFn =
      createObjectURLFn ||
      (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL.bind(URL)
        : null);
    this.revokeObjectURLFn =
      revokeObjectURLFn ||
      (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function'
        ? URL.revokeObjectURL.bind(URL)
        : null);
    this.createAbortControllerFn =
      createAbortControllerFn ||
      (typeof AbortController !== 'undefined' ? () => new AbortController() : null);
    this.nowFn = nowFn || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.getProtectedUrls = getProtectedUrls;

    this.entries = new Map(); // rawUrl -> blobUrl (LRU order)
    this.inflight = new Map(); // rawUrl -> { promise, controller }
    this.failedAt = new Map(); // rawUrl -> timestamp
    this.desiredQueue = []; // Array<{ url: string, priority: boolean }>
    this.lastQueueConfig = { maxConcurrent: 1, strictConcurrency: false, onReady: null };
    this.abortGeneration = 0;
    this.destroyed = false;
  }

  has(rawUrl) {
    return Boolean(rawUrl && this.entries.has(rawUrl));
  }

  get(rawUrl) {
    if (!rawUrl || !this.entries.has(rawUrl)) return null;
    const blobUrl = this.entries.get(rawUrl);
    // Refresh LRU recency
    this.entries.delete(rawUrl);
    this.entries.set(rawUrl, blobUrl);
    return blobUrl;
  }

  resolveSrc(rawUrl) {
    return this.get(rawUrl) || rawUrl;
  }

  _evictOverflow() {
    if (this.entries.size <= this.maxEntries) return;
    let protectedSet = null;
    if (typeof this.getProtectedUrls === 'function') {
      try {
        const res = this.getProtectedUrls();
        protectedSet = res instanceof Set ? res : new Set(res || []);
      } catch (_) {
        protectedSet = null;
      }
    }

    for (const [rawUrl, blobUrl] of this.entries.entries()) {
      if (this.entries.size <= this.maxEntries) break;
      if (protectedSet && (protectedSet.has(rawUrl) || protectedSet.has(blobUrl))) {
        continue;
      }
      this.entries.delete(rawUrl);
      if (blobUrl && this.revokeObjectURLFn) {
        try {
          this.revokeObjectURLFn(blobUrl);
        } catch (_) {}
      }
    }
  }

  prefetch(rawUrl, { priority = false, maxConcurrent = 1, strictConcurrency = false } = {}) {
    if (this.destroyed || !isPrefetchableMediaUrl(rawUrl)) return null;
    if (!this.fetchFn || !this.createObjectURLFn) return null;

    const existing = this.get(rawUrl);
    if (existing) return Promise.resolve(existing);

    const pending = this.inflight.get(rawUrl);
    if (pending) return pending.promise;

    const lastFail = this.failedAt.get(rawUrl);
    const cooldown = priority ? this.priorityRetryCooldownMs : this.retryCooldownMs;
    if (lastFail && (this.nowFn() - lastFail) < cooldown) {
      return null;
    }

    const cap = Math.max(1, Number(maxConcurrent) || 1);
    const limit = priority && !strictConcurrency ? cap + 1 : cap;
    if (this.inflight.size >= limit) {
      return null;
    }

    const controller = this.createAbortControllerFn ? this.createAbortControllerFn() : null;
    const gen = this.abortGeneration;

    const promise = (async () => {
      try {
        const fetchOpts = controller ? { signal: controller.signal } : undefined;
        const response = await this.fetchFn(rawUrl, fetchOpts);
        if (!response || !response.ok) {
          this.failedAt.set(rawUrl, this.nowFn());
          return null;
        }
        const blob = await response.blob();
        if (!blob || (typeof blob.size === 'number' && blob.size <= 0)) {
          this.failedAt.set(rawUrl, this.nowFn());
          return null;
        }
        if (this.destroyed || this.abortGeneration !== gen) {
          return null;
        }
        const blobUrl = this.createObjectURLFn(blob);
        if (!blobUrl) {
          this.failedAt.set(rawUrl, this.nowFn());
          return null;
        }
        if (this.destroyed || this.abortGeneration !== gen) {
          if (this.revokeObjectURLFn) {
            try {
              this.revokeObjectURLFn(blobUrl);
            } catch (_) {}
          }
          return null;
        }

        // Clean any stale previous entry if overwritten
        if (this.entries.has(rawUrl)) {
          const prevBlobUrl = this.entries.get(rawUrl);
          this.entries.delete(rawUrl);
          if (prevBlobUrl && prevBlobUrl !== blobUrl && this.revokeObjectURLFn) {
            try {
              this.revokeObjectURLFn(prevBlobUrl);
            } catch (_) {}
          }
        }
        this.failedAt.delete(rawUrl);
        this.entries.set(rawUrl, blobUrl);
        this._evictOverflow();
        return blobUrl;
      } catch (err) {
        if (err?.name !== 'AbortError') {
          this.failedAt.set(rawUrl, this.nowFn());
        }
        return null;
      } finally {
        const active = this.inflight.get(rawUrl);
        if (active && active.promise === promise) {
          this.inflight.delete(rawUrl);
        }
      }
    })();

    this.inflight.set(rawUrl, { promise, controller });
    return promise;
  }

  _pumpQueue() {
    if (this.destroyed || this.desiredQueue.length === 0) return 0;
    const { maxConcurrent = 1, strictConcurrency = false, onReady = null } = this.lastQueueConfig;
    const startGen = this.abortGeneration;
    let started = 0;

    for (const item of this.desiredQueue) {
      if (this.destroyed || this.abortGeneration !== startGen) break;
      const { url, priority, attempted } = item;
      if (attempted || this.entries.has(url) || this.inflight.has(url)) continue;

      const limit = priority && !strictConcurrency ? maxConcurrent + 1 : maxConcurrent;
      if (this.inflight.size >= limit) {
        if (!priority || strictConcurrency) break;
        continue;
      }

      const promise = this.prefetch(url, { priority, maxConcurrent, strictConcurrency });
      if (!promise) continue;
      item.attempted = true;
      started += 1;

      promise
        .then((blobUrl) => {
          if (blobUrl && !this.destroyed && this.abortGeneration === startGen && typeof onReady === 'function') {
            try {
              onReady(url, blobUrl);
            } catch (_) {}
          }
        })
        .finally(() => {
          if (!this.destroyed && this.abortGeneration === startGen) {
            this._pumpQueue();
          }
        });
    }

    return started;
  }

  enqueueLookahead(urls = [], { maxConcurrent = 1, priorityCount = 1, strictConcurrency = false, onReady = null } = {}) {
    if (this.destroyed || !Array.isArray(urls)) return 0;
    const seen = new Set();
    const queue = [];
    let idx = 0;
    for (const rawUrl of urls) {
      if (!isPrefetchableMediaUrl(rawUrl) || seen.has(rawUrl)) continue;
      seen.add(rawUrl);
      queue.push({ url: rawUrl, priority: idx < priorityCount, attempted: false });
      idx += 1;
    }
    this.desiredQueue = queue;
    this.lastQueueConfig = {
      maxConcurrent: Math.max(1, Number(maxConcurrent) || 1),
      strictConcurrency: Boolean(strictConcurrency),
      onReady,
    };
    return this._pumpQueue();
  }

  invalidateUrl(rawUrl) {
    if (!rawUrl) return;
    this.failedAt.delete(rawUrl);
    this.desiredQueue = this.desiredQueue.filter((item) => item.url !== rawUrl);
    const active = this.inflight.get(rawUrl);
    if (active) {
      try {
        active.controller?.abort?.();
      } catch (_) {}
      this.inflight.delete(rawUrl);
    }
    if (this.entries.has(rawUrl)) {
      const blobUrl = this.entries.get(rawUrl);
      this.entries.delete(rawUrl);
      if (blobUrl && this.revokeObjectURLFn) {
        try {
          this.revokeObjectURLFn(blobUrl);
        } catch (_) {}
      }
    }
  }

  abortInflight() {
    this.abortGeneration += 1;
    this.desiredQueue = [];
    for (const active of this.inflight.values()) {
      try {
        active.controller?.abort?.();
      } catch (_) {}
    }
    this.inflight.clear();
  }

  clear({ revokeAll = true } = {}) {
    this.abortInflight();
    this.failedAt.clear();
    if (revokeAll && this.revokeObjectURLFn) {
      for (const blobUrl of this.entries.values()) {
        if (!blobUrl) continue;
        try {
          this.revokeObjectURLFn(blobUrl);
        } catch (_) {}
      }
    }
    this.entries.clear();
  }

  destroy() {
    this.destroyed = true;
    this.clear({ revokeAll: true });
  }
}

export function isAudioElementInUseByOtherSegment(audio, segKey, activeSegmentAudios) {
  if (!audio || !activeSegmentAudios) return false;
  for (const [otherKey, otherItem] of Object.entries(activeSegmentAudios)) {
    if (otherKey !== segKey && otherItem?.audio === audio) {
      return true;
    }
  }
  return false;
}

export function shouldPauseReleasedAudioElement(audio, releasingSegKey, activeSegmentAudios) {
  if (!audio) return false;
  return !isAudioElementInUseByOtherSegment(audio, releasingSegKey, activeSegmentAudios);
}

export function retireActiveSegmentAudio(
  activeSegmentAudios,
  segKey,
  { fallbackPlaybackRate = 1 } = {}
) {
  if (!activeSegmentAudios || segKey === undefined || segKey === null) return false;
  const keyStr = String(segKey);
  const item = activeSegmentAudios[keyStr];
  if (!item) return false;

  // Delete outgoing ownership FIRST so concurrent/incoming transition checks remain isolated.
  delete activeSegmentAudios[keyStr];

  try {
    item.cleanupReadinessListeners?.();
    item.cleanupAudioHealthListeners?.();
  } catch (_) {}

  if (item.audio && shouldPauseReleasedAudioElement(item.audio, keyStr, activeSegmentAudios)) {
    if (!item.audio.paused) {
      try {
        item.audio.pause();
      } catch (_) {}
    }
    if (Number.isFinite(fallbackPlaybackRate) && fallbackPlaybackRate > 0) {
      item.audio.playbackRate = fallbackPlaybackRate;
    }
  }
  return true;
}

export function retireAllActiveSegmentAudios(activeSegmentAudios) {
  if (!activeSegmentAudios) return 0;
  const keys = Object.keys(activeSegmentAudios);
  if (keys.length === 0) return 0;
  let retired = 0;
  for (const key of keys) {
    if (retireActiveSegmentAudio(activeSegmentAudios, key)) {
      retired += 1;
    }
  }
  return retired;
}

export function selectPooledAudioSlotKey(rawUrl, segKey, segmentAudioPool, activeSegmentAudios) {
  if (!rawUrl) return rawUrl;
  const primaryAudio = segmentAudioPool?.[rawUrl];
  if (
    primaryAudio &&
    segKey !== undefined &&
    segKey !== null &&
    isAudioElementInUseByOtherSegment(primaryAudio, String(segKey), activeSegmentAudios)
  ) {
    return `${rawUrl}::slot::${String(segKey)}`;
  }
  return rawUrl;
}

export function shouldSeekAudioOnLoadedMetadata({ audio, liveExpectedSec = 0 } = {}) {
  if (!audio) return false;
  if (Number.isFinite(liveExpectedSec) && liveExpectedSec > 0.12) {
    return true;
  }
  return Boolean(Number.isFinite(audio.currentTime) && audio.currentTime > 0.08);
}

export function hasSegmentAudioReachedEnd({
  audio,
  expectedOffset = 0,
  baseStartOffset = 0,
  segAudioEndLimit = null,
  timelineNow = 0,
  effectiveSegEnd = null,
  boundEnd = null,
  awaitingInitialSeek = false,
  hasStartedPlayback = false,
} = {}) {
  if (boundEnd !== null && effectiveSegEnd !== null && timelineNow >= effectiveSegEnd + 0.02) {
    return { ended: true, reason: 'timeline_bound' };
  }
  if (!audio) return { ended: false, reason: null };
  if (audio.error) return { ended: true, reason: 'media_error' };
  if (awaitingInitialSeek || audio.seeking || audio.readyState < 1) {
    return { ended: false, reason: null };
  }

  const safeBaseOffset = Number.isFinite(baseStartOffset) && baseStartOffset > 0 ? baseStartOffset : 0;
  const pastClipHead = (expectedOffset - safeBaseOffset) > 0.15;
  if (segAudioEndLimit && pastClipHead && audio.currentTime >= segAudioEndLimit - 0.02) {
    return { ended: true, reason: 'segment_limit' };
  }
  if (
    (hasStartedPlayback && audio.ended) ||
    (pastClipHead &&
      (audio.ended || (audio.duration > 0 && audio.currentTime >= audio.duration - 0.04)))
  ) {
    return { ended: true, reason: 'audio_eof' };
  }
  return { ended: false, reason: null };
}

export function initiateSegmentAudioPlay({
  item,
  segKey,
  activeSegmentAudios,
  expectedOffset = 0,
  getAudioOpts = null,
  startPlayFn = null,
  playFn = null,
  shouldUseStart = false,
  onPlaybackConfirmed = null,
  onNonAbortError = null,
} = {}) {
  if (!item || !item.audio || item.hasEnded || item.playInFlight) {
    return null;
  }

  const keyStr = String(segKey);
  const audio = item.audio;
  const attemptId = (item.playAttemptId || 0) + 1;
  item.playAttemptId = attemptId;
  item.playInFlight = true;

  const isStillCurrent = () =>
    Boolean(
      activeSegmentAudios &&
        activeSegmentAudios[keyStr] === item &&
        !item.hasEnded &&
        item.playAttemptId === attemptId
    );

  const opts = typeof getAudioOpts === 'function' ? getAudioOpts() : getAudioOpts || {};

  let maybePromise = null;
  try {
    maybePromise =
      shouldUseStart && typeof startPlayFn === 'function'
        ? startPlayFn(audio, null, expectedOffset, opts)
        : typeof playFn === 'function'
          ? playFn(audio, opts)
          : audio.play?.();
  } catch (err) {
    item.playInFlight = false;
    if (isStillCurrent()) {
      item.needsPlayRetry = true;
      if (err?.name !== 'AbortError' && typeof onNonAbortError === 'function') {
        onNonAbortError(err, item);
      }
    }
    return null;
  }

  if (maybePromise && typeof maybePromise.then === 'function') {
    return maybePromise
      .then(() => {
        item.playInFlight = false;
        if (!isStillCurrent()) return false;
        item.needsPlayRetry = false;
        item.awaitingInitialSeek = false;
        item.hasStartedPlayback = true;
        if (typeof onPlaybackConfirmed === 'function') {
          onPlaybackConfirmed(item);
        }
        return true;
      })
      .catch((err) => {
        item.playInFlight = false;
        if (!isStillCurrent()) return false;
        item.needsPlayRetry = true;
        if (err && err.name !== 'AbortError' && err.name !== 'NotAllowedError') {
          if (typeof onNonAbortError === 'function') {
            onNonAbortError(err, item);
          }
        }
        return false;
      });
  }

  item.playInFlight = false;
  if (isStillCurrent()) {
    item.needsPlayRetry = false;
    item.awaitingInitialSeek = false;
    item.hasStartedPlayback = true;
    if (typeof onPlaybackConfirmed === 'function') {
      onPlaybackConfirmed(item);
    }
  }
  return maybePromise;
}
