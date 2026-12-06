import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { parseTimeToSeconds } from '../../utils/timestampUtils';
import { mapSourceToTimelineTime } from '../../utils/timelineUtils';
import { isAdClip } from '../../utils/timelineOps';
import {
  findLeadingSilenceFromChannels,
  computeSegmentAudioSyncTarget,
  getSegmentRelativePlaybackRate,
  getSegmentPlaybackEnginePlan,
  isSegmentPlaybackWindowActive,
  getEpisodeAudioPlaybackPlan,
  normalizeKhmerVolume,
  playAudioElement,
  startSegmentAudioAtOffset,
  resolveSegmentAudioUrl,
  applySegmentSpeedDrafts,
  shouldUseHtmlAudioFallback,
  shouldPreferMasterNarration,
} from '../../utils/audioSyncUtils';
import { getActiveDraftPreview, getSegmentSpeedDraftPreviewKey } from '../../utils/sliderDraftPreview';
import { createAudioRecoveryManager } from '../../utils/audioAutoRecovery';
import { buildSpeakingIntervals, findIntervalAtTime } from '../../utils/speechIntervals';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import {
  WebAudioScheduler,
  computeOverlapCrossfadePlan,
  evalSegmentCrossfadeGainAtTime,
} from '../../utils/webAudioScheduler';

export { buildSpeakingIntervals, findIntervalAtTime };

function getLiveSpeedPreviewSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return segments;
  const drafts = new Map();
  segments.forEach((segment, index) => {
    const key = getSegmentSpeedDraftPreviewKey(segment, index);
    const speed = getActiveDraftPreview(key);
    if (Number.isFinite(speed)) drafts.set(key, speed);
  });
  return applySegmentSpeedDrafts(segments, drafts);
}

/**
 * Custom hook encapsulating VideoPlayerPreview's real-time audio synchronization engine:
 * - WebAudioScheduler + HTMLAudio pool segment playback with 60Hz RAF sync
 * - Edge TTS leading-silence probing & bounded lookahead preloading
 * - Clean Demucs BGM fetching & synchronized playback
 * - 3-Tier Video-to-Audio drift sync & O(log N) Live Smart Ducking (plus YouTube Safe Audio mute)
 */
