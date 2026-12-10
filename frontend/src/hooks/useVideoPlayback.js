import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { mapTimelineToSourceTime, mapSourceToTimelineTime, resolveForwardPlaybackTransition } from '../utils/timelineUtils';
import { isAdClip } from '../utils/timelineOps';
import { getSharedAudioContext } from '../utils/webAudioScheduler';

// Buffering is a normal media state, not a reason to move the playhead.
// Only retry an explicitly pending seek after a prolonged lack of progress.
export function shouldRecoverHungSeek(video, pendingTarget, elapsedMs, attempts) {
  return Boolean(video && !video.paused && !video.ended && video.seeking &&
    Number.isFinite(pendingTarget) && elapsedMs >= 8000 && attempts < 1);
}

/**
 * Custom hook to manage video playback state, playhead position, time update, and seeking
 */
export function useVideoPlayback({
  videoRef,
  videoClips,
  setVideoClips,
  renderedVideo,
  selectedVideo,
  episodeKey = null,
  onEpisodeEnded = null,
}) {
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRateState] = useState(() => {
    try {
      const saved = Number(localStorage.getItem('kads_player_playback_rate'));
      return [1, 2, 3, 4].includes(saved) ? saved : 1;
    } catch {
      return 1;
    }
  });
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const setPlaybackRate = useCallback((nextRate) => {
    const parsed = Number(nextRate);
    const valid = [1, 2, 3, 4].includes(parsed) ? parsed : 1;
    playbackRateRef.current = valid;
    setPlaybackRateState(valid);
    try { localStorage.setItem('kads_player_playback_rate', String(valid)); } catch (_) {}
    const v = videoRef?.current;
    if (v) {
      try { v.playbackRate = valid; } catch (_) {}
    }
  }, [videoRef]);

  useEffect(() => {
    const v = videoRef?.current;
    if (v && Math.abs((v.playbackRate || 1) - playbackRate) > 0.005) {
      try { v.playbackRate = playbackRate; } catch (_) {}
    }
  }, [playbackRate, episodeKey, renderedVideo, selectedVideo?.videoUrl, videoRef]);
  const currentTimeRef = useRef(0);
  if (!isPlaying && Number.isFinite(currentTime)) {
    currentTimeRef.current = currentTime;
  }
  const lastMappedTimelineTimeRef = useRef(0);
  if (!isPlaying && Number.isFinite(currentTime)) {
    lastMappedTimelineTimeRef.current = currentTime;
  }
  const hasSeekedRef = useRef(false);
  const intendedPlayingRef = useRef(false);
  const pendingSeekTargetRef = useRef(null);
  const nextSeekTargetRef = useRef(null);
  const pendingSeekStartedMsRef = useRef(0);
  const lastTransitionSeekMsRef = useRef(0);
  const stallRecoveryCountRef = useRef(0);
  const pausedRecoveryCountRef = useRef(0);
  const pausedSeekingSinceMsRef = useRef(0);
  const isSeekInFlightRef = useRef(false);
  const [playRequestTick, setPlayRequestTick] = useState(0);
  const prevEpisodeKeyRef = useRef(episodeKey);
  const pendingAutoPlayEpisodeRef = useRef(false);
  const endDispatchedForKeyRef = useRef(null);
  const onEpisodeEndedRef = useRef(onEpisodeEnded);
  onEpisodeEndedRef.current = onEpisodeEnded;

  const armAutoPlayNextEpisode = useCallback(() => {
    pendingAutoPlayEpisodeRef.current = true;
    endDispatchedForKeyRef.current = null;
  }, []);

  // Cleanly reset playback state on episode change so active playback or seek state never leaks across episodes
  useEffect(() => {
    if (prevEpisodeKeyRef.current === episodeKey) return;
    prevEpisodeKeyRef.current = episodeKey;
    endDispatchedForKeyRef.current = null;
    intendedPlayingRef.current = false;
    hasSeekedRef.current = false;
    pendingSeekTargetRef.current = null;
    nextSeekTargetRef.current = null;
    isSeekInFlightRef.current = false;
    lastMappedTimelineTimeRef.current = 0;
    activeClipIdxRef.current = 0;
    stallRecoveryCountRef.current = 0;
    pausedRecoveryCountRef.current = 0;
    pausedSeekingSinceMsRef.current = 0;
    const v = videoRef?.current;
    if (v && !v.paused) {
      try { v.pause(); } catch (_) {}
    }
    setIsPlaying(false);
    if (pendingAutoPlayEpisodeRef.current) {
      currentTimeRef.current = 0;
      setCurrentTime(0);
    }
  }, [episodeKey, videoRef]);

  // Duration follows the timeline (R7): when videoClips has been edited, duration equals the end of the last video clip
  const timelineDuration = useMemo(() => {
    if (renderedVideo) {
      return duration;
    }
    if (Array.isArray(videoClips) && videoClips.length > 0) {
      const maxEnd = videoClips.reduce((max, c) => Math.max(max, Number(c.end) || 0), 0);
      if (maxEnd > 0) return maxEnd;
    }
    return duration;
  }, [duration, videoClips, renderedVideo]);

  const handleLoadedMetadata = () => {
    if (videoRef?.current) {
      const v = videoRef.current;
      const targetRate = playbackRateRef.current || 1;
      if (Math.abs((v.playbackRate || 1) - targetRate) > 0.005) {
        try { v.playbackRate = targetRate; } catch (_) {}
      }
      const dur = v.duration || 0;
      if (dur > 0) {
        setDuration((prevDur) => {
          if (!prevDur || prevDur === 0 || Math.abs(prevDur - dur) > 0.5) {
            return dur;
          }
          return prevDur;
        });
        const shouldAutoPlayNext = pendingAutoPlayEpisodeRef.current;
        if (shouldAutoPlayNext) {
          pendingAutoPlayEpisodeRef.current = false;
          endDispatchedForKeyRef.current = null;
          let startSrc = 0;
          if (!renderedVideo && Array.isArray(videoClips) && videoClips.length > 0) {
            const firstPlayableIdx = videoClips.findIndex((c) => c && !c.isGap);
            const targetIdx = firstPlayableIdx >= 0 ? firstPlayableIdx : 0;
            activeClipIdxRef.current = targetIdx;
            const firstClip = videoClips[targetIdx];
            if (firstClip && Number.isFinite(firstClip.sourceStart)) {
              startSrc = Math.min(dur, Math.max(0, firstClip.sourceStart));
            }
          }
          currentTimeRef.current = 0;
          lastMappedTimelineTimeRef.current = 0;
          setCurrentTime(0);
          if (Math.abs((v.currentTime || 0) - startSrc) > 0.08) {
            hasSeekedRef.current = true;
            try { v.currentTime = startSrc; } catch (_) {}
          }
          intendedPlayingRef.current = true;
          setPlayRequestTick((t) => t + 1);
          const attemptStart = () => {
            if (!intendedPlayingRef.current || !v) return;
            v.play()
              .then(() => {
                if (intendedPlayingRef.current) setIsPlaying(true);
              })
              .catch(() => {
                const retryOnCanPlay = () => {
                  v.removeEventListener('canplay', retryOnCanPlay);
                  if (!intendedPlayingRef.current) return;
                  v.play().then(() => { if (intendedPlayingRef.current) setIsPlaying(true); }).catch(() => {
                    intendedPlayingRef.current = false;
                    setIsPlaying(false);
                  });
                };
                v.addEventListener('canplay', retryOnCanPlay, { once: true });
              });
          };
          attemptStart();
        } else {
          // If a per-episode playhead time was restored while paused before metadata loaded,
          // cue the <video> frame directly to that restored timestamp without auto-playing.
          const desiredTlTime = Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : 0;
          if (!isPlaying && desiredTlTime > 0.05) {
            let targetSrc = Math.min(dur, desiredTlTime);
            if (!renderedVideo && Array.isArray(videoClips) && videoClips.length > 0) {
              const mapping = mapTimelineToSourceTime(desiredTlTime, videoClips);
              if (mapping.inClip && Number.isFinite(mapping.sourceTime)) {
                targetSrc = Math.min(dur, Math.max(0, mapping.sourceTime));
                const targetIdx = videoClips.findIndex((c) => c.id === mapping.clip?.id);
                if (targetIdx !== -1) activeClipIdxRef.current = targetIdx;
              } else if (mapping.isGap && mapping.nextClip && Number.isFinite(mapping.nextClip.sourceStart)) {
                targetSrc = Math.min(dur, Math.max(0, mapping.nextClip.sourceStart));
              }
            }
            if (Number.isFinite(targetSrc) && Math.abs((v.currentTime || 0) - targetSrc) > 0.1) {
              hasSeekedRef.current = true;
              try {
                v.currentTime = targetSrc;
              } catch (_) {}
            }
          }
        }
        if (setVideoClips) {
          setVideoClips((prevClips) => {
            if (!prevClips || prevClips.length === 0) {
              return [
                { 
                  id: `clip-${Date.now()}`, 
                  trackId: 'video-1',
                  trackRow: 0,
                  start: 0, 
                  end: dur, 
                  sourceStart: 0, 
                  sourceEnd: dur, 
                  duration: dur,
                  name: selectedVideo?.fileName || 'Full Video',
                  videoUrl: selectedVideo?.videoUrl,
                  videoId: selectedVideo?.videoId,
                },
              ];
            }
            if (prevClips.length === 1 && (!prevClips[0].end || prevClips[0].end <= 0.1 || Math.abs(prevClips[0].end - dur) > 1.0)) {
              return [
                { 
                  ...prevClips[0],
                  trackId: 'video-1',
                  trackRow: 0,
                  start: 0, 
                  end: dur, 
                  sourceStart: 0, 
                  sourceEnd: dur, 
                  duration: dur,
                  name: prevClips[0].name || selectedVideo?.fileName || 'Full Video',
                  videoUrl: prevClips[0].videoUrl || selectedVideo?.videoUrl,
                  videoId: prevClips[0].videoId || selectedVideo?.videoId,
                },
              ];
            }
            return prevClips;
          });
        }
      }
    }
  };

  const lastStateUpdateTimeRef = useRef(0);
  const activeClipIdxRef = useRef(0);

  const handleTimeUpdate = (explicitMediaTime) => {
    if (!videoRef?.current) return;
    const v = videoRef.current;

    // While PAUSED, playback sync must NEVER move the playhead away from where the user clicked/seeked.
    // Media element timeupdate/seeked events while paused must not overwrite authoritative timeline currentTime.
    if (!isPlaying) {
      return;
    }

    const realDur = v.duration || duration || 0;
    const currentMediaTime = (typeof explicitMediaTime === 'number' && Number.isFinite(explicitMediaTime))
      ? explicitMediaTime
      : v.currentTime;

    // 1. If renderedVideo is active, linear MP4
    if (renderedVideo) {
      currentTimeRef.current = currentMediaTime;
      lastMappedTimelineTimeRef.current = currentMediaTime;
      if (v.paused) {
        setCurrentTime(currentMediaTime);
        if (isPlaying) {
          intendedPlayingRef.current = false;
          setIsPlaying(false);
        }
      }
      return;
    }

    // Check if HTML5 video has reached the physical end of file
    if (v.ended || (realDur > 0 && currentMediaTime >= realDur - 0.15)) {
      finishPlaybackAtEnd(duration > 0 ? duration : realDur);
      return;
    }

    // 2. Draft preview with multi-clip timeline
    if (!videoClips || videoClips.length === 0) {
      currentTimeRef.current = currentMediaTime;
      lastMappedTimelineTimeRef.current = currentMediaTime;
      if (v.paused) {
        setCurrentTime(currentMediaTime);
        if (isPlaying) {
          intendedPlayingRef.current = false;
          setIsPlaying(false);
        }
      }
      return;
    }

    const srcNow = currentMediaTime;

    // Stale rVFC frame guard: while a forward or user seek is in flight, ignore queued pre-seek frames
    // until mediaTime lands near/past pendingSeekTargetRef (rate-aware for 3x/4x speed).
    const activeRate = Math.max(1, Number(v.playbackRate) || 1);
    const pendingTarget = pendingSeekTargetRef.current;
    if (pendingTarget !== null && Number.isFinite(pendingTarget)) {
      const elapsedMs = performance.now() - pendingSeekStartedMsRef.current;
      const settleTol = Math.max(0.25, 0.25 * activeRate);
      if (Math.abs(srcNow - pendingTarget) <= settleTol || (srcNow >= pendingTarget && srcNow <= pendingTarget + settleTol * 2) || (!v.seeking && elapsedMs >= 250) || elapsedMs >= 1000) {
        pendingSeekTargetRef.current = null;
      } else {
        return;
      }
    }

    // Fast O(1) active clip tracking: continue from the LAST mapped playable clip (including Gaps)
    let currentClipIdx = activeClipIdxRef.current;
    if (currentClipIdx < 0 || currentClipIdx >= videoClips.length) {
      currentClipIdx = 0;
    }

    const checkClip = videoClips[currentClipIdx];
    const checkStart = Number.isFinite(checkClip?.sourceStart) ? checkClip.sourceStart : (checkClip?.start || 0);
    const checkEnd = Number.isFinite(checkClip?.sourceEnd) ? checkClip.sourceEnd : (checkClip?.end || realDur);

    if (srcNow < (checkStart - 0.04) || srcNow >= checkEnd) {
      let foundIdx = -1;
      // 1. Check forward in timeline order for next playable clip (including Gaps)
      for (let i = currentClipIdx + 1; i < videoClips.length; i++) {
        const c = videoClips[i];
        if (!c) continue;
        const sStart = Number.isFinite(c.sourceStart) ? c.sourceStart : (Number.isFinite(c.start) ? c.start : 0);
        const sEnd = Number.isFinite(c.sourceEnd) ? c.sourceEnd : (Number.isFinite(c.end) ? c.end : realDur);
        if (srcNow >= (sStart - 0.03) && srcNow < sEnd) {
          foundIdx = i;
          break;
        }
      }

      // 2. Fallback: only if seeking, search backward from currentClipIdx - 1 down to 0
      if (foundIdx === -1 && hasSeekedRef.current) {
        for (let i = currentClipIdx - 1; i >= 0; i--) {
          const c = videoClips[i];
          if (!c) continue;
          const sStart = Number.isFinite(c.sourceStart) ? c.sourceStart : (Number.isFinite(c.start) ? c.start : 0);
          const sEnd = Number.isFinite(c.sourceEnd) ? c.sourceEnd : (Number.isFinite(c.end) ? c.end : realDur);
          if (srcNow >= (sStart - 0.03) && srcNow < sEnd) {
            foundIdx = i;
            break;
          }
        }
      }

      if (foundIdx !== -1) {
        currentClipIdx = foundIdx;
        activeClipIdxRef.current = currentClipIdx;
      }
    }

    if (currentClipIdx !== -1 && videoClips[currentClipIdx]) {
      const c = videoClips[currentClipIdx];
      const sStart = Number.isFinite(c.sourceStart) ? c.sourceStart : (Number.isFinite(c.start) ? c.start : 0);
      const sEnd = Number.isFinite(c.sourceEnd) ? c.sourceEnd : (Number.isFinite(c.end) ? c.end : realDur);
      const cStart = Number.isFinite(c.start) ? c.start : 0;
      const cEnd = Number.isFinite(c.end) ? c.end : (cStart + (sEnd - sStart));

      const offset = Math.max(0, srcNow - sStart);
      let tlTime = parseFloat((cStart + offset).toFixed(3));

      // Monotonic guarantee: While isPlaying and user has not seeked, mapped timeline time must never decrease
      if (isPlaying && !hasSeekedRef.current && lastMappedTimelineTimeRef.current !== null && Number.isFinite(lastMappedTimelineTimeRef.current)) {
        if (tlTime < lastMappedTimelineTimeRef.current) {
          tlTime = lastMappedTimelineTimeRef.current;
        }
      }
      hasSeekedRef.current = false;
      currentTimeRef.current = tlTime;
      lastMappedTimelineTimeRef.current = tlTime;

      // Zero-React playback: during active playback, 60fps GPU playhead + subscribePlayhead
      // drive timecodes and playhead needle without 5Hz root App re-renders. Commit React state on pause/end/seek.
      if (v.paused) {
        setCurrentTime(tlTime);
      }

      // Handle transition to next clip (including Gap spans) or end of timeline
      if (srcNow >= sEnd - 0.03) {
        const nextClipIdx = currentClipIdx + 1;
        const nextClip = nextClipIdx < videoClips.length ? videoClips[nextClipIdx] : null;

        if (nextClip) {
          const isSourceSwitch = isAdClip(c) !== isAdClip(nextClip) ||
            (isAdClip(c) && isAdClip(nextClip) && c.videoUrl !== nextClip.videoUrl);

          if (isSourceSwitch) {
            const targetTl = Number.isFinite(nextClip.start) ? nextClip.start : cEnd;
            activeClipIdxRef.current = nextClipIdx;
            hasSeekedRef.current = true;
            lastMappedTimelineTimeRef.current = targetTl;
            pendingSeekTargetRef.current = Number.isFinite(nextClip.sourceStart) ? nextClip.sourceStart : 0;
            pendingSeekStartedMsRef.current = performance.now();
            setCurrentTime(parseFloat(targetTl.toFixed(2)));
            return;
          }

          const trans = resolveForwardPlaybackTransition(videoClips, currentClipIdx, srcNow, realDur);
          const nextSrcStart = Number.isFinite(trans.targetSrc)
            ? trans.targetSrc
            : (Number.isFinite(nextClip.sourceStart)
                ? nextClip.sourceStart
                : (Number.isFinite(nextClip.start) ? nextClip.start : 0));

          // CRITICAL INVARIANT:
          // 1. NEVER seek backward during forward playback (nextSrcStart <= srcNow)! That causes infinite loops.
          // 2. Only seek forward if next clip (including Gap) has a genuine forward jump (>0.15s in source media).
          // 3. Contiguous clips (difference <= 0.25s) flow naturally through HTML5 video decoder with zero seek/stutter.
          // 4. Never pre-advance activeClipIdxRef before srcNow actually reaches nextSrcStart/sEnd — advancing 30ms early
          //    causes offset = Math.max(0, srcNow - nextSrcStart) to jump +30ms forward and stall for 2 frames at every boundary!
          const activeRate = Number.isFinite(v.playbackRate) && v.playbackRate > 0 ? v.playbackRate : 1;
          if (nextSrcStart > srcNow + 0.15 * activeRate && !v.seeking) {
            const seekNowMs = performance.now();
            if (seekNowMs - lastTransitionSeekMsRef.current >= 120) {
              lastTransitionSeekMsRef.current = seekNowMs;
              activeClipIdxRef.current = trans.nextClipIdx >= 0 ? trans.nextClipIdx : nextClipIdx;
              hasSeekedRef.current = true;
              pendingSeekTargetRef.current = nextSrcStart;
              pendingSeekStartedMsRef.current = seekNowMs;
              v.currentTime = nextSrcStart;
            }
          } else if (nextSrcStart <= srcNow + 0.15 * activeRate && srcNow >= Math.min(sEnd, nextSrcStart) - 0.002) {
            // Contiguous clip boundary reached: advance clip index forward (handles 3x/4x overshoot past micro-gaps too)
            let advancedIdx = nextClipIdx;
            for (let j = nextClipIdx; j < videoClips.length; j++) {
              const cand = videoClips[j];
              const candEnd = Number.isFinite(cand?.sourceEnd) ? cand.sourceEnd : (cand?.end || realDur);
              advancedIdx = j;
              if (srcNow < candEnd) break;
            }
            activeClipIdxRef.current = advancedIdx;
          }
        } else {
          // Last clip reached -> STOP at the end, never loop back (and trigger Auto-Next EP if enabled)
          const trueMaxDur = Math.max(v.duration || 0, duration || 0, realDur || 0);
          if (videoClips.length === 1 && trueMaxDur > sEnd + 0.5) {
            currentTimeRef.current = srcNow;
            lastMappedTimelineTimeRef.current = srcNow;
            if (v.paused) setCurrentTime(srcNow);
          } else {
            finishPlaybackAtEnd(Number.isFinite(cEnd) ? cEnd : null);
          }
        }
      }
    } else {
      currentTimeRef.current = srcNow;
      lastMappedTimelineTimeRef.current = srcNow;
      if (v.paused) {
        setCurrentTime(srcNow);
      }
    }

    if (v.paused && isPlaying && !v.seeking) {
      intendedPlayingRef.current = false;
      setIsPlaying(false);
    }
  };

  const handleTimeUpdateRef = useRef(handleTimeUpdate);
  handleTimeUpdateRef.current = handleTimeUpdate;

  // Frame-accurate playhead loop: uses requestVideoFrameCallback when supported (Chrome, Edge, Safari, Firefox),
  // with requestAnimationFrame fallback. Frame metadata mediaTime guarantees zero-lag presentation timestamps.
  useEffect(() => {
    if (!isPlaying) return;
    const v = videoRef?.current;
    let frameCallbackId = null;
    let animId = null;
    let isActive = true;

    const onVideoFrame = (now, metadata) => {
      if (!isActive) return;
      handleTimeUpdateRef.current?.(metadata?.mediaTime);
      if (v && typeof v.requestVideoFrameCallback === 'function') {
        frameCallbackId = v.requestVideoFrameCallback(onVideoFrame);
      }
    };

    if (v && typeof v.requestVideoFrameCallback === 'function') {
      frameCallbackId = v.requestVideoFrameCallback(onVideoFrame);
    } else {
      const tick = () => {
        if (!isActive) return;
        handleTimeUpdateRef.current?.();
        animId = requestAnimationFrame(tick);
      };
      animId = requestAnimationFrame(tick);
    }

    return () => {
      isActive = false;
      if (frameCallbackId !== null && v && typeof v.cancelVideoFrameCallback === 'function') {
        v.cancelVideoFrameCallback(frameCallbackId);
      }
      if (animId !== null) {
        cancelAnimationFrame(animId);
      }
    };
  }, [isPlaying, videoRef]);

  // Keep activeClipIdxRef valid whenever videoClips changes (prevents stale clip index traps after edits)
  useEffect(() => {
    if (!Array.isArray(videoClips) || videoClips.length === 0) {
      activeClipIdxRef.current = 0;
      return;
    }
    if (activeClipIdxRef.current < 0 || activeClipIdxRef.current >= videoClips.length || !isPlaying) {
      const safeT = Number.isFinite(lastMappedTimelineTimeRef.current) ? lastMappedTimelineTimeRef.current : 0;
      const mapping = mapTimelineToSourceTime(safeT, videoClips);
      if (mapping.inClip && mapping.clipIndex >= 0) {
        activeClipIdxRef.current = mapping.clipIndex;
      } else if (mapping.isGap && mapping.nextClip) {
        const nextIdx = videoClips.findIndex((c) => c.id === mapping.nextClip.id);
        activeClipIdxRef.current = nextIdx >= 0 ? nextIdx : 0;
      } else {
        activeClipIdxRef.current = 0;
      }
    }
  }, [videoClips, isPlaying]);

  // A normal buffer underrun must be allowed to refill without a new seek.
  // A genuinely hung explicit seek gets one retry at the same target.
  useEffect(() => {
    if (renderedVideo?.isProxyPreview) return undefined;
    const v = videoRef?.current;
    if (!v) return undefined;

    let lastHealthyTime = Number.isFinite(v.currentTime) ? v.currentTime : 0;
    let stuckSinceMs = performance.now();

    const onClearSeek = () => {
      if (v.seeking) return;
      isSeekInFlightRef.current = false;
      pendingSeekTargetRef.current = null;
      pausedSeekingSinceMsRef.current = 0;
      stuckSinceMs = performance.now();
      stallRecoveryCountRef.current = 0;
      pausedRecoveryCountRef.current = 0;
      if (intendedPlayingRef.current && v.paused && !v.ended) {
        v.play().then(() => setIsPlaying(true)).catch(() => {});
      }
    };

    v.addEventListener('seeked', onClearSeek);
    v.addEventListener('canplay', onClearSeek);

    const timer = window.setInterval(() => {
      if (v.ended) return;
      const curT = Number.isFinite(v.currentTime) ? v.currentTime : 0;
      const nowMs = performance.now();

      // When paused: video is stationary.
      // Do NEVER mutate v.currentTime via watchdog timers while paused,
      // because mutating currentTime interrupts Chrome's in-buffer frame decoding
      // and aborts ongoing seeks, wedging media pipelines into stalled states.
      if (v.paused) {
        lastHealthyTime = curT;
        stuckSinceMs = nowMs;
        stallRecoveryCountRef.current = 0;
        pausedSeekingSinceMsRef.current = 0;
        pausedRecoveryCountRef.current = 0;
        return;
      }

      // Only reset stall counters when playback actually advances while readyState >= 3 and not seeking
      if (!v.seeking && v.readyState >= 3 && Math.abs(curT - lastHealthyTime) >= 0.08) {
        lastHealthyTime = curT;
        stuckSinceMs = nowMs;
        stallRecoveryCountRef.current = 0;
        pausedRecoveryCountRef.current = 0;
        pendingSeekTargetRef.current = null;
        return;
      }

      if (shouldRecoverHungSeek(v, pendingSeekTargetRef.current, nowMs - stuckSinceMs, stallRecoveryCountRef.current)) {
        stallRecoveryCountRef.current += 1;
        stuckSinceMs = nowMs;
        const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : (duration || curT + 1);
        const unfreezeTarget = Math.max(0, Math.min(maxDur, pendingSeekTargetRef.current));
        hasSeekedRef.current = true;
        pendingSeekTargetRef.current = unfreezeTarget;
        pendingSeekStartedMsRef.current = nowMs;
        try {
          v.currentTime = unfreezeTarget;
        } catch (_) {}
        try {
          const p = v.play();
          if (p && typeof p.then === 'function') {
            p.then(() => {
              if (intendedPlayingRef.current) setIsPlaying(true);
            }).catch(() => {});
          }
        } catch (_) {}
      }
    }, 250);

    return () => {
      window.clearInterval(timer);
      v.removeEventListener('seeked', onClearSeek);
      v.removeEventListener('canplay', onClearSeek);
    };
  }, [isPlaying, playRequestTick, duration, videoRef, renderedVideo?.isProxyPreview]);

  // Bi-directional synchronization between native HTML5 <video> events and React state
  useEffect(() => {
    const v = videoRef?.current;
    if (!v) return undefined;

    const onNativePlay = () => {
      intendedPlayingRef.current = true;
      setIsPlaying(true);
    };

    const onNativePause = () => {
      if (v.seeking) return;
      intendedPlayingRef.current = false;
      setIsPlaying(false);
      const rawNow = Number.isFinite(v.currentTime) ? v.currentTime : currentTimeRef.current;
      let exactTl = rawNow;
      if (!renderedVideo && Array.isArray(videoClips) && videoClips.length > 0) {
        const mapped = mapSourceToTimelineTime(rawNow, videoClips, activeClipIdxRef.current);
        if (typeof mapped === 'number' && Number.isFinite(mapped)) {
          exactTl = Math.max(lastMappedTimelineTimeRef.current || 0, mapped);
        }
      }
      if (Number.isFinite(exactTl)) {
        const rounded = parseFloat(exactTl.toFixed(2));
        currentTimeRef.current = rounded;
        lastMappedTimelineTimeRef.current = rounded;
        setCurrentTime(rounded);
      }
    };

    let drainSeekRafId = null;
    const drainNextSeek = () => {
      pausedRecoveryCountRef.current = 0;
      if (nextSeekTargetRef.current === null) {
        isSeekInFlightRef.current = false;
        return;
      }

      // Yield 1 animation frame after 'seeked' while paused so Chromium paints the freshly
      // decoded scrub frame to screen before starting the next queued seek decode.
      const dispatchQueuedSeek = () => {
        drainSeekRafId = null;
        const next = nextSeekTargetRef.current;
        nextSeekTargetRef.current = null;
        if (next !== null && Math.abs((v.currentTime || 0) - next) > 0.03) {
          isSeekInFlightRef.current = true;
          pendingSeekTargetRef.current = next;
          pendingSeekStartedMsRef.current = performance.now();
          try { v.currentTime = next; } catch (_) { isSeekInFlightRef.current = false; }
        } else {
          isSeekInFlightRef.current = false;
        }
      };

      if (v.paused && typeof requestAnimationFrame === 'function') {
        // Keep isSeekInFlightRef locked through the 1-frame paint yield so mousemove coalesces into nextSeekTargetRef
        isSeekInFlightRef.current = true;
        if (drainSeekRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(drainSeekRafId);
        }
        drainSeekRafId = requestAnimationFrame(dispatchQueuedSeek);
      } else {
        dispatchQueuedSeek();
      }
    };

    v.addEventListener('play', onNativePlay);
    v.addEventListener('pause', onNativePause);
    v.addEventListener('seeked', drainNextSeek);

    return () => {
      if (drainSeekRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(drainSeekRafId);
        drainSeekRafId = null;
      }
      v.removeEventListener('play', onNativePlay);
      v.removeEventListener('pause', onNativePause);
      v.removeEventListener('seeked', drainNextSeek);
    };
  }, [videoRef, selectedVideo?.videoUrl, renderedVideo, episodeKey, playRequestTick]);

  const handleSeek = useCallback((time, options = {}) => {
    const { skipStateCommit = false } = options || {};
    hasSeekedRef.current = true;
    stallRecoveryCountRef.current = 0;
    activeClipIdxRef.current = 0;
    const rawTime = typeof time === 'number' && Number.isFinite(time) ? time : 0;
    const realDur = videoRef?.current?.duration || 0;
    const totalDur = timelineDuration > 0 ? timelineDuration : (duration > 0 ? duration : realDur);
    const clampedTime = Math.max(0, totalDur > 0 ? Math.min(totalDur, rawTime) : rawTime);
    if (!skipStateCommit) {
      setCurrentTime(clampedTime);
    }
    currentTimeRef.current = clampedTime;
    lastMappedTimelineTimeRef.current = clampedTime;

    if (videoRef?.current) {
      let targetTime = clampedTime;
      if (renderedVideo) {
        targetTime = clampedTime;
      } else if (videoClips && videoClips.length > 0) {
        const mapping = mapTimelineToSourceTime(clampedTime, videoClips);
        if (mapping.inClip && Number.isFinite(mapping.sourceTime)) {
          targetTime = mapping.sourceTime;
          const targetIdx = videoClips.findIndex(c => c.id === mapping.clip?.id);
          if (targetIdx !== -1) {
            activeClipIdxRef.current = targetIdx;
          }
        } else if (mapping.isGap && mapping.nextClip && Number.isFinite(mapping.nextClip.sourceStart)) {
          targetTime = mapping.nextClip.sourceStart;
          const targetIdx = videoClips.findIndex(c => c.id === mapping.nextClip?.id);
          if (targetIdx !== -1) {
            activeClipIdxRef.current = targetIdx;
          }
        }
      }

      if (videoRef.current.readyState === 0) {
        return;
      }

      // Stale seek recovery: if in-flight seek takes > 1200ms, unlock
      const isSeekingStale = isSeekInFlightRef.current && (performance.now() - pendingSeekStartedMsRef.current > 1200);
      if (isSeekingStale) {
        isSeekInFlightRef.current = false;
      }

      // If video is currently seeking, coalesce seek requests:
      // Store latest requested time so the in-flight seek can finish downloading
      // its 206 byte-range chunk without being aborted prematurely.
      // Once 'seeked' fires, drainNextSeek immediately dispatches this target.
      if ((videoRef.current.seeking || isSeekInFlightRef.current) && !isSeekingStale) {
        nextSeekTargetRef.current = targetTime;
        return;
      }

      nextSeekTargetRef.current = null;
      if (Number.isFinite(targetTime) && Math.abs((videoRef.current.currentTime || 0) - targetTime) > 0.03) {
        isSeekInFlightRef.current = true;
        pendingSeekTargetRef.current = targetTime;
        pendingSeekStartedMsRef.current = performance.now();
        videoRef.current.currentTime = targetTime;
      }
    }
  }, [duration, timelineDuration, renderedVideo, videoClips, videoRef]);

  const lastPlayPauseTimeRef = useRef(0);
  const handlePlayPause = useCallback(() => {
    if (!videoRef?.current) return;
    const now = performance.now();
    if (now - lastPlayPauseTimeRef.current < 150) {
      return;
    }
    lastPlayPauseTimeRef.current = now;

    const v = videoRef.current;
    const realDur = v.duration || 0;
    const totalDur = timelineDuration > 0 ? timelineDuration : Math.max(duration > 0 ? duration : 0, realDur > 0 ? realDur : 0);

    if (v.paused) {
      intendedPlayingRef.current = true;
      stallRecoveryCountRef.current = 0;
      isSeekInFlightRef.current = false;
      try {
        const sharedCtx = getSharedAudioContext();
        if (sharedCtx && sharedCtx.state === 'suspended' && typeof sharedCtx.resume === 'function') {
          sharedCtx.resume().catch(() => {});
        }
      } catch (_) {}

      // Unified single-point play target resolution:
      // Play target priority:
      // 1. If a seek target is already queued in nextSeekTargetRef, play from it.
      // 2. Otherwise, map the current timeline currentTime to video source time.
      const curTimeVal = Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : 0;
      let playTarget = null;
      if (nextSeekTargetRef.current !== null) {
        playTarget = nextSeekTargetRef.current;
        nextSeekTargetRef.current = null;
      } else if (!renderedVideo && videoClips && videoClips.length > 0) {
        const safeNow = curTimeVal;
        const mapping = mapTimelineToSourceTime(safeNow, videoClips);
        if (mapping.inClip && Number.isFinite(mapping.sourceTime)) {
          playTarget = mapping.sourceTime;
          const targetIdx = videoClips.findIndex(c => c.id === mapping.clip?.id);
          if (targetIdx !== -1) activeClipIdxRef.current = targetIdx;
        } else if (mapping.isGap && mapping.nextClip && Number.isFinite(mapping.nextClip.sourceStart)) {
          playTarget = mapping.nextClip.sourceStart;
          const targetIdx = videoClips.findIndex(c => c.id === mapping.nextClip?.id);
          if (targetIdx !== -1) activeClipIdxRef.current = targetIdx;
        }
      }

      const seekAgeMs = pendingSeekStartedMsRef.current > 0 ? (now - pendingSeekStartedMsRef.current) : 0;
      const isHungExistingSeek = Boolean(v.seeking && seekAgeMs >= 1800);
      const alreadySeekingToTarget = !isHungExistingSeek && playTarget !== null && (
        (pendingSeekTargetRef.current !== null && Math.abs(pendingSeekTargetRef.current - playTarget) <= 0.04) ||
        (nextSeekTargetRef.current !== null && Math.abs(nextSeekTargetRef.current - playTarget) <= 0.04)
      );

      if (v.ended || (totalDur > 0 && curTimeVal >= totalDur - 0.2)) {
        handleSeek(0);
      } else if (!alreadySeekingToTarget && playTarget !== null && (isHungExistingSeek || Math.abs((v.currentTime || 0) - playTarget) > 0.04)) {
        hasSeekedRef.current = true;
        const nudgeTarget = isHungExistingSeek ? Math.min(totalDur || playTarget + 1, playTarget + 0.005) : playTarget;
        pendingSeekTargetRef.current = nudgeTarget;
        pendingSeekStartedMsRef.current = performance.now();
        isSeekInFlightRef.current = true;
        try { v.currentTime = nudgeTarget; } catch (_) {}
      }
      lastMappedTimelineTimeRef.current = curTimeVal;
      if (!v.src && !v.currentSrc) {
        intendedPlayingRef.current = false;
        return;
      }
      if (v.error) {
        try { v.load(); } catch (_) {}
      }
      setPlayRequestTick((t) => t + 1);
      const playPromise = v.play();
      if (playPromise !== undefined) {
        playPromise
          .then(() => {
            if (intendedPlayingRef.current) {
              setIsPlaying(true);
            }
          })
          .catch((e) => {
            if (e.name === 'AbortError' && intendedPlayingRef.current) {
              // Concurrent seek interrupted initial play(): retry once when seek/buffer completes
              let retried = false;
              const retryPlay = () => {
                if (retried) return;
                retried = true;
                v.removeEventListener('seeked', retryPlay);
                v.removeEventListener('canplay', retryPlay);
                if (!intendedPlayingRef.current || !v.paused || v.ended) return;
                v.play()
                  .then(() => {
                    if (intendedPlayingRef.current) setIsPlaying(true);
                  })
                  .catch(() => {
                    intendedPlayingRef.current = false;
                    setIsPlaying(false);
                  });
              };
              v.addEventListener('seeked', retryPlay, { once: true });
              v.addEventListener('canplay', retryPlay, { once: true });
              if (v.readyState >= 3 && !v.seeking) {
                window.setTimeout(retryPlay, 80);
              }
              return;
            }
            intendedPlayingRef.current = false;
            setIsPlaying(false);
            if (e.name !== 'AbortError' && e.name !== 'NotSupportedError') {
              console.error('Playback error:', e);
            }
          });
      } else {
        setIsPlaying(true);
      }
    } else {
      intendedPlayingRef.current = false;
      pendingSeekTargetRef.current = null;
      v.pause();
      setIsPlaying(false);
      // Sync exact timeline position immediately on pause so resuming Play never forces a stale backward seek
      const rawNow = Number.isFinite(v.currentTime) ? v.currentTime : currentTimeRef.current;
      let exactTl = rawNow;
      if (!renderedVideo && Array.isArray(videoClips) && videoClips.length > 0) {
        const mapped = mapSourceToTimelineTime(rawNow, videoClips, activeClipIdxRef.current);
        if (typeof mapped === 'number' && Number.isFinite(mapped)) {
          exactTl = Math.max(lastMappedTimelineTimeRef.current || 0, mapped);
        }
      }
      if (Number.isFinite(exactTl)) {
        const rounded = parseFloat(exactTl.toFixed(2));
        currentTimeRef.current = rounded;
        lastMappedTimelineTimeRef.current = rounded;
        setCurrentTime(rounded);
      }
    }
  }, [duration, timelineDuration, renderedVideo, videoClips, handleSeek, videoRef]);

  const finishPlaybackAtEnd = useCallback((endTlTime = null) => {
    intendedPlayingRef.current = false;
    pendingSeekTargetRef.current = null;
    const v = videoRef?.current;
    if (v && !v.paused) {
      try { v.pause(); } catch (_) {}
    }
    setIsPlaying(false);
    if (typeof endTlTime === 'number' && Number.isFinite(endTlTime)) {
      setCurrentTime(endTlTime);
      currentTimeRef.current = endTlTime;
      lastMappedTimelineTimeRef.current = endTlTime;
    }
    const curKey = episodeKey || '__single__';
    if (endDispatchedForKeyRef.current !== curKey) {
      endDispatchedForKeyRef.current = curKey;
      if (typeof onEpisodeEndedRef.current === 'function') {
        onEpisodeEndedRef.current();
      }
    }
  }, [episodeKey, videoRef]);

  const handleVideoEnded = useCallback(() => {
    finishPlaybackAtEnd();
  }, [finishPlaybackAtEnd]);

  return {
    currentTime,
    setCurrentTime,
    duration: timelineDuration,
    rawDuration: duration,
    setDuration,
    isPlaying,
    setIsPlaying,
    playbackRate,
    setPlaybackRate,
    handleLoadedMetadata,
    handleTimeUpdate,
    handleSeek,
    handlePlayPause,
    handleVideoEnded,
    armAutoPlayNextEpisode,
  };
}
