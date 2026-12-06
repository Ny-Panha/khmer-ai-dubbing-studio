import {
  findLeadingSilenceFromChannels,
  normalizeKhmerVolume,
  resolveSegmentAudioUrl,
  getSegmentRelativePlaybackRate,
} from './audioSyncUtils.js';
import { isSegmentMuted } from './canonicalSchemas.js';

export const CROSSFADE_MIN_OVERLAP_SEC = 0.015;
export const CROSSFADE_MAX_DURATION_SEC = 0.35;
export const CROSSFADE_MAX_CLIP_RATIO = 0.35;
export const CROSSFADE_MIN_START_SEPARATION_SEC = 0.02;

function roundSec3(val) {
  return Math.round(val * 1000) / 1000;
}

function clamp01(val) {
  if (!Number.isFinite(val)) return 0;
  return val <= 0 ? 0 : (val >= 1 ? 1 : val);
}

/**
 * Half-sine (raised-cosine / FFmpeg curve=hsin) fade-in gain in [0, 1].
 * Complementary to evalHalfSineFadeOut: fadeIn(u) + fadeOut(u) === 1.0 for all u in [0, 1].
 */
export function evalHalfSineFadeIn(u) {
  const t = clamp01(u);
  return 0.5 * (1 - Math.cos(Math.PI * t));
}

/**
 * Half-sine (raised-cosine / FFmpeg curve=hsin) fade-out gain in [0, 1].
 */
export function evalHalfSineFadeOut(u) {
  const t = clamp01(u);
  return 0.5 * (1 + Math.cos(Math.PI * t));
}

/**
 * Build a Float32Array gain curve for Web Audio GainNode.gain.setValueCurveAtTime().
 */
export function buildHalfSineCurve(type, startU = 0, endU = 1, targetGain = 1.0, steps = 64) {
  const count = Math.max(2, Math.floor(steps));
  const curve = new Float32Array(count);
  const u0 = clamp01(startU);
  const u1 = clamp01(endU);
  const evalFn = type === 'in' ? evalHalfSineFadeIn : evalHalfSineFadeOut;
  for (let i = 0; i < count; i++) {
    const frac = i / (count - 1);
    const u = u0 + (u1 - u0) * frac;
    curve[i] = evalFn(u) * targetGain;
  }
  return curve;
}

/**
 * Compute adaptive crossfade fade duration strictly inside the overlap boundary,
 * matching backend ffmpegAudioMixAndDucking.js identically.
 */
export function computeAdaptiveCrossfadeDuration(overlapSec, prevDurSec, nextDurSec) {
  if (!Number.isFinite(overlapSec) || overlapSec < CROSSFADE_MIN_OVERLAP_SEC) {
    return 0;
  }
  const caps = [overlapSec, CROSSFADE_MAX_DURATION_SEC];
  if (Number.isFinite(prevDurSec) && prevDurSec > 0) {
    caps.push(prevDurSec * CROSSFADE_MAX_CLIP_RATIO);
  }
  if (Number.isFinite(nextDurSec) && nextDurSec > 0) {
    caps.push(nextDurSec * CROSSFADE_MAX_CLIP_RATIO);
  }
  const dur = Math.min(...caps);
  if (!Number.isFinite(dur) || dur < CROSSFADE_MIN_OVERLAP_SEC) {
    return 0;
  }
  return roundSec3(dur);
}

/**
 * Two-pass chronological overlap detector matching backend computeOverlapCrossfadePlan().
 * Expects items of shape { key, startSec, endSec, durSec } (order-independent).
 * Returns a Map<key, { fadeIn, fadeOut }>.
 */
export function computeOverlapCrossfadePlan(entries = []) {
  const planMap = new Map();
  if (!Array.isArray(entries) || entries.length === 0) return planMap;

  const items = entries.map((entry, idx) => {
    const startSec = Number.isFinite(entry.startSec) ? entry.startSec : 0;
    const durSec = Number.isFinite(entry.durSec) && entry.durSec > 0
      ? entry.durSec
      : (Number.isFinite(entry.endSec) && entry.endSec > startSec ? (entry.endSec - startSec) : 0);
    const endSec = Number.isFinite(entry.endSec) && entry.endSec > startSec
      ? entry.endSec
      : (startSec + durSec);
    return {
      key: entry.key !== undefined ? entry.key : String(idx),
      origIdx: idx,
      startSec,
      durSec: Math.max(0, endSec - startSec),
      endSec,
      fadeIn: null,
      fadeOut: null,
      audibleEndSec: endSec,
    };
  });

  const sorted = [...items].sort((a, b) => (a.startSec - b.startSec) || (a.origIdx - b.origIdx));

  // Pass 1: Outgoing fade-out for each clip overlapping an upcoming clip (same-lane OR multi-lane)
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

    for (let j = i + 1; j < sorted.length; j++) {
      const next = sorted[j];
      if (next.startSec >= cur.endSec - CROSSFADE_MIN_OVERLAP_SEC) break;
      if (next.startSec - cur.startSec < CROSSFADE_MIN_START_SEPARATION_SEC) continue;
      if (next.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

      const overlapEnd = Math.min(cur.endSec, next.endSec);
      const overlapSec = overlapEnd - next.startSec;
      const fadeDur = computeAdaptiveCrossfadeDuration(overlapSec, cur.durSec, next.durSec);
      if (fadeDur >= CROSSFADE_MIN_OVERLAP_SEC) {
        const relStartSec = roundSec3(Math.max(0, next.startSec - cur.startSec));
        const endSec = roundSec3(next.startSec + fadeDur);
        cur.fadeOut = {
          startSec: roundSec3(next.startSec),
          endSec,
          durSec: fadeDur,
          relStartSec,
          targetKey: next.key,
        };
        cur.audibleEndSec = Math.min(cur.endSec, endSec);
        break;
      }
    }
  }

  // Pass 2: Incoming fade-in matching any preceding clip still audible at cur.startSec
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.durSec <= CROSSFADE_MIN_OVERLAP_SEC) continue;

    let bestFadeInDur = 0;
    for (let p = i - 1; p >= 0; p--) {
      const prev = sorted[p];
      if (cur.startSec - prev.startSec < CROSSFADE_MIN_START_SEPARATION_SEC) continue;
      if (prev.audibleEndSec <= cur.startSec + CROSSFADE_MIN_OVERLAP_SEC) continue;

      let candidateDur = 0;
      if (prev.fadeOut && prev.fadeOut.targetKey === cur.key) {
        candidateDur = prev.fadeOut.durSec;
      } else {
        const overlapEnd = Math.min(prev.audibleEndSec, cur.endSec);
        const overlapSec = overlapEnd - cur.startSec;
        candidateDur = computeAdaptiveCrossfadeDuration(overlapSec, prev.durSec, cur.durSec);
      }
      if (candidateDur > bestFadeInDur) {
        bestFadeInDur = candidateDur;
      }
    }

    if (bestFadeInDur >= CROSSFADE_MIN_OVERLAP_SEC) {
      if (cur.fadeOut && bestFadeInDur > cur.fadeOut.relStartSec - 0.005) {
        bestFadeInDur = roundSec3(Math.max(0, cur.fadeOut.relStartSec - 0.005));
      }
      if (bestFadeInDur >= CROSSFADE_MIN_OVERLAP_SEC) {
        cur.fadeIn = {
          startSec: roundSec3(cur.startSec),
          endSec: roundSec3(cur.startSec + bestFadeInDur),
          durSec: bestFadeInDur,
        };
      }
    }
  }

  for (const item of items) {
    planMap.set(item.key, {
      fadeIn: item.fadeIn,
      fadeOut: item.fadeOut,
    });
  }
  return planMap;
}

