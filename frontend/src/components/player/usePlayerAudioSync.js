import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { mapSourceToTimelineTime } from '../../utils/timelineUtils';
import { isAdClip } from '../../utils/timelineOps';
import {
  findLeadingSilenceFromChannels,
  computeSegmentAudioSyncTarget,
  getSegmentRelativePlaybackRateForSegment,
  getSegmentPlaybackEnginePlan,
  isSegmentPlaybackWindowActive,
  getEpisodeAudioPlaybackPlan,
  normalizeKhmerVolume,
  playAudioElement,
  startSegmentAudioAtOffset,
  resolveSegmentAudioUrl,
  resolveSegmentStartSeconds,
  shouldLoadSegmentAudioUrl,
  resolveSegmentTimelineEndBound,
  buildNextSpokenSegmentStartMap,
  isAudioUrlForEpisodeScope,
  applySegmentSpeedDrafts,
  getUncachedActiveSegmentKeys,
  shouldUseHtmlAudioFallback,
  shouldPreferMasterNarration,
  computeLiveVideoAudioPlan,
  isSegmentVoiceSwitching,
} from '../../utils/audioSyncUtils';
import {
  getActiveDraftPreview,
  getSegmentSpeedDraftPreviewKey,
  getDraftPreviewVersion,
  hasActiveSegmentSpeedDraftPreviews,
} from '../../utils/sliderDraftPreview';
import { createAudioRecoveryManager } from '../../utils/audioAutoRecovery';
import { buildSpeakingIntervals, buildNonSpeechVocalIntervals, findIntervalAtTime } from '../../utils/speechIntervals';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import { getCanonicalBgVolume } from '../../utils/canonicalSchemas';
import { shouldApplyRealtimeInnerThoughtReverb } from '../../utils/voiceCacheUtils';
import {
  SegmentAudioBlobCache,
  selectPooledAudioSlotKey,
  retireActiveSegmentAudio,
  retireAllActiveSegmentAudios,
  shouldSeekAudioOnLoadedMetadata,
  hasSegmentAudioReachedEnd,
  initiateSegmentAudioPlay,
} from '../../utils/segmentAudioPool';
import {
  WebAudioScheduler,
  DEFAULT_PRELOAD_LOOKAHEAD_SEC,
  DEFAULT_PRELOAD_MAX_CLIPS,
  syncMediaElementInnerThoughtEffect,
  disconnectMediaElementInnerThoughtEffect,
  getSharedAudioContext,
} from '../../utils/webAudioScheduler';

export { buildSpeakingIntervals, buildNonSpeechVocalIntervals, findIntervalAtTime };

const EMPTY_VIDEO_CLIPS = [];
const sharedMediaElementSources = new WeakMap();

function getLiveSpeedPreviewSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) return segments;
  if (!hasActiveSegmentSpeedDraftPreviews()) return segments;
  let drafts = null;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const key = getSegmentSpeedDraftPreviewKey(segment, index);
    const speed = getActiveDraftPreview(key);
    if (Number.isFinite(speed)) {
      if (!drafts) drafts = new Map();
      drafts.set(key, speed);
    }
  }
  return drafts ? applySegmentSpeedDrafts(segments, drafts) : segments;
}

function buildMemoizedPlaybackPlan(segments, preferWebAudio, webAudioSupported) {
  const safeSegments = Array.isArray(segments) ? segments : [];
  const enginePlan = getSegmentPlaybackEnginePlan(safeSegments, preferWebAudio, webAudioSupported);
  const nextSpokenStartMap = buildNextSpokenSegmentStartMap(safeSegments);
  const htmlAudioOnlySet = new Set(enginePlan.htmlAudioSegments);
  const htmlAudioOnlyKeys = [];
  for (let idx = 0; idx < safeSegments.length; idx++) {
    const seg = safeSegments[idx];
    if (htmlAudioOnlySet.has(seg)) {
      htmlAudioOnlyKeys.push(String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx)));
    }
  }
  return {
    liveSegments: safeSegments,
    enginePlan,
    nextSpokenStartMap,
    htmlAudioOnlySet,
    htmlAudioOnlyKeys,
  };
}

function stripUrlQueryAndOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const withoutQuery = rawUrl.trim().split(/[?#]/, 1)[0].replace(/\\/g, '/');
  try {
    if (/^https?:\/\//i.test(withoutQuery)) {
      return decodeURIComponent(new URL(withoutQuery).pathname).toLowerCase();
    }
    return decodeURIComponent(withoutQuery).toLowerCase();
  } catch {
    return withoutQuery.toLowerCase();
  }
}

function extractUrlTimestampParam(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return 0;
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return 0;
  try {
    const queryPart = rawUrl.slice(qIdx + 1).split('#')[0];
    const ts = Number(new URLSearchParams(queryPart).get('t'));
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  } catch {
    return 0;
  }
}

function appendCacheBusterToUrl(rawUrl, ts = Date.now()) {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed) return trimmed;
  const [base, hashPart] = trimmed.split('#');
  const [pathPart, queryPart] = base.split('?');
  const params = new URLSearchParams(queryPart || '');
  params.set('t', String(ts));
  return `${pathPart}?${params.toString()}${hashPart ? `#${hashPart}` : ''}`;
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
  seekEpochRef = null,
  isVideoStalledRef = null,
  isPlaying,
  audioGenerated,
  audioOutdated,
  fullAudioUrl,
  voiceSettings,
  bgmAudioUrl = null,
  separationPreset = 'turbo',
  cleanBgmMode = null,
  videoClips,
  isVideoTrackMuted = false,
  isVoiceTrackMuted = false,
  setAudioDriftMs,
  setMeasuredFps,
  setDroppedVideoFrames,
  showDiagnostics = false,
}) {
  const nonSpeechIntervals = useMemo(
    () => buildNonSpeechVocalIntervals(scriptData?.segments),
    [scriptData?.segments]
  );
  const hasMutedVideoClips = useMemo(
    () => Array.isArray(videoClips) && videoClips.some((c) => c && (c.isMuted === true || c.muted === true)),
    [videoClips]
  );
  const hasAdVideoClips = useMemo(
    () => Array.isArray(videoClips) && videoClips.some(isAdClip),
    [videoClips]
  );

  const narrationAudioRef = useRef(null);
  const [narrationAudioSource, setNarrationAudioSource] = useState(null);
  const cleanBgAudioRef = useRef(null);
  const bgGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const narrationGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const videoGainGraphRef = useRef({ el: null, ctx: null, gainNode: null, limiter: null });
  const videoRefName = selectedVideo?.videoUrl || selectedVideo?.filePath || selectedVideo?.fileName || selectedVideo?.name;
  const [cleanBgAudio, setCleanBgAudio] = useState(null);
  const lastSepReadyRef = useRef({ key: '', at: 0 });
  const [cleanBgMakeupGain, setCleanBgMakeupGain] = useState(1);
  const cleanBgMakeupGainRef = useRef(1);
  cleanBgMakeupGainRef.current = cleanBgMakeupGain;
  const allowCleanBgm = !voiceSettings?.enableCustomBgm && !voiceSettings?.youtubeSafeAudio;
  const scopedBgmAudioUrl = (bgmAudioUrl && isAudioUrlForEpisodeScope(bgmAudioUrl, seriesId, episodeId))
    ? bgmAudioUrl
    : null;
  const scopedLocalCleanBgObj =
    cleanBgAudio?.url &&
    videoRefName &&
    cleanBgAudio.videoPath === videoRefName &&
    (!cleanBgAudio.seriesId || cleanBgAudio.seriesId === seriesId) &&
    (!cleanBgAudio.episodeId || cleanBgAudio.episodeId === episodeId) &&
    (!cleanBgAudio.separationPreset || !separationPreset || cleanBgAudio.separationPreset === separationPreset) &&
    isAudioUrlForEpisodeScope(cleanBgAudio.url, seriesId, episodeId)
      ? cleanBgAudio
      : null;
  // Prefer fresh local cleanBgAudio (updated from separation-status / demucs-separation-ready)
  // over potentially stale episode.bgmAudioUrl so preview never stays stuck on an old stem URL.
  const cleanBgAudioUrl = allowCleanBgm
    ? (scopedLocalCleanBgObj?.url || scopedBgmAudioUrl)
    : null;
  const activeCleanBgmMode = (
    separationPreset === 'fight_sfx' || voiceSettings?.fightSfxOnly
      ? 'full'
      : (
          scopedLocalCleanBgObj?.cleanBgmMode ||
          cleanBgmMode ||
          (String(cleanBgAudioUrl || '').toLowerCase().includes('selective_clean_bgm.wav') ? 'smart' : 'full')
        )
  );
  const effectiveDemucsEnabled = Boolean(cleanBgAudioUrl);
  const sfxPreserveIntervals = scopedLocalCleanBgObj?.sfxPreserveIntervals;
  const speakingIntervals = useMemo(
    () => (activeCleanBgmMode === 'smart'
      ? buildSpeakingIntervals(scriptData?.segments, {
          padBeforeSeconds: 0,
          padAfterSeconds: 0,
          mergeGapSeconds: 0,
          protectNonSpeech: true,
          preferSourceTiming: true,
          ...(Array.isArray(sfxPreserveIntervals) && sfxPreserveIntervals.length > 0
            ? { extraProtectedIntervals: sfxPreserveIntervals }
            : {}),
        })
      : buildSpeakingIntervals(scriptData?.segments)),
    [audioGenerated, fullAudioUrl, scriptData?.segments, activeCleanBgmMode, sfxPreserveIntervals]
  );

  // Route HTMLAudioElement through a Web Audio GainNode + Peak Limiter for the 200% volume range.
  const applyElementGainWithLimiter = useCallback((el, graphRef, targetGain, muted = false, smart = null) => {
    if (!el) return;
    const safeGain = muted ? 0 : Math.max(0, Math.min(16, Number(targetGain) || 0));
    const g = graphRef.current;

    if (muted || safeGain <= 0.001) {
      if (!el.muted) el.muted = true;
      if (el.volume !== 0) el.volume = 0;
      if (g.gainNode && g.ctx && g.ctx.state !== 'closed') {
        try {
          if (typeof g.gainNode.gain.cancelScheduledValues === 'function') {
            g.gainNode.gain.cancelScheduledValues(g.ctx.currentTime);
          }
          g.gainNode.gain.setValueAtTime(0, g.ctx.currentTime);
        } catch (_) {
          g.gainNode.gain.value = 0;
        }
      }
      return;
    }

    const needsBoost = smart || safeGain > 1.001 || (g.el === el && g.gainNode);
    if (needsBoost && typeof window !== 'undefined') {
      if (window.AudioContext || window.webkitAudioContext) {
        try {
          let canRouteViaWebAudio = true;
          if (g.el !== el || !g.gainNode || !g.ctx || g.ctx.state === 'closed') {
            const ctx = getSharedAudioContext();
            if (!ctx) throw new Error('Web Audio context unavailable');
            // Never capture an HTMLMediaElement via createMediaElementSource while AudioContext
            // is still suspended — that hijacks native audio output into a silent suspended graph.
            if (ctx.state !== 'running') {
              if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
                ctx.resume().catch(() => {});
              }
              canRouteViaWebAudio = false;
            } else {
              try {
                g.source?.disconnect();
                g.gainNode?.disconnect();
                g.limiter?.disconnect();
              } catch (_) {}
              const cachedSource = sharedMediaElementSources.get(el);
              let source = null;
              if (cachedSource && cachedSource.ctx === ctx && cachedSource.source) {
                source = cachedSource.source;
              } else {
                source = ctx.createMediaElementSource(el);
                sharedMediaElementSources.set(el, { ctx, source });
              }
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
              graphRef.current = { el, ctx, source, gainNode, limiter };
            }
          }
          if (canRouteViaWebAudio) {
            const active = graphRef.current;
            if (active.ctx.state === 'suspended') {
              active.ctx.resume().catch(() => {});
            }
            if (el.muted) el.muted = false;
            if (el.volume !== 1.0) el.volume = 1.0;
            const gain = active.gainNode.gain;
            const now = active.ctx.currentTime;
            gain.cancelScheduledValues(now);
            if (smart) {
              // Schedule ahead of the 120ms playhead refresh so short gaps survive slow frames.
              gain.setValueAtTime(safeGain, now);
              const rate = el.playbackRate || 1;
              for (const { start, end } of smart.intervals) {
                if (start > smart.time + rate) break;
                if (end <= smart.time) continue;
                if (start > smart.time) gain.setValueAtTime(smart.duck, now + (start - smart.time) / rate);
                gain.setValueAtTime(Math.max(1, smart.duck), now + (end - smart.time) / rate);
              }
            } else {
              gain.setTargetAtTime(safeGain, now, 0.015);
            }
            return;
          }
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

  const applyCleanBgGain = useCallback((rawLevel, { muted = false, smart = null } = {}) => {
    const effective = muted ? 0 : Math.max(0, Math.min(2.0, Number(rawLevel) || 0));
    applyElementGainWithLimiter(cleanBgAudioRef.current, bgGainGraphRef, effective, muted || effective <= 0.001, smart);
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
  const failedSegmentAudioUrlsRef = useRef(new Set());
  const segmentAudioSourcesRef = useRef(new Map());
  const segmentAudioMetaRef = useRef(new Map());
  const segmentBlobCacheRef = useRef(null);
  const getSegmentBlobCache = useCallback(() => {
    if (!segmentBlobCacheRef.current || segmentBlobCacheRef.current.destroyed) {
      segmentBlobCacheRef.current = new SegmentAudioBlobCache({
        maxEntries: 48,
        getProtectedUrls: () => {
          const urls = new Set();
          for (const item of Object.values(activeSegmentAudiosRef.current || {})) {
            if (item?.url) urls.add(item.url);
            if (item?.audio?.src) urls.add(item.audio.src);
          }
          return urls;
        },
      });
    }
    return segmentBlobCacheRef.current;
  }, []);
  useEffect(() => () => {
    segmentBlobCacheRef.current?.destroy();
    segmentBlobCacheRef.current = null;
  }, []);
  const leadingSilenceCacheRef = useRef(new Map());
  const leadingSilenceInflightRef = useRef(new Map());
  const leadingSilenceFailureRef = useRef(new Map());
  const audioProbeCtxRef = useRef(null);
  const htmlSegmentEffectCtxRef = useRef(null);
  const htmlSegmentEffectMapRef = useRef(new WeakMap());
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
  const syncLoopClipIdxRef = useRef(0);
  const videoBufferingRef = useRef(false);
  const syncLiveDuckingRef = useRef(null);
  const completedSegmentsRef = useRef(new Set());
  const lastObservedSeekEpochRef = useRef(Number.isFinite(seekEpochRef?.current) ? seekEpochRef.current : 0);
  const lastAudioTimelineNowRef = useRef(0);
  const audioDebugRef = useRef({
    audioMode: 'none',
    engine: 'html',
    seriesId: seriesId ?? null,
    episodeId: episodeId ?? null,
    seekEpoch: Number.isFinite(seekEpochRef?.current) ? seekEpochRef.current : 0,
    audioContextState: 'none',
    khmerVolume: 1.0,
    isVoiceTrackMuted: false,
    triggeredOrder: [],
    triggerCounts: {},
    duplicateTriggerCount: 0,
    resolvedUrls: {},
    completedKeys: [],
  });

  // Web Audio scheduling with a bounded decoded-buffer cache.
  const webAudioSchedulerRef = useRef(null);
  if (!webAudioSchedulerRef.current) {
    webAudioSchedulerRef.current = new WebAudioScheduler();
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
    audioOutdated,
    fullAudioUrl,
    seriesId,
    episodeId,
  }), [effectiveAudioBaked, scriptData?.segments, audioGenerated, audioOutdated, fullAudioUrl, seriesId, episodeId]);
  const scopedFullAudioUrl = (fullAudioUrl && isAudioUrlForEpisodeScope(fullAudioUrl, seriesId, episodeId))
    ? fullAudioUrl
    : null;
  const preferMasterNarration = shouldPreferMasterNarration({
    fullAudioUrl: scopedFullAudioUrl,
    audioOutdated,
    segments: scriptData?.segments,
    audioBaked: effectiveAudioBaked,
    seriesId,
    episodeId,
  });
  const narrationSourceKey = JSON.stringify([seriesId, episodeId, scopedFullAudioUrl, preferMasterNarration]);
  const narrationAudioSrc = narrationAudioSource?.key === narrationSourceKey
    ? narrationAudioSource.src
    : '';
  const hasSegmentAudios = episodeAudioPlan.mode === 'segments' && !preferMasterNarration;

  // P1-FE-1: Memoize playback engine plan & nextSpokenStartMap on segment/mode changes (0ms per 32ms RAF tick)
  const webAudioSupported = Boolean(webAudioSchedulerRef.current?.isSupported());
  const basePlaybackPlan = useMemo(
    () => buildMemoizedPlaybackPlan(scriptData?.segments || [], useWebAudioState, webAudioSupported),
    [scriptData?.segments, useWebAudioState, webAudioSupported]
  );
  const draftPlanCacheRef = useRef({ segments: null, useWebAudio: null, version: -1, plan: null });

  // Refs to hold latest values for RAF / preload loops without re-triggering effects
  const segAudioConfigRef = useRef({
    voiceSettings,
    videoClips,
    scriptData,
    hasSegmentAudios,
    renderedVideo,
    cleanBgAudioUrl,
    fullAudioUrl,
    scopedFullAudioUrl,
    audioGenerated,
    preferMasterNarration,
    isFreshProxy,
    isAudioBaked: effectiveAudioBaked,
    isVisualBaked: effectiveVisualBaked,
    isVideoTrackMuted,
    isVoiceTrackMuted,
    basePlaybackPlan,
  });
  useEffect(() => {
    segAudioConfigRef.current = {
      voiceSettings,
      videoClips,
      scriptData,
      hasSegmentAudios,
      renderedVideo,
      cleanBgAudioUrl,
      fullAudioUrl,
      scopedFullAudioUrl,
      audioGenerated,
      preferMasterNarration,
      isFreshProxy,
      isAudioBaked: effectiveAudioBaked,
      isVisualBaked: effectiveVisualBaked,
      isVideoTrackMuted,
      isVoiceTrackMuted,
      basePlaybackPlan,
    };
  }, [
    voiceSettings,
    videoClips,
    scriptData,
    hasSegmentAudios,
    renderedVideo,
    cleanBgAudioUrl,
    fullAudioUrl,
    scopedFullAudioUrl,
    audioGenerated,
    preferMasterNarration,
    isFreshProxy,
    effectiveAudioBaked,
    effectiveVisualBaked,
    isVideoTrackMuted,
    isVoiceTrackMuted,
    basePlaybackPlan,
  ]);

  const publishAudioDebugSnapshot = useCallback(() => {
    if (typeof window === 'undefined') return;
    const cfg = segAudioConfigRef.current;
    const dbg = audioDebugRef.current;
    dbg.audioMode = cfg.isAudioBaked
      ? 'baked'
      : (cfg.preferMasterNarration ? 'master_narration' : (cfg.hasSegmentAudios ? 'segments' : 'none'));
    dbg.engine = effectiveUseWebAudioRef.current ? 'webaudio' : 'html';
    dbg.seriesId = seriesId ?? null;
    dbg.episodeId = episodeId ?? null;
    dbg.seekEpoch = lastObservedSeekEpochRef.current;
    dbg.audioContextState =
      webAudioSchedulerRef.current?.ctx?.state ||
      htmlSegmentEffectCtxRef.current?.state ||
      narrationGainGraphRef.current?.ctx?.state ||
      bgGainGraphRef.current?.ctx?.state ||
      'none';
    dbg.khmerVolume = normalizeKhmerVolume(cfg.voiceSettings?.khmerVolume);
    dbg.isVoiceTrackMuted = Boolean(cfg.isVoiceTrackMuted);
    dbg.completedKeys = Array.from(completedSegmentsRef.current);
    window.__studioAudioPlaybackDebug = dbg;
  }, [seriesId, episodeId]);

  const resetPlaybackSessionTracking = useCallback((nextEpoch = null) => {
    completedSegmentsRef.current.clear();
    lastAudioTimelineNowRef.current = 0;
    webAudioSchedulerRef.current?.resetCompletedSegments?.();
    const dbg = audioDebugRef.current;
    if (nextEpoch !== null && Number.isFinite(nextEpoch)) {
      dbg.seekEpoch = nextEpoch;
    }
    dbg.triggeredOrder = [];
    dbg.triggerCounts = {};
    dbg.duplicateTriggerCount = 0;
    dbg.completedKeys = [];
    publishAudioDebugSnapshot();
  }, [publishAudioDebugSnapshot]);

  const syncSeekEpochIfChanged = useCallback(() => {
    if (!seekEpochRef || !Number.isFinite(seekEpochRef.current)) return false;
    if (seekEpochRef.current !== lastObservedSeekEpochRef.current) {
      lastObservedSeekEpochRef.current = seekEpochRef.current;
      resetPlaybackSessionTracking(seekEpochRef.current);
      return true;
    }
    return false;
  }, [seekEpochRef, resetPlaybackSessionTracking]);

  const recordSegmentTrigger = useCallback((segKey, url, timelineNow, engineName = 'html') => {
    const key = String(segKey);
    const dbg = audioDebugRef.current;
    const nextCount = (dbg.triggerCounts[key] || 0) + 1;
    dbg.triggerCounts[key] = nextCount;
    if (nextCount > 1) {
      dbg.duplicateTriggerCount += 1;
    }
    dbg.triggeredOrder.push({
      segKey: key,
      url: url || null,
      timelineNow: Number.isFinite(timelineNow) ? Number(timelineNow.toFixed(3)) : 0,
      engine: engineName,
      atMs: Date.now(),
    });
    if (dbg.triggeredOrder.length > 500) {
      dbg.triggeredOrder.shift();
    }
    if (url) {
      dbg.resolvedUrls[key] = url;
    }
    publishAudioDebugSnapshot();
  }, [publishAudioDebugSnapshot]);

  const resolveCanonicalTimelineNow = useCallback((videoEl) => {
    syncSeekEpochIfChanged();
    const playingNow = Boolean(isPlayingRef.current);
    if (playingNow && Number.isFinite(playheadTimeRef?.current)) {
      const livePlayhead = playheadTimeRef.current;
      if (livePlayhead >= lastAudioTimelineNowRef.current) {
        lastAudioTimelineNowRef.current = livePlayhead;
      }
      return Math.max(lastAudioTimelineNowRef.current, livePlayhead);
    }
    const { videoClips: vc, renderedVideo: rv } = segAudioConfigRef.current;
    const v = videoEl ?? videoRef?.current;
    if (!v) {
      return Number.isFinite(playheadTimeRef?.current)
        ? playheadTimeRef.current
        : (currentTimeRef.current || 0);
    }
    if (rv || !Array.isArray(vc) || vc.length === 0) {
      const raw = Number.isFinite(v.currentTime) ? v.currentTime : (currentTimeRef.current || 0);
      if (playingNow) {
        const mono = Math.max(lastAudioTimelineNowRef.current, raw);
        lastAudioTimelineNowRef.current = mono;
        return mono;
      }
      return raw;
    }
    const curClipIdx = syncLoopClipIdxRef.current >= 0 && syncLoopClipIdxRef.current < vc.length
      ? syncLoopClipIdxRef.current
      : 0;
    const mapped = mapSourceToTimelineTime(v.currentTime || 0, vc, curClipIdx);
    let tlNow = Number.isFinite(mapped)
      ? mapped
      : (Number.isFinite(playheadTimeRef?.current) ? playheadTimeRef.current : (currentTimeRef.current || 0));
    const curC = vc[curClipIdx];
    if (!(curC && tlNow >= (curC.start ?? 0) - 0.005 && tlNow < (curC.end ?? 0))) {
      const nextC = curClipIdx + 1 < vc.length ? vc[curClipIdx + 1] : null;
      if (nextC && tlNow >= (nextC.start ?? 0) - 0.005 && tlNow < (nextC.end ?? 0)) {
        syncLoopClipIdxRef.current = curClipIdx + 1;
      } else {
        let foundIdx = -1;
        for (let i = curClipIdx; i < vc.length; i++) {
          const c = vc[i];
          if (c && tlNow >= (c.start ?? 0) - 0.005 && tlNow < (c.end ?? 0)) {
            foundIdx = i;
            break;
          }
        }
        if (foundIdx === -1 && !playingNow) {
          foundIdx = vc.findIndex((c) => c && tlNow >= (c.start ?? 0) - 0.005 && tlNow < (c.end ?? 0));
        }
        if (foundIdx !== -1) syncLoopClipIdxRef.current = foundIdx;
      }
    }
    if (playingNow) {
      if (tlNow < lastAudioTimelineNowRef.current) {
        tlNow = lastAudioTimelineNowRef.current;
      } else {
        lastAudioTimelineNowRef.current = tlNow;
      }
    }
    return tlNow;
  }, [playheadTimeRef, syncSeekEpochIfChanged, videoRef]);

  useEffect(() => {
    publishAudioDebugSnapshot();
  }, [
    publishAudioDebugSnapshot,
    effectiveAudioBaked,
    preferMasterNarration,
    hasSegmentAudios,
    useWebAudioState,
    voiceSettings?.khmerVolume,
    isVoiceTrackMuted,
    isPlaying,
  ]);

  const getActivePlaybackPlan = useCallback(() => {
    const cfg = segAudioConfigRef.current;
    if (!hasActiveSegmentSpeedDraftPreviews()) {
      return cfg.basePlaybackPlan;
    }
    const rawSegs = cfg.scriptData?.segments || [];
    const draftVersion = getDraftPreviewVersion();
    const useWebAudio = Boolean(effectiveUseWebAudioRef.current);
    const cache = draftPlanCacheRef.current;
    if (
      cache.plan &&
      cache.segments === rawSegs &&
      cache.useWebAudio === useWebAudio &&
      cache.version === draftVersion
    ) {
      return cache.plan;
    }
    const liveSegs = getLiveSpeedPreviewSegments(rawSegs);
    const plan = liveSegs === rawSegs
      ? cfg.basePlaybackPlan
      : buildMemoizedPlaybackPlan(liveSegs, useWebAudio, Boolean(webAudioSchedulerRef.current?.isSupported()));
    draftPlanCacheRef.current = { segments: rawSegs, useWebAudio, version: draftVersion, plan };
    return plan;
  }, []);

  const stopHtmlSegmentAudios = useCallback(() => {
    retireAllActiveSegmentAudios(activeSegmentAudiosRef.current);
  }, []);

  const syncPooledSegmentInnerThoughtEffect = useCallback((audio, seg, rawUrl, { targetVolume = 1.0, muted = false } = {}) => {
    if (!audio || typeof window === 'undefined') return false;
    const enableReverb = shouldApplyRealtimeInnerThoughtReverb(seg, rawUrl);
    const needsBoost = !muted && Number(targetVolume) > 1.001;
    const hasWrapped = htmlSegmentEffectMapRef.current.has(audio);
    if (!enableReverb && !needsBoost && !hasWrapped) return false;
    // Never capture & re-wire an HTMLAudioElement via createMediaElementSource mid-utterance
    // if AudioContext was still suspended after the first 80ms of playback (avoids audio drop).
    if (!hasWrapped && !audio.paused && audio.currentTime > 0.08 && htmlSegmentEffectCtxRef.current?.state !== 'running') {
      return false;
    }

    let ctx = htmlSegmentEffectCtxRef.current;
    if (!ctx || ctx.state === 'closed') {
      try {
        ctx = getSharedAudioContext();
        if (!ctx) return false;
        htmlSegmentEffectCtxRef.current = ctx;
      } catch (_err) {
        return false;
      }
    }

    const applyRouting = () => syncMediaElementInnerThoughtEffect(audio, {
      ctx,
      stateMap: htmlSegmentEffectMapRef.current,
      enableReverb,
      effectConfig: seg?.effectConfig || null,
      targetVolume,
      muted,
      onlyWhenRunning: true,
    });

    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx.resume()
        .then(() => {
          if (
            htmlSegmentEffectCtxRef.current === ctx &&
            ctx.state === 'running' &&
            !audio.paused &&
            !audio.ended &&
            (htmlSegmentEffectMapRef.current.has(audio) || audio.currentTime <= 0.08)
          ) {
            applyRouting();
          }
        })
        .catch(() => {});
    }

    return applyRouting();
  }, []);

  const stopAllSegmentAudios = useCallback(({ preserveCompleted = false } = {}) => {
    if (webAudioSchedulerRef.current) {
      try { webAudioSchedulerRef.current.stopAll({ preserveCompleted }); } catch (_) {}
    }
    stopHtmlSegmentAudios();
    if (!preserveCompleted) {
      completedSegmentsRef.current.clear();
      lastAudioTimelineNowRef.current = 0;
    }
  }, [stopHtmlSegmentAudios]);

  const abortPendingSegmentLoads = useCallback(({ releaseAudioPool = false } = {}) => {
    webAudioSchedulerRef.current?.cancelIdlePrewarm();
    webAudioSchedulerRef.current?.lruCache.cancelPending();
    for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
    leadingSilenceInflightRef.current.clear();
    if (!releaseAudioPool) {
      segmentBlobCacheRef.current?.abortInflight();
      return;
    }

    stopAllSegmentAudios();
    segmentBlobCacheRef.current?.clear({ revokeAll: true });
    Object.values(segmentAudioPoolRef.current).forEach((audio) => {
      disconnectMediaElementInnerThoughtEffect(audio, htmlSegmentEffectMapRef.current);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    });
    segmentAudioPoolRef.current = {};
    segmentAudioMetaRef.current.clear();
  }, [stopAllSegmentAudios]);

  const releaseAudioForVideoSourceChange = useCallback(() => {
    abortPendingSegmentLoads({ releaseAudioPool: true });
  }, [abortPendingSegmentLoads]);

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
    disconnectMediaElementInnerThoughtEffect(el, htmlSegmentEffectMapRef.current);
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch (_) {}
  }, []);

  const getSegmentAudio = useCallback((url, segStart = 0, { segKey = null, preferBlob = true } = {}) => {
    if (!shouldLoadSegmentAudioUrl(url, failedSegmentAudioUrlsRef.current)) return null;
    const slotKey = selectPooledAudioSlotKey(
      url,
      segKey,
      segmentAudioPoolRef.current,
      activeSegmentAudiosRef.current
    );
    let audio = segmentAudioPoolRef.current[slotKey];
    if (audio && (audio.error || audio.networkState === 3)) {
      if (audio.error?.code === 4 && !failedSegmentAudioUrlsRef.current.has(url)) {
        failedSegmentAudioUrlsRef.current.add(url);
        console.error(`[SegmentAudio] Not retrying missing audio URL: ${url}`);
      }
      releaseMediaElement(audio);
      delete segmentAudioPoolRef.current[slotKey];
      segmentAudioMetaRef.current.delete(slotKey);
      audio = null;
    }
    if (!shouldLoadSegmentAudioUrl(url, failedSegmentAudioUrlsRef.current)) return null;
    const cachedBlobUrl = preferBlob ? segmentBlobCacheRef.current?.get(url) : null;
    if (audio && cachedBlobUrl && audio.src && !audio.src.startsWith('blob:') && audio.paused && audio.readyState < 3) {
      const inUseByActive = Object.values(activeSegmentAudiosRef.current || {}).some((item) => item?.audio === audio);
      if (!inUseByActive) {
        try {
          audio.src = cachedBlobUrl;
          audio.load();
        } catch (_) {}
      }
    }
    if (!audio) {
      audio = new Audio();
      audio.preload = 'auto';
      audio.muted = false;
      audio.crossOrigin = 'anonymous';
      if ('preservesPitch' in audio) audio.preservesPitch = true;
      if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
      if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
      audio.addEventListener('error', () => {
        if (audio.error?.code === 4 && !failedSegmentAudioUrlsRef.current.has(url)) {
          failedSegmentAudioUrlsRef.current.add(url);
          console.error(`[SegmentAudio] Not retrying missing audio URL: ${url}`);
        }
      }, { once: true });
      audio.src = cachedBlobUrl || url;
      segmentAudioPoolRef.current[slotKey] = audio;
    }
    segmentAudioMetaRef.current.set(slotKey, { segStart, lastUsedMs: Date.now(), rawUrl: url });
    return audio;
  }, [releaseMediaElement]);

  const segmentAudioScopeRef = useRef(`${seriesId || ''}::${episodeId || ''}`);

  useEffect(() => {
    const currentScope = `${seriesId || ''}::${episodeId || ''}`;
    const isSameEpisodeScope = segmentAudioScopeRef.current === currentScope;
    segmentAudioScopeRef.current = currentScope;
    if (!isSameEpisodeScope) {
      segmentBlobCacheRef.current?.clear({ revokeAll: true });
    }

    const nextSources = new Map();
    for (const [index, segment] of (scriptData?.segments || []).entries()) {
      const key = String(segment?._uid ?? segment?.id ?? index);
      nextSources.set(key, {
        url: resolveSegmentAudioUrl(segment, seriesId, episodeId),
        voiceId: segment?.voiceOverride || segment?.voiceId || segment?.khmerVoiceId || segment?.voice || '',
      });
    }

    const nextActiveUrls = new Set();
    for (const current of nextSources.values()) {
      if (current?.url) nextActiveUrls.add(current.url);
    }

    const previousSources = segmentAudioSourcesRef.current;
    const changedEntries = [];
    for (const [key, previous] of previousSources) {
      const current = nextSources.get(key);
      const sourceChanged = !current || current.url !== previous.url || current.voiceId !== previous.voiceId;
      if (sourceChanged) changedEntries.push([key, previous, current]);
    }
    const shouldPreloadChangedTargets = isSameEpisodeScope && changedEntries.length <= 4;

    for (const [key, previous, current] of changedEntries) {
      const previousUrlStillReferenced = Boolean(previous.url && nextActiveUrls.has(previous.url));
      webAudioSchedulerRef.current?.hotSwapSegmentAudio({
        segmentId: key,
        oldAudioUrl: previousUrlStillReferenced ? null : previous.url,
        ...(shouldPreloadChangedTargets && current?.url ? { newAudioUrl: current.url, keepIfAlreadyLoaded: true } : {}),
      });

      if (previous.url && !previousUrlStillReferenced) {
        segmentBlobCacheRef.current?.invalidateUrl(previous.url);
        for (const poolKey of Object.keys(segmentAudioPoolRef.current)) {
          if (poolKey === previous.url || poolKey.startsWith(`${previous.url}::slot::`)) {
            const pooledAudio = segmentAudioPoolRef.current[poolKey];
            if (pooledAudio) releaseMediaElement(pooledAudio);
            delete segmentAudioPoolRef.current[poolKey];
            segmentAudioMetaRef.current.delete(poolKey);
          }
        }
        leadingSilenceCacheRef.current.delete(previous.url);
        failedSegmentAudioUrlsRef.current.delete(previous.url);
        const leadingSilenceController = leadingSilenceInflightRef.current.get(previous.url);
        if (leadingSilenceController) {
          leadingSilenceController.abort();
          leadingSilenceInflightRef.current.delete(previous.url);
        }
        leadingSilenceFailureRef.current.delete(previous.url);
      }

      completedSegmentsRef.current.delete(key);
      retireActiveSegmentAudio(activeSegmentAudiosRef.current, key);
    }

    for (const [key, current] of nextSources) {
      const previous = previousSources.get(key);
      if (previous && (previous.url !== current.url || previous.voiceId !== current.voiceId) && current.url) {
        failedSegmentAudioUrlsRef.current.delete(current.url);
      }
    }
    segmentAudioSourcesRef.current = nextSources;
  }, [scriptData?.segments, seriesId, episodeId, releaseMediaElement]);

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

    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineCtx && !(window.AudioContext || window.webkitAudioContext)) return;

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
          audioProbeCtxRef.current = OfflineCtx
            ? new OfflineCtx(1, 24000, 24000)
            : getSharedAudioContext();
          if (!audioProbeCtxRef.current) return;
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
        if (leadingSilenceInflightRef.current.get(url) === controller) {
          leadingSilenceInflightRef.current.delete(url);
        }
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
    const activePoolKeys = new Set(
      Object.values(activeSegmentAudiosRef.current)
        .map((item) => item?.poolKey)
        .filter(Boolean)
    );

    const candidates = urls
      .filter((poolKey) => {
        if (activePoolKeys.has(poolKey)) return false;
        const meta = segmentAudioMetaRef.current.get(poolKey);
        const rawUrl = meta?.rawUrl || poolKey;
        return !activeUrls.has(rawUrl);
      })
      .map((poolKey) => {
        const meta = segmentAudioMetaRef.current.get(poolKey);
        const segStart = meta?.segStart ?? centerTime;
        const dist = Math.abs(segStart - centerTime);
        const outsideWindow = segStart < (centerTime - 30) || segStart > (centerTime + 90);
        return { url: poolKey, dist, outsideWindow, lastUsedMs: meta?.lastUsedMs ?? 0 };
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
    try {
      const sharedCtx = getSharedAudioContext();
      if (sharedCtx) {
        if (!htmlSegmentEffectCtxRef.current || htmlSegmentEffectCtxRef.current.state === 'closed') {
          htmlSegmentEffectCtxRef.current = sharedCtx;
        }
        if (sharedCtx.state === 'suspended' && typeof sharedCtx.resume === 'function') {
          sharedCtx.resume().catch(() => {});
        }
      }
    } catch (_) {}
    const segCtx = htmlSegmentEffectCtxRef.current;
    if (segCtx && segCtx.state === 'suspended' && typeof segCtx.resume === 'function') {
      segCtx.resume().catch(() => {});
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

    // Never compete with an actively seeking, initializing, or buffering <video> decoder.
    // Waiting until video.readyState >= 2 keeps Chrome's 6-socket HTTP/1.1 pool free for first-frame video load.
    const activeVideo = videoRef?.current;
    const isPlayingNow = Boolean(forcePlaying || isPlayingRef.current);
    if (activeVideo && (activeVideo.seeking || videoBufferingRef.current)) {
      lastPreloadCenterRef.current = -Infinity;
      return;
    }
    if (isPlayingNow && activeVideo && activeVideo.readyState < 3) {
      return;
    }
    if (!isPlayingNow && activeVideo && activeVideo.readyState < 2) {
      lastPreloadCenterRef.current = -Infinity;
      return;
    }

    lastPreloadCenterRef.current = now;

    const webAudioLookaheadSec = DEFAULT_PRELOAD_LOOKAHEAD_SEC;
    const webAudioMaxClips = DEFAULT_PRELOAD_MAX_CLIPS;
    const htmlLookaheadSec = isPlayingNow ? 20 : 45;
    const voiceSwitchInFlight = sd.segments.some(isSegmentVoiceSwitching);
    const htmlMaxClips = isPlayingNow ? 6 : 7;
    const maxConcurrentPreloads = isPlayingNow ? 1 : 2;

    const scheduler = webAudioSchedulerRef.current;
    const { enginePlan } = getActivePlaybackPlan();
    if (enginePlan.useWebAudio) {
      if (priority) {
        scheduler.preloadPriorityWindow(enginePlan.webAudioSegments, now, {
          seriesId,
          episodeId,
          nextCount: voiceSwitchInFlight && !isPlayingNow ? 1 : 6,
          lookaheadSec: webAudioLookaheadSec,
        });
      } else if (!voiceSwitchInFlight) {
        scheduler.preloadUpcoming(enginePlan.webAudioSegments, now, webAudioLookaheadSec, {
          seriesId,
          episodeId,
          maxClips: webAudioMaxClips,
        });
      }
      if (!isPlayingNow && !voiceSwitchInFlight) {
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
      .filter((seg) => seg && !seg.muted && !seg.isMuted && !isSegmentVoiceSwitching(seg) && !seg.audioOutdated && !seg.audioFileMissing && seg.ttsStatus !== 'outdated' && seg.ttsStatus !== 'pending')
      .map((seg) => {
        const s = resolveSegmentStartSeconds(seg, 0);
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
      .slice(0, voiceSwitchInFlight ? 1 : htmlMaxClips);

    const blobCache = getSegmentBlobCache();
    const upcomingUrls = upcoming.map(({ rawUrl }) => rawUrl);
    if (!voiceSwitchInFlight && upcomingUrls.length > 0) {
      const startMap = new Map(upcoming.map(({ rawUrl, s }) => [rawUrl, s]));
      blobCache.enqueueLookahead(upcomingUrls, {
        maxConcurrent: maxConcurrentPreloads,
        priorityCount: isPlayingNow ? 0 : (priority ? 2 : 1),
        strictConcurrency: isPlayingNow,
        onReady: (readyUrl) => {
          const segStartForUrl = startMap.get(readyUrl) ?? now;
          getSegmentAudio(readyUrl, segStartForUrl);
        },
      });
    }

    // Pre-create pooled <audio> immediately for RAM blob-cached clips (0 sockets)
    // and avoid opening a duplicate HTTP <audio> while blobCache is downloading the same URL.
    let coldFallbacksStarted = 0;
    for (const { seg, s, rawUrl } of upcoming) {
      const hasBlob = blobCache.has(rawUrl);
      const existing = segmentAudioPoolRef.current[rawUrl];
      const alreadyPooled = Boolean(existing && !existing.error && existing.networkState !== 3);
      const blobInflight = blobCache.inflight.has(rawUrl);
      if (hasBlob || alreadyPooled) {
        getSegmentAudio(rawUrl, s);
      } else if (!isPlayingNow && !blobInflight && coldFallbacksStarted < maxConcurrentPreloads && blobCache.inflight.size === 0) {
        coldFallbacksStarted += 1;
        getSegmentAudio(rawUrl, s);
      }
      const rawOffset = (typeof seg.audioOffset === 'number' && !isNaN(seg.audioOffset)) ? seg.audioOffset : 0;
      if (!isPlayingNow && !voiceSwitchInFlight && rawOffset === 0 && !seg.userTrimmed) {
        probeUrlLeadingSilence(rawUrl);
      }
    }

    evictDistantSegmentAudios(now);
  }, [getSegmentAudio, getSegmentBlobCache, probeUrlLeadingSilence, evictDistantSegmentAudios, videoRef, seriesId, episodeId, getActivePlaybackPlan]);

  const prewarmSegmentAudioAtTime = useCallback((now) => {
    if (!Number.isFinite(now)) return;
    const { liveSegments: segments } = getActivePlaybackPlan();
    for (const seg of segments || []) {
      if (seg.muted || seg.isMuted || isSegmentVoiceSwitching(seg) || seg.audioOutdated || seg.ttsStatus === 'outdated') continue;
      const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      if (!rawUrl) continue;
      const pooledAudio = segmentAudioPoolRef.current[rawUrl];
      const playbackRate = getSegmentRelativePlaybackRateForSegment(seg);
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
  // Starts immediately once <video> has readyState >= 2 so episode open never starves video first-frame load.
  useEffect(() => {
    if (!hasSegmentAudios || !scriptData?.segments || scriptData.segments.length === 0) return;

    const triggerPreload = () => preloadSegmentsAroundTime(currentTimeRef.current || 0, {
      forcePlaying: isPlaying,
      priority: true,
    });
    triggerPreload();
    const v = videoRef?.current;
    const onVideoReadyForPreload = () => {
      if (v && v.readyState >= 2) triggerPreload();
    };
    if (v && v.readyState < 2) {
      v.addEventListener('loadeddata', onVideoReadyForPreload, { once: true });
      v.addEventListener('canplay', onVideoReadyForPreload, { once: true });
    }
    const interval = setInterval(() => preloadSegmentsAroundTime(), 1500);
    return () => {
      clearInterval(interval);
      if (v) {
        v.removeEventListener('loadeddata', onVideoReadyForPreload);
        v.removeEventListener('canplay', onVideoReadyForPreload);
      }
    };
  }, [hasSegmentAudios, isPlaying, scriptData?.segments, previewMode, preloadSegmentsAroundTime, videoRef]);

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
    webAudioSchedulerRef.current?.stopAll();
    webAudioSchedulerRef.current?.lruCache?.clear();
    // Clear segment audio pool and pause cached audio elements cleanly
    Object.values(segmentAudioPoolRef.current).forEach((audio) => {
      disconnectMediaElementInnerThoughtEffect(audio, htmlSegmentEffectMapRef.current);
      try {
        if (audio) {
          audio.pause();
          audio.currentTime = 0;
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
    syncLoopClipIdxRef.current = 0;
    resetPlaybackSessionTracking(Number.isFinite(seekEpochRef?.current) ? seekEpochRef.current : 0);
    audioDebugRef.current.resolvedUrls = {};
    if (recoveryManagerRef.current) {
      recoveryManagerRef.current.cancelPending();
    }
    if (narrationAudioRef.current) {
      if (!narrationAudioRef.current.paused) narrationAudioRef.current.pause();
      try { narrationAudioRef.current.currentTime = 0; } catch (_) {}
      narrationAudioRef.current.removeAttribute('src');
      narrationAudioRef.current.load();
      narrationAudioRef.current.playbackRate = 1.0;
    }
    if (cleanBgAudioRef.current) {
      if (!cleanBgAudioRef.current.paused) cleanBgAudioRef.current.pause();
      try { cleanBgAudioRef.current.currentTime = 0; } catch (_) {}
      cleanBgAudioRef.current.removeAttribute('src');
      cleanBgAudioRef.current.load();
    }
    setNarrationAudioSource(null);
    setCleanBgAudio(null);
    videoBufferingRef.current = false;
  }, [episodeId, seriesId, stopAllSegmentAudios, resetPlaybackSessionTracking, seekEpochRef]);

  // Component unmount: cancel all pending recovery timers, audio pool, Web Audio scheduler & probe AudioContext
  useEffect(() => {
    return () => {
      abortPendingSegmentLoads({ releaseAudioPool: true });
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
      htmlSegmentEffectCtxRef.current = null;
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        try {
          graphRef.current?.source?.disconnect();
          graphRef.current?.gainNode?.disconnect();
          graphRef.current?.limiter?.disconnect();
        } catch (_) {}
        graphRef.current = { el: null, ctx: null, source: null, gainNode: null, limiter: null };
      }
    };
  }, [abortPendingSegmentLoads]);

  // 🎧 AI Vocal Separation (Demucs): Fetch separated clean BGM & reconcile stale episode URLs
  useEffect(() => {
    if (!allowCleanBgm || !videoRefName) {
      setCleanBgAudio(null);
      setCleanBgMakeupGain(1);
      return;
    }
    const validEpisodeBgm = bgmAudioUrl && isAudioUrlForEpisodeScope(bgmAudioUrl, seriesId, episodeId)
      ? bgmAudioUrl
      : null;
    const effectivePreset = separationPreset || 'turbo';
    const inferredPropMode = effectivePreset === 'fight_sfx'
      ? 'full'
      : (cleanBgmMode || (String(validEpisodeBgm || '').toLowerCase().includes('selective_clean_bgm.wav') ? 'smart' : null));
    const validEpisodeBgmBase = stripUrlQueryAndOrigin(validEpisodeBgm);
    if (validEpisodeBgm) {
      setCleanBgAudio((prev) => {
        if (
          prev &&
          prev.videoPath === videoRefName &&
          prev.seriesId === seriesId &&
          prev.episodeId === episodeId &&
          prev.separationPreset === effectivePreset &&
          (!inferredPropMode || prev.cleanBgmMode === inferredPropMode) &&
          validEpisodeBgmBase &&
          stripUrlQueryAndOrigin(prev.url) === validEpisodeBgmBase
        ) {
          return prev;
        }
        return {
          videoPath: videoRefName,
          seriesId,
          episodeId,
          separationPreset: effectivePreset,
          cleanBgmMode: inferredPropMode,
          selectiveApplied: inferredPropMode === 'smart' && String(validEpisodeBgm).toLowerCase().includes('selective_clean_bgm.wav'),
          url: validEpisodeBgm,
        };
      });
    } else {
      setCleanBgAudio(null);
    }

    const dedupeKey = `${seriesId || ''}::${episodeId || ''}::${effectivePreset}::${inferredPropMode || ''}::${validEpisodeBgmBase}`;
    if (
      validEpisodeBgmBase &&
      lastSepReadyRef.current.key === dedupeKey &&
      Date.now() - lastSepReadyRef.current.at < 2500
    ) {
      return undefined;
    }

    const controller = new AbortController();

    fetch('/api/audio/separation-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath: videoRefName,
        seriesId,
        episodeId,
        separationPreset: effectivePreset,
        ...(cleanBgmMode ? { cleanBgmMode } : {}),
      }),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data?.success && data?.available && data?.noVocalsUrl &&
            isAudioUrlForEpisodeScope(data.noVocalsUrl, seriesId, episodeId)) {
          setCleanBgMakeupGain(1);
          if (data.legacyStemWarning) {
            console.warn('[VideoPlayerPreview] ⚠️ Legacy Clean BGM stem:', data.legacyStemWarning);
          }
          const statusPreset = data.separationPreset || effectivePreset;
          const statusMode = data.cleanBgmMode || inferredPropMode || (
            String(data.noVocalsUrl).toLowerCase().includes('selective_clean_bgm.wav') ? 'smart' : 'full'
          );
          const statusBase = stripUrlQueryAndOrigin(data.noVocalsUrl);
          const episodeBase = stripUrlQueryAndOrigin(validEpisodeBgm);
          const statusUpdatedAt = Number(data.selectiveUpdatedAt) || 0;
          const statusVersion = data.selectiveVersion || null;
          const episodeTs = extractUrlTimestampParam(validEpisodeBgm);
          const selectiveVersionOrMtimeChanged = Boolean(
            statusUpdatedAt > 0 && statusUpdatedAt > episodeTs
          );
          const urlDiffers = !validEpisodeBgm ||
            Boolean(data.sfxRefreshed) ||
            selectiveVersionOrMtimeChanged ||
            (statusBase && statusBase !== episodeBase);
          const nextUrl = urlDiffers
            ? (statusUpdatedAt > 0
                ? appendCacheBusterToUrl(data.noVocalsUrl, statusUpdatedAt)
                : appendCacheBusterToUrl(data.noVocalsUrl))
            : validEpisodeBgm;
          const nextSfxPreserveIntervals = Array.isArray(data.sfxPreserveIntervals) ? data.sfxPreserveIntervals : [];
          const nextSfxSig = JSON.stringify(nextSfxPreserveIntervals);
          if (urlDiffers) {
            console.log(
              `[VideoPlayerPreview] 🎧 Updating clean BGM from separation-status (${statusPreset}/${statusMode}${statusVersion ? `/${statusVersion}` : ''}):`,
              nextUrl,
              validEpisodeBgm ? `(replaced stale: ${validEpisodeBgm})` : ''
            );
          } else {
            console.log(
              `[VideoPlayerPreview] 🎧 Verified clean BGM (${statusPreset}/${statusMode}${statusVersion ? `/${statusVersion}` : ''}):`,
              nextUrl
            );
          }
          setCleanBgAudio((prev) => {
            if (
              prev &&
              !data.sfxRefreshed &&
              !selectiveVersionOrMtimeChanged &&
              prev.videoPath === videoRefName &&
              prev.seriesId === seriesId &&
              prev.episodeId === episodeId &&
              prev.separationPreset === statusPreset &&
              prev.cleanBgmMode === statusMode &&
              (prev.selectiveVersion || null) === statusVersion &&
              (prev.selectiveUpdatedAt || 0) === statusUpdatedAt &&
              Boolean(prev.selectiveApplied) === Boolean(data.selectiveApplied) &&
              Boolean(prev.isLegacyStem) === Boolean(data.isLegacyStem) &&
              (prev.sfxPreserveSig || '[]') === nextSfxSig &&
              statusBase &&
              stripUrlQueryAndOrigin(prev.url) === statusBase
            ) {
              return prev;
            }
            return {
              videoPath: videoRefName,
              seriesId,
              episodeId,
              separationPreset: statusPreset,
              cleanBgmMode: statusMode,
              selectiveVersion: statusVersion,
              selectiveUpdatedAt: statusUpdatedAt,
              selectiveApplied: Boolean(data.selectiveApplied),
              hasPureFullStem: data.hasPureFullStem,
              isLegacyStem: Boolean(data.isLegacyStem),
              legacyStemWarning: data.legacyStemWarning || null,
              sfxPreserveIntervals: nextSfxPreserveIntervals,
              sfxPreserveSig: nextSfxSig,
              url: nextUrl,
            };
          });
        } else {
          setCleanBgMakeupGain(1);
          if (!validEpisodeBgm) setCleanBgAudio(null);
        }
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setCleanBgMakeupGain(1);
        if (!validEpisodeBgm) setCleanBgAudio(null);
      });

    return () => {
      controller.abort();
    };
  }, [videoRefName, allowCleanBgm, bgmAudioUrl, separationPreset, cleanBgmMode, seriesId, episodeId]);

  // Listen for instant Demucs separation completed event from DubbingModeTab / singleEpisodeRunners
  useEffect(() => {
    const handleSepReady = (e) => {
      const detail = e?.detail;
      if (!detail?.noVocalsUrl) return;
      if (detail.seriesId && seriesId && String(detail.seriesId) !== String(seriesId)) return;
      if (detail.episodeId && episodeId && String(detail.episodeId) !== String(episodeId)) return;
      const sameEpisodeScope = Boolean(
        seriesId && episodeId &&
        String(detail.seriesId || '') === String(seriesId) &&
        String(detail.episodeId || '') === String(episodeId)
      );
      if ((detail.videoPath === videoRefName || sameEpisodeScope) &&
          isAudioUrlForEpisodeScope(detail.noVocalsUrl, seriesId, episodeId)) {
        const bustedUrl = appendCacheBusterToUrl(detail.noVocalsUrl);
        const eventMode = detail.cleanBgmMode || (
          String(detail.noVocalsUrl).toLowerCase().includes('selective_clean_bgm.wav') ? 'smart' : 'full'
        );
        console.log(
          `[VideoPlayerPreview] 🎧 Instant event received clean BGM (${detail.separationPreset || separationPreset || 'turbo'}/${eventMode}):`,
          bustedUrl
        );
        const resolvedPreset = detail.separationPreset || separationPreset || 'turbo';
        lastSepReadyRef.current = {
          key: `${seriesId || ''}::${episodeId || ''}::${resolvedPreset}::${eventMode}::${stripUrlQueryAndOrigin(bustedUrl)}`,
          at: Date.now(),
        };
        const eventSfxPreserve = Array.isArray(detail.sfxPreserveIntervals) ? detail.sfxPreserveIntervals : [];
        setCleanBgAudio({
          videoPath: videoRefName,
          seriesId,
          episodeId,
          separationPreset: resolvedPreset,
          cleanBgmMode: eventMode,
          selectiveApplied: Boolean(detail.selectiveApplied ?? (eventMode === 'smart' && bustedUrl.toLowerCase().includes('selective_clean_bgm.wav'))),
          hasPureFullStem: detail.hasPureFullStem,
          isLegacyStem: Boolean(detail.isLegacyStem),
          legacyStemWarning: detail.legacyStemWarning || null,
          sfxPreserveIntervals: eventSfxPreserve,
          sfxPreserveSig: JSON.stringify(eventSfxPreserve),
          url: bustedUrl,
        });
      }
    };
    window.addEventListener('demucs-separation-ready', handleSepReady);
    return () => window.removeEventListener('demucs-separation-ready', handleSepReady);
  }, [videoRefName, seriesId, episodeId, separationPreset]);

  // Immediately hot-swap single-segment regenerated audio in WebAudio/HTMLAudio caches
  useEffect(() => {
    const handleSegmentAudioUpdated = (e) => {
      const detail = e?.detail;
      if (!detail?.newAudioUrl) return;
      if (detail.seriesId && seriesId && String(detail.seriesId) !== String(seriesId)) return;
      if (detail.episodeId && episodeId && String(detail.episodeId) !== String(episodeId)) return;

      const {
        segmentId,
        segmentUid,
        oldAudioUrl: rawOldAudioUrl,
        newAudioUrl: rawNewAudioUrl,
        audioStartSec = 0,
        deliveryOnly = false,
        audioFileUnchanged = false,
        instantCacheHit = false,
        deliveryType = null,
        audioEffect = null,
        effectConfig = null,
        segment = null,
      } = detail;
      const oldAudioUrl = rawOldAudioUrl ? resolveMediaUrl(rawOldAudioUrl) : null;
      const newAudioUrl = resolveMediaUrl(rawNewAudioUrl);
      failedSegmentAudioUrlsRef.current.delete(rawNewAudioUrl);
      failedSegmentAudioUrlsRef.current.delete(newAudioUrl);
      webAudioSchedulerRef.current?.hotSwapSegmentAudio({
        segmentId,
        segmentUid,
        oldAudioUrl,
        newAudioUrl,
        deliveryOnly,
        audioFileUnchanged,
        instantCacheHit: Boolean(instantCacheHit),
        deliveryType,
        audioEffect,
        effectConfig,
        segment,
      });

      const oldBase = typeof oldAudioUrl === 'string' ? oldAudioUrl.split('?')[0] : null;
      const newBase = typeof newAudioUrl === 'string' ? newAudioUrl.split('?')[0] : null;
      const isSameFileDeliverySwap = Boolean(
        deliveryOnly && (audioFileUnchanged || (oldBase && newBase && oldBase === newBase))
      );

      if (isSameFileDeliverySwap) {
        const activeKeys = new Set(
          [segmentUid, segmentId].filter((v) => v !== null && v !== undefined).map(String)
        );
        const segForReverb = segment || {
          deliveryType: deliveryType || 'out_loud',
          audioEffect: audioEffect ?? null,
          effectConfig: effectConfig ?? null,
          audioUrl: newAudioUrl,
        };
        const pooledAudio = segmentAudioPoolRef.current[newAudioUrl] || segmentAudioPoolRef.current[oldAudioUrl];
        if (pooledAudio) {
          syncPooledSegmentInnerThoughtEffect(pooledAudio, segForReverb, newAudioUrl, {
            targetVolume: pooledAudio.volume ?? 1.0,
            muted: Boolean(pooledAudio.muted),
          });
        }
        for (const [k, item] of Object.entries(activeSegmentAudiosRef.current)) {
          if (!activeKeys.has(k) && item?.url !== oldAudioUrl && item?.url !== newAudioUrl) continue;
          if (item?.audio) {
            syncPooledSegmentInnerThoughtEffect(item.audio, segForReverb, newAudioUrl, {
              targetVolume: item.targetVolume ?? item.audio.volume ?? 1.0,
              muted: Boolean(item.isMuted ?? item.audio.muted),
            });
          }
        }
        return;
      }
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
      for (const k of activeKeys) {
        completedSegmentsRef.current.delete(k);
      }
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
  }, [seriesId, episodeId, releaseMediaElement, getSegmentAudio, syncPooledSegmentInnerThoughtEffect]);

  // Keep the master narration in memory so timeline seeks never request more media ranges.
  useEffect(() => {
    if (recoveryManagerRef.current) {
      recoveryManagerRef.current.reset(scopedFullAudioUrl);
    }
  }, [scopedFullAudioUrl]);

  useEffect(() => {
    const controller = new AbortController();
    const audio = narrationAudioRef.current;
    let blobUrl = null;
    let started = false;
    let fallbackTimer = null;

    if (audio) {
      audio.pause();
      try { audio.currentTime = 0; } catch (_) {}
      audio.removeAttribute('src');
      audio.load();
    }

    if (!scopedFullAudioUrl || !preferMasterNarration) {
      setNarrationAudioSource(null);
      return () => controller.abort();
    }

    const mediaUrl = resolveMediaUrl(scopedFullAudioUrl);
    const startFetch = () => {
      if (started || controller.signal.aborted) return;
      started = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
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
    };

    const v = videoRef?.current;
    const isVideoPlayingNow = Boolean(isPlayingRef.current || (v && !v.paused));
    const onVideoReady = () => {
      if (!v || (v.paused && v.readyState >= 2)) startFetch();
    };
    const onVideoPauseOrSeek = () => {
      if (!v || v.readyState >= 2) startFetch();
    };
    if (isVideoPlayingNow && v) {
      // Immediately stream direct mediaUrl during active playback so master narration never drops silent,
      // then upgrade to blob cache once playback pauses or seeks.
      setNarrationAudioSource({ key: narrationSourceKey, src: mediaUrl });
      v.addEventListener('pause', onVideoPauseOrSeek, { once: true });
      v.addEventListener('seeked', onVideoPauseOrSeek, { once: true });
    } else if (!v || v.readyState >= 2) {
      startFetch();
    } else {
      v.addEventListener('loadeddata', onVideoReady, { once: true });
      v.addEventListener('canplay', onVideoReady, { once: true });
      fallbackTimer = setTimeout(() => {
        if (started || controller.signal.aborted) return;
        if (!isPlayingRef.current && (!v || v.paused)) {
          startFetch();
        } else {
          setNarrationAudioSource({ key: narrationSourceKey, src: mediaUrl });
        }
      }, 2000);
    }

    return () => {
      controller.abort();
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      if (v) {
        v.removeEventListener('loadeddata', onVideoReady);
        v.removeEventListener('canplay', onVideoReady);
        v.removeEventListener('pause', onVideoPauseOrSeek);
        v.removeEventListener('seeked', onVideoPauseOrSeek);
      }
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [scopedFullAudioUrl, preferMasterNarration, narrationSourceKey, videoRef]);

  // If Play starts while the background master narration blob fetch is still pending,
  // bind the direct mediaUrl immediately so Khmer narration is never silent at playback start.
  useEffect(() => {
    if (!isPlaying || !scopedFullAudioUrl || !preferMasterNarration) return;
    const mediaUrl = resolveMediaUrl(scopedFullAudioUrl);
    setNarrationAudioSource((prev) => {
      if (prev?.key === narrationSourceKey && prev.src) return prev;
      return { key: narrationSourceKey, src: mediaUrl };
    });
  }, [isPlaying, scopedFullAudioUrl, preferMasterNarration, narrationSourceKey]);

  // Core segment audio sync logic (extracted for 60Hz RAF loop precision)
  const syncSegmentAudiosAtTime = useCallback((now, {
    allowFallbackFromWebAudio = false,
    fallbackSegmentKeys = null,
    isAdAtTl = false,
  } = {}) => {
    syncSeekEpochIfChanged();
    const {
      liveSegments,
      enginePlan,
      nextSpokenStartMap,
      htmlAudioOnlySet: htmlAudioOnlySegmentSet,
    } = getActivePlaybackPlan();

    const { voiceSettings: vs, hasSegmentAudios: hsa, isAudioBaked: ab, isVoiceTrackMuted: voiceTrackMuted } = segAudioConfigRef.current;
    if (ab || !hsa) {
      stopAllSegmentAudios();
      return;
    }

    const v = videoRef?.current;
    const currentRate = v?.playbackRate || 1.0;
    const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
    const isKhmerMuted = Boolean(isAdAtTl || voiceTrackMuted || khmerVal <= 0.001);
    const targetGain = isKhmerMuted ? 0 : Math.max(0, khmerVal);

    const allSegments = liveSegments || [];
    const useHtmlFallbackForAll = enginePlan.useWebAudio && allowFallbackFromWebAudio && fallbackSegmentKeys === null;
    const fallbackKeySet = fallbackSegmentKeys?.length ? new Set(fallbackSegmentKeys) : null;
    const htmlSegmentSet = enginePlan.useWebAudio && !useHtmlFallbackForAll
      ? (fallbackKeySet
        ? new Set(allSegments.filter((seg, idx) => {
          const key = String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
          return htmlAudioOnlySegmentSet.has(seg) || fallbackKeySet.has(key);
        }))
        : htmlAudioOnlySegmentSet)
      : null;
    if (htmlSegmentSet ? htmlSegmentSet.size === 0 : allSegments.length === 0) {
      stopHtmlSegmentAudios();
      return;
    }

    // High-performance window filter: only inspect segments within active window of now
    const nearbySegs = [];
    for (let idx = 0; idx < allSegments.length; idx++) {
      const seg = allSegments[idx];
      if (htmlSegmentSet && !htmlSegmentSet.has(seg)) continue;
      if (seg.muted || seg.isMuted || isSegmentVoiceSwitching(seg) || seg.audioOutdated || seg.ttsStatus === 'outdated') continue;
      const s = resolveSegmentStartSeconds(seg, 0);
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
      const relSpeed = getSegmentRelativePlaybackRateForSegment(seg);
      const windowDur = Math.max(0.1, rawAudioDur, rawAudioDur / relSpeed);
      const rawBoundEnd = resolveSegmentTimelineEndBound(seg, s);
      const boundEnd = rawBoundEnd !== null
        ? resolveSegmentTimelineEndBound(seg, s, nextSpokenStartMap.get(seg) ?? null)
        : null;
      const unclampedEnd = s + windowDur;
      const effectiveEnd = boundEnd !== null ? Math.min(boundEnd, unclampedEnd) : unclampedEnd;
      if (now >= (s - 0.25) && now < (effectiveEnd + 0.3)) {
        nearbySegs.push({ seg, idx });
      }
    }

    // Cleanup active audios no longer in window
    Object.keys(activeSegmentAudiosRef.current).forEach((k) => {
      if (!nearbySegs.some(({ seg, idx }) => String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx)) === k)) {
        const retired = activeSegmentAudiosRef.current[k];
        if (retired && (retired.hasStartedPlayback || retired.hasEnded || (Number.isFinite(retired.segEnd) && now >= retired.segEnd - 0.04))) {
          completedSegmentsRef.current.add(k);
        }
        retireActiveSegmentAudio(activeSegmentAudiosRef.current, k, { fallbackPlaybackRate: currentRate });
      }
    });

    nearbySegs.forEach(({ seg, idx }) => {
      const segKey = String(seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx));
      if (completedSegmentsRef.current.has(segKey)) {
        if (activeSegmentAudiosRef.current[segKey]) {
          retireActiveSegmentAudio(activeSegmentAudiosRef.current, segKey, { fallbackPlaybackRate: currentRate });
        }
        return;
      }
      if (seg.muted || seg.isMuted || isSegmentVoiceSwitching(seg) || seg.audioOutdated || seg.ttsStatus === 'outdated') {
        retireActiveSegmentAudio(activeSegmentAudiosRef.current, segKey, { fallbackPlaybackRate: currentRate });
        return;
      }

      const rawUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      if (!rawUrl) {
        const missingAudioItem = activeSegmentAudiosRef.current[segKey];
        if (missingAudioItem) {
          retireActiveSegmentAudio(activeSegmentAudiosRef.current, segKey, { fallbackPlaybackRate: currentRate });
        }
        return;
      }

      // If segment URL changed (regenerated clip while timeline open) or position moved, tear down stale audio handle
      let activeItem = activeSegmentAudiosRef.current[segKey];
      const segResolvedStart = resolveSegmentStartSeconds(seg, 0);
      const isStartMoved = activeItem?.segStart !== undefined && Math.abs(activeItem.segStart - segResolvedStart) > 0.025;
      if (activeItem && ((activeItem.url && activeItem.url !== rawUrl) || isStartMoved)) {
        retireActiveSegmentAudio(activeSegmentAudiosRef.current, segKey, { fallbackPlaybackRate: currentRate });
        activeItem = null;
      }

      const slotLookupKey = activeItem?.poolKey || selectPooledAudioSlotKey(
        rawUrl,
        segKey,
        segmentAudioPoolRef.current,
        activeSegmentAudiosRef.current
      );
      const existingAudio = activeItem?.audio || segmentAudioPoolRef.current[slotLookupKey] || segmentAudioPoolRef.current[rawUrl];
      const knownDuration = (existingAudio && existingAudio.duration && !isNaN(existingAudio.duration) && existingAudio.duration > 0.2)
        ? existingAudio.duration
        : null;
      const detectedLeadSkipSec = leadingSilenceCacheRef.current.get(rawUrl) ?? 0;
      const relativeSpeed = getSegmentRelativePlaybackRateForSegment(seg);
      const targetPlaybackRate = Math.min(4.0, Math.max(0.25, currentRate * relativeSpeed));

      const nextSpokenSegStart = resolveSegmentTimelineEndBound(seg, segResolvedStart) !== null
        ? (nextSpokenStartMap.get(seg) ?? null)
        : null;
      const syncTarget = computeSegmentAudioSyncTarget({
        seg,
        now,
        audioDuration: knownDuration,
        detectedLeadSkipSec,
        lookaheadSec: 0.05,
        playbackRate: relativeSpeed,
        nextSpokenSegStart,
      });

      const {
        segStart,
        effectiveSegEnd,
        segAudioOffset,
        baseStartOffset,
        expectedOffset,
        segAudioEndLimit,
        inRange,
      } = syncTarget;

      // Warm leading-silence probe only when paused or seeking (never during active playback)
      if (!isPlayingRef.current && segAudioOffset === 0 && !seg.userTrimmed && !leadingSilenceCacheRef.current.has(rawUrl)) {
        probeUrlLeadingSilence(rawUrl);
      }

      // Always play each clip at full Khmer volume during normal speech, and fade smoothly
      // over the final 25ms whenever an end-clamped clip hits its visual/next-clip boundary.
      const tailFadeScale = (syncTarget.isEndClamped && now >= (effectiveSegEnd - 0.025) && now < effectiveSegEnd)
        ? Math.max(0, Math.min(1, (effectiveSegEnd - now) / 0.025))
        : 1;
      const effectiveGain = isKhmerMuted ? 0 : parseFloat((targetGain * tailFadeScale).toFixed(4));
      const effectiveVol = Math.min(1.0, effectiveGain);
      const playbackSignature = `${segStart}|${effectiveSegEnd}|${segAudioOffset}|${segAudioEndLimit ?? ''}|${targetPlaybackRate}`;

      if (inRange) {
        if (!activeItem) {
          const audio = getSegmentAudio(rawUrl, segStart, { segKey });
          if (audio) {
            const poolKey = selectPooledAudioSlotKey(
              rawUrl,
              segKey,
              segmentAudioPoolRef.current,
              activeSegmentAudiosRef.current
            );
            const routedViaWebAudio = syncPooledSegmentInnerThoughtEffect(audio, seg, rawUrl, {
              targetVolume: effectiveGain,
              muted: isKhmerMuted,
            });
            if (!routedViaWebAudio) {
              audio.muted = isKhmerMuted;
              audio.volume = effectiveVol;
            }
            if ('preservesPitch' in audio) audio.preservesPitch = true;
            if ('mozPreservesPitch' in audio) audio.mozPreservesPitch = true;
            if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
            audio.playbackRate = targetPlaybackRate;

            let cleanupReadinessListeners = null;
            let cleanupAudioHealthListeners = null;
            let onLoadedMetadata = null;
            let canPlayAttached = false;
            const getLiveTimelineTime = () => resolveCanonicalTimelineNow(videoRef?.current);
            const deferPlayUntilMetadata = audio.readyState < 1 && expectedOffset > 0.12;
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
              // Cold buffer guard: seek on metadata ONLY for mid-clip seeks or non-zero stale positions
              onLoadedMetadata = () => {
                const curItem = activeSegmentAudiosRef.current[segKey];
                if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio || curItem.hasEnded) return;
                const liveTlNow = getLiveTimelineTime();
                if (!isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd, 0.06)) return;
                const freshSkip = (segAudioOffset === 0 && !seg.userTrimmed)
                  ? (leadingSilenceCacheRef.current.get(rawUrl) ?? 0)
                  : 0;
                const liveBase = segAudioOffset + freshSkip;
                const liveExpected = liveBase + (Math.max(0, (Number.isFinite(liveTlNow) ? liveTlNow : segStart) - segStart) * relativeSpeed);
                if (shouldSeekAudioOnLoadedMetadata({ audio, liveExpectedSec: liveExpected })) {
                  const maxPos = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.02) : liveExpected;
                  const targetPos = Math.max(0, Math.min(liveExpected, maxPos));
                  try {
                    audio.currentTime = targetPos;
                  } catch (_) {}
                  if (!audio.seeking && Math.abs((audio.currentTime || 0) - targetPos) <= 0.25) {
                    curItem.awaitingInitialSeek = false;
                  }
                  curItem.lastSeekPerf = performance.now();
                } else {
                  curItem.awaitingInitialSeek = false;
                }
                if (deferPlayUntilMetadata && audio.paused && !curItem.playInFlight && !curItem.hasStartedPlayback) {
                  initiateSegmentAudioPlay({
                    item: curItem,
                    segKey,
                    activeSegmentAudios: activeSegmentAudiosRef.current,
                    expectedOffset: liveExpected,
                    getAudioOpts: () => ({
                      muted: htmlSegmentEffectMapRef.current.has(audio) ? false : curItem.isMuted,
                      volume: htmlSegmentEffectMapRef.current.has(audio) ? 1.0 : curItem.targetVolume,
                      playbackRate: curItem.targetPlaybackRate,
                    }),
                    startPlayFn: startSegmentAudioAtOffset,
                    playFn: playAudioElement,
                    shouldUseStart: false,
                    onNonAbortError: (err) => {
                      console.warn('Segment audio loadedmetadata play notice:', err);
                    },
                  });
                }
              };
              audio.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
            }
            const onCanPlay = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio || curItem.hasEnded || curItem.hasStartedPlayback) {
                canPlayAttached = false;
                curItem?.cleanupReadinessListeners?.();
                return;
              }
              const liveTlNow = getLiveTimelineTime();
              if (!isSegmentPlaybackWindowActive(liveTlNow, segStart, effectiveSegEnd, 0.06)) {
                curItem.cleanupReadinessListeners?.();
                curItem.cleanupReadinessListeners = null;
                return;
              }
              if (audio.paused && !curItem.playInFlight) {
                const freshSkip = (segAudioOffset === 0 && !seg.userTrimmed)
                  ? (leadingSilenceCacheRef.current.get(rawUrl) ?? 0)
                  : 0;
                const expected = segAudioOffset + freshSkip + Math.max(0, liveTlNow - segStart) * relativeSpeed;
                initiateSegmentAudioPlay({
                  item: curItem,
                  segKey,
                  activeSegmentAudios: activeSegmentAudiosRef.current,
                  expectedOffset: expected,
                  getAudioOpts: () => ({
                    muted: htmlSegmentEffectMapRef.current.has(audio) ? false : curItem.isMuted,
                    volume: htmlSegmentEffectMapRef.current.has(audio) ? 1.0 : curItem.targetVolume,
                    playbackRate: curItem.targetPlaybackRate,
                  }),
                  startPlayFn: startSegmentAudioAtOffset,
                  playFn: playAudioElement,
                  shouldUseStart: true,
                  onNonAbortError: (err) => {
                    console.warn('Segment audio canplay retry notice:', err);
                  },
                });
              }
              if (curItem.hasStartedPlayback || curItem.hasEnded) {
                canPlayAttached = false;
              } else {
                // Re-arm once listener until playback truly flows so transient AbortError never drops recovery
                audio.addEventListener('canplay', onCanPlay, { once: true });
                canPlayAttached = true;
              }
            };
            const onAudioError = () => {
              const curItem = activeSegmentAudiosRef.current[segKey];
              if (!curItem || curItem.url !== rawUrl || curItem.audio !== audio) return;
              const mediaErrorCode = audio.error?.code || 0;
              const wasAlreadyFailed = failedSegmentAudioUrlsRef.current.has(rawUrl);
              if (mediaErrorCode === 4) failedSegmentAudioUrlsRef.current.add(rawUrl);
              const mediaError = {
                1: 'loading aborted',
                2: 'network failure',
                3: 'unsupported or undecodable media',
                4: 'unsupported source or missing file',
              }[mediaErrorCode] || 'unknown media error';
              if (!wasAlreadyFailed) {
                console.error(
                  `[SegmentAudio] Segment ${seg.id ?? segKey} failed to load ${rawUrl}: ${mediaError} (code ${mediaErrorCode})`
                );
              }
              curItem.hasEnded = true;
              curItem.playInFlight = false;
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
                curItem.needsPlayRetry = false;
                curItem.awaitingInitialSeek = false;
                curItem.hasStartedPlayback = true;
                if (canPlayAttached) {
                  audio.removeEventListener('canplay', onCanPlay);
                  canPlayAttached = false;
                }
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
              canPlayAttached = true;
            }
            cleanupReadinessListeners = () => {
              if (onLoadedMetadata) audio.removeEventListener('loadedmetadata', onLoadedMetadata);
              if (canPlayAttached) {
                audio.removeEventListener('canplay', onCanPlay);
                canPlayAttached = false;
              }
            };

            const newItem = {
              audio,
              url: rawUrl,
              poolKey,
              segKey,
              segStart,
              segEnd: effectiveSegEnd,
              segAudioEndLimit,
              hasEnded: false,
              stalledAtPerf: null,
              segAudioOffset,
              targetPlaybackRate,
              targetVolume: effectiveVol,
              isMuted: isKhmerMuted,
              playbackSignature,
              startedAtPerf: performance.now(),
              lastSeekPerf: performance.now(),
              stalledAtTime: null,
              playInFlight: false,
              playAttemptId: 0,
              needsPlayRetry: false,
              hasStartedPlayback: false,
              awaitingInitialSeek: Boolean(
                expectedOffset > 0.12 ||
                  audio.ended ||
                  (Number.isFinite(audio.currentTime) && audio.currentTime > 0.08)
              ),
              cleanupReadinessListeners,
              cleanupAudioHealthListeners,
            };
            activeSegmentAudiosRef.current[segKey] = newItem;
            recordSegmentTrigger(segKey, rawUrl, now, 'html');

            if (audio.paused && !deferPlayUntilMetadata) {
              initiateSegmentAudioPlay({
                item: newItem,
                segKey,
                activeSegmentAudios: activeSegmentAudiosRef.current,
                expectedOffset,
                getAudioOpts: () => ({
                  muted: htmlSegmentEffectMapRef.current.has(audio) ? false : newItem.isMuted,
                  volume: htmlSegmentEffectMapRef.current.has(audio) ? 1.0 : newItem.targetVolume,
                  playbackRate: newItem.targetPlaybackRate,
                }),
                startPlayFn: startSegmentAudioAtOffset,
                playFn: playAudioElement,
                shouldUseStart: true,
                onNonAbortError: (err) => {
                  console.warn('Segment audio play notice:', err);
                },
              });
            }
          }
        } else {
          const audio = activeItem.audio;
          activeItem.segAudioEndLimit = segAudioEndLimit;
          activeItem.targetVolume = effectiveVol;
          activeItem.isMuted = isKhmerMuted;
          const needsWebAudioRoute = htmlSegmentEffectMapRef.current.has(audio)
            || (!isKhmerMuted && effectiveGain > 1.001)
            || shouldApplyRealtimeInnerThoughtReverb(seg, rawUrl);
          const routedViaWebAudio = needsWebAudioRoute
            ? syncPooledSegmentInnerThoughtEffect(audio, seg, rawUrl, {
                targetVolume: effectiveGain,
                muted: isKhmerMuted,
              })
            : false;
          if (!routedViaWebAudio) {
            if (audio.muted !== isKhmerMuted) audio.muted = isKhmerMuted;
            if (Math.abs(audio.volume - effectiveVol) > 0.002) audio.volume = effectiveVol;
          }
          if ('preservesPitch' in audio && !audio.preservesPitch) audio.preservesPitch = true;
          // Only reset playbackRate when nominal target rate actually changed; avoid clobbering
          // Tier-2 drift nudge (1.08x / 0.92x) back to 1.0x on every 32ms tick (causes WSOLA stutter).
          const targetRateChanged = activeItem.targetPlaybackRate === undefined ||
            Math.abs(activeItem.targetPlaybackRate - targetPlaybackRate) > 0.005;
          if (targetRateChanged && Math.abs(audio.playbackRate - targetPlaybackRate) > 0.005) {
            audio.playbackRate = targetPlaybackRate;
          }

          if (activeItem.playbackSignature !== playbackSignature) {
            if (activeItem.hasEnded || completedSegmentsRef.current.has(segKey)) {
              activeItem.playbackSignature = playbackSignature;
              activeItem.segAudioOffset = segAudioOffset;
              activeItem.targetPlaybackRate = targetPlaybackRate;
            } else {
              const shouldReanchor = activeItem.segAudioOffset !== segAudioOffset ||
                activeItem.targetPlaybackRate !== targetPlaybackRate;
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
                } catch (_) {}
              }
              const reanchorPending = shouldReanchor && !reanchored && !audio.error;
              if (!reanchorPending) {
                activeItem.playbackSignature = playbackSignature;
                activeItem.segAudioOffset = segAudioOffset;
                activeItem.targetPlaybackRate = targetPlaybackRate;
              }
            }
          }

          // Check if audio finished natural sentence duration or reached the split slice end limit
          if (activeItem.stalledAtPerf !== null && audio.currentTime > activeItem.stalledAtTime + 0.02) {
            activeItem.stalledAtPerf = null;
            activeItem.stalledAtTime = audio.currentTime;
          }
          if (
            activeItem.awaitingInitialSeek &&
            !audio.seeking &&
            audio.readyState >= 1 &&
            Math.abs((audio.currentTime || 0) - expectedOffset) <= 0.25
          ) {
            activeItem.awaitingInitialSeek = false;
          }
          const stalledTooLong = activeItem.stalledAtPerf !== null &&
            audio.readyState >= 2 &&
            audio.networkState !== 2 &&
            (performance.now() - activeItem.stalledAtPerf) >= 2500;
          const pastClipHead = (expectedOffset - baseStartOffset) > 0.15;
          const endCheck = hasSegmentAudioReachedEnd({
            audio,
            expectedOffset,
            baseStartOffset,
            segAudioEndLimit: activeItem.segAudioEndLimit,
            timelineNow: now,
            effectiveSegEnd,
            boundEnd: syncTarget.boundEnd,
            awaitingInitialSeek: activeItem.awaitingInitialSeek,
            hasStartedPlayback: Boolean(activeItem.hasStartedPlayback),
          });
          if (audio.error || (!audio.seeking && (stalledTooLong || (endCheck.ended && (pastClipHead || activeItem.hasStartedPlayback || endCheck.reason !== 'audio_eof'))))) {
            activeItem.hasEnded = true;
            completedSegmentsRef.current.add(segKey);
            publishAudioDebugSnapshot();
            if (!audio.paused) audio.pause();
          }

          if (!activeItem.hasEnded) {
            if (audio.paused && !activeItem.playInFlight) {
              initiateSegmentAudioPlay({
                item: activeItem,
                segKey,
                activeSegmentAudios: activeSegmentAudiosRef.current,
                expectedOffset,
                getAudioOpts: () => ({
                  muted: htmlSegmentEffectMapRef.current.has(audio) ? false : isKhmerMuted,
                  volume: htmlSegmentEffectMapRef.current.has(audio) ? 1.0 : effectiveVol,
                  playbackRate: targetPlaybackRate,
                }),
                startPlayFn: startSegmentAudioAtOffset,
                playFn: playAudioElement,
                shouldUseStart: Boolean(activeItem.needsPlayRetry || !activeItem.hasStartedPlayback),
              });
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
                  const desiredRate = Math.min(4.0, Math.max(0.25, parseFloat((targetPlaybackRate * rateMultiplier).toFixed(3))));
                  if (Math.abs(audio.playbackRate - desiredRate) > 0.002) {
                    audio.playbackRate = desiredRate;
                  }
                }
              } else if (absDrift >= 0.065 && absDrift >= 0.05 * currentRate) {
                const rateMultiplier = drift > 0 ? 1.08 : 0.92;
                const desiredRate = Math.min(4.0, Math.max(0.25, parseFloat((targetPlaybackRate * rateMultiplier).toFixed(3))));
                if (Math.abs(audio.playbackRate - desiredRate) > 0.002) {
                  audio.playbackRate = desiredRate;
                }
              }
            }
          }
        }
      } else {
        if (activeItem && (activeItem.hasStartedPlayback || activeItem.hasEnded || now >= effectiveSegEnd - 0.04)) {
          completedSegmentsRef.current.add(segKey);
          publishAudioDebugSnapshot();
        }
        retireActiveSegmentAudio(activeSegmentAudiosRef.current, segKey, { fallbackPlaybackRate: currentRate });
      }
    });
  }, [videoRef, stopAllSegmentAudios, stopHtmlSegmentAudios, getSegmentAudio, probeUrlLeadingSilence, seriesId, episodeId, syncPooledSegmentInnerThoughtEffect, getActivePlaybackPlan, syncSeekEpochIfChanged, resolveCanonicalTimelineNow, recordSegmentTrigger, publishAudioDebugSnapshot]);

  const syncWebAudioWithFallback = useCallback(({
    timelineNow,
    playbackRate = 1.0,
    isAdAtTl = false,
    lookaheadSec = 2.2,
    getLiveTimelineNow = null,
    playbackPlan: providedPlan = null,
  } = {}) => {
    syncSeekEpochIfChanged();
    const scheduler = webAudioSchedulerRef.current;
    const {
      liveSegments: segments,
      enginePlan,
      nextSpokenStartMap,
      htmlAudioOnlyKeys,
    } = providedPlan || getActivePlaybackPlan();
    if (!enginePlan.useWebAudio || !scheduler) {
      syncSegmentAudiosAtTime(timelineNow, { isAdAtTl });
      return;
    }

    const context = scheduler.ensureContext();
    if (shouldUseHtmlAudioFallback(enginePlan, context?.state)) {
      scheduler.stopAll({ preserveCompleted: true });
      syncSegmentAudiosAtTime(timelineNow, {
        allowFallbackFromWebAudio: true,
        isAdAtTl,
      });
      return;
    }

    const { voiceSettings: vs, isVoiceTrackMuted: voiceTrackMuted } = segAudioConfigRef.current;
    const khmerVal = normalizeKhmerVolume(vs?.khmerVolume);
    const uncachedFallbackKeys = getUncachedActiveSegmentKeys(enginePlan.webAudioSegments, timelineNow, {
      seriesId,
      episodeId,
      isCached: (url) => Boolean(scheduler.lruCache.has(url) || scheduler.lruCache.aliasImmutableUrl(url)),
    });
    // Keep any already-playing HTMLAudio fallback clip in HTMLAudio until it naturally finishes
    // instead of yanking it dead mid-sentence when lruCache finishes decoding in the background.
    const fallbackKeySet = new Set(uncachedFallbackKeys);
    for (const [activeKey, activeItem] of Object.entries(activeSegmentAudiosRef.current || {})) {
      if (
        activeItem &&
        !activeItem.hasEnded &&
        timelineNow >= (activeItem.segStart ?? 0) - 0.05 &&
        timelineNow < (activeItem.segEnd ?? Infinity)
      ) {
        fallbackKeySet.add(activeKey);
      }
    }
    const fallbackKeys = [...fallbackKeySet];

    scheduler.syncAtTimelineTime({
      timelineNow,
      playbackRate,
      segments,
      seriesId,
      episodeId,
      htmlAudioOnlyKeys: fallbackKeys.length > 0 ? [...htmlAudioOnlyKeys, ...fallbackKeys] : htmlAudioOnlyKeys,
      preloadFallbackKeys: uncachedFallbackKeys,
      khmerVolume: khmerVal,
      isKhmerMuted: Boolean(isAdAtTl || voiceTrackMuted || khmerVal <= 0.01),
      lookaheadSec,
      getLiveTimelineNow,
      nextSpokenStartMap,
      seekEpoch: lastObservedSeekEpochRef.current,
      onSegmentScheduled: ({ segKey, url, timelineNow: schedTl }) => {
        recordSegmentTrigger(segKey, url, schedTl, 'webaudio');
      },
    });

    if (fallbackKeys.length > 0 || enginePlan.htmlAudioSegments.length > 0) {
      syncSegmentAudiosAtTime(timelineNow, {
        allowFallbackFromWebAudio: true,
        fallbackSegmentKeys: fallbackKeys,
        isAdAtTl,
      });
    } else {
      stopHtmlSegmentAudios();
    }
  }, [episodeId, seriesId, stopHtmlSegmentAudios, syncSegmentAudiosAtTime, getActivePlaybackPlan, syncSeekEpochIfChanged, recordSegmentTrigger]);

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
        if (!v || v.paused || v.seeking || v.readyState < 2) {
          animId = requestAnimationFrame(syncLoop);
          return;
        }
        // Only clear an active buffering latch once the video has future frame data (readyState >= 3)
        // so readyState === 2 does not ping-pong waiting <-> syncLoop and thrash audio playback.
        if (isVideoStalledRef?.current || (videoBufferingRef.current && v.readyState < 3)) {
          animId = requestAnimationFrame(syncLoop);
          return;
        }
        if (videoBufferingRef.current) {
          videoBufferingRef.current = false;
        }
        const { videoClips: vc, hasSegmentAudios: curHsa, voiceSettings: vs, cleanBgAudioUrl: bgUrl } = segAudioConfigRef.current;

        if (curHsa) {
          const tlNow = resolveCanonicalTimelineNow(v);
          const isAdAtTl = hasAdVideoClips && Array.isArray(vc) && vc.some((c) => isAdClip(c) && tlNow >= (c.start ?? 0) - 0.02 && tlNow < (c.end ?? 0));

          const scheduler = webAudioSchedulerRef.current;
          const activePlan = getActivePlaybackPlan();
          const { enginePlan } = activePlan;
          if (!enginePlan.useWebAudio) scheduler?.stopAll({ preserveCompleted: true });
          if (enginePlan.useWebAudio) {
            syncWebAudioWithFallback({
              timelineNow: tlNow,
              playbackRate: v?.playbackRate || 1.0,
              isAdAtTl,
              playbackPlan: activePlan,
              getLiveTimelineNow: () => resolveCanonicalTimelineNow(videoRef?.current),
            });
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
  }, [isPlaying, effectiveAudioBaked, syncSegmentAudiosAtTime, syncWebAudioWithFallback, stopAllSegmentAudios, stopHtmlSegmentAudios, videoRef, hasSegmentAudios, hasAdVideoClips, cleanBgAudioUrl, voiceSettings?.enableDemucs, voiceSettings?.enableCustomBgm, voiceSettings?.customBgmUrl, getActivePlaybackPlan, resolveCanonicalTimelineNow, isVideoStalledRef]);

  // Helper: Idempotent audio play to prevent promise rejection warnings & duplicate starts
  const safePlayNarration = (a) => {
    if (!a || !a.paused || isPlayPendingRef.current) return;
    const rawAttrSrc = typeof a.getAttribute === 'function' ? a.getAttribute('src') : a.src;
    if (!rawAttrSrc) return;
    const nowTime = currentTimeRef.current;
    if (a.duration && Number.isFinite(a.duration) && nowTime >= a.duration) return;

    isPlayPendingRef.current = true;
    const khmerVolume = normalizeKhmerVolume(segAudioConfigRef.current.voiceSettings?.khmerVolume);
    const isKhmerMuted = Boolean(segAudioConfigRef.current.isVoiceTrackMuted || khmerVolume <= 0.01);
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
    const canAdvance = Boolean(isPlaying && v && !v.paused && !v.seeking && v.readyState >= 2 && !videoBufferingRef.current && !isVideoStalledRef?.current);
    const isLoopBgm = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
    const hasExtBg = isLoopBgm || Boolean(cleanBgAudioUrl && effectiveDemucsEnabled);
    if (canAdvance) {
      if (cleanBgAudioRef.current && hasExtBg) {
        const bg = cleanBgAudioRef.current;
        const tlNow = resolveCanonicalTimelineNow(v);
        syncLiveDuckingRef.current?.(tlNow);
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
    if (!a || !narrationAudioSrc || hasSegmentAudios) return;

    if (canAdvance) {
      const targetTime = resolveCanonicalTimelineNow(v);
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
  }, [isPlaying, effectiveAudioBaked, audioGenerated, fullAudioUrl, narrationAudioSrc, hasSegmentAudios, videoRef, cleanBgAudioUrl, effectiveDemucsEnabled, voiceSettings?.enableDemucs, voiceSettings?.enableCustomBgm, voiceSettings?.customBgmUrl, resolveCanonicalTimelineNow, isVideoStalledRef]);

  // Sync event hooks on video element (Robust 3-Tier Sync: 0-40ms lock, 40-450ms hysteresis nudge, >450ms seek)
  useEffect(() => {
    const v = videoRef?.current;
    if (!v) return;

    // Helper to compute video canonical timeline time
    const getTargetTimelineTime = () => resolveCanonicalTimelineNow(v);

    const handleSync = () => {
      if (v.paused || v.seeking || v.readyState < 2 || isVideoStalledRef?.current) return;
      if (videoBufferingRef.current) {
        if (v.readyState < 3) return;
        videoBufferingRef.current = false;
      }
      // Clean Demucs BGM / Custom Loop BGM play resumption; authoritative seeking is delegated to syncLoop
      const {
        voiceSettings: vs,
        cleanBgAudioUrl: bgUrl,
        isAudioBaked: ab,
        fullAudioUrl: curFullAudioUrl,
        hasSegmentAudios: curHasSegmentAudios,
      } = segAudioConfigRef.current;
      const bg = cleanBgAudioRef.current;
      const hasExtBg = Boolean((vs?.enableCustomBgm && vs?.customBgmUrl) || bgUrl);
      if (bg && !ab && hasExtBg && !v.paused && !v.seeking) {
        if (bg.paused) bg.play().catch(() => {});
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !curFullAudioUrl || curHasSegmentAudios) return;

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
      syncSeekEpochIfChanged();
      if (typeof window !== 'undefined') {
        const segList = segAudioConfigRef.current.scriptData?.segments || [];
        const hasDryThought = Array.isArray(segList) && segList.some((s) => shouldApplyRealtimeInnerThoughtReverb(s));
        const needsKhmerBoost = normalizeKhmerVolume(segAudioConfigRef.current.voiceSettings?.khmerVolume) > 1.001;
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if ((hasDryThought || needsKhmerBoost) && AudioCtx && (!htmlSegmentEffectCtxRef.current || htmlSegmentEffectCtxRef.current.state === 'closed')) {
          try {
            htmlSegmentEffectCtxRef.current = getSharedAudioContext();
          } catch (_err) {}
        }
        const segCtx = htmlSegmentEffectCtxRef.current;
        if (segCtx && segCtx.state === 'suspended' && typeof segCtx.resume === 'function') {
          segCtx.resume().catch(() => {});
        }
      }
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        const ctx = graphRef.current?.ctx;
        if (ctx && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      }
      // Defer speech until video has enough data to advance its clock (readyState >= 2 matches BGM).
      if (v.seeking || v.readyState < 2) {
        if (!v.paused) videoBufferingRef.current = true;
        return;
      }
      if (isVideoStalledRef?.current) {
        if (!v.paused) videoBufferingRef.current = true;
        return;
      }
      if (videoBufferingRef.current) {
        if (v.readyState < 3) return;
        videoBufferingRef.current = false;
      }

      const {
        voiceSettings: vs,
        cleanBgAudioUrl: bgUrl,
        isAudioBaked: ab,
        fullAudioUrl: curFullAudioUrl,
        hasSegmentAudios: curHasSegmentAudios,
      } = segAudioConfigRef.current;
      const playTlNow = getTargetTimelineTime();
      syncLiveDuckingRef.current?.(playTlNow);
      const bg = cleanBgAudioRef.current;
      const isLoopBgm = Boolean(vs?.enableCustomBgm && vs?.customBgmUrl);
      const hasExtBg = isLoopBgm || Boolean(bgUrl);
      if (bg && !ab && hasExtBg) {
        if (bg.readyState >= 1 && !bg.seeking && Number.isFinite(v.currentTime)) {
          const targetBgT = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
          if (Math.abs((bg.currentTime || 0) - targetBgT) > 0.08) {
            bg.currentTime = targetBgT;
          }
        }
        if (bg.paused) bg.play().catch(() => {});
      }

      if (curHasSegmentAudios && !ab) {
        const tlNow = playTlNow;
        preloadSegmentsAroundTime(tlNow, { forcePlaying: true, priority: true });
        syncWebAudioWithFallback({
          timelineNow: tlNow,
          playbackRate: v.playbackRate || 1.0,
          getLiveTimelineNow: getTargetTimelineTime,
        });
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !curFullAudioUrl || curHasSegmentAudios) return;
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

    const handlePause = (opts) => {
      if (v.paused) videoBufferingRef.current = false;
      isPlayPendingRef.current = false;
      const preserveCompleted = Boolean(opts && opts.preserveCompleted === true);
      stopAllSegmentAudios({ preserveCompleted });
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
      // Only clear completed segments & monotonic watermark on explicit user seek (not buffering recovery)
      const epochChanged = syncSeekEpochIfChanged();
      const preserveCompleted = Boolean(videoBufferingRef.current && !epochChanged && isPlayingRef.current);
      if (!preserveCompleted) {
        syncLoopClipIdxRef.current = 0;
        lastAudioTimelineNowRef.current = 0;
      }
      // Stop active nodes & cancel stale in-flight decodes, while PRESERVING already-buffered
      // audio pool elements & decoded LRU buffers so seeking back & forth triggers voice at 0ms!
      stopAllSegmentAudios({ preserveCompleted });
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
      syncSeekEpochIfChanged();
      if (!v.paused && !v.seeking && v.readyState >= 3 && videoBufferingRef.current && !isVideoStalledRef?.current) {
        videoBufferingRef.current = false;
      }
      const {
        voiceSettings: vs,
        cleanBgAudioUrl: bgUrl,
        isAudioBaked: ab,
        fullAudioUrl: curFullAudioUrl,
        hasSegmentAudios: curHasSegmentAudios,
      } = segAudioConfigRef.current;
      const seekedTlNow = getTargetTimelineTime();
      syncLiveDuckingRef.current?.(seekedTlNow);
      for (const graphRef of [bgGainGraphRef, narrationGainGraphRef, videoGainGraphRef]) {
        const ctx = graphRef.current?.ctx;
        if (ctx && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      }
      const bg = cleanBgAudioRef.current;
      const isLoopBgm = Boolean(vs?.enableCustomBgm && vs?.customBgmUrl);
      const hasExtBg = isLoopBgm || Boolean(bgUrl);
      if (bg && !ab && hasExtBg && !v.paused && v.readyState >= 2 && !videoBufferingRef.current && !isVideoStalledRef?.current) {
        if (bg.readyState >= 1 && !bg.seeking && Number.isFinite(v.currentTime)) {
          const targetBgT = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
            ? (v.currentTime % bg.duration)
            : v.currentTime;
          if (Math.abs((bg.currentTime || 0) - targetBgT) > 0.08) {
            bg.currentTime = targetBgT;
          }
        }
        if (bg.paused) bg.play().catch(() => {});
      }

      if (curHasSegmentAudios && !ab) {
        const tlNow = seekedTlNow;
        preloadSegmentsAroundTime(tlNow, { forcePlaying: !v.paused, priority: true });
        if (v.paused) prewarmSegmentAudioAtTime(tlNow);
        if (!v.paused && v.readyState >= 2 && !videoBufferingRef.current && !isVideoStalledRef?.current) {
          syncWebAudioWithFallback({
            timelineNow: tlNow,
            playbackRate: v.playbackRate || 1.0,
            getLiveTimelineNow: getTargetTimelineTime,
          });
        }
      }

      const a = narrationAudioRef.current;
      if (!a || ab || !curFullAudioUrl || curHasSegmentAudios) return;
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
      const {
        isAudioBaked: ab,
        audioGenerated: curAudioGenerated,
        fullAudioUrl: curFullAudioUrl,
        hasSegmentAudios: curHasSegmentAudios,
      } = segAudioConfigRef.current;
      if (!a || ab || !curAudioGenerated || !curFullAudioUrl || curHasSegmentAudios) return;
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
    // voices and BGM once (preserving completed segments so recovery never replays finished lines),
    // then re-anchor to video time when playback truly resumes.
    const handleWaiting = () => {
      if (v.paused || videoBufferingRef.current) return;
      videoBufferingRef.current = true;
      handlePause({ preserveCompleted: true });
      webAudioSchedulerRef.current?.lruCache.cancelPending();
      for (const probe of leadingSilenceInflightRef.current.values()) probe.abort();
      leadingSilenceInflightRef.current.clear();
    };
    const handlePlaying = () => {
      if (!videoBufferingRef.current) return;
      if (typeof isVideoStalledRef !== 'undefined' && isVideoStalledRef?.current) return;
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
  }, [videoRef, seriesId, episodeId, effectiveAudioBaked, preloadSegmentsAroundTime, prewarmSegmentAudioAtTime, syncSegmentAudiosAtTime, syncWebAudioWithFallback, stopAllSegmentAudios, abortPendingSegmentLoads, resolveCanonicalTimelineNow, syncSeekEpochIfChanged, isVideoStalledRef]);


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
      : getCanonicalBgVolume(voiceSettings, 0.15);
    const khmerVal = normalizeKhmerVolume(voiceSettings?.khmerVolume, 1.3);

    const isSpeaking = speakingIntervals.length === 0 || findIntervalAtTime(speakingIntervals, t);
    const isNonSpeechAudioWindow = nonSpeechIntervals.length > 0 && findIntervalAtTime(nonSpeechIntervals, t);

    const activeAdClip = (hasAdVideoClips && Array.isArray(videoClips))
      ? videoClips.find((c) => isAdClip(c) && t >= ((c.start ?? 0) - 0.02) && t < (c.end ?? 0))
      : null;

    if (activeAdClip) {
      const rawAdVol = Number.isFinite(Number(voiceSettings?.videoAdVolume))
        ? Number(voiceSettings.videoAdVolume)
        : (Number.isFinite(Number(activeAdClip.adVolume)) ? Number(activeAdClip.adVolume) : 1.0);
      const adMuted = Boolean(activeAdClip.isMuted || rawAdVol <= 0.001);
      const clampedAdVol = adMuted ? 0 : Math.min(1.0, Math.max(0, rawAdVol));
      applyVideoOriginalGain(clampedAdVol, adMuted);
      applyCleanBgGain(0, { muted: true });
      applyNarrationGain(0, true);
      return;
    }

    // Live Mute for muted video clips (Mute Original Audio per-clip) & VIDEO track header mute
    const isCustomBgmActive = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
    const isYoutubeSafeAudio = Boolean(voiceSettings?.youtubeSafeAudio && !isCustomBgmActive);
    const isDemucsActive = Boolean(isCustomBgmActive || (!isYoutubeSafeAudio && effectiveDemucsEnabled));
    const audioPlan = computeLiveVideoAudioPlan({
      time: t,
      videoClips: hasMutedVideoClips ? videoClips : EMPTY_VIDEO_CLIPS,
      duckVal,
      isSpeaking,
      hasSpeakingIntervals: speakingIntervals.length > 0,
      isCustomBgmActive,
      isYoutubeSafeAudio,
      isDemucsActive,
      isVideoTrackMuted,
      isNonSpeechAudioWindow,
      cleanBgmMode: activeCleanBgmMode,
    });
    const { isCurrentVideoClipMuted } = audioPlan;

    if (audioPlan.videoMuted) {
      applyVideoOriginalGain(0, true);
    } else if (duckVal === 0) {
      // Simple Ducking with 0% ducking: Mute during voice cues (bit slg yy), but UNMUTE during Gaps (berk slg simple)
      applyVideoOriginalGain(isSpeaking ? 0 : 1, isSpeaking);
    } else {
      applyVideoOriginalGain(audioPlan.videoGain, false);
    }

    // Clean Demucs BGM playback during Live Preview (Zero Chinese Dialogue, 0-200% via Web Audio GainNode + limiter)
    if (cleanBgAudioRef.current) {
      if (audioPlan.bgMuted) {
        applyCleanBgGain(0, { muted: true });
      } else if (isDemucsActive) {
        applyCleanBgGain(audioPlan.bgGain, {
          muted: false,
          smart: audioPlan.isSelectiveSmart
            ? { intervals: speakingIntervals, time: t, duck: Math.min(2, Math.max(0, duckVal)) }
            : null,
        });
      }
    }

    if (narrationAudioRef.current) {
      // Narration audio volume is governed by khmerVolume setting (0-200%+ via Web Audio GainNode + limiter).
      const isMutedBySetting = Boolean(isVoiceTrackMuted || khmerVal <= 0.01);
      const shouldMute = isMutedBySetting || !fullAudioUrl;
      applyNarrationGain(khmerVal, shouldMute);
    }

    if (isVoiceTrackMuted) {
      if (webAudioSchedulerRef.current?.isSupported()) {
        webAudioSchedulerRef.current.setMasterVolume(khmerVal, true);
      }
      Object.values(activeSegmentAudiosRef.current || {}).forEach((item) => {
        if (item?.audio) {
          item.audio.muted = true;
          item.audio.volume = 0;
        }
      });
    }
    return isCurrentVideoClipMuted;
  }, [audioGenerated, audioOutdated, fullAudioUrl, effectiveAudioBaked, speakingIntervals, nonSpeechIntervals, voiceSettings, separationPreset, activeCleanBgmMode, videoClips, hasMutedVideoClips, hasAdVideoClips, isVideoTrackMuted, isVoiceTrackMuted, videoRef, cleanBgAudioUrl, cleanBgMakeupGain, effectiveDemucsEnabled, applyCleanBgGain, applyNarrationGain, applyVideoOriginalGain]);

  syncLiveDuckingRef.current = syncLiveDuckingAtTime;

  useEffect(() => {
    const t = (isPlaying && Number.isFinite(playheadTimeRef?.current))
      ? playheadTimeRef.current
      : (Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : currentTime);
    syncLiveDuckingAtTime(t);
  }, [currentTime, isPlaying, playheadTimeRef, syncLiveDuckingAtTime]);

  useEffect(() => {
    if (typeof subscribePlayhead !== 'function') return undefined;
    let lastDuckSyncMs = 0;
    let lastAudioGateKey = '';
    return subscribePlayhead((liveTime) => {
      if (!Number.isFinite(liveTime)) return;
      currentTimeRef.current = liveTime;
      if (hasSegmentAudios && Math.abs(liveTime - lastPreloadCenterRef.current) >= 1.0) {
        preloadSegmentsAroundTime(liveTime);
      }
      const isSpeakingNow = speakingIntervals.length === 0 || findIntervalAtTime(speakingIntervals, liveTime);
      const isNonSpeechNow = nonSpeechIntervals.length > 0 && findIntervalAtTime(nonSpeechIntervals, liveTime);
      const isCustomBgmNow = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
      const isYtSafeNow = Boolean(voiceSettings?.youtubeSafeAudio && !isCustomBgmNow);
      const isDemucsNow = Boolean(isCustomBgmNow || (!isYtSafeNow && effectiveDemucsEnabled));
      const duckValNow = getCanonicalBgVolume(voiceSettings, 0.15);
      const gateKey = computeLiveVideoAudioPlan({
        time: liveTime,
        videoClips: hasMutedVideoClips ? videoClips : EMPTY_VIDEO_CLIPS,
        duckVal: duckValNow,
        isSpeaking: isSpeakingNow,
        hasSpeakingIntervals: speakingIntervals.length > 0,
        isCustomBgmActive: isCustomBgmNow,
        isYoutubeSafeAudio: isYtSafeNow,
        isDemucsActive: isDemucsNow,
        isVideoTrackMuted,
        isNonSpeechAudioWindow: isNonSpeechNow,
        cleanBgmMode: activeCleanBgmMode,
      }).gateKey;
      const nowMs = performance.now();
      // 0ms instant mute/unmute transition across muted video clips (#7 🔇, Gap 🔇); throttle steady-state updates to 120ms.
      if (gateKey !== lastAudioGateKey || nowMs - lastDuckSyncMs >= 120) {
        lastAudioGateKey = gateKey;
        lastDuckSyncMs = nowMs;
        syncLiveDuckingAtTime(liveTime);
      }
    });
  }, [subscribePlayhead, hasSegmentAudios, preloadSegmentsAroundTime, syncLiveDuckingAtTime, speakingIntervals, nonSpeechIntervals, voiceSettings, videoClips, hasMutedVideoClips, effectiveDemucsEnabled, activeCleanBgmMode, isVideoTrackMuted]);

  return {
    narrationAudioRef,
    narrationAudioSrc,
    cleanBgAudioRef,
    cleanBgAudioUrl,
    activeCleanBgmMode,
    legacyCleanBgmWarning: scopedLocalCleanBgObj?.legacyStemWarning || null,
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
    releaseAudioForVideoSourceChange,
    safePlayNarration,
    unlockAudioContext,
  };
}
