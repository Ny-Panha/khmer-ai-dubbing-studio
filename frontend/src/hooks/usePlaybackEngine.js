import { useRef, useEffect, useCallback, useMemo } from 'react';
import { useVideoPlayback } from './useVideoPlayback';
import { mapSourceToTimelineTime } from '../utils/timelineUtils';

/**
 * High-frequency 60fps playback engine hook.
 * Wraps useVideoPlayback and drives a requestAnimationFrame loop over refs/subscribers
 * so playhead scrubbing and transport timecodes stay at 60fps without triggering
 * full-tree React re-renders of MediaLibrary or VoiceSettings.
 */
export function usePlaybackEngine(params) {
  const playback = useVideoPlayback(params);
  const { videoRef, videoClips, renderedVideo } = params || {};
  const { currentTime, isPlaying, duration } = playback;

  const playheadTimeRef = useRef(currentTime || 0);
  const subscribersRef = useRef(new Set());
  const rafIdRef = useRef(null);
  const videoClipsRef = useRef(videoClips);
  videoClipsRef.current = videoClips;
  const renderedVideoRef = useRef(renderedVideo);
  renderedVideoRef.current = renderedVideo;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const lastMappedIdxRef = useRef(0);
  const lastMappedTlTimeRef = useRef(0);

  const notifySubscribers = useCallback((nextTime) => {
    playheadTimeRef.current = nextTime;
    subscribersRef.current.forEach((listener) => {
      try {
        listener(nextTime);
      } catch (_) {}
    });
  }, []);

  // Keep ref synchronized when paused or seeking (never reset/fight 60fps RAF loop during active playback)
  useEffect(() => {
    if (isPlaying) return;
    if (Number.isFinite(currentTime)) {
      lastMappedTlTimeRef.current = currentTime;
      lastMappedIdxRef.current = 0;
      notifySubscribers(currentTime);
    }
  }, [currentTime, isPlaying, notifySubscribers]);

  // 60fps requestAnimationFrame loop while video is actively playing
  useEffect(() => {
    if (!isPlaying || typeof requestAnimationFrame === 'undefined') {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      return undefined;
    }

    const tick = () => {
      const v = videoRef?.current;
      if (v && !v.paused && !v.ended && !v.seeking && v.readyState >= 2) {
        const rawMediaTime = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        let nextTimelineTime = rawMediaTime;
        const clips = videoClipsRef.current;
        if (!renderedVideoRef.current && Array.isArray(clips) && clips.length > 0) {
          const curIdx = lastMappedIdxRef.current >= 0 && lastMappedIdxRef.current < clips.length
            ? lastMappedIdxRef.current
            : 0;
          const mapped = mapSourceToTimelineTime(rawMediaTime, clips, curIdx);
          if (typeof mapped === 'number' && Number.isFinite(mapped)) {
            nextTimelineTime = Math.max(lastMappedTlTimeRef.current || 0, mapped);
            lastMappedTlTimeRef.current = nextTimelineTime;
            const curC = clips[curIdx];
            if (!(curC && nextTimelineTime >= (curC.start ?? 0) - 0.005 && nextTimelineTime < (curC.end ?? 0))) {
              // O(1) forward neighbor check across contiguous clips before falling back to linear scan
              const nextC = curIdx + 1 < clips.length ? clips[curIdx + 1] : null;
              if (nextC && nextTimelineTime >= (nextC.start ?? 0) - 0.005 && nextTimelineTime < (nextC.end ?? 0)) {
                lastMappedIdxRef.current = curIdx + 1;
              } else {
                const nextIdx = clips.findIndex((c) => c && nextTimelineTime >= (c.start ?? 0) - 0.005 && nextTimelineTime < (c.end ?? 0));
                if (nextIdx !== -1) lastMappedIdxRef.current = nextIdx;
              }
            }
          } else if (Number.isFinite(lastMappedTlTimeRef.current)) {
            // Hold last valid mapped timeline time across micro-gaps instead of spiking to raw source time
            nextTimelineTime = lastMappedTlTimeRef.current;
          }
        }
        if (Math.abs(nextTimelineTime - (playheadTimeRef.current ?? -1)) >= 0.0005) {
          notifySubscribers(nextTimelineTime);
        }
      }
      rafIdRef.current = requestAnimationFrame(tick);
    };

    rafIdRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafIdRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [isPlaying, videoRef, notifySubscribers]);

  const subscribePlayhead = useCallback((listener) => {
    if (typeof listener !== 'function') return () => {};
    subscribersRef.current.add(listener);
    return () => {
      subscribersRef.current.delete(listener);
    };
  }, []);

  const rawHandleSeek = playback.handleSeek;
  const handleSeek = useCallback((time, options) => {
    if (typeof time === 'number' && Number.isFinite(time)) {
      const clamped = Math.max(0, durationRef.current > 0 ? Math.min(durationRef.current, time) : time);
      lastMappedTlTimeRef.current = clamped;
      lastMappedIdxRef.current = 0;
      notifySubscribers(clamped);
    }
    return rawHandleSeek(time, options);
  }, [rawHandleSeek, notifySubscribers]);

  return useMemo(
    () => ({
      ...playback,
      handleSeek,
      playheadTimeRef,
      subscribePlayhead,
    }),
    [playback, handleSeek, subscribePlayhead]
  );
}

