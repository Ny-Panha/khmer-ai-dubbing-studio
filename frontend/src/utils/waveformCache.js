import { parseTimeToSeconds } from './timestampUtils.js';
import { resolveSegmentAudioUrl } from './audioSyncUtils.js';

// Bounded LRU cache of real decoded waveform peaks keyed by [seriesId, episodeId, audioUrl, audioSignature].
export const decodedPeaks = new Map();
const decodedPeaksByMediaPath = new Map();
const decodedPeaksByExactPath = new Map();
const loadedEpisodes = new Map(); // `${seriesId}::${episodeId}` -> Promise<void> | true

function extractNormalizedWaveformUrl(url, { keepQuery = false } = {}) {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim().split('#')[0];
  if (!trimmed) return null;
  const stripQuery = (value) => (keepQuery ? value : value.split('?')[0]);
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return keepQuery ? `${parsed.pathname}${parsed.search}` : parsed.pathname;
    } catch (_err) {
      return stripQuery(trimmed);
    }
  }
  return stripQuery(trimmed);
}

function isContentHashedWaveformPath(pathname) {
  if (!pathname || typeof pathname !== 'string') return false;
  const fileName = pathname.split('/').pop() || '';
  return /\.mp3$/i.test(fileName) && (
    /^(?:ep_[a-z0-9_-]+_)?seg_[a-z0-9_-]+_[a-z0-9_-]+_(?:voice|thought|raw)_[a-f0-9]{8}\.mp3$/i.test(fileName) ||
    /^segment_[a-z0-9_-]+_speed_[0-9]+(?:\.[0-9]+)?_[0-9]+\.mp3$/i.test(fileName)
  );
}

function setBoundedMapEntry(map, key, val, limit = 1024) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, val);
}

function indexWaveformFallbackKeys(key, peaks) {
  if (typeof key !== 'string' || !Array.isArray(peaks) || peaks.length === 0) return;
  try {
    const parsed = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length < 3) return;
    const [seriesId, episodeId, rawUrl, sig = null] = parsed;
    if (!seriesId || !episodeId || typeof rawUrl !== 'string') return;
    const exactPath = extractNormalizedWaveformUrl(rawUrl, { keepQuery: true });
    if (exactPath) {
      setBoundedMapEntry(
        decodedPeaksByExactPath,
        JSON.stringify([seriesId, episodeId, exactPath, sig || null]),
        peaks
      );
    }
    const basePath = extractNormalizedWaveformUrl(rawUrl, { keepQuery: false });
    if (basePath && isContentHashedWaveformPath(basePath)) {
      setBoundedMapEntry(
        decodedPeaksByMediaPath,
        JSON.stringify([seriesId, episodeId, basePath]),
        peaks
      );
    }
  } catch (_err) {
    // Ignore non-JSON keys (e.g., BGM waveform keys)
  }
}

export function resolveSegAudioUrl(seg, seriesId = null, episodeId = null) {
  return resolveSegmentAudioUrl(seg, seriesId, episodeId);
}

export function waveformKey(seriesId, episodeId, seg) {
  return JSON.stringify([seriesId, episodeId, resolveSegAudioUrl(seg, seriesId, episodeId), seg?.audioSignature || null]);
}

export function storedPeaks(seg) {
  if (!seg) return null;
  return [seg.peaks, seg.peaks?.peaks, seg.waveform, seg.waveform?.peaks]
    .find((peaks) => Array.isArray(peaks) && peaks.length > 0) || null;
}

export function getCachedWaveformPeaks(seriesId, episodeId, seg) {
  const inline = storedPeaks(seg);
  if (inline) return inline;
  const key = waveformKey(seriesId, episodeId, seg);
  const exact = decodedPeaks.get(key);
  if (exact) return exact;
  const resolvedUrl = resolveSegAudioUrl(seg, seriesId, episodeId);
  if (!resolvedUrl) return undefined;
  const exactPath = extractNormalizedWaveformUrl(resolvedUrl, { keepQuery: true });
  if (exactPath) {
    const originAgnosticHit = decodedPeaksByExactPath.get(
      JSON.stringify([seriesId, episodeId, exactPath, seg?.audioSignature || null])
    );
    if (originAgnosticHit) return originAgnosticHit;
  }
  const basePath = extractNormalizedWaveformUrl(resolvedUrl, { keepQuery: false });
  if (basePath && isContentHashedWaveformPath(basePath)) {
    const immutableHit = decodedPeaksByMediaPath.get(
      JSON.stringify([seriesId, episodeId, basePath])
    );
    if (immutableHit) return immutableHit;
  }
  return undefined;
}

function setBoundedPeak(key, peaks) {
  setBoundedMapEntry(decodedPeaks, key, peaks, 1024);
  indexWaveformFallbackKeys(key, peaks);
}

