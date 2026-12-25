import {
  findLeadingSilenceFromChannels,
  normalizeKhmerVolume,
  resolveSegmentAudioUrl,
  resolveSegmentStartSeconds,
  getSegmentRelativePlaybackRateForSegment,
  resolveSegmentTimelineEndBound,
  buildNextSpokenSegmentStartMap,
  isSegmentVoiceSwitching,
  isStaleParentAudioFileMetadata,
} from './audioSyncUtils.js';
import { isSegmentMuted } from './canonicalSchemas.js';
import {
  resolveInnerThoughtEffectConfig,
  normalizeEffectConfigKey,
  shouldApplyRealtimeInnerThoughtReverb,
} from './voiceCacheUtils.js';
import { resolveMediaUrl } from './mediaUrls.js';

let sharedAudioContext = null;

export function getSharedAudioContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    sharedAudioContext = new AudioCtx();
  }
  return sharedAudioContext;
}

export function closeSharedAudioContext() {
  const ctx = sharedAudioContext;
  sharedAudioContext = null;
  if (!ctx || ctx.state === 'closed' || typeof ctx.close !== 'function') return null;
  return ctx.close();
}

export const INNER_THOUGHT_HIGHPASS_HZ = 220;
export const INNER_THOUGHT_LOWPASS_HZ = 5400;
export const INNER_THOUGHT_MAKEUP_GAIN = 1.3;

export function parseInnerThoughtTapParams(effectConfig = null) {
  const cfg = resolveInnerThoughtEffectConfig(effectConfig);
  const delays = String(cfg.delays || '35|75')
    .split('|')
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0);
  const decays = String(cfg.decays || '0.24|0.12')
    .split('|')
    .map((v) => Number(v));
  return {
    config: cfg,
    inGain: Number.isFinite(Number(cfg.inGain)) ? Number(cfg.inGain) : 0.88,
    outGain: Number.isFinite(Number(cfg.outGain)) ? Number(cfg.outGain) : 0.65,
    taps: (delays.length > 0 ? delays : [35, 75]).map((delayMs, idx) => ({
      delayMs,
      delaySec: Math.max(0.001, delayMs / 1000),
      decay: Number.isFinite(decays[idx]) ? Math.max(0, Math.min(1, decays[idx])) : 0.12,
    })),
  };
}

export function buildSegmentEffectSignature(seg, resolvedUrl = null) {
  if (!shouldApplyRealtimeInnerThoughtReverb(seg, resolvedUrl)) return 'clean';
  return normalizeEffectConfigKey(
    'inner_thought',
    seg?.audioEffect || 'inner_thought_reverb',
    seg?.effectConfig || null
  );
}

/**
 * Real-time Web Audio internal-monologue chain matching FFmpeg `applyInnerThoughtAudioEffect`:
 * highpass 220Hz -> lowpass 5400Hz -> dry + multi-tap 35ms/75ms delay mix -> 1.30x + limiter.
 * Safely returns null on minimal mock AudioContexts lacking BiquadFilter/Delay support.
 */
export function createInnerThoughtEffectChain(ctx, destinationNode, effectConfig = null) {
  if (
    !ctx
    || !destinationNode
    || typeof ctx.createGain !== 'function'
    || typeof ctx.createBiquadFilter !== 'function'
    || typeof ctx.createDelay !== 'function'
  ) {
    return null;
  }

  const parsed = parseInnerThoughtTapParams(effectConfig);
  const effectKey = normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', parsed.config);
  const now = Number.isFinite(ctx.currentTime) ? ctx.currentTime : 0;

  const setParam = (param, val) => {
    if (!param) return;
    if (typeof param.setValueAtTime === 'function') {
      param.setValueAtTime(val, now);
    } else {
      param.value = val;
    }
  };

  const inputGain = ctx.createGain();
  setParam(inputGain.gain, 1.0);

  const highpass = ctx.createBiquadFilter();
  highpass.type = 'highpass';
  setParam(highpass.frequency, INNER_THOUGHT_HIGHPASS_HZ);

  const lowpass = ctx.createBiquadFilter();
  lowpass.type = 'lowpass';
  setParam(lowpass.frequency, INNER_THOUGHT_LOWPASS_HZ);

  const dryGain = ctx.createGain();
  setParam(dryGain.gain, parsed.inGain);

  const wetMasterGain = ctx.createGain();
  setParam(wetMasterGain.gain, parsed.outGain);

  const outputGain = ctx.createGain();
  setParam(outputGain.gain, INNER_THOUGHT_MAKEUP_GAIN);

  let limiter = null;
  if (typeof ctx.createDynamicsCompressor === 'function') {
    limiter = ctx.createDynamicsCompressor();
    setParam(limiter.threshold, -1.0);
    setParam(limiter.knee, 3.0);
    setParam(limiter.ratio, 12.0);
    setParam(limiter.attack, 0.005);
    setParam(limiter.release, 0.05);
  }

  inputGain.connect(highpass);
  highpass.connect(lowpass);

  lowpass.connect(dryGain);
  dryGain.connect(outputGain);

  const delayNodes = [];
  const tapGains = [];
  for (const tap of parsed.taps) {
    const delayNode = ctx.createDelay(Math.max(1.0, tap.delaySec + 0.1));
    setParam(delayNode.delayTime, tap.delaySec);
    const tapGain = ctx.createGain();
    setParam(tapGain.gain, tap.decay);
    lowpass.connect(delayNode);
    delayNode.connect(tapGain);
    tapGain.connect(wetMasterGain);
    delayNodes.push(delayNode);
    tapGains.push(tapGain);
  }
  wetMasterGain.connect(outputGain);

  const tailNode = limiter || outputGain;
  if (limiter) {
    outputGain.connect(limiter);
  }
  tailNode.connect(destinationNode);

  return {
    input: inputGain,
    output: tailNode,
    highpass,
    lowpass,
    dryGain,
    wetMasterGain,
    outputGain,
    limiter,
    delayNodes,
    tapGains,
    effectConfig: parsed.config,
    effectKey,
    disconnect() {
      const nodes = [inputGain, highpass, lowpass, dryGain, wetMasterGain, outputGain, limiter, ...delayNodes, ...tapGains];
      for (const n of nodes) {
        if (!n || typeof n.disconnect !== 'function') continue;
        try { n.disconnect(); } catch (_err) { }
      }
    },
  };
}