/**
 * Evaluate exact instantaneous crossfade gain at a given timeline time (seconds).
 */
export function evalSegmentCrossfadeGainAtTime(timelineSec, plan, baseGain = 1.0) {
  if (!Number.isFinite(baseGain) || baseGain <= 0) return 0;
  if (!plan) return baseGain;

  let mult = 1.0;
  const { fadeIn, fadeOut } = plan;
  if (fadeIn && fadeIn.durSec > 0 && timelineSec < fadeIn.endSec) {
    if (timelineSec <= fadeIn.startSec) {
      mult *= 0;
    } else {
      mult *= evalHalfSineFadeIn((timelineSec - fadeIn.startSec) / fadeIn.durSec);
    }
  }
  if (fadeOut && fadeOut.durSec > 0 && timelineSec >= fadeOut.startSec) {
    if (timelineSec >= fadeOut.endSec) {
      mult = 0;
    } else {
      mult *= evalHalfSineFadeOut((timelineSec - fadeOut.startSec) / fadeOut.durSec);
    }
  }
  return mult * baseGain;
}

/**
 * Schedule sample-accurate Web Audio GainNode automation for smooth half-sine crossfades.
 * Guarantees strictly monotonic AudioParam events (never throws NotSupportedError on curve overlap).
 */
export function scheduleCrossfadeGainEnvelope(
  gainParam,
  {
    ctxNow = 0,
    timelineNow = 0,
    segStart = 0,
    playbackRate = 1.0,
    plan = null,
    targetGain = 1.0,
  } = {}
) {
  if (!gainParam) return;
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1.0;
  const safeTarget = Number.isFinite(targetGain) && targetGain > 0 ? targetGain : 0;

  if (typeof gainParam.cancelScheduledValues === 'function') {
    try { gainParam.cancelScheduledValues(ctxNow); } catch (_) {}
  }

  if (safeTarget <= 0) {
    try { gainParam.setValueAtTime(0, ctxNow); } catch (_) {}
    return;
  }

  const effectiveStartTl = Math.max(timelineNow, segStart);
  const startAtCtx = timelineNow < segStart
    ? ctxNow + ((segStart - timelineNow) / rate)
    : ctxNow;

  const fadeIn = plan?.fadeIn || null;
  const fadeOut = plan?.fadeOut || null;
  const hasCurveApi = typeof gainParam.setValueCurveAtTime === 'function';

  const applyCurve = (type, u0, u1, tStart, durCtx) => {
    const safeDur = Math.max(0.005, durCtx);
    if (hasCurveApi) {
      const curve = buildHalfSineCurve(type, u0, u1, safeTarget, 64);
      gainParam.setValueCurveAtTime(curve, tStart, safeDur);
    } else {
      const evalFn = type === 'in' ? evalHalfSineFadeIn : evalHalfSineFadeOut;
      gainParam.setValueAtTime(evalFn(u0) * safeTarget, tStart);
      if (typeof gainParam.linearRampToValueAtTime === 'function') {
        gainParam.linearRampToValueAtTime(evalFn(u1) * safeTarget, tStart + safeDur);
      }
    }
  };

  let minNextEventCtx = startAtCtx;

  if (fadeIn && fadeIn.durSec >= CROSSFADE_MIN_OVERLAP_SEC && effectiveStartTl < fadeIn.endSec - 0.002) {
    // Keep silent prior to future clip start if scheduled ahead
    if (startAtCtx > ctxNow + 0.002) {
      gainParam.setValueAtTime(0, ctxNow);
    }
    const uStart = clamp01((effectiveStartTl - fadeIn.startSec) / fadeIn.durSec);
    const remDurCtx = Math.max(0.005, (fadeIn.endSec - effectiveStartTl) / rate);
    applyCurve('in', uStart, 1.0, startAtCtx, remDurCtx);
    minNextEventCtx = startAtCtx + remDurCtx + 0.001;
  } else if (fadeOut && fadeOut.durSec >= CROSSFADE_MIN_OVERLAP_SEC && effectiveStartTl >= fadeOut.startSec) {
    if (effectiveStartTl >= fadeOut.endSec - 0.002) {
      gainParam.setValueAtTime(0, startAtCtx);
    } else {
      const uStart = clamp01((effectiveStartTl - fadeOut.startSec) / fadeOut.durSec);
      const remDurCtx = Math.max(0.005, (fadeOut.endSec - effectiveStartTl) / rate);
      applyCurve('out', uStart, 1.0, startAtCtx, remDurCtx);
    }
    return;
  } else {
    gainParam.setValueAtTime(safeTarget, startAtCtx);
    minNextEventCtx = startAtCtx + 0.001;
  }

  // Schedule upcoming fade-out curve if clip transitions into an overlapping next clip
  if (fadeOut && fadeOut.durSec >= CROSSFADE_MIN_OVERLAP_SEC && fadeOut.startSec > effectiveStartTl) {
    const rawFadeOutCtx = ctxNow + ((fadeOut.startSec - timelineNow) / rate);
    const fadeOutAtCtx = Math.max(rawFadeOutCtx, minNextEventCtx);
    const fadeOutDurCtx = Math.max(0.005, fadeOut.durSec / rate);
    applyCurve('out', 0.0, 1.0, fadeOutAtCtx, fadeOutDurCtx);
  }
}