export function measurePeaks(buffer, maxBins = 128) {
  const len = Math.max(1, Math.min(maxBins, buffer.length));
  const bins = new Array(len).fill(0);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const samples = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      const start = Math.floor((i * samples.length) / len);
      const end = Math.floor(((i + 1) * samples.length) / len);
      let peak = 0;
      for (let j = start; j < end; j++) {
        const abs = Math.abs(samples[j]);
        if (abs > peak) peak = abs;
      }
      const pct = Math.min(100, Math.round(peak * 100));
      const quantized = peak > 0.002 && pct === 0 ? 1 : pct;
      if (quantized > bins[i]) bins[i] = quantized;
    }
  }
  return bins;
}

let sharedDecodeCtx = null;
function getDecodeContext() {
  if (typeof window === 'undefined') return null;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!OfflineCtx) return null;
  if (!sharedDecodeCtx) sharedDecodeCtx = new OfflineCtx(1, 1, 24000);
  return sharedDecodeCtx;
}

export async function loadEpisodeWaveformPeaks(seriesId, episodeId, signal) {
  if (!seriesId || !episodeId) return false;
  const epCacheKey = `${seriesId}::${episodeId}`;
  const cached = loadedEpisodes.get(epCacheKey);
  if (cached === true) return false;
  if (cached) {
    await cached;
    if (signal?.aborted || loadedEpisodes.get(epCacheKey) === true) return false;
    if (loadedEpisodes.get(epCacheKey) !== cached) {
      return loadEpisodeWaveformPeaks(seriesId, episodeId, signal);
    }
    return false;
  }

  let hydratedAny = false;
  const loadPromise = (async () => {
    try {
      const url = `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/waveform-peaks`;
      const res = await fetch(url, { signal, cache: 'no-store' });
      if (!res.ok) {
        loadedEpisodes.delete(epCacheKey);
        return;
      }
      const data = await res.json();
      const peaksMap = data?.peaks;
      if (peaksMap && typeof peaksMap === 'object') {
        for (const [k, vals] of Object.entries(peaksMap)) {
          if (Array.isArray(vals) && vals.length > 0 && !decodedPeaks.has(k)) {
            setBoundedPeak(k, vals);
            hydratedAny = true;
          }
        }
      }
      loadedEpisodes.set(epCacheKey, true);
      if (loadedEpisodes.size > 24) loadedEpisodes.delete(loadedEpisodes.keys().next().value);
    } catch (_) {
      loadedEpisodes.delete(epCacheKey);
    }
  })();

  loadedEpisodes.set(epCacheKey, loadPromise);
  await loadPromise;
  return hydratedAny;
}