/**
 * Route an HTMLAudioElement through a shared AudioContext for 0ms real-time inner-thought reverb.
 * Guards against double createMediaElementSource() and avoids capturing suspended contexts cleanly.
 */
export function syncMediaElementInnerThoughtEffect(el, {
  ctx,
  stateMap,
  enableReverb = false,
  effectConfig = null,
  targetVolume = 1.0,
  muted = false,
  onlyWhenRunning = true,
} = {}) {
  if (!el || !stateMap) return false;
  let state = stateMap.get(el);
  const nextGain = muted ? 0 : Math.max(0, Math.min(3.0, Number(targetVolume) || 0));
  const needsBoost = !muted && nextGain > 1.001;

  if (!state) {
    if (!enableReverb && !needsBoost) return false;
    if (!ctx || ctx.state === 'closed' || typeof ctx.createMediaElementSource !== 'function') return false;
    if (onlyWhenRunning && ctx.state !== 'running') return false;
    try {
      const sourceNode = ctx.createMediaElementSource(el);
      const routeGain = ctx.createGain();
      sourceNode.connect(routeGain);
      state = {
        ctx,
        sourceNode,
        routeGain,
        limiter: null,
        effectChain: null,
        effectKey: null,
        connectedDirect: false,
      };
      stateMap.set(el, state);
    } catch (_err) {
      return false;
    }
  }

  if (!state.ctx || state.ctx.state === 'closed') return false;
  const activeCtx = state.ctx;
  try {
    if (typeof state.routeGain.gain.setValueAtTime === 'function') {
      state.routeGain.gain.setValueAtTime(nextGain, activeCtx.currentTime || 0);
    } else {
      state.routeGain.gain.value = nextGain;
    }
    el.muted = false;
    el.volume = 1.0;
  } catch (_err) { }

  const desiredKey = enableReverb
    ? normalizeEffectConfigKey('inner_thought', 'inner_thought_reverb', effectConfig)
    : 'clean';

  if (state.effectKey === desiredKey && (enableReverb ? state.effectChain : state.connectedDirect)) {
    return true;
  }

  try { state.routeGain.disconnect(); } catch (_err) { }
  if (state.limiter) {
    try { state.limiter.disconnect(); } catch (_err) { }
    state.limiter = null;
  }
  if (state.effectChain) {
    state.effectChain.disconnect();
    state.effectChain = null;
  }
  state.connectedDirect = false;

  if (enableReverb) {
    const chain = createInnerThoughtEffectChain(activeCtx, activeCtx.destination, effectConfig);
    if (chain) {
      state.routeGain.connect(chain.input);
      state.effectChain = chain;
      state.effectKey = desiredKey;
      return true;
    }
  }

  if (typeof activeCtx.createDynamicsCompressor === 'function') {
    try {
      const limiter = activeCtx.createDynamicsCompressor();
      limiter.threshold.value = -1.0;
      limiter.knee.value = 6.0;
      limiter.ratio.value = 20.0;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.05;
      state.routeGain.connect(limiter);
      limiter.connect(activeCtx.destination);
      state.limiter = limiter;
      state.connectedDirect = true;
      state.effectKey = 'clean';
      return true;
    } catch (_err) { }
  }

  state.routeGain.connect(activeCtx.destination);
  state.connectedDirect = true;
  state.effectKey = 'clean';
  return true;
}

export function disconnectMediaElementInnerThoughtEffect(el, stateMap) {
  if (!el || !stateMap) return;
  const state = stateMap.get(el);
  if (!state) return;
  try { state.sourceNode?.disconnect(); } catch (_err) { }
  try { state.routeGain?.disconnect(); } catch (_err) { }
  try { state.limiter?.disconnect(); } catch (_err) { }
  try { state.effectChain?.disconnect(); } catch (_err) { }
  stateMap.delete(el);
}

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
    try { gainParam.cancelScheduledValues(ctxNow); } catch (_) { }
  }

  if (safeTarget <= 0) {
    try { gainParam.setValueAtTime(0, ctxNow); } catch (_) { }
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

export const DEFAULT_MAX_CACHED_BUFFERS = 40;
export const DEFAULT_PRELOAD_LOOKAHEAD_SEC = 15;
export const DEFAULT_PRELOAD_MAX_CLIPS = 6;
export const DEFAULT_MAX_CONCURRENT_DECODES = 2;
export const PRELOAD_THROTTLE_MS = 500;

export function normalizeMediaPathBase(url) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim().split('#')[0].split('?')[0];
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).pathname;
    } catch (_err) {
      return trimmed;
    }
  }
  return trimmed;
}

export function isImmutableContentHashedAudioUrl(url) {
  const base = normalizeMediaPathBase(url);
  if (!base) return false;
  const fileName = base.split('/').pop() || '';
  return /\.mp3$/i.test(fileName) && (
    /^(?:ep_[a-z0-9_-]+_)?seg_[a-z0-9_-]+_[a-z0-9_-]+_(?:voice|thought|raw)_[a-f0-9]{8}\.mp3$/i.test(fileName) ||
    /^segment_[a-z0-9_-]+_speed_[0-9]+(?:\.[0-9]+)?_[0-9]+\.mp3$/i.test(fileName)
  );
}

