import { useRef, useEffect, useCallback, useMemo } from 'react';
import { useVideoPlayback } from './useVideoPlayback';
import { mapSourceToTimelineTime } from '../utils/timelineUtils';
import {
  resolveMonotonicPlayhead,
  recordMonotonicViolation,
  updateStudioPlaybackDebug,
} from '../utils/playbackEngineUtils';

/**
 * High-frequency 60fps playback engine hook.
 * Wraps useVideoPlayback and drives a requestAnimationFrame loop over refs/subscribers
 * so playhead scrubbing and transport timecodes stay at 60fps without triggering
 * full-tree React re-renders of MediaLibrary or VoiceSettings.
 */
export function usePlaybackEngine(params) {
  const { videoRef, videoClips, renderedVideo } = params || {};

  const playheadTimeRef = useRef(0);
  const subscribersRef = useRef(new Set());
  const rafIdRef = useRef(null);
  const videoClipsRef = useRef(videoClips);
  videoClipsRef.current = videoClips;
  const renderedVideoRef = useRef(renderedVideo);
  renderedVideoRef.current = renderedVideo;
  const durationRef = useRef(0);
  const lastMappedIdxRef = useRef(0);
  const lastMappedTlTimeRef = useRef(0);
  const lastSeenSeekEpochRef = useRef(0);
  const lastDebugSyncMsRef = useRef(0);

  const notifySubscribers = useCallback((nextTime) => {
    playheadTimeRef.current = nextTime;
    subscribersRef.current.forEach((listener) => {
      try {
        listener(nextTime);
      } catch (_) {}
    });
  }, []);

  const syncPlayheadFromInternalSeek = useCallback((clampedTime, nextEpoch) => {
    if (typeof nextEpoch === 'number' && Number.isFinite(nextEpoch)) {
      lastSeenSeekEpochRef.current = nextEpoch;
    }
    if (typeof clampedTime === 'number' && Number.isFinite(clampedTime)) {
      lastMappedTlTimeRef.current = clampedTime;
      lastMappedIdxRef.current = 0;
      notifySubscribers(clampedTime);
    }
  }, [notifySubscribers]);

  const playback = useVideoPlayback({
    ...(params || {}),
    onInternalSeek: syncPlayheadFromInternalSeek,
  });
  const {
    currentTime,
    currentTimeRef: playbackCurrentTimeRef,
    isPlaying,
    duration,
    seekEpochRef,
    isVideoStalledRef,
    pendingSeekTargetRef,
    decodedFramesRef,
  } = playback;
  durationRef.current = duration;

  // Keep ref synchronized when paused or seeking (never reset/fight 60fps RAF loop during active playback)
  useEffect(() => {
    if (isPlaying) return;
    if (Number.isFinite(currentTime)) {
      lastMappedTlTimeRef.current = currentTime;
      lastMappedIdxRef.current = 0;
      lastSeenSeekEpochRef.current = seekEpochRef?.current ?? lastSeenSeekEpochRef.current;
      notifySubscribers(currentTime);
    }
  }, [currentTime, isPlaying, notifySubscribers, seekEpochRef]);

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
      const curEpoch = seekEpochRef?.current ?? 0;
      if (curEpoch !== lastSeenSeekEpochRef.current) {
        lastSeenSeekEpochRef.current = curEpoch;
        const authoritativeTl = Number.isFinite(playbackCurrentTimeRef?.current)
          ? playbackCurrentTimeRef.current
          : 0;
        lastMappedTlTimeRef.current = authoritativeTl;
        lastMappedIdxRef.current = 0;
        notifySubscribers(authoritativeTl);
      }

      const v = videoRef?.current;
      if (v && !v.paused && !v.ended && !v.seeking && v.readyState >= 2 && !isVideoStalledRef?.current) {
        const rawMediaTime = Number.isFinite(v.currentTime) ? v.currentTime : 0;
        const pendingTarget = pendingSeekTargetRef?.current;
        const activeRate = Math.max(1, Number(v.playbackRate) || 1);
        const settleTol = Math.max(0.5, 0.4 * activeRate);
        const waitingForSeekLanding = pendingTarget !== null && Number.isFinite(pendingTarget) && Math.abs(rawMediaTime - pendingTarget) > settleTol;

        if (!waitingForSeekLanding) {
          let nextTimelineTime = rawMediaTime;
          const clips = videoClipsRef.current;
          if (!renderedVideoRef.current && Array.isArray(clips) && clips.length > 0) {
            const curIdx = lastMappedIdxRef.current >= 0 && lastMappedIdxRef.current < clips.length
              ? lastMappedIdxRef.current
              : 0;
            const mapped = mapSourceToTimelineTime(rawMediaTime, clips, curIdx);
            if (typeof mapped === 'number' && Number.isFinite(mapped)) {
              const mono = resolveMonotonicPlayhead({
                mappedTime: mapped,
                lastMappedTime: lastMappedTlTimeRef.current || 0,
                seekEpoch: curEpoch,
                lastSeenSeekEpoch: curEpoch,
              });
              if (mono.monotonicViolation) {
                recordMonotonicViolation({
                  prevTime: lastMappedTlTimeRef.current,
                  nextTime: mapped,
                  deltaSec: mono.deltaSec,
                  source: 'usePlaybackEngine.tick',
                  videoCurrentTime: rawMediaTime,
                  seekEpoch: curEpoch,
                });
              }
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
          } else {
            const mono = resolveMonotonicPlayhead({
              mappedTime: rawMediaTime,
              lastMappedTime: lastMappedTlTimeRef.current || 0,
              seekEpoch: curEpoch,
              lastSeenSeekEpoch: curEpoch,
            });
            if (mono.monotonicViolation) {
              recordMonotonicViolation({
                prevTime: lastMappedTlTimeRef.current,
                nextTime: rawMediaTime,
                deltaSec: mono.deltaSec,
                source: 'usePlaybackEngine.tick.linear',
                videoCurrentTime: rawMediaTime,
                seekEpoch: curEpoch,
              });
            }
            nextTimelineTime = mono.nextTime;
            lastMappedTlTimeRef.current = nextTimelineTime;
          }
          if (Math.abs(nextTimelineTime - (playheadTimeRef.current ?? -1)) >= 0.0005) {
            notifySubscribers(nextTimelineTime);
          }

          const nowMs = performance.now();
          if (nowMs - lastDebugSyncMsRef.current >= 200) {
            lastDebugSyncMsRef.current = nowMs;
            updateStudioPlaybackDebug({
              isPlaying: true,
              playheadTime: Number(nextTimelineTime.toFixed(3)),
              videoCurrentTime: Number(rawMediaTime.toFixed(3)),
              duration: Number((durationRef.current || v.duration || 0).toFixed(3)),
              seekEpoch: curEpoch,
              isVideoStalled: Boolean(isVideoStalledRef?.current),
              decodedFrames: decodedFramesRef?.current || 0,
              readyState: v.readyState,
              playbackRate: v.playbackRate || 1,
              currentSrc: v.currentSrc || v.getAttribute('src') || null,
            });
          }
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
  }, [isPlaying, videoRef, notifySubscribers, seekEpochRef, isVideoStalledRef, pendingSeekTargetRef, playbackCurrentTimeRef, decodedFramesRef]);

  const subscribePlayhead = useCallback((listener) => {
    if (typeof listener !== 'function') return () => {};
    subscribersRef.current.add(listener);
    return () => {
      subscribersRef.current.delete(listener);
    };
  }, []);

  const rawHandleSeek = playback.handleSeek;
  const handleSeek = useCallback((time, options) => {
    const res = rawHandleSeek(time, options);
    if (typeof time === 'number' && Number.isFinite(time)) {
      const clamped = Math.max(0, durationRef.current > 0 ? Math.min(durationRef.current, time) : time);
      lastMappedTlTimeRef.current = clamped;
      lastMappedIdxRef.current = 0;
      lastSeenSeekEpochRef.current = seekEpochRef?.current ?? lastSeenSeekEpochRef.current;
      notifySubscribers(clamped);
    }
    return res;
  }, [rawHandleSeek, notifySubscribers, seekEpochRef]);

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