export function usePlayerAudioSync({
  selectedVideo,
  seriesId,
  episodeId,
  scriptData,
  renderedVideo,
  proxyStatus,
  isVisualBaked = null,
  isAudioBaked = null,
  previewMode = null,
  videoRef,
  currentTime,
  playheadTimeRef = null,
  subscribePlayhead = null,
  isPlaying,
  audioGenerated,
  audioOutdated,
  fullAudioUrl,
  voiceSettings,
  bgmAudioUrl = null,
  separationPreset = 'turbo',
  videoClips,
  setAudioDriftMs,
  fpsFrameTimestampsRef,
  setMeasuredFps,
  setDroppedVideoFrames,
  showDiagnostics = false,
}) {
  const speakingIntervals = useMemo(
    () => buildSpeakingIntervals(scriptData?.segments),
    [audioGenerated, fullAudioUrl, scriptData?.segments]
  );

  const narrationAudioRef = useRef(null);
  const [narrationAudioSource, setNarrationAudioSource] = useState(null);
  const cleanBgAudioRef = useRef(null);
  const bgGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const narrationGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const videoGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const videoRefName = selectedVideo?.videoUrl || selectedVideo?.filePath || selectedVideo?.fileName || selectedVideo?.name;
  const [cleanBgAudio, setCleanBgAudio] = useState(null);
  const [cleanBgMakeupGain, setCleanBgMakeupGain] = useState(1);
  const cleanBgMakeupGainRef = useRef(1);
  cleanBgMakeupGainRef.current = cleanBgMakeupGain;
  const allowCleanBgm = !voiceSettings?.enableCustomBgm && !voiceSettings?.youtubeSafeAudio;
  const cleanBgAudioUrl = allowCleanBgm
    ? (bgmAudioUrl || (cleanBgAudio?.videoPath === videoRefName ? cleanBgAudio?.url : null))
    : null;
  const effectiveDemucsEnabled = Boolean(cleanBgAudioUrl);

  // Route HTMLAudioElement through a Web Audio GainNode + Peak Limiter for the 200% volume range.
  const applyElementGainWithLimiter = useCallback((el, graphRef, targetGain, muted = false) => {
    if (!el) return;
    const safeGain = muted ? 0 : Math.max(0, Math.min(16, Number(targetGain) || 0));
    const g = graphRef.current;

    if (muted || safeGain <= 0.001) {
      if (!el.muted) el.muted = true;
      if (el.volume !== 0) el.volume = 0;
      if (g.gainNode && g.ctx && g.ctx.state !== 'closed') {
        try { g.gainNode.gain.setTargetAtTime(0, g.ctx.currentTime, 0.01); } catch (_) { g.gainNode.gain.value = 0; }
      }
      return;
    }

    const needsBoost = safeGain > 1.001 || (g.el === el && g.gainNode);
    if (needsBoost && typeof window !== 'undefined') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          if (g.el !== el || !g.gainNode || !g.ctx || g.ctx.state === 'closed') {
            if (g.ctx && g.ctx.state !== 'closed' && typeof g.ctx.close === 'function') {
              g.ctx.close().catch(() => {});
            }
            const ctx = new AudioCtx();
            const source = ctx.createMediaElementSource(el);
            const gainNode = ctx.createGain();
            const limiter = ctx.createDynamicsCompressor();
            limiter.threshold.value = -1.0;
            limiter.knee.value = 6.0;
            limiter.ratio.value = 20.0;
            limiter.attack.value = 0.003;
            limiter.release.value = 0.05;
            source.connect(gainNode);
            gainNode.connect(limiter);
            limiter.connect(ctx.destination);
            graphRef.current = { el, ctx, gainNode, limiter };
          }
          const active = graphRef.current;
          if (active.ctx.state === 'suspended') {
            active.ctx.resume().catch(() => {});
          }
          if (el.muted) el.muted = false;
          if (el.volume !== 1.0) el.volume = 1.0;
          active.gainNode.gain.setTargetAtTime(safeGain, active.ctx.currentTime, 0.015);
          return;
        } catch (_) {
          // Fallback to native HTMLAudio volume below if createMediaElementSource fails
        }
      }
    }

    const clampedNative = Math.min(1.0, Math.max(0, safeGain));
    if (el.muted) el.muted = false;
    if (Math.abs(el.volume - clampedNative) > 0.001) {
      el.volume = clampedNative;
    }
  }, []);

  const applyCleanBgGain = useCallback((rawLevel, { muted = false } = {}) => {
    const effective = muted ? 0 : Math.max(0, Math.min(2.0, Number(rawLevel) || 0));
    applyElementGainWithLimiter(cleanBgAudioRef.current, bgGainGraphRef, effective, muted || effective <= 0.001);
  }, [applyElementGainWithLimiter]);

  const applyNarrationGain = useCallback((rawKhmerVal, muted = false) => {
    const effective = muted ? 0 : normalizeKhmerVolume(rawKhmerVal);
    applyElementGainWithLimiter(narrationAudioRef.current, narrationGainGraphRef, effective, muted || effective <= 0.001);
  }, [applyElementGainWithLimiter]);

  const applyVideoOriginalGain = useCallback((rawLevel, muted = false) => {
    const effective = muted ? 0 : Math.max(0, Math.min(2, Number(rawLevel) || 0));
    applyElementGainWithLimiter(videoRef?.current, videoGainGraphRef, effective, muted || effective <= 0.001);
  }, [applyElementGainWithLimiter, videoRef]);

  const activeSegmentAudiosRef = useRef({});
  const segmentAudioPoolRef = useRef({});
  const segmentAudioMetaRef = useRef(new Map());
  const leadingSilenceCacheRef = useRef(new Map());
  const leadingSilenceInflightRef = useRef(new Map());
  const leadingSilenceFailureRef = useRef(new Map());
  const audioProbeCtxRef = useRef(null);
  const lastPreloadCenterRef = useRef(-Infinity);
  const currentTimeRef = useRef(currentTime);
  if (!isPlaying && Number.isFinite(currentTime)) {
    currentTimeRef.current = currentTime;
  }
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const showDiagnosticsRef = useRef(Boolean(showDiagnostics));
  showDiagnosticsRef.current = Boolean(showDiagnostics);
  const isPlayPendingRef = useRef(false);
  const playStartTimeRef = useRef(0);
  const lastBgmSeekMsRef = useRef(0);
  const videoBufferingRef = useRef(false);

  // ConCaT-inspired Web Audio scheduling & bounded buffer LRU cache (160 decoded clips ~30-60MB RAM)
  const webAudioSchedulerRef = useRef(null);
  if (!webAudioSchedulerRef.current) {
    webAudioSchedulerRef.current = new WebAudioScheduler({ maxCachedBuffers: 160, maxConcurrentDecodes: 3 });
  }
  const [useWebAudioState, setUseWebAudioState] = useState(
    voiceSettings?.useWebAudioScheduler ?? false
  );
  const effectiveUseWebAudioRef = useRef(useWebAudioState);
  useEffect(() => {
    effectiveUseWebAudioRef.current = useWebAudioState;
    if (!useWebAudioState && webAudioSchedulerRef.current) {
      webAudioSchedulerRef.current.stopAll();
    }
  }, [useWebAudioState]);

  // BUG-013: Bounded Audio Auto-Recovery State & Manager
  const [narrationError, setNarrationError] = useState(null);
  const recoveryManagerRef = useRef(null);
  if (!recoveryManagerRef.current) {
    recoveryManagerRef.current = createAudioRecoveryManager({
      onTerminalError: (err) => {
        setNarrationError(err);
      },
      onRetryScheduled: ({ attempt, maxAttempts, delayMs, reason }) => {
        console.warn(`[NarrationAutoRecovery] Scheduling retry #${attempt}/${maxAttempts} in ${delayMs}ms (${reason})`);
      },
      onSuccess: () => {
        setNarrationError(null);
      },
    });
  }

  // Use the stitched master until edits make it stale; edited timelines use their live segment files.
  const isFreshProxy = Boolean(renderedVideo?.isProxyPreview && proxyStatus?.state === 'fresh');
  const effectiveAudioBaked = typeof isAudioBaked === 'boolean'
    ? isAudioBaked
    : Boolean(renderedVideo && (!renderedVideo.isProxyPreview || isFreshProxy));
  const effectiveVisualBaked = typeof isVisualBaked === 'boolean'
    ? isVisualBaked
    : Boolean(renderedVideo && !renderedVideo.isProxyPreview);
  const episodeAudioPlan = useMemo(() => getEpisodeAudioPlaybackPlan({
    audioBaked: effectiveAudioBaked,
    segments: scriptData?.segments,
    audioGenerated,
    fullAudioUrl,
    seriesId,
    episodeId,
  }), [effectiveAudioBaked, scriptData?.segments, audioGenerated, fullAudioUrl, seriesId, episodeId]);
  const preferMasterNarration = shouldPreferMasterNarration({
    fullAudioUrl,
    audioOutdated,
    segments: scriptData?.segments,
    audioBaked: effectiveAudioBaked,
  });
  const narrationSourceKey = JSON.stringify([seriesId, episodeId, fullAudioUrl, preferMasterNarration]);
  const narrationAudioSrc = narrationAudioSource?.key === narrationSourceKey
    ? narrationAudioSource.src
    : '';
  const hasSegmentAudios = episodeAudioPlan.mode === 'segments' && !preferMasterNarration;

  // Refs to hold latest values for RAF / preload loops without re-triggering effects
  const segAudioConfigRef = useRef({
    voiceSettings,
    videoClips,
    scriptData,
    hasSegmentAudios,
    renderedVideo,
    cleanBgAudioUrl,
    isFreshProxy,
    isAudioBaked: effectiveAudioBaked,
    isVisualBaked: effectiveVisualBaked,
  });
  useEffect(() => {
    segAudioConfigRef.current = {
      voiceSettings,
      videoClips,
      scriptData,
      hasSegmentAudios,
      renderedVideo,
      cleanBgAudioUrl,
      isFreshProxy,
      isAudioBaked: effectiveAudioBaked,
      isVisualBaked: effectiveVisualBaked,
    };
  }, [
    voiceSettings,
    videoClips,
    scriptData,
    hasSegmentAudios,
    renderedVideo,
    cleanBgAudioUrl,
    isFreshProxy,
    effectiveAudioBaked,
    effectiveVisualBaked,
  ]);

  const stopHtmlSegmentAudios = useCallback(() => {
    const activeAudios = activeSegmentAudiosRef.current;
    const activeKeys = Object.keys(activeAudios);
    if (activeKeys.length === 0) return;
    activeKeys.forEach((key) => {
      const item = activeAudios[key];
      if (item?.cleanupReadinessListeners || item?.cleanupAudioHealthListeners) {
        try {
          item.cleanupReadinessListeners?.();
          item.cleanupAudioHealthListeners?.();
        } catch (_) {}
      }
      if (item?.audio && !item.audio.paused) {
        item.audio.pause();
      }
    });
    activeSegmentAudiosRef.current = {};
  }, []);

  const stopAllSegmentAudios = useCallback(() => {
    if (webAudioSchedulerRef.current) {
      try { webAudioSchedulerRef.current.stopAll(); } catch (_) {}
    }
    stopHtmlSegmentAudios();
  }, [stopHtmlSegmentAudios]);

  const abortPendingSegmentLoads = useCallback(({ releaseAudioPool = false } = {}) => {
    webAudioSchedulerRef.current?.cancelIdlePrewarm();
    webAudioSchedulerRef.current?.lruCache.cancelPending();
    for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
    leadingSilenceInflightRef.current.clear();
    if (!releaseAudioPool) return;

    stopAllSegmentAudios();
    Object.values(segmentAudioPoolRef.current).forEach((audio) => {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    });
    segmentAudioPoolRef.current = {};
    segmentAudioMetaRef.current.clear();
  }, [stopAllSegmentAudios]);

  useEffect(() => {
    if (preferMasterNarration) {
      abortPendingSegmentLoads({ releaseAudioPool: true });
    }
  }, [preferMasterNarration, abortPendingSegmentLoads]);

  const previousPreviewModeRef = useRef(previewMode);
  useEffect(() => {
    if (previousPreviewModeRef.current === previewMode) return;
    previousPreviewModeRef.current = previewMode;
    abortPendingSegmentLoads({ releaseAudioPool: true });
    if (previewMode === 'proxy' || previewMode === 'rendered') {
      if (cleanBgAudioRef.current && !cleanBgAudioRef.current.paused) {
        cleanBgAudioRef.current.pause();
      }
      if (narrationAudioRef.current && !narrationAudioRef.current.paused) {
        narrationAudioRef.current.pause();
      }
    }
  }, [previewMode, abortPendingSegmentLoads]);

  const releaseMediaElement = useCallback((el) => {
    if (!el) return;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch (_) {}
  }, []);

  const getSegmentAudio = useCallback((url, segStart = 0) => {
    if (!url) return null;
    let audio = segmentAudioPoolRef.current[url];
    if (audio && (audio.error || audio.networkState === 3)) {
      releaseMediaElement(audio);
      delete segmentAudioPoolRef.current[url];
      audio = null;
    }
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audio.muted = false;
      audio.crossOrigin = 'anonymous';
      if ('preservesPitch' in audio) audio.preservesPitch = true;
      if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
      if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
      audio.src = url;
      segmentAudioPoolRef.current[url] = audio;
    }
    segmentAudioMetaRef.current.set(url, { segStart, lastUsedMs: Date.now() });
    return audio;
  }, [releaseMediaElement]);

  const probeUrlLeadingSilence = useCallback((url) => {
    if (!url || typeof window === 'undefined') return;
    // CRITICAL PERF: Never decode audio buffers in background during active video playback or while video is seeking/buffering!
    if (isPlayingRef.current) return;
    const activeVideo = videoRef?.current;
    if (activeVideo && (activeVideo.seeking || activeVideo.readyState < 2)) return;
    if (leadingSilenceCacheRef.current.has(url) || leadingSilenceInflightRef.current.has(url)) return;
    // Cap concurrent probes to 2 so paused preloading never starves the 6-socket HTTP/1.1 origin pool
    if (leadingSilenceInflightRef.current.size >= 2) return;
    // Respect failure backoff & terminal 404/403 stop so errors never storm every 1.5s
    const failState = leadingSilenceFailureRef.current.get(url);
    if (failState && (failState.count >= 3 || Date.now() < failState.retryAfterMs)) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!AudioCtx && !OfflineCtx) return;

    const recordFailure = (isTerminal = false) => {
      const prev = leadingSilenceFailureRef.current.get(url) || { count: 0, retryAfterMs: 0 };
      const nextCount = isTerminal ? 99 : prev.count + 1;
      const delayMs = isTerminal ? Infinity : Math.min(60000, 5000 * (3 ** Math.min(prev.count, 3)));
      leadingSilenceFailureRef.current.set(url, {
        count: nextCount,
        retryAfterMs: isTerminal ? Infinity : Date.now() + delayMs,
      });
    };

    const controller = new AbortController();
    leadingSilenceInflightRef.current.set(url, controller);
    (async () => {
      try {
        if (!audioProbeCtxRef.current || audioProbeCtxRef.current.state === 'closed') {
          audioProbeCtxRef.current = AudioCtx ? new AudioCtx() : new OfflineCtx(1, 24000, 24000);
        }
        const ctx = audioProbeCtxRef.current;
        const res = await fetch(url, { cache: 'force-cache', signal: controller.signal });
        if (!res.ok) {
          recordFailure(res.status === 404 || res.status === 403 || res.status === 410);
          return;
        }
        const arrayBuf = await res.arrayBuffer();
        if (controller.signal.aborted) return;
        const audioBuf = await ctx.decodeAudioData(arrayBuf);
        if (controller.signal.aborted) return;
        const channels = [];
        for (let c = 0; c < audioBuf.numberOfChannels; c++) {
          channels.push(audioBuf.getChannelData(c));
        }
        const skipSec = findLeadingSilenceFromChannels(channels, audioBuf.sampleRate);
        if (leadingSilenceCacheRef.current.size >= 250) {
          const oldestKey = leadingSilenceCacheRef.current.keys().next().value;
          if (oldestKey !== undefined) leadingSilenceCacheRef.current.delete(oldestKey);
        }
        leadingSilenceCacheRef.current.set(url, skipSec);
        leadingSilenceFailureRef.current.delete(url);
      } catch (_) {
        if (!controller.signal.aborted) recordFailure(false);
      } finally {
        if (!controller.signal.aborted) leadingSilenceInflightRef.current.delete(url);
      }
    })();

  }, [videoRef]);

  const evictDistantSegmentAudios = useCallback((centerTime) => {
    const urls = Object.keys(segmentAudioPoolRef.current);
    if (urls.length <= 36) return;

    const activeUrls = new Set(
      Object.values(activeSegmentAudiosRef.current)
        .map((item) => item?.url)
        .filter(Boolean)
    );

    const candidates = urls
      .filter((url) => !activeUrls.has(url))
      .map((url) => {
        const meta = segmentAudioMetaRef.current.get(url);
        const segStart = meta?.segStart ?? centerTime;
        const dist = Math.abs(segStart - centerTime);
        const outsideWindow = segStart < (centerTime - 30) || segStart > (centerTime + 90);
        return { url, dist, outsideWindow, lastUsedMs: meta?.lastUsedMs ?? 0 };
      })
      .filter((c) => c.outsideWindow)
      .sort((a, b) => (b.dist - a.dist) || (a.lastUsedMs - b.lastUsedMs));

    let remaining = urls.length;
    for (const c of candidates) {
      if (remaining <= 28) break;
      const audio = segmentAudioPoolRef.current[c.url];
      if (audio) {
        releaseMediaElement(audio);
      }
      delete segmentAudioPoolRef.current[c.url];
      segmentAudioMetaRef.current.delete(c.url);
      remaining--;
    }
  }, [releaseMediaElement]);

  const unlockAudioContext = useCallback(() => {
    const scheduler = webAudioSchedulerRef.current;
    if (effectiveUseWebAudioRef.current && scheduler?.isSupported()) {
      scheduler.ensureContext();
    }
    for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
      const ctx = graphRef.current?.ctx;
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
    }
  }, []);

  const preloadSegmentsAroundTime = useCallback((centerTime, { forcePlaying = false, priority = false } = {}) => {
    const { hasSegmentAudios: hsa, scriptData: sd, isAudioBaked: ab } = segAudioConfigRef.current;
    if (ab || !hsa || !sd?.segments || sd.segments.length === 0) return;

    const now = Number.isFinite(centerTime) ? centerTime : (currentTimeRef.current || 0);
    lastPreloadCenterRef.current = now;

    // Never compete with an actively seeking or buffering <video> decoder
    const activeVideo = videoRef?.current;
    const isPlayingNow = Boolean(forcePlaying || isPlayingRef.current);
    if (activeVideo && (activeVideo.seeking || videoBufferingRef.current)) return;
    if (isPlayingNow && activeVideo && activeVideo.readyState < 3) return;
    if (!isPlayingNow && activeVideo && activeVideo.readyState < 1 && !priority) return;

    const webAudioLookaheadSec = 45;
    const webAudioMaxClips = 24;
    const htmlLookaheadSec = isPlayingNow ? 20 : 45;
    const htmlMaxClips = isPlayingNow ? 8 : 7; // active clip + next 6 clips when paused/seeked
    const maxConcurrentPreloads = 3;

    // ConCaT-inspired Web Audio 45s / 24-clip lookahead + staggered idle pre-warming (throttled <= 1/500ms, <= 3 concurrent)
    const scheduler = webAudioSchedulerRef.current;
    const enginePlan = getSegmentPlaybackEnginePlan(
      sd.segments,
      effectiveUseWebAudioRef.current,
      scheduler?.isSupported()
    );
    if (enginePlan.useWebAudio) {
      if (priority) {
        scheduler.preloadPriorityWindow(enginePlan.webAudioSegments, now, {
          seriesId,
          episodeId,
          nextCount: 6,
          lookaheadSec: webAudioLookaheadSec,
        });
      } else {
        scheduler.preloadUpcoming(enginePlan.webAudioSegments, now, webAudioLookaheadSec, {
          seriesId,
          episodeId,
          maxClips: webAudioMaxClips,
        });
      }
      if (!isPlayingNow) {
        scheduler.scheduleIdlePrewarm(enginePlan.webAudioSegments, now, {
          seriesId,
          episodeId,
          batchSize: 2,
          maxClips: webAudioMaxClips,
          lookaheadSec: webAudioLookaheadSec,
          shouldPause: () => Boolean(videoRef?.current?.seeking || videoBufferingRef.current || isPlayingRef.current),
        });
      }
    }

    const upcoming = enginePlan.htmlAudioSegments
      .map((seg) => {
        const s = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)) ? seg.audioStartSec : (seg.startSec || 0);
        const rawDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
          ? seg.finalAudioDuration
          : ((typeof seg.audioDurationSec === 'number' && seg.audioDurationSec > 0) ? seg.audioDurationSec : 2.5);
        const e = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > s) ? seg.audioEndSec : (s + rawDur);
        const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
        const overlapsNow = s <= now && e >= (now - 0.1);
        return { seg, s, e, rawUrl, overlapsNow };
      })
      .filter(({ s, rawUrl, overlapsNow }) => rawUrl && (overlapsNow || (s >= (now - 2) && s <= (now + htmlLookaheadSec))))
      .sort((a, b) => {
        if (a.overlapsNow !== b.overlapsNow) return a.overlapsNow ? -1 : 1;
        return a.s - b.s;
      })
      .slice(0, htmlMaxClips);

    // Count currently downloading pooled <audio> elements so total concurrent preloads never exceed 3
    let activePreloads = 0;
    for (const pooled of Object.values(segmentAudioPoolRef.current)) {
      if (pooled && !pooled.error && pooled.networkState === 2 && pooled.readyState < 3) {
        activePreloads += 1;
      }
    }

    let createdThisTick = 0;
    for (const { seg, s, rawUrl } of upcoming) {
      const existing = segmentAudioPoolRef.current[rawUrl];
      const alreadyPooled = Boolean(existing && !existing.error && existing.networkState !== 3);
      if (!alreadyPooled) {
        if (activePreloads >= maxConcurrentPreloads || createdThisTick >= maxConcurrentPreloads) {
          break;
        }
        activePreloads += 1;
        createdThisTick += 1;
      }
      getSegmentAudio(rawUrl, s);
      const rawOffset = (typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset)) ? seg.audioOffset : 0;
      if (!isPlayingNow && rawOffset === 0 && !seg.userTrimmed) {
        probeUrlLeadingSilence(rawUrl);
      }
    }

    evictDistantSegmentAudios(now);
  }, [getSegmentAudio, probeUrlLeadingSilence, evictDistantSegmentAudios, videoRef, seriesId, episodeId]);

  const prewarmSegmentAudioAtTime = useCallback((now) => {
    if (!Number.isFinite(now)) return;
    const segments = getLiveSpeedPreviewSegments(segAudioConfigRef.current.scriptData?.segments);
    for (const seg of segments || []) {
      if (seg.muted || seg.isMuted) continue;
      const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      if (!rawUrl) continue;
      const pooledAudio = segmentAudioPoolRef.current[rawUrl];
      const playbackRate = getSegmentRelativePlaybackRate(
        seg.speed ?? seg.appliedSpeed,
        seg.audioFileSpeed ?? seg.appliedSpeed ?? 1
      );
      const target = computeSegmentAudioSyncTarget({
        seg,
        now,
        audioDuration: pooledAudio?.duration,
        detectedLeadSkipSec: leadingSilenceCacheRef.current.get(rawUrl) ?? 0,
        lookaheadSec: 0.05,
        playbackRate,
      });
      if (!target.inRange) continue;

      const audio = getSegmentAudio(rawUrl, target.segStart);
      if (!audio) continue;
      audio.pause();
      if (audio.readyState >= 1 && !audio.seeking) {
        const maxPosition = Number.isFinite(audio.duration) && audio.duration > 0
          ? Math.max(0, audio.duration - 0.02)
          : target.baseStartOffset;
        try {
          audio.currentTime = Math.max(0, Math.min(target.baseStartOffset, maxPosition));
        } catch (error) {
          console.warn('Segment audio prewarm seek notice:', error);
        }
      }
    }
  }, [getSegmentAudio, seriesId, episodeId]);

  // Preload on-demand: proactively warm upcoming clips & probe Edge TTS leading silence around playhead
  useEffect(() => {
    if (!hasSegmentAudios || !scriptData?.segments || scriptData.segments.length === 0) return;

    preloadSegmentsAroundTime(currentTimeRef.current || 0, { priority: true });
    const interval = setInterval(() => preloadSegmentsAroundTime(), 1500);
    return () => clearInterval(interval);
  }, [hasSegmentAudios, scriptData?.segments, previewMode, preloadSegmentsAroundTime]);

  // Immediately preload when playback starts or gently idle pre-warm on pause
  useEffect(() => {
    if (!hasSegmentAudios) return;
    if (isPlaying) {
      webAudioSchedulerRef.current?.cancelIdlePrewarm();
      preloadSegmentsAroundTime(currentTimeRef.current || 0, { forcePlaying: true, priority: true });
    } else {
      preloadSegmentsAroundTime(currentTimeRef.current || 0, { priority: true });
    }
  }, [isPlaying, hasSegmentAudios, preloadSegmentsAroundTime]);

  useEffect(() => {
    if (!hasSegmentAudios) return;
    if (Math.abs((currentTime || 0) - lastPreloadCenterRef.current) >= 1.5) {
      preloadSegmentsAroundTime(currentTime || 0, { priority: true });
    }
  }, [currentTime, hasSegmentAudios, preloadSegmentsAroundTime]);

  // Stop audio and reset playback state cleanly when switching episodes or projects
  useEffect(() => {
    isPlayPendingRef.current = false;
    stopAllSegmentAudios();
    webAudioSchedulerRef.current?.lruCache.cancelPending();
    // Clear segment audio pool and pause cached audio elements cleanly
    Object.values(segmentAudioPoolRef.current).forEach((audio) => {
      try {
        if (audio) {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        }
      } catch (_) {}
    });
    segmentAudioPoolRef.current = {};
    segmentAudioMetaRef.current.clear();
    leadingSilenceCacheRef.current.clear();
    for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
    leadingSilenceInflightRef.current.clear();
    lastPreloadCenterRef.current = -Infinity;
    if (recoveryManagerRef.current) {
      recoveryManagerRef.current.cancelPending();
    }
    if (narrationAudioRef.current) {
      if (!narrationAudioRef.current.paused) narrationAudioRef.current.pause();
      narrationAudioRef.current.playbackRate = 1.0;
    }
    videoBufferingRef.current = false;
  }, [episodeId, seriesId, stopAllSegmentAudios]);

  // Component unmount: cancel all pending recovery timers, audio pool, Web Audio scheduler & probe AudioContext
  useEffect(() => {
    return () => {
      stopAllSegmentAudios();
      if (webAudioSchedulerRef.current) {
        try { webAudioSchedulerRef.current.destroy(); } catch (_) {}
      }
      if (recoveryManagerRef.current) {
        recoveryManagerRef.current.cancelPending();
      }
      for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
      if (audioProbeCtxRef.current && typeof audioProbeCtxRef.current.close === 'function' && audioProbeCtxRef.current.state !== 'closed') {
        audioProbeCtxRef.current.close().catch(() => {});
      }
      audioProbeCtxRef.current = null;
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        if (graphRef.current?.ctx && typeof graphRef.current.ctx.close === 'function' && graphRef.current.ctx.state !== 'closed') {
          graphRef.current.ctx.close().catch(() => {});
        }
        graphRef.current = { el: null, ctx: null, gainNode: null, limiter: null };
      }
    };
  }, [stopAllSegmentAudios]);

  // 🎧 AI Vocal Separation (Demucs): Fetch separated clean BGM (no_vocals.wav) & quiet-stem makeup gain
  useEffect(() => {
    if (!allowCleanBgm || !videoRefName) {
      setCleanBgAudio(null);
      setCleanBgMakeupGain(1);
      return;
    }
    if (bgmAudioUrl) {
      setCleanBgAudio({ videoPath: videoRefName, url: bgmAudioUrl });
    }

    const controller = new AbortController();

    fetch('/api/audio/separation-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoPath: videoRefName, separationPreset: separationPreset || 'turbo' }),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data?.success && data?.available && data?.noVocalsUrl) {
          const fullUrl = data.noVocalsUrl;
          setCleanBgMakeupGain(1);
          if (!bgmAudioUrl) {
            console.log('[VideoPlayerPreview] 🎧 Found separated clean BGM:', fullUrl);
            setCleanBgAudio({ videoPath: videoRefName, url: fullUrl });
          }
        } else {
          setCleanBgMakeupGain(1);
          if (!bgmAudioUrl) setCleanBgAudio(null);
        }
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setCleanBgMakeupGain(1);
        if (!bgmAudioUrl) setCleanBgAudio(null);
      });

    return () => {
      controller.abort();
    };
  }, [videoRefName, allowCleanBgm, bgmAudioUrl, separationPreset]);

  // Listen for instant Demucs separation completed event from DubbingModeTab
  useEffect(() => {
    const handleSepReady = (e) => {
      if (e.detail?.videoPath === videoRefName && e.detail?.noVocalsUrl) {
        const fullUrl = e.detail.noVocalsUrl;
        console.log('[VideoPlayerPreview] 🎧 Instant event received clean BGM:', fullUrl);
        setCleanBgAudio({ videoPath: videoRefName, url: fullUrl });
      }
    };
    window.addEventListener('demucs-separation-ready', handleSepReady);
    return () => window.removeEventListener('demucs-separation-ready', handleSepReady);
  }, [videoRefName]);

  // Immediately hot-swap single-segment regenerated audio in WebAudio/HTMLAudio caches
  useEffect(() => {
    const handleSegmentAudioUpdated = (e) => {
      const detail = e?.detail;
      if (!detail?.newAudioUrl) return;
      if (detail.seriesId && seriesId && String(detail.seriesId) !== String(seriesId)) return;
      if (detail.episodeId && episodeId && String(detail.episodeId) !== String(episodeId)) return;

      const { segmentId, segmentUid, oldAudioUrl, newAudioUrl, audioStartSec = 0 } = detail;
      webAudioSchedulerRef.current?.hotSwapSegmentAudio({
        segmentId,
        segmentUid,
        oldAudioUrl,
        newAudioUrl,
      });

      const oldBase = typeof oldAudioUrl === 'string' ? oldAudioUrl.split('?')[0] : null;
      const newBase = typeof newAudioUrl === 'string' ? newAudioUrl.split('?')[0] : null;
      const matchesReplacedUrl = (url) => {
        if (!url || url === newAudioUrl) return false;
        const base = url.split('?')[0];
        return url === oldAudioUrl || (oldBase && base === oldBase) || (newBase && base === newBase);
      };

      for (const pooledUrl of Object.keys(segmentAudioPoolRef.current)) {
        if (!matchesReplacedUrl(pooledUrl)) continue;
        releaseMediaElement(segmentAudioPoolRef.current[pooledUrl]);
        delete segmentAudioPoolRef.current[pooledUrl];
        segmentAudioMetaRef.current.delete(pooledUrl);
        leadingSilenceCacheRef.current.delete(pooledUrl);
        leadingSilenceFailureRef.current.delete(pooledUrl);
      }

      const activeKeys = new Set(
        [segmentUid, segmentId].filter((v) => v !== null && v !== undefined).map(String)
      );
      for (const [k, item] of Object.entries(activeSegmentAudiosRef.current)) {
        if (!activeKeys.has(k) && !matchesReplacedUrl(item?.url)) continue;
        try {
          item?.cleanupReadinessListeners?.();
          item?.cleanupAudioHealthListeners?.();
          if (item?.audio && !item.audio.paused) item.audio.pause();
        } catch (_err) {
          // Ignore teardown errors for superseded clip audio element
        }
        delete activeSegmentAudiosRef.current[k];
      }

      getSegmentAudio(newAudioUrl, Number(audioStartSec) || 0);
    };

    window.addEventListener('segment-audio-updated', handleSegmentAudioUpdated);
    return () => window.removeEventListener('segment-audio-updated', handleSegmentAudioUpdated);
  }, [seriesId, episodeId, releaseMediaElement, getSegmentAudio]);

  // Keep the master narration in memory so timeline seeks never request more media ranges.
  useEffect(() => {
    if (recoveryManagerRef.current) {
      recoveryManagerRef.current.reset(fullAudioUrl);
    }
  }, [fullAudioUrl]);

  useEffect(() => {
    const controller = new AbortController();
    const audio = narrationAudioRef.current;
    let blobUrl = null;

    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }

    if (!fullAudioUrl || !preferMasterNarration) {
      return () => controller.abort();
    }

    const mediaUrl = resolveMediaUrl(fullAudioUrl);
    fetch(mediaUrl, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Master narration request failed (${response.status})`);
        }
        return response.blob();
      })
      .then((blob) => {
        if (controller.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        setNarrationAudioSource({ key: narrationSourceKey, src: blobUrl });
      })
      .catch((error) => {
        if (controller.signal.aborted || error.name === 'AbortError') return;
        console.warn('[TimelineSync] Master narration preload failed; using direct media URL:', error);
        setNarrationAudioSource({ key: narrationSourceKey, src: mediaUrl });
      });

    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [fullAudioUrl, preferMasterNarration, narrationSourceKey]);

  // Core segment audio sync logic (extracted for 60Hz RAF loop precision)
  const syncSegmentAudiosAtTime = useCallback((now, { allowFallbackFromWebAudio = false, isAdAtTl = false } = {}) => {
    const scheduler = webAudioSchedulerRef.current;
    const { scriptData: sd } = segAudioConfigRef.current;
    const liveSegments = getLiveSpeedPreviewSegments(sd?.segments);
    const enginePlan = getSegmentPlaybackEnginePlan(
      liveSegments,
      effectiveUseWebAudioRef.current,
      scheduler?.isSupported()
    );

    const { voiceSettings: vs, hasSegmentAudios: hsa, isAudioBaked: ab } = segAudioConfigRef.current;
    if (ab || !hsa) {
      stopAllSegmentAudios();
      return;
    }

    const parseSegSpeed = (val, fallback = 1.0) => {
      if (val === 'slow') return 0.75;
      if (val === 'fast') return 1.25;
      if (val === 'normal' || val === 'default' || val === undefined || val === null || val === '') return fallback;
      const n = Number(val);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };

    const v = videoRef?.current;
    const currentRate = v?.playbackRate || 1.0;
    const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
    const isKhmerMuted = isAdAtTl || khmerVal <= 0.001;
    const targetVol = isKhmerMuted ? 0 : Math.min(1.0, Math.max(0, khmerVal));

    const allSegments = liveSegments || [];
    const segments = enginePlan.useWebAudio && !allowFallbackFromWebAudio
      ? enginePlan.htmlAudioSegments
      : allSegments;
    if (segments.length === 0) {
      stopHtmlSegmentAudios();
      return;
    }
    const htmlSegmentSet = new Set(segments);

    // High-performance window filter: only inspect segments within active window of now
    const nearbySegs = [];
    for (let idx = 0; idx < allSegments.length; idx++) {
      const seg = allSegments[idx];
      if (!htmlSegmentSet.has(seg)) continue;
      if (seg.muted || seg.isMuted) continue;
      const s = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec)) ? seg.audioStartSec : (seg.startSec || 0);
      if (s > (now + 0.35)) {
        continue;
      }
      const rawAudioDur = (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
        ? seg.finalAudioDuration
        : ((typeof seg.audioDurationSec === 'number' && !isNaN(seg.audioDurationSec))
          ? seg.audioDurationSec
          : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0)
            ? seg.audioDuration
            : ((typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0)
              ? seg.originalAudioDuration
              : ((typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0)
                ? seg.rawAudioDur
                : 2.5))));
      const fileSpeed = parseSegSpeed(seg.audioFileSpeed ?? seg.appliedSpeed, 1.0);
      const requestedSpeed = parseSegSpeed(seg.speed ?? seg.appliedSpeed, fileSpeed);
      const relSpeed = getSegmentRelativePlaybackRate(requestedSpeed, fileSpeed);
      const windowDur = Math.max(0.1, rawAudioDur, rawAudioDur / relSpeed);
      const isTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
      const effectiveEnd = (isTrimmed && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > s + 0.05)
        ? seg.audioEndSec
        : (s + windowDur);
      if (now >= (s - 0.25) && now < (effectiveEnd + 0.3)) {
        nearbySegs.push({ seg, idx });
      }
    }

    // Cleanup active audios no longer in window
    Object.keys(activeSegmentAudiosRef.current).forEach((k) => {
      if (!nearbySegs.some(({ seg, idx }) => String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx)) === k)) {
        const item = activeSegmentAudiosRef.current[k];
        if (item?.cleanupReadinessListeners || item?.cleanupAudioHealthListeners) {
          try {
            item.cleanupReadinessListeners?.();
            item.cleanupAudioHealthListeners?.();
          } catch (_) {}
        }
        if (item?.audio) {
          if (!item.audio.paused) item.audio.pause();
          item.audio.playbackRate = currentRate;
        }
        delete activeSegmentAudiosRef.current[k];
      }
    });

    // Build smooth adaptive crossfade plan ONLY for brief tail touches on VOICE 1 (trackRow === 0).
    // Overlapping VOICE 1 + VOICE 2 clips (trackRow >= 1 or long simultaneous overlaps) are NEVER
    // hard-silenced so multi-track dialogue always plays cleanly together.
    const crossfadeEntries = [];
    for (let idx = 0; idx < allSegments.length; idx++) {
      const sItem = allSegments[idx];
      if (sItem.muted || sItem.isMuted) continue;
      const trackRow = (typeof sItem.trackRow === 'number' && sItem.trackRow >= 0) ? sItem.trackRow : 0;
      if (trackRow !== 0) continue;
      const sKey = String(sItem._uid || (sItem.id !== undefined && sItem.id !== null ? sItem.id : idx));
      const sStart = (typeof sItem.audioStartSec === 'number' && !isNaN(sItem.audioStartSec))
        ? sItem.audioStartSec
        : (typeof sItem.startSec === 'number' && !isNaN(sItem.startSec)
          ? sItem.startSec
          : parseTimeToSeconds(sItem.audioStart ?? sItem.start, 0));
      if (sStart > (now + 4.0)) continue;
      const sUrl = resolveSegmentAudioUrl(sItem, seriesId, episodeId);
      const pooled = sUrl ? segmentAudioPoolRef.current[sUrl] : null;
      const loadedDur = (pooled && Number.isFinite(pooled.duration) && pooled.duration > 0.2) ? pooled.duration : null;
      const fallbackDur = (typeof sItem.finalAudioDuration === 'number' && sItem.finalAudioDuration > 0)
        ? sItem.finalAudioDuration
        : ((typeof sItem.audioDurationSec === 'number' && !isNaN(sItem.audioDurationSec))
          ? sItem.audioDurationSec
          : ((typeof sItem.audioDuration === 'number' && sItem.audioDuration > 0) ? sItem.audioDuration : 2.5));
      const sourceSpeed = parseSegSpeed(sItem.audioFileSpeed ?? sItem.appliedSpeed, 1.0);
      const desiredSpeed = parseSegSpeed(sItem.speed ?? sItem.appliedSpeed, sourceSpeed);
      const segmentRate = getSegmentRelativePlaybackRate(desiredSpeed, sourceSpeed);
      const sTrimmed = Boolean(sItem.audioTrimmed || sItem.userTrimmed);
      const rawOff = (typeof sItem.audioOffset === 'number' && !isNaN(sItem.audioOffset)) ? sItem.audioOffset : 0;
      const leadSkip = (sUrl && rawOff === 0 && !sItem.userTrimmed) ? (leadingSilenceCacheRef.current.get(sUrl) ?? 0) : 0;
      const effectiveDur = (sTrimmed && typeof sItem.audioEndSec === 'number' && sItem.audioEndSec > sStart)
        ? Math.max(0.05, sItem.audioEndSec - sStart)
        : (loadedDur ? Math.max(0.05, (loadedDur - Math.max(0, rawOff + leadSkip)) / segmentRate) : fallbackDur);
      const sEnd = sStart + effectiveDur;
      if (sEnd < (now - 4.0)) continue;
      crossfadeEntries.push({ key: sKey, startSec: sStart, endSec: sEnd, durSec: effectiveDur });
    }
    const crossfadePlanMap = computeOverlapCrossfadePlan(crossfadeEntries);

    nearbySegs.forEach(({ seg, idx }) => {
      const segKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
      if (seg.muted || seg.isMuted) {
        if (activeSegmentAudiosRef.current[segKey]) {
          const item = activeSegmentAudiosRef.current[segKey];
          item.cleanupReadinessListeners?.();
          item.cleanupAudioHealthListeners?.();
          item.audio.pause();
          delete activeSegmentAudiosRef.current[segKey];
        }
        return;
      }

      const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      if (!rawUrl) {
        const missingAudioItem = activeSegmentAudiosRef.current[segKey];
        if (missingAudioItem) {
          missingAudioItem.cleanupReadinessListeners?.();
          missingAudioItem.cleanupAudioHealthListeners?.();
          if (!missingAudioItem.audio.paused) missingAudioItem.audio.pause();
          delete activeSegmentAudiosRef.current[segKey];
        }
        return;
      }

      // If segment URL changed (regenerated clip while timeline open) or position moved, tear down stale audio handle
      let activeItem = activeSegmentAudiosRef.current[segKey];
      const isStartMoved = activeItem?.segStart !== undefined && Math.abs(activeItem.segStart - (seg.audioStartSec ?? seg.startSec ?? 0)) > 0.025;
      if (activeItem && ((activeItem.url && activeItem.url !== rawUrl) || isStartMoved)) {
        activeItem.cleanupReadinessListeners?.();
        activeItem.cleanupAudioHealthListeners?.();
        if (!activeItem.audio.paused) activeItem.audio.pause();
        delete activeSegmentAudiosRef.current[segKey];
        activeItem = null;
      }

      const existingAudio = activeItem?.audio || segmentAudioPoolRef.current[rawUrl];
      const knownDuration = (existingAudio && existingAudio.duration && !isNaN(existingAudio.duration) && existingAudio.duration > 0.2)
        ? existingAudio.duration
        : null;
      const detectedLeadSkipSec = leadingSilenceCacheRef.current.get(rawUrl) ?? 0;
      const fileSpeed = parseSegSpeed(seg.audioFileSpeed ?? seg.appliedSpeed, 1.0);
      const requestedSpeed = parseSegSpeed(seg.speed ?? seg.appliedSpeed, fileSpeed);
      const relativeSpeed = getSegmentRelativePlaybackRate(requestedSpeed, fileSpeed);
      const targetPlaybackRate = Math.min(4.0, Math.max(0.25, currentRate * relativeSpeed));

      const syncTarget = computeSegmentAudioSyncTarget({
        seg,
        now,
        audioDuration: knownDuration,
        detectedLeadSkipSec,
        lookaheadSec: 0.05,
        playbackRate: relativeSpeed,
      });

      const {
        segStart,
        effectiveSegEnd,
        segAudioOffset,
        expectedOffset,
        segAudioEndLimit,
        inRange,
      } = syncTarget;

      // Warm leading-silence probe only when paused or seeking (never during active playback)
      if (!isPlayingRef.current && segAudioOffset === 0 && !seg.userTrimmed && !leadingSilenceCacheRef.current.has(rawUrl)) {
        probeUrlLeadingSilence(rawUrl);
      }

      // Smooth crossfade ONLY for short tail overlaps on VOICE 1 (lane 0).
      // Never hard-silence VOICE 2 or simultaneously overlapping VOICE 1 + VOICE 2 clips.
      const segTrackRow = (typeof seg.trackRow === 'number' && seg.trackRow >= 0) ? seg.trackRow : 0;
      const crossfadePlan = segTrackRow === 0
        ? (crossfadePlanMap.get(String(segKey)) || { fadeIn: null, fadeOut: null })
        : { fadeIn: null, fadeOut: null };
      const hasShortTailFadeOut = Boolean(
        crossfadePlan.fadeOut &&
        (effectiveSegEnd - crossfadePlan.fadeOut.startSec) <= 0.45
      );
      const activeCrossfadePlan = {
        fadeIn: crossfadePlan.fadeIn,
        fadeOut: hasShortTailFadeOut ? crossfadePlan.fadeOut : null,
      };
      const rawCrossfadeVol = (!isKhmerMuted && (activeCrossfadePlan.fadeIn || activeCrossfadePlan.fadeOut))
        ? evalSegmentCrossfadeGainAtTime(now, activeCrossfadePlan, targetVol)
        : targetVol;
      // Always play each clip at full Khmer volume. The old crossfade ducked whole clips to 25% volume
      // (heard as "silent" #35/#36/#38) whenever a 'normal'-speed clip was slowed into its neighbour.
      void rawCrossfadeVol;
      const effectiveVol = isKhmerMuted ? 0 : targetVol;
      const playbackSignature = JSON.stringify([
        segStart,
        effectiveSegEnd,
        segAudioOffset,
        segAudioEndLimit,
        targetPlaybackRate,
      ]);

      if (inRange) {
        if (!activeItem) {
          const audio = getSegmentAudio(rawUrl, segStart);
          if (audio) {
            audio.muted = isKhmerMuted;
            audio.volume = effectiveVol;
            if ('preservesPitch' in audio) audio.preservesPitch = true;
            if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
            if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
            audio.playbackRate = targetPlaybackRate;

            let cleanupReadinessListeners = null;
            let cleanupAudioHealthListeners = null;
            let onLoadedMetadata = null;
            const getLiveTimelineTime = () => {
              const liveV = videoRef?.current;
              const { videoClips: liveVc } = segAudioConfigRef.current;
              return (liveV && Array.isArray(liveVc) && liveVc.length > 0)
                ? (mapSourceToTimelineTime(liveV.currentTime || 0, liveVc) ?? currentTimeRef.current)
                : (liveV?.currentTime ?? currentTimeRef.current);
            };
            if (audio.readyState >= 1) {
              const isNaturalStart = Math.abs(expectedOffset) <= 0.055;
              const curPos = audio.currentTime || 0;
              const resetTolerance = isNaturalStart ? 0.02 : 0.04;
              const needsSeek = audio.ended ||
                (isNaturalStart
                  ? curPos > expectedOffset + resetTolerance
                  : Math.abs(curPos - expectedOffset) > 0.035);
              if (needsSeek) {
                try {
                  const bounded = Number.isFinite(audio.duration) && audio.duration > 0
                    ? Math.min(expectedOffset, Math.max(0, audio.duration - 0.02))
                    : expectedOffset;
                  audio.currentTime = bounded;
                } catch (_) {}
              }
            } else {
              // Cold buffer guard: seek immediately to live timeline position once metadata decodes
              onLoadedMetadata = () => {
                const curItem = activeSegmentAudiosRef.current[segKey];
                if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio) return;
                const liveTlNow = getLiveTimelineTime();
                if (!isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd)) return;
                const freshSkip = (segAudioOffset === 0 && !seg.userTrimmed)
                  ? (leadingSilenceCacheRef.current.get(rawUrl) ?? 0)
                  : 0;
                const liveBase = segAudioOffset + freshSkip;
                const liveExpected = liveBase + (Math.max(0, (Number.isFinite(liveTlNow) ? liveTlNow : segStart) - segStart) * relativeSpeed);
                const maxPos = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.02) : liveExpected;
                try {
                  audio.currentTime = Math.max(0, Math.min(liveExpected, maxPos));
                } catch (_) {}
                curItem.lastSeekPerf = performance.now();
              };
              audio.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
            }
            const onCanPlay = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio) return;
              const liveTlNow = getLiveTimelineTime();
              if (isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd) && audio.paused) {
                const freshSkip = (segAudioOffset === 0 && !seg.userTrimmed)
                  ? (leadingSilenceCacheRef.current.get(rawUrl) ?? 0)
                  : 0;
                const expected = segAudioOffset + freshSkip + Math.max(0, liveTlNow - segStart) * relativeSpeed;
                const maxPos = Number.isFinite(audio.duration) && audio.duration > 0
                  ? Math.max(0, audio.duration - 0.02)
                  : expected;
                try { audio.currentTime = Math.max(0, Math.min(expected, maxPos)); } catch (_) {}
                startSegmentAudioAtOffset(audio, curItem, expected, {
                  muted: isKhmerMuted,
                  volume: effectiveVol,
                  playbackRate: targetPlaybackRate,
                })?.catch((err) => {
                  if (err.name !== 'AbortError') console.warn('Segment audio canplay retry notice:', err);
                });
              }
              curItem.cleanupReadinessListeners?.();
              curItem.cleanupReadinessListeners = null;
            };
            const onAudioError = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio) return;
              curItem.hasEnded = true;
              if (!audio.paused) audio.pause();
            };
            const onAudioStalled = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (curItem && curItem.url === rawUrl && curItem.audio === audio) {
                curItem.stalledAtPerf = performance.now();
                curItem.stalledAtTime = audio.currentTime;
              }
            };
            const onAudioPlaying = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (curItem && curItem.url === rawUrl && curItem.audio === audio) {
                if (curItem.hasEnded) {
                  if (!audio.paused) audio.pause();
                  return;
                }
                curItem.stalledAtPerf = null;
              }
            };
            audio.addEventListener('error', onAudioError, { once: true });
            audio.addEventListener('stalled', onAudioStalled);
            audio.addEventListener('waiting', onAudioStalled);
            audio.addEventListener('playing', onAudioPlaying);
            cleanupAudioHealthListeners = () => {
              audio.removeEventListener('error', onAudioError);
              audio.removeEventListener('stalled', onAudioStalled);
              audio.removeEventListener('waiting', onAudioStalled);
              audio.removeEventListener('playing', onAudioPlaying);
            };
            if (audio.readyState < 3) {
              audio.addEventListener('canplay', onCanPlay, { once: true });
              cleanupReadinessListeners = () => {
                audio.removeEventListener('loadedmetadata', onLoadedMetadata);
                audio.removeEventListener('canplay', onCanPlay);
              };
            }

            if (audio.paused) {
              startSegmentAudioAtOffset(audio, null, expectedOffset, {
                muted: isKhmerMuted,
                volume: effectiveVol,
                playbackRate: targetPlaybackRate,
              })?.catch((err) => {
                if (err.name !== 'AbortError') console.warn('Segment audio play notice:', err);
              });
            }
            activeSegmentAudiosRef.current[segKey] = {
              audio,
              url: rawUrl,
              segKey,
              segStart,
              segEnd: effectiveSegEnd,
              segAudioEndLimit,
              hasEnded: false,
              stalledAtPerf: null,
              segAudioOffset,
              targetPlaybackRate,
              playbackSignature,
              startedAtPerf: performance.now(),
              lastSeekPerf: performance.now(),
              stalledAtTime: null,
              cleanupReadinessListeners,
              cleanupAudioHealthListeners,
            };
          }
        } else {
          const audio = activeItem.audio;
          activeItem.segAudioEndLimit = segAudioEndLimit;
          if (audio.muted !== isKhmerMuted) audio.muted = isKhmerMuted;
          if (Math.abs(audio.volume - effectiveVol) > 0.002) audio.volume = effectiveVol;
          if ('preservesPitch' in audio && !audio.preservesPitch) audio.preservesPitch = true;
          if (Math.abs(audio.playbackRate - targetPlaybackRate) > 0.005) {
            audio.playbackRate = targetPlaybackRate;
          }

          if (activeItem.playbackSignature !== playbackSignature) {
            const shouldReanchor = activeItem.segAudioOffset !== segAudioOffset ||
              activeItem.targetPlaybackRate !== targetPlaybackRate ||
              activeItem.hasEnded ||
              audio.ended;
            let reanchored = false;
            if (shouldReanchor && !audio.error && audio.readyState >= 1 && !audio.seeking) {
              const maxPos = Number.isFinite(audio.duration) && audio.duration > 0
                ? Math.max(0, audio.duration - 0.02)
                : expectedOffset;
              try {
                audio.currentTime = Math.max(0, Math.min(expectedOffset, maxPos));
                reanchored = true;
                activeItem.lastSeekPerf = performance.now();
                activeItem.startedAtPerf = performance.now();
                if (activeItem.hasEnded && expectedOffset < maxPos - 0.02) {
                  activeItem.hasEnded = false;
                  activeItem.stalledAtPerf = null;
                }
              } catch (_) {}
            }
            const reanchorPending = shouldReanchor && !reanchored && !audio.error;
            if (!reanchorPending) {
              activeItem.playbackSignature = playbackSignature;
              activeItem.segAudioOffset = segAudioOffset;
              activeItem.targetPlaybackRate = targetPlaybackRate;
            }
          }

          // Check if audio finished natural sentence duration or reached the split slice end limit
          if (activeItem.stalledAtPerf !== null && audio.currentTime > activeItem.stalledAtTime + 0.02) {
            activeItem.stalledAtPerf = null;
            activeItem.stalledAtTime = audio.currentTime;
          }
          const stalledTooLong = activeItem.stalledAtPerf !== null &&
            audio.readyState >= 2 &&
            audio.networkState !== 2 &&
            (performance.now() - activeItem.stalledAtPerf) >= 2500;
          const pastClipHead = expectedOffset > 0.15;
          const reachedAudioEnd = (audio.ended && pastClipHead) ||
            (pastClipHead && audio.duration > 0 && audio.currentTime >= audio.duration - 0.04);
          const reachedSegmentEnd = activeItem.segAudioEndLimit &&
            pastClipHead &&
            audio.currentTime >= activeItem.segAudioEndLimit - 0.02;
          if (audio.error || (!audio.seeking && (stalledTooLong || reachedAudioEnd || reachedSegmentEnd))) {
            activeItem.hasEnded = true;
            if (!audio.paused) audio.pause();
          }

          if (!activeItem.hasEnded) {
            if (audio.paused) {
              playAudioElement(audio, {
                muted: isKhmerMuted,
                volume: effectiveVol,
                playbackRate: targetPlaybackRate,
              })?.catch(() => {});
            }

            // Tight 3-Tier Sync (<= 65ms lock, 65-220ms hysteresis rate nudge, > 220ms debounced seek)
            if (audio.readyState >= 2 && !audio.seeking) {
              const drift = expectedOffset - audio.currentTime;
              const absDrift = Math.abs(drift);
              const isNudged = Math.abs(audio.playbackRate - targetPlaybackRate) > 0.005;
              const nowPerf = performance.now();
              const isStartupGrace = (nowPerf - (activeItem.startedAtPerf || 0)) < 650;

              const htmlSeekThreshold = Math.max(0.220, 0.18 * targetPlaybackRate);
              if (absDrift > htmlSeekThreshold && !isStartupGrace && (nowPerf - (activeItem.lastSeekPerf || 0)) >= 450) {
                try {
                  const maxPos = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.02) : (expectedOffset + 0.015);
                  audio.currentTime = Math.max(0, Math.min(expectedOffset + 0.015, maxPos));
                } catch (_) {}
                activeItem.lastSeekPerf = nowPerf;
                if (audio.playbackRate !== targetPlaybackRate) audio.playbackRate = targetPlaybackRate;
              } else if (isNudged) {
                if (absDrift < 0.020) {
                  audio.playbackRate = targetPlaybackRate;
                } else {
                  const rateMultiplier = drift > 0 ? 1.08 : 0.92;
                  audio.playbackRate = Math.min(4.0, Math.max(0.25, parseFloat((targetPlaybackRate * rateMultiplier).toFixed(3))));
                }
              } else if (absDrift >= 0.065 && absDrift >= 0.05 * currentRate) {
                const rateMultiplier = drift > 0 ? 1.08 : 0.92;
                audio.playbackRate = Math.min(4.0, Math.max(0.25, parseFloat((targetPlaybackRate * rateMultiplier).toFixed(3))));
              }
            }
          }
        }
      } else {
        if (activeSegmentAudiosRef.current[segKey]) {
          const item = activeSegmentAudiosRef.current[segKey];
          item.cleanupReadinessListeners?.();
          item.cleanupAudioHealthListeners?.();
          if (!item.audio.paused) {
            item.audio.pause();
          }
          item.audio.playbackRate = currentRate;
          delete activeSegmentAudiosRef.current[segKey];
        }
      }
    });
  }, [videoRef, stopAllSegmentAudios, stopHtmlSegmentAudios, getSegmentAudio, probeUrlLeadingSilence, seriesId, episodeId]);

  // PERF: During playback, sync segment audio & Clean Demucs BGM via ~60Hz RAF loop (bypasses React re-render)
  useEffect(() => {
    if (!isPlaying) {
      stopAllSegmentAudios();
      return;
    }

    const { hasSegmentAudios: hsa, isAudioBaked: ab, voiceSettings: vs0, cleanBgAudioUrl: bgUrl0 } = segAudioConfigRef.current;
    const hasExtBg0 = Boolean((vs0?.enableCustomBgm && vs0?.customBgmUrl) || bgUrl0);
    if (ab || (!hsa && !hasExtBg0)) {
      stopAllSegmentAudios();
      return;
    }

    // Pause master narration audio to prevent double-audio/echo when playing direct segments
    if (hsa && narrationAudioRef.current && !narrationAudioRef.current.paused) {
      narrationAudioRef.current.pause();
    }

    let animId;
    let lastSyncPerf = 0;
    let lastDiagnosticsPerf = 0;
    let lastFrameCount = null;
    const syncLoop = () => {
      const nowPerf = performance.now();
      if (nowPerf - lastSyncPerf >= 32) {
        lastSyncPerf = nowPerf;
        const v = videoRef?.current;
        if (!v || v.paused || v.seeking || v.readyState < 3) {
          animId = requestAnimationFrame(syncLoop);
          return;
        }
        // Video is actively playing with readyState >= 3 and not seeking; clear any stale buffering latch
        if (videoBufferingRef.current) {
          videoBufferingRef.current = false;
        }
        const { videoClips: vc, hasSegmentAudios: curHsa, voiceSettings: vs, cleanBgAudioUrl: bgUrl, scriptData: sd } = segAudioConfigRef.current;

        if (curHsa) {
          const tlNow = (v && Array.isArray(vc) && vc.length > 0)
            ? (mapSourceToTimelineTime(v.currentTime || 0, vc) ?? currentTimeRef.current)
            : (v?.currentTime ?? currentTimeRef.current);
          const isAdAtTl = Array.isArray(vc) && vc.some((c) => isAdClip(c) && tlNow >= (c.start ?? 0) - 0.02 && tlNow < (c.end ?? 0));

          const scheduler = webAudioSchedulerRef.current;
          const segments = getLiveSpeedPreviewSegments(sd?.segments || []);
          const enginePlan = getSegmentPlaybackEnginePlan(
            segments,
            effectiveUseWebAudioRef.current,
            scheduler?.isSupported()
          );
          if (!enginePlan.useWebAudio) scheduler?.stopAll();
          if (enginePlan.useWebAudio) {
            const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
            const isKhmerMuted = khmerVal <= 0.01 || isAdAtTl;
            const htmlAudioOnlySet = new Set(enginePlan.htmlAudioSegments);
            const audioContext = scheduler?.ensureContext();
            if (shouldUseHtmlAudioFallback(enginePlan, audioContext?.state)) {
              scheduler.stopAll();
              syncSegmentAudiosAtTime(tlNow, { allowFallbackFromWebAudio: enginePlan.useWebAudio, isAdAtTl });
            } else {
              scheduler.syncAtTimelineTime({
                timelineNow: tlNow,
                playbackRate: v?.playbackRate || 1.0,
                segments,
                seriesId,
                episodeId,
                htmlAudioOnlyKeys: segments
                  .map((seg, idx) => htmlAudioOnlySet.has(seg)
                    ? String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx))
                    : null)
                  .filter(Boolean),
                khmerVolume: khmerVal,
                isKhmerMuted,
                lookaheadSec: 2.2,
                getLiveTimelineNow: () => {
                  const liveV = videoRef?.current;
                  const { videoClips: liveVc } = segAudioConfigRef.current;
                  if (!liveV) return currentTimeRef.current || 0;
                  return (Array.isArray(liveVc) && liveVc.length > 0)
                    ? (mapSourceToTimelineTime(liveV.currentTime || 0, liveVc) ?? currentTimeRef.current)
                    : (liveV.currentTime || 0);
                },
              });
              if (shouldUseHtmlAudioFallback(enginePlan, scheduler.ctx?.state)) {
                scheduler.stopAll();
                syncSegmentAudiosAtTime(tlNow, { allowFallbackFromWebAudio: true, isAdAtTl });
              } else if (enginePlan.htmlAudioSegments.length > 0) {
                syncSegmentAudiosAtTime(tlNow, { isAdAtTl });
              } else if (Object.keys(activeSegmentAudiosRef.current).length > 0) {
                stopHtmlSegmentAudios();
              }
            }
            if (showDiagnosticsRef.current && nowPerf - lastDiagnosticsPerf >= 2000) {
              const diag = scheduler.getDiagnostics();
              if (diag && Number.isFinite(diag.lastDriftMs)) {
                const roundedDrift = Math.round(diag.lastDriftMs);
                setAudioDriftMs((prev) => (prev === roundedDrift ? prev : roundedDrift));
              }
            }
          } else {
            syncSegmentAudiosAtTime(tlNow, { isAdAtTl });
          }
        }

        // Read actual presented-frame counters every 2s only when Diagnostics panel is visible (avoid unnecessary React re-renders)
        if (nowPerf - lastDiagnosticsPerf >= 2000) {
          if (showDiagnosticsRef.current) {
            try {
              const q = v.getVideoPlaybackQuality?.();
              if (q && Number.isFinite(q.totalVideoFrames) && Number.isFinite(q.droppedVideoFrames)) {
                const frameCount = q.totalVideoFrames - q.droppedVideoFrames;
                if (lastFrameCount !== null && frameCount >= lastFrameCount && lastDiagnosticsPerf > 0) {
                  const nextFps = Math.round((frameCount - lastFrameCount) * 1000 / (nowPerf - lastDiagnosticsPerf));
                  setMeasuredFps((prev) => (prev === nextFps ? prev : nextFps));
                }
                lastFrameCount = frameCount;
                const nextDropped = q.droppedVideoFrames;
                setDroppedVideoFrames((prev) => (prev === nextDropped ? prev : nextDropped));
              }
            } catch (_) {}
          }
          lastDiagnosticsPerf = nowPerf;
        }

        // Authoritative Demucs BGM / Custom Loop BGM sync (0.20s drift threshold + 500ms cooldown avoids re-seeking large streams on minor jitter)
        const bg = cleanBgAudioRef.current;
        const isLoopBgm = Boolean(vs?.enableCustomBgm && vs?.customBgmUrl);
        const hasActiveExternalBg = isLoopBgm || Boolean(bgUrl);
        if (bg && hasActiveExternalBg && v && !v.paused && !v.seeking && Number.isFinite(v.currentTime)) {
          if (bgGainGraphRef.current?.ctx?.state === 'suspended') {
            bgGainGraphRef.current.ctx.resume().catch(() => {});
          }
          const baseRate = v.playbackRate || 1.0;
          if (bg.playbackRate !== baseRate) bg.playbackRate = baseRate;
          const expectedBgTime = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
          const bgDrift = Math.abs(bg.currentTime - expectedBgTime);
          const nowMs = performance.now();
          const bgDriftThreshold = Math.max(0.22, 0.18 * baseRate);
          if (bg.readyState >= 2 && !bg.seeking && bgDrift > bgDriftThreshold && (nowMs - (lastBgmSeekMsRef.current || 0) >= 500)) {
            lastBgmSeekMsRef.current = nowMs;
            bg.currentTime = expectedBgTime;
          }
          if (bg.paused) bg.play().catch(() => {});
        }
      }
      animId = requestAnimationFrame(syncLoop);
    };
    animId = requestAnimationFrame(syncLoop);
    return () => cancelAnimationFrame(animId);
  }, [isPlaying, effectiveAudioBaked, syncSegmentAudiosAtTime, stopAllSegmentAudios, stopHtmlSegmentAudios, videoRef, hasSegmentAudios, cleanBgAudioUrl, voiceSettings?.enableDemucs]);

  // Helper: Idempotent audio play to prevent promise rejection warnings & duplicate starts
  const safePlayNarration = (a) => {
    if (!a || !a.paused || isPlayPendingRef.current) return;
    const nowTime = currentTimeRef.current;
    if (a.duration && Number.isFinite(a.duration) && nowTime >= a.duration) return;

    isPlayPendingRef.current = true;
    const khmerVolume = normalizeKhmerVolume(segAudioConfigRef.current.voiceSettings?.khmerVolume);
    const isKhmerMuted = khmerVolume <= 0.01;
    applyNarrationGain(khmerVolume, isKhmerMuted);
    const p = playAudioElement(a, {
      muted: isKhmerMuted,
      playbackRate: a.playbackRate || 1.0,
    });
    if (p && typeof p.then === 'function') {
      p.then(() => {
        isPlayPendingRef.current = false;
      }).catch((err) => {
        isPlayPendingRef.current = false;
        if (err.name !== 'AbortError') {
          console.warn('[NarrationSync] Play notice:', err);
        }
      });
    } else {
      isPlayPendingRef.current = false;
    }
  };

  // Synchronize Khmer AI Voice & Clean Demucs BGM Playback with Canonical Timeline Playhead
  useEffect(() => {
    if (effectiveAudioBaked) {
      if (narrationAudioRef.current && !narrationAudioRef.current.paused) {
        narrationAudioRef.current.pause();
      }
      if (cleanBgAudioRef.current && !cleanBgAudioRef.current.paused) {
        cleanBgAudioRef.current.pause();
      }
      return;
    }

    const v = videoRef?.current;
    const canAdvance = Boolean(isPlaying && v && !v.paused && !v.seeking && v.readyState >= 3 && !videoBufferingRef.current);
    const isLoopBgm = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
    const hasExtBg = isLoopBgm || Boolean(cleanBgAudioUrl && effectiveDemucsEnabled);
    if (canAdvance) {
      if (cleanBgAudioRef.current && hasExtBg) {
        const bg = cleanBgAudioRef.current;
        if (v && Number.isFinite(v.currentTime)) {
          const targetBgT = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
          if (Math.abs(bg.currentTime - targetBgT) > 0.25) {
            bg.currentTime = targetBgT;
          }
        }
        if (bg.paused) {
          bg.play().catch(() => {});
        }
      }
    } else {
      if (cleanBgAudioRef.current && !cleanBgAudioRef.current.paused) {
        cleanBgAudioRef.current.pause();
      }
    }

    const a = narrationAudioRef.current;
    if (!a || !fullAudioUrl || hasSegmentAudios) return;

    if (canAdvance) {
      const targetTime = (v && Array.isArray(videoClips) && videoClips.length > 0)
        ? (mapSourceToTimelineTime(v.currentTime || 0, videoClips) ?? currentTimeRef.current)
        : currentTimeRef.current;
      if (a.duration && Number.isFinite(a.duration) && targetTime >= a.duration) {
        if (!a.paused) a.pause();
        return;
      }
      // Only snap if desync is severe (> 0.40s) before starting playback to prevent double-seek stall
      if (a.readyState >= 1 && !a.seeking && Number.isFinite(targetTime) && Math.abs(a.currentTime - targetTime) > 0.40) {
        const maxTime = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : targetTime;
        a.currentTime = Math.min(targetTime, maxTime);
      }
      if (a.paused && (!a.duration || targetTime < a.duration)) {
        safePlayNarration(a);
      }
    } else {
      isPlayPendingRef.current = false;
      if (!a.paused) {
        a.pause();
      }
      a.playbackRate = v?.playbackRate || 1.0;
    }
  }, [isPlaying, effectiveAudioBaked, audioGenerated, fullAudioUrl, hasSegmentAudios, videoClips, videoRef, cleanBgAudioUrl, voiceSettings?.enableDemucs]);

  // Sync event hooks on video element (Robust 3-Tier Sync: 0-40ms lock, 40-450ms hysteresis nudge, >450ms seek)
  useEffect(() => {
    const v = videoRef?.current;
    if (!v) return;

    // Helper to compute video canonical timeline time
    const getTargetTimelineTime = () => {
      let target = v.currentTime || 0;
      if (Array.isArray(videoClips) && videoClips.length > 0) {
        const mapped = mapSourceToTimelineTime(target, videoClips);
        if (Number.isFinite(mapped)) {
          return mapped;
        }
      }
      return target;
    };

    const handleSync = () => {
      if (v.paused || v.seeking || v.readyState < 3) return;
      if (videoBufferingRef.current) {
        videoBufferingRef.current = false;
      }
      // Clean Demucs BGM / Custom Loop BGM play resumption; authoritative seeking is delegated to syncLoop
      const { voiceSettings: vs, cleanBgAudioUrl: bgUrl, isAudioBaked: ab } = segAudioConfigRef.current;
      const bg = cleanBgAudioRef.current;
      const hasExtBg = Boolean((vs?.enableCustomBgm && vs?.customBgmUrl) || bgUrl);
      if (bg && !ab && hasExtBg && !v.paused && !v.seeking) {
        if (bg.paused) bg.play().catch(() => {});
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !fullAudioUrl || hasSegmentAudios) return;

      const targetTime = getTargetTimelineTime();

      if (a.duration && Number.isFinite(a.duration) && targetTime >= a.duration) {
        if (!a.paused) a.pause();
        return;
      }

      // Resume audio if video is playing and audio is unexpectedly paused
      if (!v.paused && a.paused && (!a.duration || targetTime < a.duration)) {
        safePlayNarration(a);
      }

      const baseRate = v.playbackRate || 1.0;
      const drift = targetTime - a.currentTime;
      const absDrift = Math.abs(drift);
      const isCurrentlyNudged = Math.abs(a.playbackRate - baseRate) > 0.005;
      const isStartupGrace = (performance.now() - playStartTimeRef.current) < 800;

      // Tier 3: Severe desync (> 0.45s) or explicit user seeking (suppressed during 800ms startup grace)
      if (v.seeking) {
        if (a.playbackRate !== baseRate) a.playbackRate = baseRate;
      } else if (absDrift > 0.45 && !isStartupGrace) {
        if (!a.seeking) {
          const maxTime = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : targetTime;
          a.currentTime = Math.min(targetTime, maxTime);
          if (a.playbackRate !== baseRate) a.playbackRate = baseRate;
        }
      } else if (isCurrentlyNudged) {
        // Tier 2 Recovery Hysteresis: continue nudge until drift falls below 20ms
        if (absDrift < 0.020) {
          a.playbackRate = baseRate;
        } else {
          const rateMultiplier = drift > 0 ? 1.08 : 0.92;
          a.playbackRate = parseFloat((baseRate * rateMultiplier).toFixed(3));
        }
      } else if (absDrift >= 0.040) {
        // Tier 2 Activation: drift exceeded 40ms, apply bounded temporary rate nudge
        const rateMultiplier = drift > 0 ? 1.08 : 0.92;
        a.playbackRate = parseFloat((baseRate * rateMultiplier).toFixed(3));
      } else if (a.playbackRate !== baseRate) {
        // Tier 1: Drift is < 40ms; preserve nominal rate
        a.playbackRate = baseRate;
      }
    };

    const handlePlay = () => {
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        const ctx = graphRef.current?.ctx;
        if (ctx && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      }
      // Defer speech until video has enough data to advance its clock.
      if (v.seeking || v.readyState < 3) {
        if (!v.paused) videoBufferingRef.current = true;
        return;
      }
      if (videoBufferingRef.current) {
        videoBufferingRef.current = false;
      }

      const { voiceSettings: vs, cleanBgAudioUrl: bgUrl, isAudioBaked: ab } = segAudioConfigRef.current;
      const bg = cleanBgAudioRef.current;
      const isLoopBgm = Boolean(vs?.enableCustomBgm && vs?.customBgmUrl);
      const hasExtBg = isLoopBgm || Boolean(bgUrl);
      if (bg && !ab && hasExtBg) {
        if (Number.isFinite(v.currentTime)) {
          bg.currentTime = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
        }
        bg.play().catch(() => {});
      }

      if (hasSegmentAudios && !ab) {
        const tlNow = getTargetTimelineTime();
        const scheduler = webAudioSchedulerRef.current;
        const segments = getLiveSpeedPreviewSegments(segAudioConfigRef.current.scriptData?.segments || []);
        const enginePlan = getSegmentPlaybackEnginePlan(
          segments,
          effectiveUseWebAudioRef.current,
          scheduler?.isSupported()
        );
        const audioContext = enginePlan.useWebAudio ? scheduler.ensureContext() : null;
        preloadSegmentsAroundTime(tlNow, { forcePlaying: true, priority: true });
        if (enginePlan.useWebAudio && !shouldUseHtmlAudioFallback(enginePlan, audioContext?.state)) {
          const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
          const htmlAudioOnlySet = new Set(enginePlan.htmlAudioSegments);
          scheduler.syncAtTimelineTime({
            timelineNow: tlNow,
            playbackRate: v.playbackRate || 1.0,
            segments,
            seriesId,
            episodeId,
            htmlAudioOnlyKeys: segments
              .map((seg, idx) => htmlAudioOnlySet.has(seg)
                ? String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx))
                : null)
              .filter(Boolean),
            khmerVolume: khmerVal,
            isKhmerMuted: khmerVal <= 0.01,
            lookaheadSec: 2.2,
            getLiveTimelineNow: getTargetTimelineTime,
          });
          if (enginePlan.htmlAudioSegments.length > 0) {
            syncSegmentAudiosAtTime(tlNow);
          }
        } else {
          if (enginePlan.useWebAudio) scheduler.stopAll();
          syncSegmentAudiosAtTime(tlNow, { allowFallbackFromWebAudio: enginePlan.useWebAudio });
        }
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !fullAudioUrl || hasSegmentAudios) return;
      playStartTimeRef.current = performance.now();
      const targetTime = getTargetTimelineTime();
      a.playbackRate = v.playbackRate || 1.0;
      if (a.readyState >= 1 && Number.isFinite(targetTime)) {
        const maxTime = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : targetTime;
        if (Math.abs(a.currentTime - targetTime) > 0.04) {
          a.currentTime = Math.min(targetTime, maxTime);
        }
      }
      safePlayNarration(a);
    };

    const handlePause = () => {
      if (v.paused) videoBufferingRef.current = false;
      isPlayPendingRef.current = false;
      stopAllSegmentAudios();
      const bg = cleanBgAudioRef.current;
      if (bg && !bg.paused) {
        bg.pause();
      }
      const a = narrationAudioRef.current;
      if (a) {
        if (!a.paused) a.pause();
        a.playbackRate = v.playbackRate || 1.0;
      }
    };

    const handleSeeking = () => {
      isPlayPendingRef.current = false;
      // Stop active nodes & cancel stale in-flight decodes, while PRESERVING already-buffered
      // audio pool elements & decoded LRU buffers so seeking back & forth triggers voice at 0ms!
      stopAllSegmentAudios();
      abortPendingSegmentLoads({ releaseAudioPool: false });
      const bg = cleanBgAudioRef.current;
      if (bg && !bg.paused) {
        bg.pause();
      }
      const a = narrationAudioRef.current;
      if (a && !a.paused) {
        a.pause();
        a.playbackRate = v.playbackRate || 1.0;
      }
    };

    const handleSeeked = () => {
      if (!v.paused && !v.seeking && v.readyState >= 3 && videoBufferingRef.current) {
        videoBufferingRef.current = false;
      }
      const { voiceSettings: vs, cleanBgAudioUrl: bgUrl, isAudioBaked: ab } = segAudioConfigRef.current;
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        const ctx = graphRef.current?.ctx;
        if (ctx && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      }
      const bg = cleanBgAudioRef.current;
      const isLoopBgm = Boolean(vs?.enableCustomBgm && vs?.customBgmUrl);
      const hasExtBg = isLoopBgm || Boolean(bgUrl);
      if (bg && !ab && hasExtBg && !v.paused && v.readyState >= 3 && !videoBufferingRef.current) {
        if (Number.isFinite(v.currentTime)) {
          bg.currentTime = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
        }
        bg.play().catch(() => {});
      }

      if (hasSegmentAudios && !ab) {
        const tlNow = getTargetTimelineTime();
        preloadSegmentsAroundTime(tlNow, { forcePlaying: !v.paused, priority: true });
        if (v.paused) prewarmSegmentAudioAtTime(tlNow);
        const scheduler = webAudioSchedulerRef.current;
        const segments = getLiveSpeedPreviewSegments(segAudioConfigRef.current.scriptData?.segments || []);
        const enginePlan = getSegmentPlaybackEnginePlan(
          segments,
          effectiveUseWebAudioRef.current,
          scheduler?.isSupported()
        );
        const audioContext = enginePlan.useWebAudio ? scheduler.ensureContext() : null;
        if (!v.paused && v.readyState >= 3 && !videoBufferingRef.current) {
          if (shouldUseHtmlAudioFallback(enginePlan, audioContext?.state)) {
            if (enginePlan.useWebAudio) scheduler.stopAll();
            syncSegmentAudiosAtTime(tlNow, { allowFallbackFromWebAudio: enginePlan.useWebAudio });
          } else {
            if (enginePlan.useWebAudio) {
              const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
              const htmlAudioOnlySet = new Set(enginePlan.htmlAudioSegments);
              scheduler.syncAtTimelineTime({
                timelineNow: tlNow,
                playbackRate: v.playbackRate || 1.0,
                segments,
                seriesId,
                episodeId,
                htmlAudioOnlyKeys: segments
                  .map((seg, idx) => htmlAudioOnlySet.has(seg)
                    ? String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx))
                    : null)
                  .filter(Boolean),
                khmerVolume: khmerVal,
                isKhmerMuted: khmerVal <= 0.01,
                lookaheadSec: 2.2,
                getLiveTimelineNow: getTargetTimelineTime,
              });
            }
            if (enginePlan.htmlAudioSegments.length > 0) {
              syncSegmentAudiosAtTime(tlNow);
            }
          }
        }
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !fullAudioUrl || hasSegmentAudios) return;
      a.playbackRate = v.playbackRate || 1.0;

      const targetTime = getTargetTimelineTime();
      if (a.duration && Number.isFinite(a.duration) && targetTime >= a.duration) {
        if (!a.paused) a.pause();
        return;
      }
      if (a.readyState >= 1) {
        const maxTime = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : targetTime;
        a.currentTime = Math.min(targetTime, maxTime);
      }
      if (v.paused) return;
      if (!v.paused) {
        safePlayNarration(a);
      }
    };

    const handleVisibilityChange = () => {
      const a = narrationAudioRef.current;
      const { isAudioBaked: ab } = segAudioConfigRef.current;
      if (!a || ab || !audioGenerated || !fullAudioUrl || hasSegmentAudios) return;
      const targetTime = getTargetTimelineTime();
      if (document.visibilityState === 'visible' && !v.paused) {
        if (a.duration && Number.isFinite(a.duration) && targetTime >= a.duration) {
          if (!a.paused) a.pause();
          return;
        }
        if (a.readyState >= 1 && !a.seeking) {
          const maxTime = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : targetTime;
          a.currentTime = Math.min(targetTime, maxTime);
        }
        safePlayNarration(a);
      }
    };

    const handleRateChange = () => {
      const a = narrationAudioRef?.current;
      if (a && v) {
        a.playbackRate = v.playbackRate || 1.0;
      }
      const bg = cleanBgAudioRef?.current;
      if (bg && v) {
        bg.playbackRate = v.playbackRate || 1.0;
      }
    };

    // Web Audio uses its own clock: when video runs out of data, stop scheduled
    // voices and BGM once, then re-anchor to video time when playback resumes.
    const handleWaiting = () => {
      if (v.paused || videoBufferingRef.current) return;
      videoBufferingRef.current = true;
      handlePause();
      webAudioSchedulerRef.current?.lruCache.cancelPending();
      for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
      leadingSilenceInflightRef.current.clear();
    };
    const handlePlaying = () => {
      if (!videoBufferingRef.current) return;
      videoBufferingRef.current = false;
      if (!v.paused && !v.seeking) handlePlay();
    };
    // Single idempotent play listener (avoids play/playing race conditions)
    v.addEventListener('play', handlePlay);
    v.addEventListener('waiting', handleWaiting);
    v.addEventListener('playing', handlePlaying);
    v.addEventListener('timeupdate', handleSync);
    v.addEventListener('seeking', handleSeeking);
    v.addEventListener('seeked', handleSeeked);
    v.addEventListener('pause', handlePause);
    v.addEventListener('ended', handlePause);
    v.addEventListener('ratechange', handleRateChange);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      isPlayPendingRef.current = false;
      v.removeEventListener('play', handlePlay);
      v.removeEventListener('waiting', handleWaiting);
      v.removeEventListener('playing', handlePlaying);
      v.removeEventListener('timeupdate', handleSync);
      v.removeEventListener('seeking', handleSeeking);
      v.removeEventListener('seeked', handleSeeked);
      v.removeEventListener('pause', handlePause);
      v.removeEventListener('ended', handlePause);
      v.removeEventListener('ratechange', handleRateChange);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopAllSegmentAudios();
      if (narrationAudioRef.current) {
        if (!narrationAudioRef.current.paused) narrationAudioRef.current.pause();
        narrationAudioRef.current.playbackRate = 1.0;
      }
    };
  }, [videoRef, seriesId, episodeId, effectiveAudioBaked, audioGenerated, fullAudioUrl, hasSegmentAudios, videoClips, preloadSegmentsAroundTime, prewarmSegmentAudioAtTime, syncSegmentAudiosAtTime, stopAllSegmentAudios, abortPendingSegmentLoads]);


  // Real-time Live Smart Ducking during Video Preview (O(log N) optimized)
  const syncLiveDuckingAtTime = useCallback((evalTime, duckingVolumeOverride = null) => {
    const v = videoRef?.current;
    if (!v) return;

    // When audio is baked into the final MP4, restore video element to full volume
    // and let the baked mix handle everything. For un-fresh proxy previews that have
    // live narration, the <video> stays muted so live audio takes priority.
    if (effectiveAudioBaked) {
      applyVideoOriginalGain(1);
      return;
    }

    const t = Number.isFinite(evalTime) ? evalTime : 0;
    const duckVal = duckingVolumeOverride !== null &&
      duckingVolumeOverride !== undefined &&
      Number.isFinite(Number(duckingVolumeOverride))
      ? Number(duckingVolumeOverride)
      : (voiceSettings.duckingVolume !== undefined ? Number(voiceSettings.duckingVolume) : 0.15);
    const khmerVal = normalizeKhmerVolume(voiceSettings?.khmerVolume);

    const isSpeaking = speakingIntervals.length === 0 || findIntervalAtTime(speakingIntervals, t);

    const activeAdClip = Array.isArray(videoClips)
      ? videoClips.find((c) => isAdClip(c) && t >= ((c.start ?? 0) - 0.02) && t < (c.end ?? 0))
      : null;

    if (activeAdClip) {
      const rawAdVol = Number.isFinite(Number(voiceSettings?.videoAdVolume))
        ? Number(voiceSettings.videoAdVolume)
        : (Number.isFinite(Number(activeAdClip.adVolume)) ? Number(activeAdClip.adVolume) : 1.0);
      const adMuted = Boolean(activeAdClip.isMuted || rawAdVol <= 0.001);
      const clampedAdVol = adMuted ? 0 : Math.min(1.0, Math.max(0, rawAdVol));
      applyVideoOriginalGain(clampedAdVol, adMuted);
      if (cleanBgAudioRef.current) {
        if (!cleanBgAudioRef.current.muted) cleanBgAudioRef.current.muted = true;
        if (cleanBgAudioRef.current.volume !== 0) cleanBgAudioRef.current.volume = 0;
      }
      if (narrationAudioRef.current) {
        if (!narrationAudioRef.current.muted) narrationAudioRef.current.muted = true;
        if (narrationAudioRef.current.volume !== 0) narrationAudioRef.current.volume = 0;
      }
      return;
    }

    // Live Mute for muted video clips (Mute Original Audio per-clip)
    const isCurrentVideoClipMuted = Array.isArray(videoClips) && videoClips.some((c) => {
      const cStart = Number.isFinite(c.start) ? c.start : 0;
      const cEnd = Number.isFinite(c.end) ? c.end : 0;
      return c.isMuted && t >= (cStart - 0.02) && t < cEnd;
    });

    const isCustomBgmActive = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
    const isYoutubeSafeAudio = Boolean(voiceSettings?.youtubeSafeAudio && !isCustomBgmActive);
    const isDemucsActive = Boolean(isCustomBgmActive || (!isYoutubeSafeAudio && effectiveDemucsEnabled));
    if (isYoutubeSafeAudio || isDemucsActive) {
      applyVideoOriginalGain(0, true);
    } else if (isCurrentVideoClipMuted) {
      // Live Mute for muted video clips on dialogue (bit slg yy)
      applyVideoOriginalGain(0, true);
    } else if (duckVal === 0) {
      // Simple Ducking with 0% ducking: Mute during voice cues (bit slg yy), but UNMUTE during Gaps (berk slg simple)
      applyVideoOriginalGain(isSpeaking ? 0 : 1, isSpeaking);
    } else {
      // Proportional volume scaling: never force a 25% floor when user requests quiet audio (e.g. 1% -> 0.01)
      const targetVol = isSpeaking
        ? Math.min(1.0, Math.max(0, duckVal))
        : (speakingIntervals.length > 0 && duckVal > 0.05
            ? Math.min(1.0, duckVal * 1.4)
            : Math.min(1.0, Math.max(0, duckVal)));
      applyVideoOriginalGain(targetVol);
    }

    // Clean Demucs BGM playback during Live Preview (Zero Chinese Dialogue, 0-200% via Web Audio GainNode + limiter)
    if (cleanBgAudioRef.current) {
      // Explicit mute on a non-dialogue clip still mutes BGM; auto-muted dialogue clips never mute separated BGM/SFX
      const isExplicitBgClipMuted = !isCustomBgmActive && Array.isArray(videoClips) && videoClips.some((c) => {
        const cStart = Number.isFinite(c.start) ? c.start : 0;
        const cEnd = Number.isFinite(c.end) ? c.end : 0;
        return c.isMuted && !c.isDialogue && t >= (cStart - 0.02) && t < cEnd;
      });
      if (isYoutubeSafeAudio || isExplicitBgClipMuted || duckVal <= 0.005) {
        applyCleanBgGain(0, { muted: true });
      } else if (isDemucsActive) {
        const targetBgmVol = isSpeaking
          ? Math.min(2.0, Math.max(0, duckVal))
          : (speakingIntervals.length > 0 && duckVal > 0.05
              ? Math.min(2.0, duckVal * 1.4)
              : Math.min(2.0, Math.max(0, duckVal)));
        applyCleanBgGain(targetBgmVol, { muted: false });
      }
    }

    if (narrationAudioRef.current) {
      // Narration audio volume is governed by khmerVolume setting (0-200%+ via Web Audio GainNode + limiter).
      const isMutedBySetting = khmerVal <= 0.01;
      const shouldMute = isMutedBySetting || !fullAudioUrl;
      applyNarrationGain(khmerVal, shouldMute);
    }
  }, [audioGenerated, audioOutdated, fullAudioUrl, effectiveAudioBaked, speakingIntervals, voiceSettings, separationPreset, videoClips, videoRef, cleanBgAudioUrl, cleanBgMakeupGain, effectiveDemucsEnabled, applyCleanBgGain, applyNarrationGain, applyVideoOriginalGain]);

  useEffect(() => {
    const t = (isPlaying && Number.isFinite(playheadTimeRef?.current))
      ? playheadTimeRef.current
      : (Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : currentTime);
    syncLiveDuckingAtTime(t);
  }, [currentTime, isPlaying, playheadTimeRef, syncLiveDuckingAtTime]);

  useEffect(() => {
    if (typeof subscribePlayhead !== 'function') return undefined;
    let lastDuckSyncMs = 0;
    return subscribePlayhead((liveTime) => {
      if (!Number.isFinite(liveTime)) return;
      currentTimeRef.current = liveTime;
      if (hasSegmentAudios && Math.abs(liveTime - lastPreloadCenterRef.current) >= 2.5) {
        preloadSegmentsAroundTime(liveTime);
      }
      const nowMs = performance.now();
      if (nowMs - lastDuckSyncMs >= 120) {
        lastDuckSyncMs = nowMs;
        syncLiveDuckingAtTime(liveTime);
      }
    });
  }, [subscribePlayhead, hasSegmentAudios, preloadSegmentsAroundTime, syncLiveDuckingAtTime]);

  return {
    narrationAudioRef,
    narrationAudioSrc,
    cleanBgAudioRef,
    cleanBgAudioUrl,
    cleanBgMakeupGain,
    applyCleanBgGain,
    applyNarrationGain,
    syncLiveDuckingAtTime,
    activeSegmentAudiosRef,
    currentTimeRef,
    isPlayingRef,
    isPlayPendingRef,
    webAudioSchedulerRef,
    effectiveUseWebAudioRef,
    setUseWebAudioState,
    narrationError,
    setNarrationError,
    recoveryManagerRef,
    isFreshProxy,
    hasSegmentAudios,
    segAudioConfigRef,
    stopAllSegmentAudios,
    safePlayNarration,
    unlockAudioContext,
  };
}