export const DEFAULT_MAX_CACHED_BUFFERS = 160;
export const DEFAULT_PRELOAD_LOOKAHEAD_SEC = 45;
export const DEFAULT_PRELOAD_MAX_CLIPS = 24;
export const DEFAULT_MAX_CONCURRENT_DECODES = 3;
export const PRELOAD_THROTTLE_MS = 500;

/**
 * ConCaT-Inspired Bounded AudioBuffer LRU Cache
 * Keeps at most `maxBuffers` decoded AudioBuffer instances in memory (~30-60MB for 160 clips).
 * Pre-decodes upcoming clips with bounded concurrency and calculates leading silence automatically.
 */
export class AudioBufferLRUCache {
  constructor(maxBuffers = 160, { maxConcurrent = 3 } = {}) {
    this.maxBuffers = maxBuffers;
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || 3);
    this.cache = new Map(); // url -> { buffer, lastUsedMs, leadSkipSec }
    this.inflight = new Map();
    this.failedAt = new Map(); // url -> timestamp ms for short failure backoff
    this.controller = new AbortController();
  }

  has(url) {
    return this.cache.has(url);
  }

  get(url) {
    const entry = this.cache.get(url);
    if (entry) {
      entry.lastUsedMs = performance.now();
      return entry;
    }
    return null;
  }

  set(url, buffer, leadSkipSec = 0) {
    if (this.cache.size >= this.maxBuffers) {
      // Evict oldest unreferenced buffer
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, v] of this.cache.entries()) {
        if (v.lastUsedMs < oldestTime) {
          oldestTime = v.lastUsedMs;
          oldestKey = k;
        }
      }
      if (oldestKey !== null) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(url, {
      buffer,
      leadSkipSec,
      lastUsedMs: performance.now(),
    });
  }

  async loadAndDecode(url, audioContext, { priority = false } = {}) {
    if (!url || !audioContext) return null;
    const existing = this.get(url);
    if (existing) return existing;

    if (this.inflight.has(url)) {
      return this.inflight.get(url);
    }

    // Shared cap across playback, idle pre-warm, and variant preload callers.
    // Never start more than `maxConcurrent` (default 3) background decodes at once;
    // active playhead priority clips receive +1 urgent slot so they are never starved.
    const limit = priority ? this.maxConcurrent + 1 : this.maxConcurrent;
    if (this.inflight.size >= limit) return null;

    const lastFail = this.failedAt.get(url);
    if (lastFail && (performance.now() - lastFail) < 2000) {
      return null;
    }

    const { signal } = this.controller;
    const promise = (async () => {
      try {
        const response = await fetch(url, { cache: 'default', signal });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} loading ${url}`);
        }
        const arrayBuffer = await response.arrayBuffer();
        if (signal.aborted) return null;
        const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
        if (signal.aborted) return null;

        // Compute leading silence from decoded PCM channels
        const channels = [];
        for (let c = 0; c < audioBuffer.numberOfChannels; c++) {
          channels.push(audioBuffer.getChannelData(c));
        }
        const leadSkipSec = findLeadingSilenceFromChannels(channels, audioBuffer.sampleRate);

        this.failedAt.delete(url);
        this.set(url, audioBuffer, leadSkipSec);
        return this.get(url);
      } catch (err) {
        if (!signal.aborted) {
          this.failedAt.set(url, performance.now());
          if (err?.name !== 'AbortError') {
            console.warn('[WebAudioScheduler] loadAndDecode failed:', url, err?.message || err);
          }
        }
        return null;
      } finally {
        if (!signal.aborted) this.inflight.delete(url);
      }
    })();

    this.inflight.set(url, promise);
    return promise;
  }

  evictByUrl(url) {
    if (!url || typeof url !== 'string') return;
    const baseUrl = url.split('?')[0];
    for (const key of Array.from(this.cache.keys())) {
      if (key === url || (baseUrl && key.split('?')[0] === baseUrl)) {
        this.cache.delete(key);
      }
    }
    for (const key of Array.from(this.failedAt.keys())) {
      if (key === url || (baseUrl && key.split('?')[0] === baseUrl)) {
        this.failedAt.delete(key);
      }
    }
  }

  cancelPending() {
    this.controller.abort();
    this.controller = new AbortController();
    this.inflight.clear();
    this.failedAt.clear();
  }

  clear() {
    this.cancelPending();
    this.cache.clear();
  }

  size() {
    return this.cache.size;
  }
}

function stopScheduledNodeItem(item) {
  if (!item) return;
  try {
    item.sourceNode?.stop();
    item.sourceNode?.disconnect();
    item.gainNode?.disconnect();
  } catch (_err) {
    // Ignore stop errors on already-ended BufferSourceNodes
  }
}

function getSegmentWindowBounds(seg) {
  const start = (typeof seg?.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
    ? seg.audioStartSec
    : (typeof seg?.startSec === 'number' && !isNaN(seg.startSec) ? seg.startSec : 0);
  const rawDur = (typeof seg?.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
    ? seg.finalAudioDuration
    : ((typeof seg?.audioDurationSec === 'number' && seg.audioDurationSec > 0)
      ? seg.audioDurationSec
      : ((typeof seg?.audioEndSec === 'number' && seg.audioEndSec > start) ? (seg.audioEndSec - start) : 2.5));
  const end = (typeof seg?.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > start)
    ? seg.audioEndSec
    : (start + rawDur);
  return { start, end };
}

function collectPreloadCandidates(segments, now, lookaheadSec, maxClips, { seriesId = null, episodeId = null } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const seenUrls = new Set();
  const list = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || isSegmentMuted(seg)) continue;
    const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
    if (!rawUrl || seenUrls.has(rawUrl)) continue;
    const { start, end } = getSegmentWindowBounds(seg);
    const overlapsNow = start <= now && end >= (now - 0.1);
    const withinLookahead = start >= (now - 1) && start <= (now + lookaheadSec);
    if (!overlapsNow && !withinLookahead) continue;
    seenUrls.add(rawUrl);
    list.push({ seg, s: start, e: end, rawUrl, overlapsNow });
  }
  list.sort((a, b) => {
    if (a.overlapsNow !== b.overlapsNow) return a.overlapsNow ? -1 : 1;
    return a.s - b.s;
  });
  return Number.isFinite(maxClips) && maxClips > 0 ? list.slice(0, maxClips) : list;
}

/**
 * ConCaT-Inspired Khmer Audio Web Audio Scheduler
 * Replaces imperative 60Hz HTMLAudioElement seek loops with sample-accurate Web Audio scheduling.
 * Video timeline serves as the authoritative master clock.
 */
export class WebAudioScheduler {
  constructor({ maxCachedBuffers = DEFAULT_MAX_CACHED_BUFFERS, maxConcurrentDecodes = DEFAULT_MAX_CONCURRENT_DECODES } = {}) {
    this.ctx = null;
    this.masterGain = null;
    this.lruCache = new AudioBufferLRUCache(maxCachedBuffers, { maxConcurrent: maxConcurrentDecodes });
    this.scheduledNodes = new Map(); // segKey -> { sourceNode, gainNode, segStart, segEnd, startedAtCtx, url }
    this.pendingAutoScheduleKeys = new Set();
    this.lastVideoTime = 0;
    this.lastPlaybackRate = 1.0;
    this.lastAudioDriftMs = 0;
    this.suspendedSinceMs = null;
    this.lastMasterGainParam = null;
    this.lastMasterGainValue = null;
    this.lastPreloadMs = -Infinity;
    this.isPlaybackActive = false;
    this.lastSyncArgs = null;
    this.lastSyncPerfMs = 0;
    this.resumePromise = null;
    this.idlePrewarmToken = 0;
    this.idlePrewarmCancel = null;
  }

  isBlockedBySuspendedContext() {
    return Boolean(
      this.ctx &&
      this.ctx.state === 'suspended' &&
      this.suspendedSinceMs !== null &&
      (performance.now() - this.suspendedSinceMs) >= 450
    );
  }

  isSupported() {
    return typeof window !== 'undefined' && Boolean(window.AudioContext || window.webkitAudioContext);
  }

  requestContextResume(ctx) {
    if (!ctx || ctx.state !== 'suspended' || typeof ctx.resume !== 'function') return null;
    if (this.resumePromise) return this.resumePromise;
    const p = Promise.resolve(ctx.resume())
      .then(() => {
        this.resumePromise = null;
        if (this.isPlaybackActive && this.ctx === ctx && ctx.state === 'running' && this.lastSyncArgs) {
          this.suspendedSinceMs = null;
          const liveNow = this.estimateLiveTimelineNow();
          this.syncAtTimelineTime({ ...this.lastSyncArgs, timelineNow: liveNow });
        }
      })
      .catch(() => {
        this.resumePromise = null;
      });
    this.resumePromise = p;
    return p;
  }

  ensureContext() {
    if (this.ctx && this.ctx.state !== 'closed') {
      if (this.ctx.state === 'suspended') {
        this.requestContextResume(this.ctx);
      }
      return this.ctx;
    }
    if (!this.isSupported()) return null;
    if (!this.ctx || this.ctx.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      this.requestContextResume(this.ctx);
    }
    return this.ctx;
  }

  estimateLiveTimelineNow() {
    const liveGetter = this.lastSyncArgs?.getLiveTimelineNow;
    if (typeof liveGetter === 'function') {
      try {
        const measured = liveGetter();
        if (Number.isFinite(measured) && measured >= 0) return measured;
      } catch (_err) {
        // Fall back to clock extrapolation below
      }
    }
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const elapsedWallSec = this.lastSyncPerfMs > 0 ? Math.max(0, (nowPerf - this.lastSyncPerfMs) / 1000) : 0;
    return this.lastVideoTime + (elapsedWallSec * this.lastPlaybackRate);
  }

  setMasterVolume(volume, isMuted = false) {
    if (!this.masterGain || !this.ctx) return;
    // Allow true 0%–200% Khmer voice gain boost (matching Audio Mix slider 0.2x–2.0x)
    const target = isMuted ? 0 : Math.min(2.0, normalizeKhmerVolume(volume));
    const gainParam = this.masterGain.gain;
    if (this.lastMasterGainParam === gainParam && this.lastMasterGainValue === target) return;
    try {
      gainParam.setValueAtTime(target, this.ctx.currentTime);
      this.lastMasterGainParam = gainParam;
      this.lastMasterGainValue = target;
    } catch (_) {}
  }

  hotSwapSegmentAudio({ segmentId = null, segmentUid = null, oldAudioUrl = null, newAudioUrl = null } = {}) {
    if (oldAudioUrl) this.lruCache.evictByUrl(oldAudioUrl);
    if (newAudioUrl) this.lruCache.evictByUrl(newAudioUrl);

    const targetKeys = new Set();
    if (segmentUid !== null && segmentUid !== undefined) targetKeys.add(String(segmentUid));
    if (segmentId !== null && segmentId !== undefined) targetKeys.add(String(segmentId));
    const oldBase = typeof oldAudioUrl === 'string' ? oldAudioUrl.split('?')[0] : null;

    for (const [key, item] of Array.from(this.scheduledNodes.entries())) {
      const itemBase = typeof item?.url === 'string' ? item.url.split('?')[0] : null;
      if (targetKeys.has(key) || (oldAudioUrl && item?.url === oldAudioUrl) || (oldBase && itemBase === oldBase)) {
        stopScheduledNodeItem(item);
        this.scheduledNodes.delete(key);
      }
    }

    if (newAudioUrl && this.ctx && this.ctx.state !== 'closed') {
      void this.lruCache.loadAndDecode(newAudioUrl, this.ctx, { priority: true });
    }
  }

  cancelIdlePrewarm() {
    this.idlePrewarmToken += 1;
    if (typeof this.idlePrewarmCancel === 'function') {
      try { this.idlePrewarmCancel(); } catch (_err) {}
    }
    this.idlePrewarmCancel = null;
  }

  stopAll() {
    this.isPlaybackActive = false;
    this.lastSyncArgs = null;
    this.pendingAutoScheduleKeys.clear();
    this.cancelIdlePrewarm();
    for (const item of this.scheduledNodes.values()) {
      stopScheduledNodeItem(item);
    }
    this.scheduledNodes.clear();
    this.suspendedSinceMs = null;
  }

  /**
   * Pre-warm / pre-decode upcoming segment buffers into LRU cache.
   * Throttled to at most once per 500ms (unless force=true) and bounded to max 3 concurrent decodes.
   */
  preloadUpcoming(
    segments = [],
    now = 0,
    lookaheadSec = DEFAULT_PRELOAD_LOOKAHEAD_SEC,
    {
      seriesId = null,
      episodeId = null,
      maxClips = DEFAULT_PRELOAD_MAX_CLIPS,
      force = false,
      throttleMs = PRELOAD_THROTTLE_MS,
    } = {}
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return 0;

    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (!force && (nowPerf - this.lastPreloadMs) < throttleMs) {
      return 0;
    }
    this.lastPreloadMs = nowPerf;

    const upcoming = collectPreloadCandidates(segments, now, lookaheadSec, maxClips, { seriesId, episodeId });
    let started = 0;
    for (const { rawUrl } of upcoming) {
      if (this.lruCache.inflight.size >= this.lruCache.maxConcurrent) break;
      if (!this.lruCache.has(rawUrl) && !this.lruCache.inflight.has(rawUrl)) {
        this.lruCache.loadAndDecode(rawUrl, ctx);
        started += 1;
      }
    }
    return started;
  }

  /**
   * Priority preload on seek, click, or episode load: immediately pre-decodes the active clip
   * at `centerTime` plus the next `nextCount` (default 6) upcoming clips in bounded batches.
   */
  preloadPriorityWindow(
    segments = [],
    centerTime = 0,
    { seriesId = null, episodeId = null, nextCount = 6, lookaheadSec = DEFAULT_PRELOAD_LOOKAHEAD_SEC } = {}
  ) {
    const ctx = this.ensureContext();
    if (!ctx) return 0;
    const candidates = collectPreloadCandidates(
      segments,
      centerTime,
      Math.max(lookaheadSec, 60),
      nextCount + 1,
      { seriesId, episodeId }
    );
    const queue = candidates
      .filter(({ rawUrl }) => !this.lruCache.has(rawUrl))
      .map(({ rawUrl, overlapsNow }) => ({ rawUrl, overlapsNow }));

    if (queue.length === 0) return 0;
    this.lastPreloadMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    let cursor = 0;
    let started = 0;

    const pump = () => {
      while (cursor < queue.length && this.lruCache.inflight.size < this.lruCache.maxConcurrent) {
        const item = queue[cursor++];
        if (this.lruCache.has(item.rawUrl) || this.lruCache.inflight.has(item.rawUrl)) continue;
        const p = this.lruCache.loadAndDecode(item.rawUrl, ctx, { priority: item.overlapsNow });
        started += 1;
        if (p && typeof p.finally === 'function') {
          p.finally(() => {
            if (this.ctx === ctx && cursor < queue.length) pump();
          });
        }
      }
    };

    pump();
    return started;
  }

  /**
   * Quietly pre-warm upcoming segment buffers in small staggered idle chunks (2-3 clips per batch)
   * when paused or when an episode opens, without ever blocking the main UI thread.
   */
  scheduleIdlePrewarm(
    segments = [],
    centerTime = 0,
    {
      seriesId = null,
      episodeId = null,
      batchSize = 2,
      maxClips = DEFAULT_PRELOAD_MAX_CLIPS,
      lookaheadSec = DEFAULT_PRELOAD_LOOKAHEAD_SEC,
      shouldPause = null,
    } = {}
  ) {
    this.cancelIdlePrewarm();
    const ctx = this.ensureContext();
    if (!ctx || !Array.isArray(segments) || segments.length === 0) return;

    const token = this.idlePrewarmToken;
    const safeBatchSize = Math.max(1, Math.min(this.lruCache.maxConcurrent, Number(batchSize) || 2));
    const candidates = collectPreloadCandidates(segments, centerTime, lookaheadSec, maxClips, { seriesId, episodeId })
      .filter(({ rawUrl }) => !this.lruCache.has(rawUrl));
    if (candidates.length === 0) return;

    let cursor = 0;
    const scheduleNext = (delayMs = 80) => {
      if (token !== this.idlePrewarmToken || cursor >= candidates.length) {
        this.idlePrewarmCancel = null;
        return;
      }
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        const idleId = window.requestIdleCallback(() => runBatch(), { timeout: Math.max(250, delayMs) });
        this.idlePrewarmCancel = () => window.cancelIdleCallback?.(idleId);
      } else {
        const tid = setTimeout(() => runBatch(), delayMs);
        if (typeof tid?.unref === 'function') tid.unref();
        this.idlePrewarmCancel = () => clearTimeout(tid);
      }
    };

    const runBatch = () => {
      if (token !== this.idlePrewarmToken || !this.ctx || this.ctx.state === 'closed') return;
      if (typeof shouldPause === 'function' && shouldPause()) {
        scheduleNext(300);
        return;
      }

      const promises = [];
      let launched = 0;
      while (cursor < candidates.length && launched < safeBatchSize && this.lruCache.inflight.size < this.lruCache.maxConcurrent) {
        const { rawUrl } = candidates[cursor++];
        if (this.lruCache.has(rawUrl) || this.lruCache.inflight.has(rawUrl)) continue;
        const p = this.lruCache.loadAndDecode(rawUrl, this.ctx);
        if (p) {
          promises.push(p);
          launched += 1;
        }
      }

      if (cursor >= candidates.length) {
        this.idlePrewarmCancel = null;
        return;
      }
      if (promises.length > 0) {
        Promise.allSettled(promises).then(() => scheduleNext(120));
      } else {
        scheduleNext(200);
      }
    };

    scheduleNext(60);
  }

  /**
   * Pre-warm all voice and delivery variants for an active or inspected segment
   */
  preloadSegmentVariants(segment) {
    if (!segment) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (segment.audioUrl && !this.lruCache.has(segment.audioUrl)) {
      this.lruCache.loadAndDecode(segment.audioUrl, ctx);
    }
    if (segment.voiceAudioVariants && typeof segment.voiceAudioVariants === 'object') {
      for (const vKey of Object.keys(segment.voiceAudioVariants)) {
        const variantUrl = segment.voiceAudioVariants[vKey]?.audioUrl;
        if (variantUrl && !this.lruCache.has(variantUrl)) {
          this.lruCache.loadAndDecode(variantUrl, ctx);
        }
      }
    }
    if (segment.deliveryVariants && typeof segment.deliveryVariants === 'object') {
      for (const dKey of Object.keys(segment.deliveryVariants)) {
        const variantUrl = segment.deliveryVariants[dKey]?.audioUrl;
        if (variantUrl && !this.lruCache.has(variantUrl)) {
          this.lruCache.loadAndDecode(variantUrl, ctx);
        }
      }
    }
  }

  /**
   * Schedule a decoded AudioBuffer onto a fresh BufferSourceNode + GainNode crossfade envelope.
   * Shared by both synchronous sync ticks and async decode-completion immediate auto-scheduling.
   */
  scheduleDecodedSegmentNode({
    ctx,
    audioBuffer,
    segKey,
    segStart,
    playbackEnd,
    effectiveSegEnd,
    baseOffset,
    timelineNow,
    effectiveRate,
    segmentRate,
    segmentPlaybackRate,
    crossfadePlan,
    crossfadeSig,
    targetVol,
    playbackSignature,
    rawUrl,
  }) {
    if (!ctx || !audioBuffer || !this.masterGain) return false;
    try {
      const sourceNode = ctx.createBufferSource();
      sourceNode.buffer = audioBuffer;
      sourceNode.playbackRate.setValueAtTime(segmentPlaybackRate, ctx.currentTime);

      const gainNode = ctx.createGain();
      scheduleCrossfadeGainEnvelope(gainNode.gain, {
        ctxNow: ctx.currentTime,
        timelineNow,
        segStart,
        playbackRate: effectiveRate,
        plan: crossfadePlan,
        targetGain: targetVol,
      });

      sourceNode.connect(gainNode);
      gainNode.connect(this.masterGain);

      const timeDelta = segStart - timelineNow;
      if (timeDelta > 0) {
        const startAtCtx = ctx.currentTime + (timeDelta / effectiveRate);
        const durationLimit = Math.min(audioBuffer.duration - baseOffset, (playbackEnd - segStart) * segmentRate);
        if (durationLimit > 0.02) {
          sourceNode.start(startAtCtx, baseOffset, durationLimit);
          this.scheduledNodes.set(segKey, {
            sourceNode,
            gainNode,
            segStart,
            segEnd: playbackEnd,
            rawSegEnd: effectiveSegEnd,
            startedAtCtx: startAtCtx,
            lastResyncMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
            crossfadeSig,
            playbackSignature,
            url: rawUrl,
          });
          return true;
        }
      } else {
        const elapsedSec = timelineNow - segStart;
        const playOffset = baseOffset + elapsedSec * segmentRate;
        const remainingSec = Math.min(audioBuffer.duration - playOffset, (playbackEnd - timelineNow) * segmentRate);
        if (playOffset < audioBuffer.duration && remainingSec > 0.02) {
          sourceNode.start(ctx.currentTime, playOffset, remainingSec);
          this.scheduledNodes.set(segKey, {
            sourceNode,
            gainNode,
            segStart,
            segEnd: playbackEnd,
            rawSegEnd: effectiveSegEnd,
            startedAtCtx: ctx.currentTime - (elapsedSec / effectiveRate),
            lastResyncMs: typeof performance !== 'undefined' ? performance.now() : Date.now(),
            crossfadeSig,
            playbackSignature,
            url: rawUrl,
          });
          this.lastAudioDriftMs = 0;
          return true;
        }
      }
      sourceNode.disconnect();
      gainNode.disconnect();
      return false;
    } catch (err) {
      console.warn('[WebAudioScheduler] schedule error:', err);
      return false;
    }
  }

  /**
   * Authoritative timeline sync tick (called from RAF or video timeupdate).
   * Schedules near-future narration segments (~2.2s lookahead) with sample-accurate Web Audio timing,
   * auto-schedules late-decoded clips immediately upon decode completion, and throttles lookahead preloads.
   */
  syncAtTimelineTime({
    timelineNow = 0,
    playbackRate = 1.0,
    segments = [],
    seriesId = null,
    episodeId = null,
    htmlAudioOnlyKeys = [],
    khmerVolume = 1.0,
    isKhmerMuted = false,
    lookaheadSec = 2.2,
    getLiveTimelineNow = null,
  } = {}) {
    const ctx = this.ensureContext();
    if (!ctx) return;

    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const effectiveRate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1.0;
    this.isPlaybackActive = true;
    this.lastVideoTime = timelineNow;
    this.lastPlaybackRate = effectiveRate;
    this.lastSyncPerfMs = nowPerf;
    this.lastSyncArgs = {
      timelineNow,
      playbackRate: effectiveRate,
      segments,
      seriesId,
      episodeId,
      htmlAudioOnlyKeys,
      khmerVolume,
      isKhmerMuted,
      lookaheadSec,
      getLiveTimelineNow,
    };

    const htmlAudioOnlyKeySet = new Set(htmlAudioOnlyKeys);

    // Guard against suspended AudioContext (e.g. autoplay policy / device suspend):
    // Do NOT schedule BufferSourceNodes while ctx.currentTime is frozen at 0 (which causes
    // a silent drift-destroy thrash loop). Resume cleanly (auto-triggering sync when running)
    // and pre-decode upcoming clips in the background.
    if (ctx.state === 'suspended') {
      if (this.suspendedSinceMs === null) {
        this.suspendedSinceMs = nowPerf;
      }
      this.requestContextResume(ctx);
      this.preloadUpcoming(segments, timelineNow, DEFAULT_PRELOAD_LOOKAHEAD_SEC, { seriesId, episodeId });
      return;
    }
    this.suspendedSinceMs = null;

    // Scale lookahead and drift tolerance with playbackRate so 3x/4x frame steps (125-166ms/frame)
    // never exceed a fixed 90ms threshold and repeatedly stop/restart the same voice clip.
    const effectiveLookahead = Math.min(10, Math.max(lookaheadSec, 2.0 * effectiveRate));
    const driftThresholdSec = Math.max(0.11, 0.11 * effectiveRate);

    this.setMasterVolume(khmerVolume, isKhmerMuted);
    // masterGain already applies khmerVolume (0..2.0); per-segment gainNode applies smooth crossfade envelopes (0.0..1.0)
    const targetVol = isKhmerMuted ? 0 : 1.0;

    // Resolve active segments & actual audio durations (preferring decoded PCM buffer duration when cached)
    const activeKeyMap = new Map();
    const nearbyCrossfadeEntries = [];
    const segMetaByIdx = new Map();
    if (Array.isArray(segments)) {
      for (let idx = 0; idx < segments.length; idx++) {
        const seg = segments[idx];
        if (isSegmentMuted(seg)) continue;
        const key = String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
        const sStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
          ? seg.audioStartSec
          : (typeof seg.startSec === 'number' && !isNaN(seg.startSec) ? seg.startSec : 0);
        const sUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
        const sourceSpeed = Number(seg.audioFileSpeed || seg.appliedSpeed || 1.0);
        const requestedSpeed = (seg.speed === 'normal' || !seg.speed) ? sourceSpeed : Number(seg.speed);
        const segmentRate = getSegmentRelativePlaybackRate(requestedSpeed, sourceSpeed);
        const rawDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
          ? seg.finalAudioDuration
          : ((typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec))
            ? seg.audioDurationSec
            : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0) ? seg.audioDuration : 2.5));
        const sTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
        const rawOffset = typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset) ? seg.audioOffset : 0;
        const playbackSignature = JSON.stringify([
          rawOffset,
          sTrimmed,
          Number.isFinite(seg.audioEndSec) ? seg.audioEndSec : null,
          rawDur,
          segmentRate,
          seg.speed ?? null,
          seg.audioFileSpeed ?? null,
          seg.appliedSpeed ?? null,
          Boolean(seg.speedPending),
        ]);
        const cachedEntry = sUrl ? this.lruCache.get(sUrl) : null;
        const leadSkipSec = (cachedEntry && rawOffset === 0 && !seg.userTrimmed) ? (cachedEntry.leadSkipSec || 0) : 0;
        const baseOffset = rawOffset + leadSkipSec;

        let effectiveDur = rawDur;
        let sEnd = sStart + rawDur;
        if (sTrimmed && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > sStart) {
          sEnd = seg.audioEndSec;
          effectiveDur = Math.max(0.05, sEnd - sStart);
        } else if (!(typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0) &&
            cachedEntry && cachedEntry.buffer && Number.isFinite(cachedEntry.buffer.duration) && cachedEntry.buffer.duration > baseOffset + 0.02) {
          effectiveDur = Math.max(0.05, (cachedEntry.buffer.duration - baseOffset) / segmentRate);
          sEnd = sStart + effectiveDur;
        }

        activeKeyMap.set(key, { segStart: sStart, segEnd: sEnd, url: sUrl, playbackSignature });
        segMetaByIdx.set(idx, {
          key,
          seg,
          segStart: sStart,
          segEnd: sEnd,
          durSec: effectiveDur,
          url: sUrl,
          cachedEntry,
          rawOffset,
          baseOffset,
          sTrimmed,
          segmentRate,
          playbackSignature,
        });

        // Include nearby clips for O(1) chronological crossfade plan calculation
        if (sStart <= (timelineNow + effectiveLookahead + 4.0) && sEnd >= (timelineNow - 6.0)) {
          nearbyCrossfadeEntries.push({
            key,
            startSec: sStart,
            endSec: sEnd,
            durSec: effectiveDur,
          });
        }
      }
    }

    const crossfadePlanMap = computeOverlapCrossfadePlan(nearbyCrossfadeEntries);

    // Cleanup finished, deleted, or moved segments
    for (const [key, item] of this.scheduledNodes.entries()) {
      const activeSeg = activeKeyMap.get(key);
      const isDeletedOrMuted = !activeSeg || !activeSeg.url;
      const itemRawEnd = item.rawSegEnd !== undefined ? item.rawSegEnd : item.segEnd;
      const isMovedOrModified = activeSeg && (
        Math.abs(activeSeg.segStart - item.segStart) > 0.025 ||
        Math.abs(activeSeg.segEnd - itemRawEnd) > 0.060 ||
        activeSeg.playbackSignature !== item.playbackSignature ||
        activeSeg.url !== item.url
      );
      const isPastOrSeeked = timelineNow > (item.segEnd + 0.15) || timelineNow < (item.segStart - (effectiveLookahead + 0.5));

      if (isDeletedOrMuted || isMovedOrModified || isPastOrSeeked) {
        stopScheduledNodeItem(item);
        this.scheduledNodes.delete(key);
      }
    }

    if (!Array.isArray(segments) || segments.length === 0) return;

    // Filter segments in active scheduling window: [timelineNow - 0.05, timelineNow + lookaheadSec]
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      if (isSegmentMuted(seg)) {
        const segKey = String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
        if (this.scheduledNodes.has(segKey)) {
          stopScheduledNodeItem(this.scheduledNodes.get(segKey));
          this.scheduledNodes.delete(segKey);
        }
        continue;
      }

      const meta = segMetaByIdx.get(idx);
      if (!meta || !meta.url) continue;

      const {
        key: segKey,
        segStart,
        segEnd: effectiveSegEnd,
        url: rawUrl,
        cachedEntry,
        rawOffset,
        baseOffset,
        sTrimmed,
        segmentRate,
        playbackSignature,
      } = meta;
      const segmentPlaybackRate = effectiveRate * segmentRate;

      if (htmlAudioOnlyKeySet.has(segKey)) {
        if (this.scheduledNodes.has(segKey)) {
          stopScheduledNodeItem(this.scheduledNodes.get(segKey));
          this.scheduledNodes.delete(segKey);
        }
        continue;
      }

      // Outside current lookahead window
      if (segStart > (timelineNow + effectiveLookahead) || effectiveSegEnd <= (timelineNow - 0.05)) {
        continue;
      }

      const crossfadePlan = crossfadePlanMap.get(segKey) || { fadeIn: null, fadeOut: null };
      // Allow clip to play smoothly through its crossfade fade-out end (never abruptly cut before overlap)
      const playbackEnd = crossfadePlan.fadeOut
        ? Math.min(effectiveSegEnd, crossfadePlan.fadeOut.endSec)
        : effectiveSegEnd;

      // Once clip has faded completely to 0% or finished playing, stop cleanly
      if (timelineNow >= playbackEnd) {
        if (this.scheduledNodes.has(segKey)) {
          stopScheduledNodeItem(this.scheduledNodes.get(segKey));
          this.scheduledNodes.delete(segKey);
        }
        continue;
      }

      const crossfadeSig = [
        crossfadePlan.fadeIn ? `${crossfadePlan.fadeIn.startSec.toFixed(3)}:${crossfadePlan.fadeIn.durSec.toFixed(3)}` : 'none',
        crossfadePlan.fadeOut ? `${crossfadePlan.fadeOut.startSec.toFixed(3)}:${crossfadePlan.fadeOut.durSec.toFixed(3)}` : 'none',
        effectiveRate.toFixed(3),
        segmentRate.toFixed(3),
        targetVol.toFixed(3),
      ].join('|');

      if (!cachedEntry) {
        // Priority decode for active/imminent clip AND immediately auto-schedule on decode completion
        // if playback is still running inside this clip's active window (zero missed clips!)
        const isImmediate = segStart <= (timelineNow + 1.5);
        const decodePromise = this.lruCache.loadAndDecode(rawUrl, ctx, { priority: isImmediate });
        if (decodePromise && typeof decodePromise.then === 'function' && !this.pendingAutoScheduleKeys.has(segKey)) {
          this.pendingAutoScheduleKeys.add(segKey);
          decodePromise.then((entry) => {
            this.pendingAutoScheduleKeys.delete(segKey);
            if (!entry?.buffer || !this.isPlaybackActive || this.ctx !== ctx || ctx.state !== 'running') return;
            if (this.scheduledNodes.has(segKey)) return;

            const liveNow = this.estimateLiveTimelineNow();
            const decodedLeadSkip = (rawOffset === 0 && !seg.userTrimmed) ? (entry.leadSkipSec || 0) : 0;
            const decodedBaseOffset = rawOffset + decodedLeadSkip;
            let decodedEnd = effectiveSegEnd;
            if (!sTrimmed && !(typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0) &&
                Number.isFinite(entry.buffer.duration) && entry.buffer.duration > decodedBaseOffset + 0.02) {
              decodedEnd = segStart + Math.max(0.05, (entry.buffer.duration - decodedBaseOffset) / segmentRate);
            }
            const hardCappedEnd = crossfadePlan.fadeOut
              ? Math.min(decodedEnd, crossfadePlan.fadeOut.endSec)
              : decodedEnd;

            if (liveNow >= (segStart - 0.1) && liveNow < (hardCappedEnd - 0.05)) {
              this.scheduleDecodedSegmentNode({
                ctx,
                audioBuffer: entry.buffer,
                segKey,
                segStart,
                playbackEnd: hardCappedEnd,
                effectiveSegEnd: decodedEnd,
                baseOffset: decodedBaseOffset,
                timelineNow: liveNow,
                effectiveRate: this.lastPlaybackRate || effectiveRate,
                segmentRate,
                segmentPlaybackRate: (this.lastPlaybackRate || effectiveRate) * segmentRate,
                crossfadePlan,
                crossfadeSig,
                targetVol,
                playbackSignature,
                rawUrl,
              });
            }
          });
        }
        continue;
      }

      const audioBuffer = cachedEntry.buffer;

      // If already scheduled, preserve running GainNode automation unless envelope/rate changed, and check drift
      if (this.scheduledNodes.has(segKey)) {
        const item = this.scheduledNodes.get(segKey);
        const itemRawEnd = item.rawSegEnd !== undefined ? item.rawSegEnd : item.segEnd;

        // If segment moved, trimmed, or URL changed, cancel old node and reschedule cleanly
        if (Math.abs(item.segStart - segStart) > 0.025 || Math.abs(itemRawEnd - effectiveSegEnd) > 0.060 || item.url !== rawUrl) {
          stopScheduledNodeItem(item);
          this.scheduledNodes.delete(segKey);
          // Fall through to schedule new BufferSourceNode below
        } else {
          if (item.sourceNode.playbackRate.value !== segmentPlaybackRate) {
            item.sourceNode.playbackRate.setValueAtTime(segmentPlaybackRate, ctx.currentTime);
          }
          if (item.crossfadeSig !== crossfadeSig) {
            try {
              scheduleCrossfadeGainEnvelope(item.gainNode.gain, {
                ctxNow: ctx.currentTime,
                timelineNow,
                segStart,
                playbackRate: effectiveRate,
                plan: crossfadePlan,
                targetGain: targetVol,
              });
              item.crossfadeSig = crossfadeSig;
              item.segEnd = playbackEnd;
            } catch (_) {}
          }

          // Measure audio drift relative to video playhead
          if (timelineNow >= segStart && timelineNow < playbackEnd) {
            const expectedPlayedSec = (timelineNow - segStart);
            const actualPlayedAudioSec = (ctx.currentTime - item.startedAtCtx) * effectiveRate;
            const driftSec = expectedPlayedSec - actualPlayedAudioSec;
            this.lastAudioDriftMs = Math.round(driftSec * 1000);

            // Rate-aware drift re-align with cooldown so 3x/4x frame steps never thrash/replay clips
            if (Math.abs(driftSec) > driftThresholdSec && (nowPerf - (item.lastResyncMs || 0)) >= 250) {
              stopScheduledNodeItem(item);
              this.scheduledNodes.delete(segKey);
              // Will re-schedule in the block below
            } else {
              continue;
            }
          } else {
            continue;
          }
        }
      }

      // Schedule new BufferSourceNode with sample-accurate GainNode crossfade automation
      this.scheduleDecodedSegmentNode({
        ctx,
        audioBuffer,
        segKey,
        segStart,
        playbackEnd,
        effectiveSegEnd,
        baseOffset,
        timelineNow,
        effectiveRate,
        segmentRate,
        segmentPlaybackRate,
        crossfadePlan,
        crossfadeSig,
        targetVol,
        playbackSignature,
        rawUrl,
      });
    }

    // Keep upcoming 45s / 24 clips smoothly pre-decoded (throttled to <= 1 call / 500ms, max 3 concurrent)
    this.preloadUpcoming(segments, timelineNow, DEFAULT_PRELOAD_LOOKAHEAD_SEC, {
      seriesId,
      episodeId,
      maxClips: DEFAULT_PRELOAD_MAX_CLIPS,
    });
  }

  getDiagnostics() {
    return {
      isSupported: this.isSupported(),
      contextState: this.ctx ? this.ctx.state : 'uninitialized',
      activeNodesCount: this.scheduledNodes.size,
      cachedBuffersCount: this.lruCache.size(),
      lastDriftMs: this.lastAudioDriftMs,
    };
  }

  destroy() {
    this.stopAll();
    this.lruCache.clear();
    if (this.ctx && this.ctx.state !== 'closed') {
      try { this.ctx.close(); } catch (_) {}
    }
    this.ctx = null;
    this.masterGain = null;
  }
}