async function persistEpisodeWaveformPeaks(seriesId, episodeId, batchMap, signal) {
  if (!seriesId || !episodeId || !batchMap || batchMap.size === 0 || signal?.aborted) return;
  try {
    const peaks = Object.fromEntries(batchMap.entries());
    await fetch(`/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/waveform-peaks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ peaks }),
      signal,
    });
  } catch (_) {}
}
function shouldPauseWaveformWork(signal, shouldPause) {
  if (signal?.aborted || shouldPause?.()) return true;
  return typeof window !== 'undefined' && Boolean(
    window.__timelineIsPlaying || window.__timelineIsActiveScrubbing
  );
}

export async function ensureWaveformPeaks({
  seriesId,
  episodeId,
  segments = [],
  visibleRange = { start: 0, end: 180 },
  signal,
  onBatchReady = null,
  maxItems = Infinity,
  concurrency = 2,
  shouldPause = null,
}) {
  if (!seriesId || !episodeId || !Array.isArray(segments) || segments.length === 0) return;
  if (shouldPauseWaveformWork(signal, shouldPause)) return;

  const hydrated = await loadEpisodeWaveformPeaks(seriesId, episodeId, signal);
  if (shouldPauseWaveformWork(signal, shouldPause)) return;
  if (hydrated) onBatchReady?.();

  const ctx = getDecodeContext();
  if (!ctx) return;

  const visibleMissing = [];
  for (let idx = 0; idx < segments.length; idx++) {
    const seg = segments[idx];
    const url = resolveSegAudioUrl(seg, seriesId, episodeId);
    if (!url || getCachedWaveformPeaks(seriesId, episodeId, seg)) continue;
    const key = waveformKey(seriesId, episodeId, seg);
    if (decodedPeaks.has(key)) continue;
    const start = seg.audioStartSec ?? seg.startSec ?? parseTimeToSeconds(seg.start, idx * 4);
    const end = seg.audioEndSec ?? seg.endSec ?? start + 3;
    if (end >= visibleRange.start && start <= visibleRange.end) {
      visibleMissing.push({ key, url });
    }
  }

  const queue = visibleMissing.slice(0, maxItems);
  if (queue.length === 0) return;

  const newlyDecoded = new Map();
  let flushTimer = null;
  const scheduleFlush = () => {
    if (flushTimer || signal?.aborted) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (!signal?.aborted) onBatchReady?.();
    }, 24);
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length && !signal?.aborted) {
      if (shouldPauseWaveformWork(signal, shouldPause)) {
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const item = queue[cursor++];
      if (!item || decodedPeaks.has(item.key)) continue;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await fetch(item.url, { signal, cache: 'force-cache', priority: 'low' });
          if (!res.ok || signal?.aborted) {
            if (attempt === 0 && !signal?.aborted) {
              await new Promise((r) => setTimeout(r, 150));
              continue;
            }
            break;
          }
          const bytes = await res.arrayBuffer();
          if (shouldPauseWaveformWork(signal, shouldPause)) return;
          const buffer = await ctx.decodeAudioData(bytes);
          if (shouldPauseWaveformWork(signal, shouldPause)) return;
          const peaks = measurePeaks(buffer);
          setBoundedPeak(item.key, peaks);
          newlyDecoded.set(item.key, peaks);
          scheduleFlush();
          break;
        } catch (_) {
          if (signal?.aborted) return;
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, () => worker());
  await Promise.all(workers);

  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (!signal?.aborted) onBatchReady?.();
  }

  if (newlyDecoded.size > 0 && !signal?.aborted) {
    void persistEpisodeWaveformPeaks(seriesId, episodeId, newlyDecoded, signal);
  }
}

export async function ensureSingleSegmentWaveformPeaks({
  seriesId,
  episodeId,
  segment,
  signal,
  onReady = null,
}) {
  if (!seriesId || !episodeId || !segment || signal?.aborted) return null;
  const cached = getCachedWaveformPeaks(seriesId, episodeId, segment);
  if (cached) {
    const exactKey = waveformKey(seriesId, episodeId, segment);
    if (!decodedPeaks.has(exactKey)) setBoundedPeak(exactKey, cached);
    onReady?.();
    return cached;
  }

  const url = resolveSegAudioUrl(segment, seriesId, episodeId);
  if (!url) return null;
  const ctx = getDecodeContext();
  if (!ctx) return null;

  const key = waveformKey(seriesId, episodeId, segment);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(url, { signal, cache: 'default' });
      if (!res.ok || signal?.aborted) {
        if (attempt === 0 && !signal?.aborted) {
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        return null;
      }
      const bytes = await res.arrayBuffer();
      if (signal?.aborted) return null;
      const buffer = await ctx.decodeAudioData(bytes);
      if (signal?.aborted) return null;
      const peaks = measurePeaks(buffer);
      setBoundedPeak(key, peaks);
      onReady?.();
      void persistEpisodeWaveformPeaks(seriesId, episodeId, new Map([[key, peaks]]), signal);
      return peaks;
    } catch (_) {
      if (signal?.aborted) return null;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }
  return null;
}

const MAX_BROWSER_DECODE_BYTES = 8 * 1024 * 1024; // Never download/decode 50-100MB raw Demucs WAVs on the main thread

export async function ensureAudioUrlPeaks({
  key,
  url,
  binCount = 240,
  signal,
  onReady = null,
  shouldPause = null,
}) {
  if (!key || !url || shouldPauseWaveformWork(signal, shouldPause)) return;
  if (decodedPeaks.has(key)) return;
  const ctx = getDecodeContext();
  if (!ctx) return;

  try {
    // Skip browser-side full-file download/decode for huge uncompressed WAV stems (e.g. 50-100MB Demucs no_vocals.wav)
    // which otherwise hog an HTTP/1.1 socket and stall the main thread during decodeAudioData.
    const cleanPath = String(url).split('?')[0].toLowerCase();
    if (cleanPath.endsWith('.wav')) {
      const headRes = await fetch(url, { method: 'HEAD', signal, priority: 'low' });
      if (shouldPauseWaveformWork(signal, shouldPause)) return;
      const contentLen = Number(headRes.headers.get('content-length') || 0);
      if (contentLen > MAX_BROWSER_DECODE_BYTES) {
        setBoundedPeak(key, []);
        return;
      }
    }
    if (shouldPauseWaveformWork(signal, shouldPause)) return;
    const res = await fetch(url, { signal, cache: 'force-cache', priority: 'low' });
    if (!res.ok || shouldPauseWaveformWork(signal, shouldPause)) return;
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > MAX_BROWSER_DECODE_BYTES) {
      try { await res.body?.cancel?.(); } catch (_) {}
      setBoundedPeak(key, []);
      return;
    }
    const bytes = await res.arrayBuffer();
    if (signal?.aborted) return;
    const buffer = await ctx.decodeAudioData(bytes);
    if (signal?.aborted) return;
    const peaks = measurePeaks(buffer, binCount);
    setBoundedPeak(key, peaks);
    onReady?.();
  } catch (_) {}
}
