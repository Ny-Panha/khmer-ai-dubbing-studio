import { useState, useEffect, useMemo } from 'react';

const idle = { status: 'idle', url: null, progress: 0, elapsedSeconds: 0, duration: 0, bytes: 0, error: null };
const readyCache = new Map();

export async function prefetchSourceProxyStatus(seriesId, episodeId, videoUrl, signal) {
  if (!seriesId || !episodeId || !videoUrl || signal?.aborted) return;
  const key = JSON.stringify([seriesId, episodeId, videoUrl]);
  if (readyCache.has(key)) return;
  try {
    const query = new URLSearchParams({ videoUrl });
    const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/source-proxy?${query}`, { signal });
    if (!res.ok || signal?.aborted) return;
    const data = await res.json();
    if (!signal?.aborted && data?.status === 'ready' && data?.url) {
      const value = { ...idle, ...data, progress: 100, elapsedSeconds: data.renderSeconds || data.elapsedSeconds || 0 };
      readyCache.delete(key);
      readyCache.set(key, value);
      if (readyCache.size > 12) readyCache.delete(readyCache.keys().next().value);
    }
  } catch (_) {}
}

export function useSourceProxy({ seriesId, episodeId, videoUrl, active = true, videoRef }) {
  const key = active && seriesId && episodeId && videoUrl ? JSON.stringify([seriesId, episodeId, videoUrl]) : null;
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!key || readyCache.has(key)) return;
    const controller = new AbortController();
    let timer;
    let firstCheck = true;
    let pendingWhilePlaying = null;
    let deferredCheckImmediate = null;

    const commitValue = (value) => {
      readyCache.delete(key);
      if (value.status === 'ready') {
        value.progress = 100;
        readyCache.set(key, value);
        if (readyCache.size > 12) readyCache.delete(readyCache.keys().next().value);
      }
      setResult({ key, value });
    };

    const check = async (immediate = false) => {
      try {
        // Never submit, poll, or hot-swap a source proxy while the video decoder is actively playing.
        if (window.__timelineIsPlaying || (videoRef?.current && !videoRef.current.paused)) {
          deferredCheckImmediate = Boolean(deferredCheckImmediate || immediate);
          timer = setTimeout(() => check(immediate), 5000);
          return;
        }
        const query = new URLSearchParams({ videoUrl });
        if (immediate) query.set('immediate', 'true');
        const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/source-proxy?${query}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (controller.signal.aborted) return;

        const value = { ...idle, ...data, elapsedSeconds: data.renderSeconds || data.elapsedSeconds || 0 };
        if (data.status === 'ready') {
          value.progress = 100;
        }

        // If playback started while this fetch was in-flight, defer applying the new proxy URL until paused
        // so active playback never mid-session hot-swaps <video src>.
        const isPlayingOnResolve = Boolean(window.__timelineIsPlaying || (videoRef?.current && !videoRef.current.paused));
        if (isPlayingOnResolve) {
          pendingWhilePlaying = value;
          if (data.status === 'missing' || data.status === 'queued' || data.status === 'transcoding' || (firstCheck && data.status === 'error')) {
            deferredCheckImmediate = data.status === 'missing' || (firstCheck && data.status === 'error');
          }
          firstCheck = false;
          return;
        }

        if (data.status === 'missing' || (firstCheck && data.status === 'error')) {
          // Don't start an encode while playing, or for episodes the user only passed through.
          timer = setTimeout(() => check(!window.__timelineIsPlaying), window.__timelineIsPlaying ? 5000 : 800);
        } else if (data.status === 'queued' || data.status === 'transcoding') {
          timer = setTimeout(() => check(), window.__timelineIsPlaying ? 5000 : 1000);
        }
        firstCheck = false;
        commitValue(value);
      } catch (err) {
        if (!controller.signal.aborted && !(window.__timelineIsPlaying || (videoRef?.current && !videoRef.current.paused))) {
          setResult({ key, value: { ...idle, status: 'error', error: err.message } });
        }
      }
    };

    const onPlaybackPaused = () => {
      if (controller.signal.aborted) return;
      if (pendingWhilePlaying) {
        const flushed = pendingWhilePlaying;
        pendingWhilePlaying = null;
        commitValue(flushed);
        if (flushed.status === 'ready') return;
      }
      if (deferredCheckImmediate !== null) {
        const imm = deferredCheckImmediate;
        deferredCheckImmediate = null;
        clearTimeout(timer);
        timer = setTimeout(() => check(imm), 200);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('timeline-playback-paused', onPlaybackPaused);
    }

    void check(false);
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('timeline-playback-paused', onPlaybackPaused);
      }
    };
  }, [key, seriesId, episodeId, videoUrl, videoRef]);

  const data = readyCache.get(key) || (result?.key === key ? result.value : idle);
  return useMemo(
    () => ({ ...data, isReady: data.status === 'ready' && Boolean(data.url) }),
    [data]
  );
}