/**
 * ConCaT-Inspired Bounded AudioBuffer LRU Cache
 * Keeps at most `maxBuffers` decoded AudioBuffer instances in memory.
 * Pre-decodes upcoming clips with bounded concurrency and calculates leading silence automatically.
 */
export class AudioBufferLRUCache {
  constructor(maxBuffers = DEFAULT_MAX_CACHED_BUFFERS, { maxConcurrent = DEFAULT_MAX_CONCURRENT_DECODES } = {}) {
    this.maxBuffers = Math.max(1, Number(maxBuffers) || DEFAULT_MAX_CACHED_BUFFERS);
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || DEFAULT_MAX_CONCURRENT_DECODES);
    this.cache = new Map(); // url -> { buffer, lastUsedMs, leadSkipSec }
    this.inflight = new Map();
    this.loadTokens = new Map();
    this.activeLoads = new Set();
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

    // Share the strict concurrent decode limit across all callers so Chrome's socket pool stays bounded.
    const limit = this.maxConcurrent;
    if (this.activeLoads.size >= limit) return null;

    const lastFail = this.failedAt.get(url);
    const retryDelayMs = priority ? 500 : 2000;
    if (lastFail && (performance.now() - lastFail) < retryDelayMs) {
      return null;
    }

    const globalSignal = this.controller.signal;
    const loadToken = { controller: new AbortController(), invalidated: false };
    const abortOnClear = () => loadToken.controller.abort();
    globalSignal.addEventListener('abort', abortOnClear, { once: true });
    const { signal } = loadToken.controller;
    const promise = (async () => {
      try {
        const response = await fetch(url, { cache: 'default', signal });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status} loading ${url}`);
        }
        const arrayBuffer = await response.arrayBuffer();
        if (signal.aborted || loadToken.invalidated) return null;
        const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
        if (signal.aborted || loadToken.invalidated || this.loadTokens.get(url) !== loadToken) return null;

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
        if (!signal.aborted && !loadToken.invalidated) {
          this.failedAt.set(url, performance.now());
          if (err?.name !== 'AbortError') {
            console.warn('[WebAudioScheduler] loadAndDecode failed:', url, err?.message || err);
          }
        }
        return null;
      } finally {
        globalSignal.removeEventListener('abort', abortOnClear);
        this.activeLoads.delete(loadToken);
        if (this.inflight.get(url) === promise) this.inflight.delete(url);
        if (this.loadTokens.get(url) === loadToken) this.loadTokens.delete(url);
      }
    })();

    this.loadTokens.set(url, loadToken);
    this.activeLoads.add(loadToken);
    this.inflight.set(url, promise);
    return promise;
  }

  aliasImmutableUrl(targetUrl) {
    if (!targetUrl || typeof targetUrl !== 'string') return null;
    const direct = this.get(targetUrl);
    if (direct) return direct;
    if (!isImmutableContentHashedAudioUrl(targetUrl)) return null;
    const targetBase = normalizeMediaPathBase(targetUrl);
    if (!targetBase) return null;
    for (const [cachedUrl, entry] of this.cache.entries()) {
      if (entry?.buffer && normalizeMediaPathBase(cachedUrl) === targetBase) {
        this.set(targetUrl, entry.buffer, entry.leadSkipSec || 0);
        return this.get(targetUrl);
      }
    }
    return null;
  }

  evictByUrl(url, { keepExactUrl = null } = {}) {
    if (!url || typeof url !== 'string') return;
    const resolved = resolveMediaUrl(url) || url;
    const baseUrl = url.split('?')[0];
    const resolvedBase = resolved.split('?')[0];
    const normPath = normalizeMediaPathBase(resolved);
    const matchesUrl = (key) => {
      if (keepExactUrl && key === keepExactUrl) return false;
      if (key === url || key === resolved) return true;
      const keyBase = key.split('?')[0];
      if ((baseUrl && keyBase === baseUrl) || (resolvedBase && keyBase === resolvedBase)) return true;
      return Boolean(normPath && normalizeMediaPathBase(key) === normPath);
    };
    const keys = new Set([
      ...(keepExactUrl && url === keepExactUrl ? [] : [url]),
      ...(keepExactUrl && resolved === keepExactUrl ? [] : [resolved]),
      ...Array.from(this.cache.keys()).filter(matchesUrl),
      ...Array.from(this.inflight.keys()).filter(matchesUrl),
      ...Array.from(this.failedAt.keys()).filter(matchesUrl),
      ...Array.from(this.loadTokens.keys()).filter(matchesUrl),
    ]);
    for (const key of keys) {
      const loadToken = this.loadTokens.get(key);
      if (loadToken) {
        loadToken.invalidated = true;
        loadToken.controller.abort();
      }
      this.loadTokens.delete(key);
      this.inflight.delete(key);
      this.cache.delete(key);
      this.failedAt.delete(key);
    }
  }

  cancelPending() {
    this.controller.abort();
    this.controller = new AbortController();
    this.inflight.clear();
    this.loadTokens.clear();
    this.activeLoads.clear();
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

function resolveScheduledClipWindow({
  seg,
  sStart,
  sTrimmed,
  baseOffset,
  rawDur,
  segmentRate,
  buffer,
  nextSpokenSegStart = null,
}) {
  const hasExplicitBound = resolveSegmentTimelineEndBound(seg, sStart) !== null;
  const boundEnd = hasExplicitBound
    ? resolveSegmentTimelineEndBound(seg, sStart, nextSpokenSegStart)
    : null;
  const bufferDur = (buffer && Number.isFinite(buffer.duration) && buffer.duration > baseOffset + 0.02)
    ? Math.max(0.05, (buffer.duration - baseOffset) / segmentRate)
    : null;
  const hasExplicitFinal = typeof seg.finalAudioDuration === 'number' && Number.isFinite(seg.finalAudioDuration) && seg.finalAudioDuration > 0;

  let effectiveDur;
  let isEndClamped = false;

  if (boundEnd !== null) {
    const maxByBound = Math.max(0.05, boundEnd - sStart);
    const metaOrBufferDur = sTrimmed
      ? maxByBound
      : (bufferDur ?? (hasExplicitFinal ? seg.finalAudioDuration : rawDur));
    effectiveDur = Math.min(metaOrBufferDur, maxByBound);
    const underlyingDur = bufferDur ?? (hasExplicitFinal ? seg.finalAudioDuration : rawDur);
    isEndClamped = Boolean(underlyingDur > effectiveDur + 0.015);
  } else if (sTrimmed) {
    effectiveDur = rawDur;
  } else if (!hasExplicitFinal && bufferDur !== null) {
    effectiveDur = bufferDur;
  } else {
    effectiveDur = rawDur;
  }

  return {
    effectiveDur,
    sEnd: sStart + effectiveDur,
    boundEnd,
    isEndClamped,
  };
}

function stopScheduledNodeItem(item) {
  if (!item) return;
  try {
    item.sourceNode?.stop();
    item.sourceNode?.disconnect();
    item.gainNode?.disconnect();
    item.effectChain?.disconnect();
  } catch (_err) {
    // Ignore stop errors on already-ended BufferSourceNodes
  }
}

function retireCompletedNodeItem(item) {
  if (!item) return;
  if (!item.useRealtimeReverb || !item.effectChain) {
    stopScheduledNodeItem(item);
    return;
  }
  try { item.sourceNode?.disconnect(); } catch (_err) { }
  const timer = setTimeout(() => {
    try {
      item.gainNode?.disconnect();
      item.effectChain?.disconnect();
    } catch (_err) { }
  }, 380);
  if (typeof timer?.unref === 'function') timer.unref();
}

function getSegmentWindowBounds(seg) {
  const start = resolveSegmentStartSeconds(seg, 0);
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

function isSegmentAudioOutdated(seg) {
  return Boolean(seg && (isSegmentVoiceSwitching(seg) || seg.audioOutdated === true || seg.ttsStatus === 'outdated'));
}

function collectPreloadCandidates(segments, now, lookaheadSec, maxClips, { seriesId = null, episodeId = null } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const seenUrls = new Set();
  const list = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg || isSegmentMuted(seg) || isSegmentAudioOutdated(seg)) continue;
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
    this.completedKeys = new Set(); // segKeys finished during current forward playback session
    this.lastSeekEpoch = null;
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
    this.htmlAudioOnlyKeys = new Set();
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
      this.ctx = getSharedAudioContext();
      if (!this.ctx) return null;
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
    } catch (_) { }
  }

  routeSegmentGainNode(gainNode, ctx, useRealtimeReverb = false, effectConfig = null) {
    if (!gainNode || !this.masterGain) return null;
    if (useRealtimeReverb) {
      const chain = createInnerThoughtEffectChain(ctx, this.masterGain, effectConfig);
      if (chain) {
        gainNode.connect(chain.input);
        return chain;
      }
    }
    gainNode.connect(this.masterGain);
    return null;
  }

  applyNodeEffectRouting(item, useRealtimeReverb = false, effectConfig = null, nextEffectSignature = 'clean') {
    if (!item || !item.gainNode || !this.ctx || !this.masterGain) return;
    if (item.effectSignature === nextEffectSignature) return;
    try {
      item.gainNode.disconnect();
    } catch (_err) { }
    if (item.effectChain) {
      item.effectChain.disconnect();
      item.effectChain = null;
    }
    item.effectChain = this.routeSegmentGainNode(item.gainNode, this.ctx, useRealtimeReverb, effectConfig);
    item.useRealtimeReverb = Boolean(item.effectChain);
    item.effectSignature = nextEffectSignature;
  }

  updateSegmentDelivery({
    segmentId = null,
    segmentUid = null,
    audioUrl = null,
    deliveryType = 'out_loud',
    audioEffect = null,
    effectConfig = null,
  } = {}) {
    this.lastSyncArgs = null;
    const targetKeys = new Set();
    if (segmentUid !== null && segmentUid !== undefined) targetKeys.add(String(segmentUid));
    if (segmentId !== null && segmentId !== undefined) targetKeys.add(String(segmentId));
    const resolvedAudioUrl = audioUrl ? resolveMediaUrl(audioUrl) : null;
    const urlBase = normalizeMediaPathBase(resolvedAudioUrl);

    for (const [key, item] of this.scheduledNodes.entries()) {
      const itemBase = normalizeMediaPathBase(item?.url);
      const keyMatch = targetKeys.has(key)
        || (segmentUid !== null && segmentUid !== undefined && String(item.segUid) === String(segmentUid))
        || (segmentId !== null && segmentId !== undefined && String(item.segId) === String(segmentId))
        || (urlBase && itemBase === urlBase);
      if (!keyMatch) continue;

      const segStub = { deliveryType, audioEffect, effectConfig, audioUrl: item.url || resolvedAudioUrl };
      const useRealtimeReverb = shouldApplyRealtimeInnerThoughtReverb(segStub, item.url || resolvedAudioUrl);
      const nextEffectSignature = buildSegmentEffectSignature(segStub, item.url || resolvedAudioUrl);
      this.applyNodeEffectRouting(item, useRealtimeReverb, effectConfig, nextEffectSignature);
    }
  }

  hotSwapSegmentAudio({
    segmentId = null,
    segmentUid = null,
    oldAudioUrl = null,
    newAudioUrl = null,
    deliveryOnly = false,
    audioFileUnchanged = false,
    instantCacheHit = false,
    keepIfAlreadyLoaded = false,
    deliveryType = null,
    audioEffect = null,
    effectConfig = null,
    segment = null,
  } = {}) {
    const resolvedOldUrl = oldAudioUrl ? resolveMediaUrl(oldAudioUrl) : null;
    const resolvedNewUrl = newAudioUrl ? resolveMediaUrl(newAudioUrl) : null;
    const oldBase = normalizeMediaPathBase(resolvedOldUrl);
    const newBase = normalizeMediaPathBase(resolvedNewUrl);
    const sameDryFileDeliverySwap = Boolean(
      deliveryOnly && (audioFileUnchanged || (oldBase && newBase && oldBase === newBase))
    );

    if (sameDryFileDeliverySwap) {
      this.updateSegmentDelivery({
        segmentId,
        segmentUid,
        audioUrl: resolvedNewUrl || resolvedOldUrl,
        deliveryType: deliveryType || segment?.deliveryType || 'out_loud',
        audioEffect: audioEffect ?? segment?.audioEffect ?? null,
        effectConfig: effectConfig ?? segment?.effectConfig ?? null,
      });
      return;
    }

    const isCrossVariantInstantSwitch = Boolean(
      instantCacheHit && oldBase && newBase && oldBase !== newBase && isImmutableContentHashedAudioUrl(resolvedNewUrl)
    );
    const newAlreadyLoadedOrInflight = Boolean(
      keepIfAlreadyLoaded &&
      resolvedNewUrl &&
      (this.lruCache.has(resolvedNewUrl) || this.lruCache.inflight.has(resolvedNewUrl))
    );
    const aliasedInstantEntry = isCrossVariantInstantSwitch
      ? this.lruCache.aliasImmutableUrl(resolvedNewUrl)
      : null;

    if (!isCrossVariantInstantSwitch && resolvedOldUrl) {
      this.lruCache.evictByUrl(resolvedOldUrl, {
        keepExactUrl: newAlreadyLoadedOrInflight ? resolvedNewUrl : null,
      });
    }
    if (resolvedNewUrl && !aliasedInstantEntry && !newAlreadyLoadedOrInflight) {
      this.lruCache.evictByUrl(resolvedNewUrl);
    }
    this.lastSyncArgs = null;
    this.pendingAutoScheduleKeys.clear();

    const targetKeys = new Set();
    if (segmentUid !== null && segmentUid !== undefined) targetKeys.add(String(segmentUid));
    if (segmentId !== null && segmentId !== undefined) targetKeys.add(String(segmentId));
    for (const tk of targetKeys) {
      this.completedKeys.delete(tk);
    }

    for (const [key, item] of Array.from(this.scheduledNodes.entries())) {
      const itemBase = normalizeMediaPathBase(item?.url);
      if (targetKeys.has(key) || (resolvedOldUrl && item?.url === resolvedOldUrl) || (oldBase && itemBase === oldBase)) {
        stopScheduledNodeItem(item);
        this.scheduledNodes.delete(key);
        this.completedKeys.delete(key);
      }
    }

    if (resolvedNewUrl && !this.lruCache.has(resolvedNewUrl) && !this.lruCache.inflight.has(resolvedNewUrl)) {
      this.cancelIdlePrewarm();
      const ctx = (this.ctx && this.ctx.state !== 'closed') ? this.ctx : this.ensureContext();
      if (ctx && ctx.state !== 'closed') {
        const triggerPriorityDecode = () => {
          if (this.ctx !== ctx || ctx.state === 'closed') return;
          if (this.lruCache.has(resolvedNewUrl) || this.lruCache.inflight.has(resolvedNewUrl)) return;
          void this.lruCache.loadAndDecode(resolvedNewUrl, ctx, { priority: true });
        };
        const started = this.lruCache.loadAndDecode(resolvedNewUrl, ctx, { priority: true });
        if (started === null && this.lruCache.inflight.size > 0) {
          Promise.race(this.lruCache.inflight.values()).finally(triggerPriorityDecode);
        }
      }
    }
  }

  cancelIdlePrewarm() {
    this.idlePrewarmToken += 1;
    if (typeof this.idlePrewarmCancel === 'function') {
      try { this.idlePrewarmCancel(); } catch (_err) { }
    }
    this.idlePrewarmCancel = null;
  }

  resetCompletedSegments() {
    this.completedKeys.clear();
  }

  stopAll({ preserveCompleted = false } = {}) {
    this.isPlaybackActive = false;
    this.lastSyncArgs = null;
    this.pendingAutoScheduleKeys.clear();
    this.htmlAudioOnlyKeys.clear();
    if (!preserveCompleted) {
      this.completedKeys.clear();
    }
    this.cancelIdlePrewarm();
    for (const item of this.scheduledNodes.values()) {
      stopScheduledNodeItem(item);
    }
    this.scheduledNodes.clear();
    this.suspendedSinceMs = null;
  }

  /**
   * Pre-warm / pre-decode upcoming segment buffers into LRU cache.
   * Throttled to at most once per 500ms (unless force=true) and bounded to max 2 concurrent decodes.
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
    this._latestLookaheadUrls = upcoming.map((item) => item.rawUrl).filter(Boolean);
    // Reserve 1 urgent decode slot for active playhead clips whenever playback is active.
    const bgDecodeCap = this.isPlaybackActive
      ? Math.max(1, (this.lruCache.maxConcurrent || 2) - 1)
      : (this.lruCache.maxConcurrent || 2);
    const pumpNext = () => {
      if (this._destroyed || !this.isPlaybackActive || this.ctx !== ctx) return;
      const queue = this._latestLookaheadUrls || [];
      for (const queuedUrl of queue) {
        if (this.lruCache.inflight.size >= bgDecodeCap) break;
        if (!this.lruCache.has(queuedUrl) && !this.lruCache.inflight.has(queuedUrl)) {
          const p = this.lruCache.loadAndDecode(queuedUrl, ctx);
          if (p && typeof p.finally === 'function') {
            p.finally(pumpNext);
          }
        }
      }
    };

    let started = 0;
    for (const { rawUrl } of upcoming) {
      if (this.lruCache.inflight.size >= bgDecodeCap) break;
      if (!this.lruCache.has(rawUrl) && !this.lruCache.inflight.has(rawUrl)) {
        const decodePromise = this.lruCache.loadAndDecode(rawUrl, ctx);
        if (decodePromise && typeof decodePromise.finally === 'function' && this.isPlaybackActive) {
          decodePromise.finally(pumpNext);
        }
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
    const preloadOne = (raw) => {
      if (!raw) return;
      const resolved = resolveMediaUrl(raw);
      if (resolved && !this.lruCache.has(resolved)) {
        this.lruCache.loadAndDecode(resolved, ctx);
      }
    };
    preloadOne(segment.audioUrl);
    if (segment.voiceAudioVariants && typeof segment.voiceAudioVariants === 'object') {
      for (const vKey of Object.keys(segment.voiceAudioVariants)) {
        preloadOne(segment.voiceAudioVariants[vKey]?.audioUrl);
      }
    }
    if (segment.deliveryVariants && typeof segment.deliveryVariants === 'object') {
      for (const dKey of Object.keys(segment.deliveryVariants)) {
        preloadOne(segment.deliveryVariants[dKey]?.audioUrl);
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
    useRealtimeReverb = false,
    effectConfig = null,
    effectSignature = 'clean',
    segId = null,
    segUid = null,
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
      const effectChain = this.routeSegmentGainNode(gainNode, ctx, useRealtimeReverb, effectConfig);

      const safeBaseOffset = (Number.isFinite(audioBuffer.duration) && audioBuffer.duration > 0.2 && baseOffset >= audioBuffer.duration)
        ? 0
        : Math.max(0, Number.isFinite(baseOffset) ? baseOffset : 0);

      const timeDelta = segStart - timelineNow;
      if (timeDelta > 0) {
        const startAtCtx = ctx.currentTime + (timeDelta / effectiveRate);
        const durationLimit = Math.min(audioBuffer.duration - safeBaseOffset, (playbackEnd - segStart) * segmentRate);
        if (durationLimit > 0.02) {
          sourceNode.start(startAtCtx, safeBaseOffset, durationLimit);
          this.scheduledNodes.set(segKey, {
            sourceNode,
            gainNode,
            effectChain,
            useRealtimeReverb: Boolean(effectChain),
            effectSignature,
            segId,
            segUid,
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
        const playOffset = safeBaseOffset + elapsedSec * segmentRate;
        const remainingSec = Math.min(audioBuffer.duration - playOffset, (playbackEnd - timelineNow) * segmentRate);
        if (playOffset < audioBuffer.duration && remainingSec > 0.02) {
          sourceNode.start(ctx.currentTime, playOffset, remainingSec);
          this.scheduledNodes.set(segKey, {
            sourceNode,
            gainNode,
            effectChain,
            useRealtimeReverb: Boolean(effectChain),
            effectSignature,
            segId,
            segUid,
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
      effectChain?.disconnect();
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
    preloadFallbackKeys = [],
    khmerVolume = 1.0,
    isKhmerMuted = false,
    lookaheadSec = 2.2,
    getLiveTimelineNow = null,
    nextSpokenStartMap: providedNextSpokenStartMap = null,
    seekEpoch = null,
    onSegmentScheduled = null,
  } = {}) {
    const ctx = this.ensureContext();
    if (!ctx) return;

    if (seekEpoch !== null && seekEpoch !== undefined && this.lastSeekEpoch !== seekEpoch) {
      this.lastSeekEpoch = seekEpoch;
      this.completedKeys.clear();
    }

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
      preloadFallbackKeys,
      khmerVolume,
      isKhmerMuted,
      lookaheadSec,
      getLiveTimelineNow,
      nextSpokenStartMap: providedNextSpokenStartMap,
      seekEpoch,
      onSegmentScheduled,
    };

    const htmlAudioOnlyKeySet = new Set(htmlAudioOnlyKeys);
    const preloadFallbackKeySet = new Set(preloadFallbackKeys);
    this.htmlAudioOnlyKeys = htmlAudioOnlyKeySet;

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
    const driftThresholdSec = Math.max(0.28, 0.25 * effectiveRate);

    this.setMasterVolume(khmerVolume, isKhmerMuted);
    // masterGain already applies khmerVolume (0..2.0); per-segment gainNode applies smooth crossfade envelopes (0.0..1.0)
    const targetVol = isKhmerMuted ? 0 : 1.0;

    // Resolve active segments & actual audio durations (preferring decoded PCM buffer duration when cached)
    const activeKeyMap = new Map();
    const nearbyCrossfadeEntries = [];
    const segMetaByIdx = new Map();
    let nextSpokenStartMap = providedNextSpokenStartMap;
    if (!nextSpokenStartMap) {
      if (this._cachedNextSpokenSegments === segments && this._cachedNextSpokenMap) {
        nextSpokenStartMap = this._cachedNextSpokenMap;
      } else {
        nextSpokenStartMap = buildNextSpokenSegmentStartMap(segments);
        this._cachedNextSpokenSegments = segments;
        this._cachedNextSpokenMap = nextSpokenStartMap;
      }
    }
    if (Array.isArray(segments)) {
      for (let idx = 0; idx < segments.length; idx++) {
        const seg = segments[idx];
        if (isSegmentMuted(seg) || isSegmentAudioOutdated(seg)) continue;
        const key = String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
        const sStart = resolveSegmentStartSeconds(seg, 0);
        const sUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
        const segmentRate = getSegmentRelativePlaybackRateForSegment(seg);
        const rawDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
          ? seg.finalAudioDuration
          : ((typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec))
            ? seg.audioDurationSec
            : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0) ? seg.audioDuration : 2.5));
        const sTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
        const rawOffset = typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset) ? seg.audioOffset : 0;
        const useRealtimeReverb = shouldApplyRealtimeInnerThoughtReverb(seg, sUrl);
        const effectSignature = buildSegmentEffectSignature(seg, sUrl);
        const cachedEntry = sUrl ? this.lruCache.get(sUrl) : null;
        const realBufferDur = (cachedEntry?.buffer && Number.isFinite(cachedEntry.buffer.duration) && cachedEntry.buffer.duration > 0.2)
          ? cachedEntry.buffer.duration
          : null;
        const hasStaleParentFileMeta = isStaleParentAudioFileMetadata(seg, realBufferDur);
        const effectiveTrimmed = sTrimmed && !hasStaleParentFileMeta;
        const offsetGuardDur = realBufferDur !== null
          ? realBufferDur
          : ((typeof seg.audioFileDurationSec === 'number' && Number.isFinite(seg.audioFileDurationSec) && seg.audioFileDurationSec > 0.2)
            ? seg.audioFileDurationSec
            : ((typeof seg.originalAudioDuration === 'number' && Number.isFinite(seg.originalAudioDuration) && seg.originalAudioDuration > 0.2)
              ? seg.originalAudioDuration
              : ((typeof seg.rawAudioDur === 'number' && Number.isFinite(seg.rawAudioDur) && seg.rawAudioDur > 0.2)
                ? seg.rawAudioDur
                : (sTrimmed && rawOffset > 0 ? (rawOffset + rawDur * segmentRate) : rawDur * segmentRate))));
        const guardedOffset = (hasStaleParentFileMeta || (offsetGuardDur > 0 && rawOffset >= offsetGuardDur))
          ? 0
          : Math.max(0, rawOffset);
        const leadSkipSec = (!hasStaleParentFileMeta && cachedEntry && guardedOffset === 0 && !seg.userTrimmed) ? (cachedEntry.leadSkipSec || 0) : 0;
        const baseOffset = guardedOffset + leadSkipSec;
        const nextSpokenSegStart = nextSpokenStartMap.get(seg) ?? null;

        const {
          effectiveDur,
          sEnd,
          boundEnd,
          isEndClamped,
        } = resolveScheduledClipWindow({
          seg,
          sStart,
          sTrimmed: effectiveTrimmed,
          baseOffset,
          rawDur,
          segmentRate,
          buffer: cachedEntry?.buffer || null,
          nextSpokenSegStart,
        });
        const playbackSignature = `${guardedOffset}|${effectiveTrimmed ? 1 : 0}|${Number.isFinite(seg.audioEndSec) ? seg.audioEndSec : ''}|${boundEnd ?? ''}|${rawDur}|${segmentRate}|${seg.speed ?? ''}|${seg.audioFileSpeed ?? ''}|${seg.appliedSpeed ?? ''}|${seg.speedPending ? 1 : 0}`;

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
          useRealtimeReverb,
          effectSignature,
          isEndClamped,
          nextSpokenSegStart,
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

    const crossfadePlanMap = nearbyCrossfadeEntries.length > 1
      ? computeOverlapCrossfadePlan(nearbyCrossfadeEntries)
      : null;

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
      const isPast = timelineNow > (item.segEnd + 0.15);
      const isSeekedBefore = timelineNow < (item.segStart - (effectiveLookahead + 0.5));

      if (isDeletedOrMuted || isMovedOrModified || isPast || isSeekedBefore) {
        if (isPast) {
          this.completedKeys.add(key);
        }
        stopScheduledNodeItem(item);
        this.scheduledNodes.delete(key);
      }
    }

    if (!Array.isArray(segments) || segments.length === 0) return;

    // Filter segments in active scheduling window: [timelineNow - 0.05, timelineNow + lookaheadSec]
    for (let idx = 0; idx < segments.length; idx++) {
      const seg = segments[idx];
      if (isSegmentMuted(seg) || isSegmentAudioOutdated(seg)) {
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
        useRealtimeReverb,
        effectSignature,
        isEndClamped = false,
        nextSpokenSegStart = null,
      } = meta;
      const segmentPlaybackRate = effectiveRate * segmentRate;

      if (htmlAudioOnlyKeySet.has(segKey)) {
        if (this.scheduledNodes.has(segKey)) {
          stopScheduledNodeItem(this.scheduledNodes.get(segKey));
          this.scheduledNodes.delete(segKey);
        }
        // Uncached WebAudio fallback clips still need background decode so subsequent plays
        // run at 0ms in WebAudio instead of missing the cache forever.
        if (preloadFallbackKeySet.has(segKey) && !cachedEntry && rawUrl && ctx.state !== 'closed') {
          if (!this.lruCache.aliasImmutableUrl(rawUrl)) {
            void this.lruCache.loadAndDecode(rawUrl, ctx, { priority: true });
          }
        }
        continue;
      }

      // Outside current lookahead window
      if (segStart > (timelineNow + effectiveLookahead) || effectiveSegEnd <= (timelineNow - 0.05)) {
        continue;
      }

      const rawCrossfadePlan = (crossfadePlanMap && crossfadePlanMap.get(segKey)) || { fadeIn: null, fadeOut: null };
      // Allow clip to play smoothly through its crossfade fade-out end (never abruptly cut before overlap)
      const playbackEnd = rawCrossfadePlan.fadeOut
        ? Math.min(effectiveSegEnd, rawCrossfadePlan.fadeOut.endSec)
        : effectiveSegEnd;
      const crossfadePlan = (isEndClamped && !rawCrossfadePlan.fadeOut && (playbackEnd - segStart) > 0.04)
        ? {
          ...rawCrossfadePlan,
          fadeOut: {
            startSec: Number((playbackEnd - 0.015).toFixed(3)),
            endSec: Number(playbackEnd.toFixed(3)),
            durSec: 0.015,
          },
        }
        : rawCrossfadePlan;

      // Once clip has faded completely to 0% or finished playing, retire cleanly (preserving reverb tail)
      if (timelineNow >= playbackEnd) {
        if (this.scheduledNodes.has(segKey)) {
          retireCompletedNodeItem(this.scheduledNodes.get(segKey));
          this.scheduledNodes.delete(segKey);
          this.completedKeys.add(segKey);
        }
        continue;
      }

      // Never re-trigger a segment that already completed in this forward play session
      if (this.completedKeys.has(segKey) && !this.scheduledNodes.has(segKey)) {
        continue;
      }

      const crossfadeSig = [
        crossfadePlan.fadeIn ? `${crossfadePlan.fadeIn.startSec.toFixed(3)}:${crossfadePlan.fadeIn.durSec.toFixed(3)}` : 'none',
        crossfadePlan.fadeOut ? `${crossfadePlan.fadeOut.startSec.toFixed(3)}:${crossfadePlan.fadeOut.durSec.toFixed(3)}` : 'none',
        effectiveRate.toFixed(3),
        segmentRate.toFixed(3),
        targetVol.toFixed(3),
        isEndClamped ? '1' : '0',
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
            if (!entry?.buffer || !this.isPlaybackActive || this.ctx !== ctx || ctx.state !== 'running' || this.htmlAudioOnlyKeys.has(segKey)) return;
            if (this.scheduledNodes.has(segKey) || this.completedKeys.has(segKey)) return;

            const liveNow = this.estimateLiveTimelineNow();
            const staleMetaAsync = isStaleParentAudioFileMetadata(seg, entry.buffer.duration);
            const safeRawOffset = (staleMetaAsync || (Number.isFinite(entry.buffer.duration) && entry.buffer.duration > 0.2 && rawOffset >= entry.buffer.duration))
              ? 0
              : Math.max(0, rawOffset);
            const decodedLeadSkip = (!staleMetaAsync && safeRawOffset === 0 && !seg.userTrimmed) ? (entry.leadSkipSec || 0) : 0;
            const decodedBaseOffset = safeRawOffset + decodedLeadSkip;
            const decodedWin = resolveScheduledClipWindow({
              seg,
              sStart: segStart,
              sTrimmed: sTrimmed && !staleMetaAsync,
              baseOffset: decodedBaseOffset,
              rawDur: effectiveSegEnd - segStart,
              segmentRate,
              buffer: entry.buffer,
              nextSpokenSegStart,
            });
            const decodedEnd = decodedWin.sEnd;
            const hardCappedEnd = rawCrossfadePlan.fadeOut
              ? Math.min(decodedEnd, rawCrossfadePlan.fadeOut.endSec)
              : decodedEnd;
            const asyncCrossfadePlan = (decodedWin.isEndClamped && !rawCrossfadePlan.fadeOut && (hardCappedEnd - segStart) > 0.04)
              ? {
                ...rawCrossfadePlan,
                fadeOut: {
                  startSec: Number((hardCappedEnd - 0.015).toFixed(3)),
                  endSec: Number(hardCappedEnd.toFixed(3)),
                  durSec: 0.015,
                },
              }
              : rawCrossfadePlan;

            if (liveNow >= (segStart - 0.1) && liveNow < (hardCappedEnd - 0.05)) {
              const liveUseReverb = shouldApplyRealtimeInnerThoughtReverb(seg, rawUrl);
              const liveEffectSig = buildSegmentEffectSignature(seg, rawUrl);
              const didSchedule = this.scheduleDecodedSegmentNode({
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
                crossfadePlan: asyncCrossfadePlan,
                crossfadeSig,
                targetVol,
                playbackSignature,
                rawUrl,
                useRealtimeReverb: liveUseReverb,
                effectConfig: seg.effectConfig || null,
                effectSignature: liveEffectSig,
                segId: seg.id ?? null,
                segUid: seg._uid ?? null,
              });
              if (didSchedule && typeof onSegmentScheduled === 'function') {
                onSegmentScheduled({ segKey, segId: seg.id ?? segKey, segStart, timelineNow: liveNow, url: rawUrl });
              }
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
          if (item.effectSignature !== effectSignature) {
            this.applyNodeEffectRouting(item, useRealtimeReverb, seg.effectConfig || null, effectSignature);
          }
          if (Math.abs((item.sourceNode.playbackRate.value ?? 1) - segmentPlaybackRate) > 0.001) {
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
            } catch (_) { }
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
      const wasAlreadyScheduled = this.scheduledNodes.has(segKey);
      const scheduledNow = this.scheduleDecodedSegmentNode({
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
        useRealtimeReverb,
        effectConfig: seg.effectConfig || null,
        effectSignature,
        segId: seg.id ?? null,
        segUid: seg._uid ?? null,
      });
      if (scheduledNow && !wasAlreadyScheduled && typeof onSegmentScheduled === 'function') {
        onSegmentScheduled({ segKey, segId: seg.id ?? segKey, segStart, timelineNow, url: rawUrl });
      }
    }

    // Keep the bounded upcoming window decoded without exceeding the shared decode limit.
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
    const context = this.ctx;
    const masterGain = this.masterGain;
    this.ctx = null;
    this.masterGain = null;
    try { masterGain?.disconnect(); } catch (_) { }
    // Keep the app-wide sharedAudioContext open across React StrictMode remounts and route switches;
    // closing it permanently silences any HTMLMediaElement already bound via createMediaElementSource().
    if (context && context !== sharedAudioContext && context.state !== 'closed') {
      try { context.close()?.catch(() => { }); } catch (_) { }
    }
  }
}
