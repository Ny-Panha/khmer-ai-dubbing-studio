import React, { useState, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { Video, Upload, Loader2, AlertCircle, Activity } from 'lucide-react';
import { parseTimeToSeconds } from '../../utils/timestampUtils';
import { mapTimelineToSourceTime } from '../../utils/timelineUtils';
import { isAdClip } from '../../utils/timelineOps';
import { uploadVideoFile } from '../../services/api';
import { resolveDefaultAspectRatio, inferRenderedAspectRatio, sanitizeAspectRatio } from '../../utils/projectStorage';
import { subscribeDraftPreview } from '../../utils/sliderDraftPreview';
import { isVideoClipMutedAtTime } from '../../utils/audioSyncUtils';
import { isPureNonSpeechSegment } from '../../utils/speechIntervals';
import { isSegmentSkipTts } from '../../utils/canonicalSchemas';
import { usePlayerAudioSync } from './usePlayerAudioSync';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import {
  NextEpisodeVideoPreloader,
  shouldPreloadNextEpisodeVideo,
  captureVideoFrameDataUrl,
} from '../../utils/videoPreloadUtils';
import { recordSrcSwitch, updateStudioPlaybackDebug } from '../../utils/playbackEngineUtils';

import { PlayerBottomBar } from './PlayerControls';
import LiveSubtitleOverlay from './LiveSubtitleOverlay';
import AntiTheftOverlay from './AntiTheftOverlay';
import LogoOverlay from './LogoOverlay';
import CornerMaskOverlay from './CornerMaskOverlay';
import SponsorOverlay from './SponsorOverlay';
import OcrZoneOverlay from './OcrZoneOverlay';
import VideoTransformControls from './VideoTransformControls';
import './VideoPlayerPreview.css';

export function interpolateKeyframeCrop(keyframes, time) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) return null;
  const sorted = [...keyframes]
    .filter((k) => Number.isFinite(k.time) && k.time >= 0)
    .sort((a, b) => a.time - b.time);
  if (sorted.length === 0) return null;
  if (sorted.length === 1 || time <= sorted[0].time) return sorted[0].cropX;
  if (time >= sorted[sorted.length - 1].time) return sorted[sorted.length - 1].cropX;

  for (let i = 0; i < sorted.length - 1; i++) {
    const k0 = sorted[i];
    const k1 = sorted[i + 1];
    if (time >= k0.time && time <= k1.time) {
      const dur = k1.time - k0.time;
      if (dur <= 0.001) return k0.cropX;
      const alpha = Math.max(0, Math.min(1, (time - k0.time) / dur));
      // Cosine ease-in-out for smooth camera pan
      const ease = (1 - Math.cos(alpha * Math.PI)) / 2;
      const val = k0.cropX + (k1.cropX - k0.cropX) * ease;
      return Math.round(val * 10) / 10;
    }
  }
  return sorted[sorted.length - 1].cropX;
}

function VideoPlayerPreview({
  selectedVideo,
  videoMetadata = null,
  seriesId,
  episodeId,
  scriptData,
  renderedVideo,
  previewMode, onPreviewMode, canViewRender, proxyStatus, sourceProxy = null,
  setRenderedVideo = null,
  onResetToPreview = null,
  videoRef,
  currentTime,
  playheadTimeRef = null,
  subscribePlayhead = null,
  seekEpochRef = null,
  isVideoStalledRef = null,
  beginSourceSwitch = null,
  endSourceSwitch = null,
  onRegisterPlayPauseHandler = null,
  duration,
  isPlaying = false,
  onPlayPause,
  onSeek,
  onTimeUpdate,
  onLoadedMetadata,
  onSeeked = null,
  voiceSettings = {},
  onUpdateVoiceSettings = null,
  onAspectRatioChange = null,
  onUpdateSegments = null,
  onEnded,
  fullAudioUrl = null,
  audioGenerated = false,
  audioOutdated = false,
  onImportClick,
  onVideoSelected,
  videoClips = [],
  isVideoTrackMuted = false,
  isVoiceTrackMuted = false,
  autoNextEpisode = true,
  onToggleAutoNextEpisode = null,
  nextEpisodeVideoUrl = null,
  playbackRate = 1,
  onChangePlaybackRate = null,
  bgmAudioUrl = null,
  separationPreset = 'turbo',
  cleanBgmMode = null,
  ocrRegion = null,
  onUpdateOcrRegion = null,
}) {
  const [videoMeta, setVideoMeta] = useState({ width: 0, height: 0, ratio: 1 });
  const [showOcrZoneOverlay, setShowOcrZoneOverlay] = useState(false);
  const [ocrDraftBox, setOcrDraftBox] = useState(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isRecoveringVideo, setIsRecoveringVideo] = useState(false);
  const [transitionPosterUrl, setTransitionPosterUrl] = useState(null);
  const [uploadError, setUploadError] = useState(null);
  const [canvasBounds, setCanvasBounds] = useState({ width: 0, height: 0 });
  const containerRef = useRef(null);
  const canvasContainerRef = useRef(null);
  const videoRecoveryRef = useRef(null);
  const stallIndicatorTimerRef = useRef(null);
  const lastPreloadCheckMsRef = useRef(0);
  const nextEpisodePreloaderRef = useRef(null);
  const getNextEpisodePreloader = useCallback(() => {
    if (!nextEpisodePreloaderRef.current || nextEpisodePreloaderRef.current.destroyed) {
      nextEpisodePreloaderRef.current = new NextEpisodeVideoPreloader({ maxPosters: 6, maxWarmed: 12 });
    }
    return nextEpisodePreloaderRef.current;
  }, []);
  useEffect(() => () => {
    nextEpisodePreloaderRef.current?.destroy();
    nextEpisodePreloaderRef.current = null;
  }, []);

  const srcW = Number(videoMetadata?.width || selectedVideo?.width) || videoMeta.width || 0;
  const srcH = Number(videoMetadata?.height || selectedVideo?.height) || videoMeta.height || 0;
  const isSourceLandscape = srcW > 0 && srcH > 0
    ? srcW > srcH
    : Boolean(videoMeta?.ratio && videoMeta.ratio > 1.05);
  const defaultAspectRatio = resolveDefaultAspectRatio(srcW, srcH) || '16:9';
  const explicitAspectRatio = sanitizeAspectRatio(voiceSettings?.aspectRatio);
  const selectedAspectRatio = explicitAspectRatio || defaultAspectRatio;
  const renderedRatio = renderedVideo
    ? sanitizeAspectRatio(inferRenderedAspectRatio(renderedVideo, videoMeta, selectedAspectRatio))
    : null;
  const aspectRatio = explicitAspectRatio || renderedRatio || selectedAspectRatio;
  const verticalStyle = voiceSettings?.verticalStyle || 'pad';
  const showPreviewCropBlurBand = Boolean(
    !renderedVideo &&
    aspectRatio === '9:16' &&
    verticalStyle === 'crop' &&
    isSourceLandscape &&
    voiceSettings?.burnSubtitles
  );

  useLayoutEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return undefined;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      const rawW = (rect && rect.width > 0) ? rect.width : (el.clientWidth || 0);
      const rawH = (rect && rect.height > 0) ? rect.height : (el.clientHeight || 0);
      const w = Math.max(0, Math.floor(rawW));
      const h = Math.max(0, Math.floor(rawH));
      setCanvasBounds((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    updateSize();
    const rafId = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(updateSize) : null;
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', updateSize);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', updateSize);
    }
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateSize) : null;
    if (ro) ro.observe(el);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', updateSize);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('fullscreenchange', updateSize);
      }
      if (ro) ro.disconnect();
    };
  }, []);

  const fileInputRef = useRef(null);

  // Diagnostics panel metrics state (FPS, dropped frames, seek latency, audio drift)
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [measuredFps, setMeasuredFps] = useState(0);
  const [droppedVideoFrames, setDroppedVideoFrames] = useState(0);
  const [seekLatencyMs, setSeekLatencyMs] = useState(null);
  const [audioDriftMs, setAudioDriftMs] = useState(0);
  const seekStartMsRef = useRef(null);
  const fpsFrameTimestampsRef = useRef([]);

  const {
    narrationAudioRef,
    narrationAudioSrc,
    cleanBgAudioRef,
    cleanBgAudioUrl,
    legacyCleanBgmWarning,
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
  } = usePlayerAudioSync({
    selectedVideo,
    seriesId,
    episodeId,
    scriptData,
    renderedVideo,
    proxyStatus,
    isVisualBaked: Boolean(renderedVideo && !renderedVideo.isProxyPreview),
    isAudioBaked: Boolean(renderedVideo && (!renderedVideo.isProxyPreview || (renderedVideo.isProxyPreview && proxyStatus?.state === 'fresh'))),
    previewMode,
    videoRef,
    currentTime,
    playheadTimeRef,
    subscribePlayhead,
    seekEpochRef,
    isVideoStalledRef,
    isPlaying,
    audioGenerated,
    audioOutdated,
    fullAudioUrl,
    voiceSettings,
    bgmAudioUrl,
    separationPreset,
    cleanBgmMode,
    videoClips,
    isVideoTrackMuted,
    isVoiceTrackMuted,
    setAudioDriftMs,
    fpsFrameTimestampsRef,
    setMeasuredFps,
    setDroppedVideoFrames,
    showDiagnostics,
  });

  const handleFileSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setIsUploading(true);
    setUploadError(null);

    try {
      const vidObj = await uploadVideoFile(file, { seriesId, episodeId });
      if (onVideoSelected) {
        onVideoSelected(vidObj);
      }
    } catch (err) {
      console.error('Video upload failed:', err);
      setUploadError(err.message || 'Video upload failed');
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const triggerFileInput = () => {
    if (isUploading) return;
    if (fileInputRef.current) {
      fileInputRef.current.click();
    } else if (onImportClick) {
      onImportClick();
    }
  };


  // Track browser fullscreen state (supports Esc key and native exit)
  useEffect(() => {
    const handleFsChange = () => {
      const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFullscreen(isFs);
    };
    document.addEventListener('fullscreenchange', handleFsChange);
    document.addEventListener('webkitfullscreenchange', handleFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFsChange);
      document.removeEventListener('webkitfullscreenchange', handleFsChange);
    };
  }, []);


  // Zero-rerender live audio volume & YouTube zoom preview while dragging sliders
  useEffect(() => {
    return subscribeDraftPreview(['duckingVolume', 'khmerVolume', 'zoomScale'], ({ key, value, cleared }) => {
      const cfg = segAudioConfigRef.current || {};
      // Allow zoom preview on live & proxy-preview (unbaked visual); skip only on final baked MP4
      if (cfg.isVisualBaked) return;

      if (key === 'zoomScale') {
        if (!videoRef?.current) return;
        const mirror = Boolean(cfg.voiceSettings?.enableMirrorFlip);
        const rawZoom = cleared
          ? Number(cfg.voiceSettings?.zoomScale)
          : Number(value);
        const clampedZoom = Number.isFinite(rawZoom)
          ? Math.max(1.0, Math.min(1.15, rawZoom))
          : 1.0;
        const parts = [];
        if (mirror) parts.push('scaleX(-1)');
        if (clampedZoom > 1.005) parts.push(`scale(${clampedZoom.toFixed(3)})`);
        videoRef.current.style.transform = parts.length > 0 ? parts.join(' ') : 'none';
        return;
      }

      if (cleared || !Number.isFinite(value)) return;
      // Skip volume preview on baked audio (final render or fresh proxy)
      if (cfg.isAudioBaked) return;

      if (key === 'duckingVolume') {
        const isCustomBgmActive = Boolean(cfg.voiceSettings?.enableCustomBgm && cfg.voiceSettings?.customBgmUrl);
        const isYoutubeSafeAudio = Boolean(cfg.voiceSettings?.youtubeSafeAudio && !isCustomBgmActive);
        if (isYoutubeSafeAudio) {
          if (videoRef?.current) {
            videoRef.current.muted = true;
            videoRef.current.volume = 0;
          }
          // Only mute cleanBgAudio if it's not Custom BGM (Custom BGM should keep playing)
          if (cleanBgAudioRef.current && !isCustomBgmActive) {
            applyCleanBgGain(0, { isCustomBgm: false, muted: true });
          }
          return;
        }
        const safeBg = Math.min(2.0, Math.max(0, Number(value) || 0));
        syncLiveDuckingAtTime(currentTimeRef.current, safeBg);
      } else if (key === 'khmerVolume') {
        const clamped = Math.min(1.0, Math.max(0, value));
        const isMuted = value <= 0.01;
        if (webAudioSchedulerRef.current?.isSupported()) {
          webAudioSchedulerRef.current.setMasterVolume(value, isMuted);
        }
        if (narrationAudioRef.current) {
          applyNarrationGain(value, isMuted);
        }
        const activeAudios = activeSegmentAudiosRef.current || {};
        Object.values(activeAudios).forEach((item) => {
          if (item?.audio) {
            item.audio.muted = isMuted;
            item.audio.volume = isMuted ? 0 : clamped;
          }
        });
      }
    });
  }, [videoRef, applyCleanBgGain, applyNarrationGain, separationPreset, syncLiveDuckingAtTime, currentTimeRef]);

  const episodeSourceKey = `${seriesId || ''}::${episodeId || ''}::${selectedVideo?.videoId || selectedVideo?.videoUrl || ''}`;
  const prevEpisodeSourceKeyRef = useRef(episodeSourceKey);
  const pendingSrcSwitchSeekRef = useRef(null);
  const fallbackLiveUrl = selectedVideo?.videoUrl || selectedVideo?.videoFile || (selectedVideo?.videoId ? (selectedVideo.videoId.startsWith('/') ? selectedVideo.videoId : `/uploads/${selectedVideo.videoId}`) : null);
  const effectiveLiveVideoUrl = (sourceProxy?.isReady && sourceProxy?.url) ? sourceProxy.url : fallbackLiveUrl;

  const [playbackDisplayTime, setPlaybackDisplayTime] = useState(currentTime);
  useEffect(() => {
    if (!isPlaying) {
      setPlaybackDisplayTime(currentTime);
    }
  }, [currentTime, isPlaying]);

  // Derive canonical timeline time coordinate for video and subtitle presentation.
  // While playing, playbackDisplayTime only updates when visible overlays (subtitle page, ad clip, sponsor timing, or non-keyframe crop) change.
  const effectiveTimelineTime = isPlaying
    ? (Number.isFinite(playbackDisplayTime) ? playbackDisplayTime : (Number.isFinite(currentTime) ? currentTime : 0))
    : (Number.isFinite(currentTime) ? currentTime : 0);

  const hasAdClips = React.useMemo(
    () => Array.isArray(videoClips) && videoClips.some(isAdClip),
    [videoClips]
  );
  const activeTimelineClip = (!renderedVideo && hasAdClips && Array.isArray(videoClips) && videoClips.length > 0)
    ? videoClips.find((c) => c && (effectiveTimelineTime >= ((c.start ?? 0) - 0.02)) && (effectiveTimelineTime < ((c.end ?? 0) - 0.001)))
    : null;
  const isPlayingAdClip = Boolean(activeTimelineClip && isAdClip(activeTimelineClip) && activeTimelineClip.videoUrl);

  const rawVideoSrc = isPlayingAdClip
    ? activeTimelineClip.videoUrl
    : ((typeof renderedVideo === 'string' ? renderedVideo : renderedVideo?.outputVideoUrl) || effectiveLiveVideoUrl);
  const targetVideoSrc = resolveMediaUrl(rawVideoSrc && renderedVideo && typeof renderedVideo === 'object' && renderedVideo.renderedAt && !isPlayingAdClip
    ? `${rawVideoSrc}${rawVideoSrc.includes('?') ? '&' : '?'}v=${renderedVideo.renderedAt}`
    : rawVideoSrc);

  const prevPreviewModeRef = useRef(previewMode);
  const deferredVideoSrcRef = useRef(null);
  const prevVideoSrcRef = useRef(targetVideoSrc);
  const prevIsAdClipRef = useRef(isPlayingAdClip);

  const isExplicitModeSwitch = prevPreviewModeRef.current !== previewMode;
  const isAdSourceTransition = prevIsAdClipRef.current !== isPlayingAdClip;
  useLayoutEffect(() => {
    prevPreviewModeRef.current = previewMode;
    prevIsAdClipRef.current = isPlayingAdClip;
  }, [previewMode, isPlayingAdClip]);

  const isActivelyPlaying = Boolean(isPlayingRef.current || (videoRef?.current && !videoRef.current.paused));

  // Safety Condition 1: Defer background proxy src hot-swapping during active playback to prevent buffer drops
  // (Never defer when transitioning to/from an inserted full-screen Sponsor Ad clip)
  const episodeChanged = prevEpisodeSourceKeyRef.current !== episodeSourceKey;
  if (!episodeChanged && isActivelyPlaying && !isExplicitModeSwitch && !isAdSourceTransition && prevVideoSrcRef.current && prevVideoSrcRef.current !== targetVideoSrc) {
    deferredVideoSrcRef.current = targetVideoSrc;
  } else if (episodeChanged || !isActivelyPlaying || isExplicitModeSwitch || isAdSourceTransition) {
    deferredVideoSrcRef.current = null;
  }

  const currentVideoSrc = (deferredVideoSrcRef.current && isActivelyPlaying) ? prevVideoSrcRef.current : targetVideoSrc;
  const shouldRenderExternalAudio = !renderedVideo || (renderedVideo?.isProxyPreview && !isFreshProxy);
  const customBgmActive = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
  const targetExternalBgAudioSrc = resolveMediaUrl(shouldRenderExternalAudio
    ? (customBgmActive
      ? voiceSettings.customBgmUrl
      : (!voiceSettings?.youtubeSafeAudio ? cleanBgAudioUrl : null))
    : null);
  const prevBgAudioSrcRef = useRef(targetExternalBgAudioSrc);
  const deferredBgAudioSrcRef = useRef(null);
  if (!episodeChanged && isActivelyPlaying && !isExplicitModeSwitch && prevBgAudioSrcRef.current !== targetExternalBgAudioSrc) {
    deferredBgAudioSrcRef.current = targetExternalBgAudioSrc;
  } else if (episodeChanged || !isActivelyPlaying || isExplicitModeSwitch) {
    deferredBgAudioSrcRef.current = null;
  }
  const externalBgAudioSrc = (deferredBgAudioSrcRef.current !== null && isActivelyPlaying)
    ? prevBgAudioSrcRef.current
    : targetExternalBgAudioSrc;
  useLayoutEffect(() => {
    prevBgAudioSrcRef.current = externalBgAudioSrc;
  }, [externalBgAudioSrc]);

  const resolvedNextEpisodeVideoUrl = resolveMediaUrl(nextEpisodeVideoUrl);
  const selectedThumbnailPosterUrl = resolveMediaUrl(selectedVideo?.thumbnailUrl);

  const maybePreloadNextEpisode = useCallback((liveTime = currentTimeRef.current) => {
    if (!resolvedNextEpisodeVideoUrl || resolvedNextEpisodeVideoUrl === currentVideoSrc) return;
    const video = videoRef?.current;
    if (!video || isVideoStalledRef?.current) return;
    const isPlayingNow = Boolean(isPlaying || !video.paused);
    // While playing, require healthy forward buffer (readyState >= 3) and skip detached <video> poster decode
    // so HTTP/1.1 localhost sockets stay dedicated to the active player stream.
    if (isPlayingNow && video.readyState < 3) return;
    const dur = Number.isFinite(duration) && duration > 0 ? duration : (video.duration || 0);
    const shouldWarm = shouldPreloadNextEpisodeVideo({
      nextVideoUrl: resolvedNextEpisodeVideoUrl,
      currentVideoUrl: currentVideoSrc,
      currentVideoReadyState: video.readyState,
      currentTime: Number.isFinite(liveTime) ? liveTime : (video.currentTime || 0),
      duration: dur,
      isPlaying: isPlayingNow,
      isVideoSeeking: Boolean(video.seeking),
      isVideoBuffering: Boolean(isRecoveringVideo || isVideoStalledRef?.current),
    });
    if (shouldWarm) {
      getNextEpisodePreloader().warm(resolvedNextEpisodeVideoUrl, { capturePoster: !isPlayingNow });
    }
  }, [resolvedNextEpisodeVideoUrl, currentVideoSrc, videoRef, duration, isPlaying, isRecoveringVideo, isVideoStalledRef, getNextEpisodePreloader, currentTimeRef]);

  useLayoutEffect(() => {
    const video = videoRef?.current;
    if (!video) return;
    const prevSrc = video.getAttribute('src');
    const isSameEpisodeSource = prevEpisodeSourceKeyRef.current === episodeSourceKey;
    const pendingRecovery = videoRecoveryRef.current;
    const hadPendingRecoveryForSwap = Boolean(pendingRecovery && pendingRecovery.src !== currentVideoSrc);
    if (currentVideoSrc) {
      if (prevSrc !== currentVideoSrc) {
        const wasPlayingBeforeSwap = Boolean(
          isPlayingRef.current ||
          !video.paused ||
          (isSameEpisodeSource && hadPendingRecoveryForSwap)
        );
        if (isSameEpisodeSource && prevSrc) {
          const livePlayhead = Number(playheadTimeRef?.current);
          const liveVideoT = Number(video.currentTime);
          const t = Number.isFinite(livePlayhead)
            ? livePlayhead
            : (Number.isFinite(currentTimeRef.current)
                ? currentTimeRef.current
                : (Number.isFinite(liveVideoT) ? liveVideoT : 0));
          if (Number.isFinite(t) && t >= 0) {
            pendingSrcSwitchSeekRef.current = {
              timelineTime: t,
              applied: false,
              mediaTarget: t,
              wasPlaying: wasPlayingBeforeSwap,
              setAt: performance.now(),
            };
          }
        } else if (!isSameEpisodeSource) {
          pendingSrcSwitchSeekRef.current = null;
        }
        recordSrcSwitch({
          prevSrc: prevSrc || null,
          nextSrc: currentVideoSrc,
          timelineTime: pendingSrcSwitchSeekRef.current?.timelineTime ?? 0,
          wasPlaying: wasPlayingBeforeSwap,
          sameEpisode: isSameEpisodeSource,
        });
        updateStudioPlaybackDebug({ currentSrc: currentVideoSrc });
        nextEpisodePreloaderRef.current?.abort();
        const cachedPoster =
          nextEpisodePreloaderRef.current?.getPoster(currentVideoSrc) ||
          selectedThumbnailPosterUrl ||
          captureVideoFrameDataUrl(video);
        setTransitionPosterUrl(cachedPoster || null);
        if (prevSrc) {
          beginSourceSwitch?.();
          releaseAudioForVideoSourceChange();
          video.pause();
        }
        video.setAttribute('src', currentVideoSrc);
        video.load();
        if (prevSrc) {
          endSourceSwitch?.();
        }
      }
    } else if (prevSrc) {
      nextEpisodePreloaderRef.current?.abort();
      setTransitionPosterUrl(null);
      pendingSrcSwitchSeekRef.current = null;
      beginSourceSwitch?.();
      releaseAudioForVideoSourceChange();
      video.pause();
      video.removeAttribute('src');
      video.load();
      endSourceSwitch?.();
    }
  }, [currentVideoSrc, episodeSourceKey, selectedThumbnailPosterUrl, videoRef, releaseAudioForVideoSourceChange, playheadTimeRef, currentTimeRef, isPlayingRef, beginSourceSwitch, endSourceSwitch]);

  useLayoutEffect(() => {
    return () => {
      const video = videoRef?.current;
      if (!video) return;
      video.pause();
      video.removeAttribute('src');
      video.load();
    };
  }, [videoRef]);

  const hasCurrentVideoSrc = Boolean(currentVideoSrc);

  useLayoutEffect(() => {
    const audio = cleanBgAudioRef?.current;
    if (!audio) return undefined;
    const prevSrc = audio.getAttribute('src');
    if (!externalBgAudioSrc) {
      if (prevSrc) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      }
      return undefined;
    }
    let attached = false;
    let fallbackTimer = null;
    const attachBgSrc = () => {
      if (attached) return;
      attached = true;
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      if (audio.getAttribute('src') !== externalBgAudioSrc) {
        audio.pause();
        audio.setAttribute('src', externalBgAudioSrc);
        audio.load();
      }
    };
    const video = videoRef?.current;
    // Defer attaching large Demucs WAV (20-50MB) until <video> paints its first frame (or user hits Play / 800ms)
    // so byte-0 video load never competes with a 4MB WAV range request on episode open.
    if (!video || !video.paused || video.readyState >= 2) {
      attachBgSrc();
      return () => {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      };
    }
    if (prevSrc && prevSrc !== externalBgAudioSrc) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    const onVideoReadyForBg = () => {
      if (!video || !video.paused || video.readyState >= 2) attachBgSrc();
    };
    video.addEventListener('loadeddata', onVideoReadyForBg, { once: true });
    video.addEventListener('canplay', onVideoReadyForBg, { once: true });
    video.addEventListener('play', attachBgSrc, { once: true });
    fallbackTimer = setTimeout(attachBgSrc, 800);
    return () => {
      attached = true;
      if (fallbackTimer !== null) clearTimeout(fallbackTimer);
      video.removeEventListener('loadeddata', onVideoReadyForBg);
      video.removeEventListener('canplay', onVideoReadyForBg);
      video.removeEventListener('play', attachBgSrc);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    };
  }, [externalBgAudioSrc, hasCurrentVideoSrc, cleanBgAudioRef, videoRef]);

  useLayoutEffect(() => {
    const narration = narrationAudioRef?.current;
    if (!narration) return undefined;
    return () => {
      narration.pause();
      narration.removeAttribute('src');
      narration.load();
    };
  }, [fullAudioUrl, narrationAudioRef]);

  useEffect(() => {
    const isSameEpisodeSource = prevEpisodeSourceKeyRef.current === episodeSourceKey;
    const pendingRecovery = videoRecoveryRef.current;
    const hadPendingRecoveryForSwap = Boolean(pendingRecovery && pendingRecovery.src !== currentVideoSrc);
    if (hadPendingRecoveryForSwap) {
      pendingRecovery.cleanup();
      videoRecoveryRef.current = null;
      setIsRecoveringVideo(false);
    }
    if (!isSameEpisodeSource) {
      pendingSrcSwitchSeekRef.current = null;
    }
    if (prevVideoSrcRef.current && prevVideoSrcRef.current !== currentVideoSrc) {
      const wasPlaying = Boolean(
        pendingSrcSwitchSeekRef.current?.wasPlaying ||
        isPlayingRef.current ||
        (videoRef?.current && !videoRef.current.paused) ||
        (isSameEpisodeSource && hadPendingRecoveryForSwap)
      );
      if (isSameEpisodeSource && !pendingSrcSwitchSeekRef.current) {
        const livePlayhead = Number(playheadTimeRef?.current);
        const t = Number.isFinite(livePlayhead) ? livePlayhead : Number(currentTimeRef.current);
        if (Number.isFinite(t) && t >= 0) {
          pendingSrcSwitchSeekRef.current = { timelineTime: t, applied: false, mediaTarget: t, wasPlaying, setAt: performance.now() };
        }
      }
      isPlayPendingRef.current = false;
      stopAllSegmentAudios();
      if (narrationAudioRef.current && !narrationAudioRef.current.paused) {
        narrationAudioRef.current.pause();
      }
      if (cleanBgAudioRef.current && !cleanBgAudioRef.current.paused) {
        cleanBgAudioRef.current.pause();
      }
    }
    prevEpisodeSourceKeyRef.current = episodeSourceKey;
    prevVideoSrcRef.current = currentVideoSrc;
  }, [currentVideoSrc, episodeSourceKey, stopAllSegmentAudios, playheadTimeRef]);

  useEffect(() => () => {
    videoRecoveryRef.current?.cleanup();
    videoRecoveryRef.current = null;
    if (stallIndicatorTimerRef.current !== null) {
      clearTimeout(stallIndicatorTimerRef.current);
      stallIndicatorTimerRef.current = null;
    }
  }, []);

  const maybePreloadNextEpisodeRef = useRef(maybePreloadNextEpisode);
  maybePreloadNextEpisodeRef.current = maybePreloadNextEpisode;

  // Guarantee "Loading video..." clears as soon as frames are available (even on episode switches or cached readyState >= 2)
  useEffect(() => {
    const video = videoRef?.current;
    if (!video || !currentVideoSrc) {
      setIsRecoveringVideo(false);
      return undefined;
    }
    const clearIfReady = () => {
      if (video.readyState >= 2) {
        setIsRecoveringVideo(false);
        maybePreloadNextEpisodeRef.current?.(currentTimeRef.current);
      }
    };
    const clearOnError = () => setIsRecoveringVideo(false);

    clearIfReady();
    video.addEventListener('loadeddata', clearIfReady);
    video.addEventListener('canplay', clearIfReady);
    video.addEventListener('seeked', clearIfReady);
    video.addEventListener('playing', clearIfReady);
    video.addEventListener('error', clearOnError);
    return () => {
      video.removeEventListener('loadeddata', clearIfReady);
      video.removeEventListener('canplay', clearIfReady);
      video.removeEventListener('seeked', clearIfReady);
      video.removeEventListener('playing', clearIfReady);
      video.removeEventListener('error', clearOnError);
    };
  }, [currentVideoSrc, episodeSourceKey, videoRef, currentTimeRef]);

  // Silently preload EP + 1 when idle on a ready episode or once playback enters the final 12 seconds
  useEffect(() => {
    if (!resolvedNextEpisodeVideoUrl) return undefined;
    maybePreloadNextEpisodeRef.current?.(currentTimeRef.current);
    if (typeof subscribePlayhead !== 'function') return undefined;
    return subscribePlayhead((liveTime) => {
      const nowMs = performance.now();
      if (nowMs - lastPreloadCheckMsRef.current < 500) return;
      lastPreloadCheckMsRef.current = nowMs;
      maybePreloadNextEpisodeRef.current?.(liveTime);
    });
  }, [subscribePlayhead, resolvedNextEpisodeVideoUrl, currentVideoSrc, isPlaying, currentTimeRef]);

  const clearStallIndicatorTimer = useCallback(() => {
    if (stallIndicatorTimerRef.current !== null) {
      clearTimeout(stallIndicatorTimerRef.current);
      stallIndicatorTimerRef.current = null;
    }
  }, []);

  const handleVideoStallOrWaiting = useCallback(() => {
    const video = videoRef?.current;
    if (!video || video.paused || video.ended) return;
    if (stallIndicatorTimerRef.current !== null) return;
    stallIndicatorTimerRef.current = setTimeout(() => {
      stallIndicatorTimerRef.current = null;
      const vNow = videoRef?.current;
      if (vNow && !vNow.paused && !vNow.ended && vNow.readyState < 3) {
        setIsRecoveringVideo(true);
      }
    }, 1200);
  }, [videoRef]);

  const handleVideoMediaError = useCallback(() => {
    clearStallIndicatorTimer();
    setIsRecoveringVideo(false);
  }, [clearStallIndicatorTimer]);

  const handleVideoReady = useCallback((e) => {
    clearStallIndicatorTimer();
    const video = e?.currentTarget || videoRef?.current;
    if (video?.readyState >= 2) {
      setIsRecoveringVideo(false);
      if (currentVideoSrc && (video.currentTime || 0) <= 0.15) {
        const preloader = getNextEpisodePreloader();
        if (!preloader.getPoster(currentVideoSrc)) {
          const framePoster = captureVideoFrameDataUrl(video);
          if (framePoster) preloader.rememberPoster(currentVideoSrc, framePoster);
        }
      }
      maybePreloadNextEpisode(currentTimeRef.current);
    }
    syncLiveDuckingAtTime(currentTimeRef.current);
  }, [clearStallIndicatorTimer, videoRef, currentVideoSrc, getNextEpisodePreloader, maybePreloadNextEpisode, syncLiveDuckingAtTime, currentTimeRef]);

  const handleInternalLoadedMetadata = (e) => {
    const v = e.target;
    let didApplyPendingSwapSeek = false;
    if (v && pendingSrcSwitchSeekRef.current && !pendingSrcSwitchSeekRef.current.applied) {
      const restoreTlTime = pendingSrcSwitchSeekRef.current.timelineTime;
      const shouldResumePlay = Boolean(pendingSrcSwitchSeekRef.current.wasPlaying);
      let targetMediaTime = restoreTlTime;
      if (!renderedVideo && Array.isArray(videoClips) && videoClips.length > 0) {
        const mapping = mapTimelineToSourceTime(restoreTlTime, videoClips);
        if (mapping.inClip && Number.isFinite(mapping.sourceTime)) {
          targetMediaTime = mapping.sourceTime;
        } else if (mapping.isGap && mapping.nextClip && Number.isFinite(mapping.nextClip.sourceStart)) {
          targetMediaTime = mapping.nextClip.sourceStart;
        }
      }
      const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : targetMediaTime;
      const clampedTarget = Math.max(0, Math.min(Math.max(0, maxDur - 0.02), targetMediaTime));
      if (Number.isFinite(clampedTarget) && clampedTarget >= 0) {
        pendingSrcSwitchSeekRef.current.applied = true;
        pendingSrcSwitchSeekRef.current.mediaTarget = clampedTarget;
        didApplyPendingSwapSeek = true;
        if (Math.abs((v.currentTime || 0) - clampedTarget) > 0.03) {
          v.currentTime = clampedTarget;
        } else {
          pendingSrcSwitchSeekRef.current = null;
        }
      } else {
        pendingSrcSwitchSeekRef.current = null;
      }
      if (shouldResumePlay && v && v.paused) {
        v.play().catch(() => {});
      }
    }
    if (didApplyPendingSwapSeek) beginSourceSwitch?.();
    try {
      if (onLoadedMetadata) onLoadedMetadata(e);
    } finally {
      if (didApplyPendingSwapSeek) endSourceSwitch?.();
    }
    syncLiveDuckingAtTime(currentTimeRef.current);
    if (v?.readyState >= 2) {
      clearStallIndicatorTimer();
      setIsRecoveringVideo(false);
    }
    if (v && v.videoWidth && v.videoHeight) {
      const r = v.videoWidth / v.videoHeight;
      setVideoMeta({
        width: v.videoWidth,
        height: v.videoHeight,
        ratio: r,
      });
    }
  };

  const handleInternalTimeUpdate = useCallback((e) => {
    const pending = pendingSrcSwitchSeekRef.current;
    if (pending) {
      const v = e?.target || videoRef?.current;
      const elapsed = performance.now() - (pending.setAt || 0);
      const isClose = v && Math.abs((v.currentTime || 0) - pending.mediaTarget) <= 0.15;
      const isStale = pending.applied
        ? elapsed > 1200
        : Boolean(v && v.readyState >= 1 && elapsed > 3500);
      if (!pending.applied && !isClose && !isStale) {
        return;
      }
      if (pending.applied && !isClose && !isStale && v?.seeking) {
        return;
      }
      pendingSrcSwitchSeekRef.current = null;
    }
    if (onTimeUpdate) onTimeUpdate(e);
  }, [onTimeUpdate, videoRef]);

  const handleInternalSeeked = useCallback((e) => {
    handleVideoReady(e);
    if (seekStartMsRef.current !== null) {
      const lat = Math.round(performance.now() - seekStartMsRef.current);
      setSeekLatencyMs(lat);
      seekStartMsRef.current = null;
    }
    if (pendingSrcSwitchSeekRef.current?.applied) {
      pendingSrcSwitchSeekRef.current = null;
    }
    if (onSeeked) onSeeked(e);
  }, [handleVideoReady, onSeeked]);

  const outdatedSegmentCount = React.useMemo(() => {
    if (!Array.isArray(scriptData?.segments) || scriptData.segments.length === 0) return 0;
    let count = 0;
    for (let i = 0; i < scriptData.segments.length; i++) {
      const s = scriptData.segments[i];
      if (
        s &&
        !s.muted &&
        !s.isMuted &&
        !isSegmentSkipTts(s) &&
        !s.isVoiceSwitching &&
        (s.audioOutdated === true || s.ttsStatus === 'outdated')
      ) {
        count += 1;
      }
    }
    return count;
  }, [scriptData?.segments]);

  // Pre-index segment intervals once per script update for O(log N) lookup during playback
  const indexedSegments = React.useMemo(() => {
    if (!scriptData?.segments || scriptData.segments.length === 0) return [];
    const list = scriptData.segments
      .filter((seg) => seg && (!isPureNonSpeechSegment(seg) || seg.manualTextOverridden || seg.translationSource === 'manual'))
      .map((seg, idx) => {
      const isOutdatedAudio = Boolean(seg.audioOutdated === true || seg.ttsStatus === 'outdated');
      const hasVoice = !isOutdatedAudio && Boolean(
        seg.audioUrl ||
        seg.audioPath ||
        seg.rawAudioPath ||
        seg.audioFile ||
        seg.rawAudioFile ||
        seg.ttsStatus === 'ready' ||
        seg.status === 'audio_ready' ||
        (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0) ||
        (typeof seg.audioDuration === 'number' && seg.audioDuration > 0) ||
        (typeof seg.audioDurationSec === 'number' && seg.audioDurationSec > 0)
      );

      const s = (hasVoice && typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
        ? seg.audioStartSec
        : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
          ? seg.startSec
          : parseTimeToSeconds(seg.start ?? seg.startTime, idx * 4));

      const realAudioDur = hasVoice
        ? ((typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0)
          ? seg.finalAudioDuration
          : ((typeof seg.audioDurationSec === 'number' && seg.audioDurationSec > 0 && !isNaN(seg.audioDurationSec))
            ? seg.audioDurationSec
            : ((typeof seg.audioDuration === 'number' && seg.audioDuration > 0)
              ? seg.audioDuration
              : ((typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0)
                ? seg.originalAudioDuration
                : ((typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0)
                  ? seg.rawAudioDur
                  : null)))))
        : null;

      const isTrimmed = Boolean(seg.audioTrimmed || seg.userTrimmed);
      let e;
      if (isTrimmed && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec)) {
        e = seg.audioEndSec;
      } else if (realAudioDur && realAudioDur > 0) {
        // Subtitle strictly closes when voice speech finishes
        e = s + realAudioDur;
      } else if (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) {
        e = seg.endSec;
      } else {
        e = parseTimeToSeconds(seg.end ?? seg.endTime, s + 2.5);
      }

      if (isNaN(e) || e <= s || (e - s) < 0.2) {
        const textLen = String(seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.original || '').trim().length || 8;
        e = s + Math.max(1.2, Math.min(5.0, textLen * 0.16));
      }
      return { start: s, end: e, seg };
    });
    return list.sort((a, b) => a.start - b.start);
  }, [scriptData?.segments]);

  // Fast O(log N) active segment lookup for smooth 60fps subtitle overlay
  const findActiveSegmentAt = useCallback((t) => {
    if (!indexedSegments || indexedSegments.length === 0) return null;
    let low = 0;
    let high = indexedSegments.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const item = indexedSegments[mid];
      if (t >= item.start && t < (item.end - 0.001)) {
        return item.seg;
      }
      if (t < item.start) {
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    }
    return null;
  }, [indexedSegments]);

  const activeSegment = React.useMemo(
    () => findActiveSegmentAt(effectiveTimelineTime),
    [findActiveSegmentAt, effectiveTimelineTime]
  );

  // Edge-triggered overlay sync during active playback:
  // LiveSubtitleOverlay now subscribes directly to subscribePlayhead in isolation;
  // VideoPlayerPreview ONLY re-renders on ad clip, sponsor timing, or 9:16 segment crop transitions.
  const needs916CropSync = !renderedVideo && aspectRatio === '9:16' && verticalStyle === 'crop';
  useEffect(() => {
    if (!isPlaying || typeof subscribePlayhead !== 'function') return undefined;
    let lastCheckMs = 0;
    let lastSignature = '';
    return subscribePlayhead((liveTime) => {
      if (!Number.isFinite(liveTime)) return;
      const nowMs = performance.now();
      if (nowMs - lastCheckMs < 120) return;
      lastCheckMs = nowMs;

      const segKey = needs916CropSync
        ? (() => {
          const seg = findActiveSegmentAt(liveTime);
          return seg ? (seg._uid || seg.id || '') : '';
        })()
        : '';
      const adId = (!renderedVideo && hasAdClips && Array.isArray(videoClips))
        ? (videoClips.find((c) => isAdClip(c) && liveTime >= ((c.start ?? 0) - 0.02) && liveTime < ((c.end ?? 0) - 0.001))?.id || '')
        : '';

      let sponsorVis = '';
      if (voiceSettings?.enableSponsor && voiceSettings?.sponsorVideoUrl && !renderedVideo) {
        const mode = voiceSettings.sponsorTimingMode || 'loop';
        if (mode === 'interval') {
          const cycle = Math.max(5, Number(voiceSettings.sponsorIntervalSec) || 60);
          const dur = Math.max(1, Number(voiceSettings.sponsorDurationSec) || 10);
          sponsorVis = ((liveTime % cycle) < dur) ? '1' : '0';
        } else if (mode === 'custom') {
          const s = Number(voiceSettings.sponsorStartSec) || 0;
          const e = Number(voiceSettings.sponsorEndSec) || 15;
          sponsorVis = (liveTime >= s && liveTime <= e) ? '1' : '0';
        }
      }

      const nextSig = `${segKey}|${adId}|${sponsorVis}`;
      if (nextSig !== lastSignature) {
        lastSignature = nextSig;
        if (typeof React.startTransition === 'function') {
          React.startTransition(() => {
            setPlaybackDisplayTime(liveTime);
          });
        } else {
          setPlaybackDisplayTime(liveTime);
        }
      }
    });
  }, [isPlaying, subscribePlayhead, findActiveSegmentAt, needs916CropSync, voiceSettings, renderedVideo, hasAdClips, videoClips]);

  const toggleFullscreen = () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement && !document.webkitFullscreenElement) {
      if (containerRef.current.requestFullscreen) {
        containerRef.current.requestFullscreen().catch((err) => {
          console.warn('Container requestFullscreen notice:', err);
          if (videoRef?.current && videoRef.current.requestFullscreen) {
            videoRef.current.requestFullscreen().catch(() => {});
          }
        });
      } else if (containerRef.current.webkitRequestFullscreen) {
        containerRef.current.webkitRequestFullscreen();
      }
    } else {
      if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      } else if (document.webkitExitFullscreen) {
        document.webkitExitFullscreen();
      }
    }
  };

  const safeAspectRatio = sanitizeAspectRatio(aspectRatio) || '16:9';
  const targetRatio = safeAspectRatio === '9:16'
    ? (9 / 16)
    : (safeAspectRatio === '1:1' ? 1 : (16 / 9));
  const frameModeClass = safeAspectRatio === '9:16'
    ? 'is-aspect-frame is-portrait-frame'
    : (safeAspectRatio === '1:1' ? 'is-aspect-frame is-square-frame' : 'is-aspect-frame is-landscape-frame');

  const [isAnalyzingFraming, setIsAnalyzingFraming] = useState(false);
  const [isDraggingCrop, setIsDraggingCrop] = useState(false);
  const [liveDragCropX, setLiveDragCropX] = useState(null);
  const dragStartXRef = useRef(0);
  const dragStartCropXRef = useRef(50);
  const hasDraggedRef = useRef(false);

  const is916Crop = !renderedVideo && aspectRatio === '9:16' && verticalStyle === 'crop' && isSourceLandscape;

  // Active framing lookup: maps playhead time to the active scene/segment (per-segment framing)
  const activeFramingInfo = React.useMemo(() => {
    if (!is916Crop) {
      return {
        type: 'default',
        id: 'default',
        startSec: 0,
        endSec: duration || 1000,
        cropX: 50,
        cropPosition: 'center',
      };
    }
    const t = effectiveTimelineTime;
    const segs = indexedSegments || [];
    const allSegments = scriptData?.segments || [];

    // Filter out corrupted whole-episode overrides (e.g. from previous bug covering whole video)
    const validOverrides = (scriptData?.framingOverrides || []).filter(
      (o) => !(o.startSec === 0 && o.endSec > 30)
    );

    // 1. Direct match in an indexed speech segment (voice box)
    if (activeSegment) {
      const segCropX = activeSegment.cropX !== undefined && activeSegment.cropX !== null && !isNaN(Number(activeSegment.cropX))
        ? Number(activeSegment.cropX)
        : null;
      const resolvedCropX = segCropX !== null
        ? segCropX
        : (activeSegment.cropPosition === 'left' ? 20 : activeSegment.cropPosition === 'right' ? 80 : 50);

      return {
        type: 'segment',
        id: activeSegment._uid || activeSegment.id,
        segment: activeSegment,
        startSec: activeSegment.startSec,
        endSec: activeSegment.endSec,
        cropX: resolvedCropX,
        cropPosition: activeSegment.cropPosition || (resolvedCropX < 35 ? 'left' : resolvedCropX > 65 ? 'right' : 'center'),
      };
    }

    // 2. Video clip under playhead: resolve which segment is linked to this video cut
    if (Array.isArray(videoClips) && videoClips.length > 0) {
      const activeClip = videoClips.find((c) => t >= c.start && t < c.end);
      if (activeClip) {
        const linkedSeg = allSegments.find((s, idx) => {
          if (s.clipId && activeClip.id && String(s.clipId) === String(activeClip.id)) return true;
          if (activeClip.segmentId && (String(s.id) === String(activeClip.segmentId) || String(s._uid) === String(activeClip.segmentId))) return true;
          if (activeClip.segmentIndex && (s.id === activeClip.segmentIndex || (idx + 1) === activeClip.segmentIndex)) return true;
          return false;
        });

        if (linkedSeg) {
          const segCropX = linkedSeg.cropX !== undefined && linkedSeg.cropX !== null && !isNaN(Number(linkedSeg.cropX))
            ? Number(linkedSeg.cropX)
            : null;
          const resolvedCropX = segCropX !== null
            ? segCropX
            : (linkedSeg.cropPosition === 'left' ? 20 : linkedSeg.cropPosition === 'right' ? 80 : 50);

          return {
            type: 'segment',
            id: linkedSeg._uid || linkedSeg.id,
            segment: linkedSeg,
            startSec: activeClip.start,
            endSec: activeClip.end,
            cropX: resolvedCropX,
            cropPosition: linkedSeg.cropPosition || (resolvedCropX < 35 ? 'left' : resolvedCropX > 65 ? 'right' : 'center'),
          };
        }
      }
    }

    // 3. Spanning dialogue interval: each segment naturally owns the camera until the next segment begins
    if (segs.length > 0) {
      let prevSeg = null;
      let nextSeg = null;
      for (let i = 0; i < segs.length; i++) {
        if (segs[i].end <= t) {
          prevSeg = segs[i];
        } else if (segs[i].start > t && !nextSeg) {
          nextSeg = segs[i];
          break;
        }
      }

      // The active scene belongs to prevSeg (or nextSeg if before first segment)
      const targetSegItem = prevSeg || nextSeg;
      if (targetSegItem && targetSegItem.seg) {
        const sObj = targetSegItem.seg;
        const segCropX = sObj.cropX !== undefined && sObj.cropX !== null && !isNaN(Number(sObj.cropX))
          ? Number(sObj.cropX)
          : null;
        const resolvedCropX = segCropX !== null
          ? segCropX
          : (sObj.cropPosition === 'left' ? 20 : sObj.cropPosition === 'right' ? 80 : 50);

        return {
          type: 'segment',
          id: sObj._uid || sObj.id,
          segment: sObj,
          startSec: prevSeg ? prevSeg.end : 0,
          endSec: nextSeg ? nextSeg.start : (duration || 1000),
          cropX: resolvedCropX,
          cropPosition: sObj.cropPosition || (resolvedCropX < 35 ? 'left' : resolvedCropX > 65 ? 'right' : 'center'),
        };
      }
    }

    // 4. Custom localized override (only if reasonable duration <= 30s)
    const directOverride = validOverrides.find((o) => t >= o.startSec && t <= o.endSec && (o.endSec - o.startSec <= 30));
    if (directOverride) {
      return {
        type: 'override',
        id: directOverride.id,
        startSec: directOverride.startSec,
        endSec: directOverride.endSec,
        cropX: directOverride.cropX,
        cropPosition: directOverride.cropPosition,
      };
    }

    return {
      type: 'default',
      id: 'default',
      startSec: 0,
      endSec: duration || 1000,
      cropX: 50,
      cropPosition: 'center',
    };
  }, [is916Crop, effectiveTimelineTime, indexedSegments, scriptData?.framingOverrides, scriptData?.segments, activeSegment, videoClips, duration]);

  // Keyframe crop calculation (highest priority when keyframes exist)
  const keyframeCropX = React.useMemo(() => {
    const kfs = scriptData?.framingKeyframes;
    if (Array.isArray(kfs) && kfs.length > 0) {
      return interpolateKeyframeCrop(kfs, effectiveTimelineTime);
    }
    return null;
  }, [scriptData?.framingKeyframes, effectiveTimelineTime]);

  // 60FPS Silky-Smooth Keyframe Camera Pan Animation during Video Playback (bypasses 200ms React state updates)
  useEffect(() => {
    if (typeof subscribePlayhead !== 'function') return undefined;

    return subscribePlayhead((liveTime) => {
      const v = videoRef?.current;
      if (!v || !is916Crop || isDraggingCrop) return;

      const kfs = scriptData?.framingKeyframes;
      if (Array.isArray(kfs) && kfs.length > 0) {
        const cropVal = interpolateKeyframeCrop(kfs, liveTime);
        if (cropVal !== null) {
          v.style.objectPosition = `${cropVal}% 50%`;
        }
      }
    });
  }, [subscribePlayhead, is916Crop, isDraggingCrop, scriptData?.framingKeyframes, videoRef]);

  const activeCropX = React.useMemo(() => {
    if (keyframeCropX !== null) {
      return keyframeCropX;
    }
    if (activeFramingInfo.cropX !== undefined && activeFramingInfo.cropX !== null && !isNaN(Number(activeFramingInfo.cropX))) {
      return Number(activeFramingInfo.cropX);
    }
    if (activeFramingInfo.cropPosition === 'left') return 20;
    if (activeFramingInfo.cropPosition === 'right') return 80;
    return 50;
  }, [keyframeCropX, activeFramingInfo]);

  const effectiveCropX = liveDragCropX !== null ? liveDragCropX : activeCropX;

  // Toggle Keyframe (Add or Delete diamond at current playhead)
  const handleToggleKeyframe = useCallback(async () => {
    const t = Number.isFinite(playheadTimeRef?.current) ? playheadTimeRef.current : effectiveTimelineTime;
    const kfs = [...(scriptData?.framingKeyframes || [])];
    const existingIdx = kfs.findIndex((k) => Math.abs(k.time - t) <= 0.35);

    let nextKfs = [];
    if (existingIdx >= 0) {
      // Delete keyframe
      nextKfs = kfs.filter((_, idx) => idx !== existingIdx);
    } else {
      // Add new keyframe with current effectiveCropX
      const curCrop = effectiveCropX;
      const resolvedPos = curCrop < 35 ? 'left' : curCrop > 65 ? 'right' : 'center';
      const newKf = {
        id: `kf_${Math.round(t * 1000)}_${Math.random().toString(36).substr(2, 4)}`,
        time: parseFloat(t.toFixed(2)),
        cropX: Math.round(curCrop),
        cropPosition: resolvedPos,
      };
      nextKfs = [...kfs, newKf].sort((a, b) => a.time - b.time);
    }

    if (scriptData) {
      scriptData.framingKeyframes = nextKfs;
    }
    if (onUpdateSegments && scriptData?.segments) {
      onUpdateSegments([...scriptData.segments]);
    }

    if (seriesId && episodeId) {
      try {
        await fetch('/api/video/update-framing-keyframes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seriesId, episodeId, keyframes: nextKfs }),
        });
      } catch (err) {
        console.warn('[Keyframe Update Warning]:', err);
      }
    }
  }, [effectiveTimelineTime, scriptData, effectiveCropX, onUpdateSegments, seriesId, episodeId]);

  // Jump to Prev / Next Keyframe
  const handleSeekToKeyframe = useCallback((dir) => {
    const t = Number.isFinite(playheadTimeRef?.current) ? playheadTimeRef.current : effectiveTimelineTime;
    const kfs = [...(scriptData?.framingKeyframes || [])].sort((a, b) => a.time - b.time);
    if (kfs.length === 0) return;

    if (dir === 'prev') {
      const prevs = kfs.filter((k) => k.time < t - 0.1);
      if (prevs.length > 0 && onSeek) {
        onSeek(prevs[prevs.length - 1].time);
      }
    } else {
      const nexts = kfs.filter((k) => k.time > t + 0.1);
      if (nexts.length > 0 && onSeek) {
        onSeek(nexts[0].time);
      }
    }
  }, [effectiveTimelineTime, scriptData?.framingKeyframes, onSeek]);

  const keyframeSaveTimerRef = useRef(null);
  const cropDragCleanupRef = useRef(null);
  useEffect(() => () => {
    if (keyframeSaveTimerRef.current) {
      clearTimeout(keyframeSaveTimerRef.current);
      keyframeSaveTimerRef.current = null;
    }
    if (typeof cropDragCleanupRef.current === 'function') {
      cropDragCleanupRef.current();
      cropDragCleanupRef.current = null;
    }
  }, []);
  const handleUpdateActiveCrop = useCallback(async (newCropVal, posName) => {
    const t = Number.isFinite(playheadTimeRef?.current) ? playheadTimeRef.current : effectiveTimelineTime;
    const clampedCrop = Math.max(5, Math.min(95, Number(newCropVal)));
    const resolvedPos = posName || (clampedCrop < 35 ? 'left' : clampedCrop > 65 ? 'right' : 'center');

    // Immediately update live video preview style so dragging is instant and 60fps buttery smooth
    if (videoRef?.current && is916Crop) {
      videoRef.current.style.objectPosition = `${clampedCrop}% 50%`;
    }

    // If keyframes exist, updating crop near an existing keyframe updates that keyframe, or auto-creates one at playhead (CapCut style)
    const kfs = scriptData?.framingKeyframes;
    if (Array.isArray(kfs) && kfs.length > 0) {
      const existingKfIdx = kfs.findIndex((k) => Math.abs(k.time - t) <= 0.35);
      let nextKfs = [];
      if (existingKfIdx >= 0) {
        nextKfs = [...kfs];
        nextKfs[existingKfIdx] = {
          ...nextKfs[existingKfIdx],
          cropX: clampedCrop,
          cropPosition: resolvedPos,
        };
      } else {
        const newKf = {
          id: `kf_${Math.round(t * 1000)}_${Math.random().toString(36).substr(2, 4)}`,
          time: parseFloat(t.toFixed(2)),
          cropX: clampedCrop,
          cropPosition: resolvedPos,
        };
        nextKfs = [...kfs, newKf].sort((a, b) => a.time - b.time);
      }

      scriptData.framingKeyframes = nextKfs;
      if (onUpdateSegments && scriptData?.segments) {
        onUpdateSegments([...scriptData.segments]);
      }
      if (seriesId && episodeId) {
        if (keyframeSaveTimerRef.current) clearTimeout(keyframeSaveTimerRef.current);
        keyframeSaveTimerRef.current = setTimeout(() => {
          fetch('/api/video/update-framing-keyframes', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ seriesId, episodeId, keyframes: nextKfs }),
          }).catch(() => {});
        }, 200);
      }
      return;
    }
    const framing = activeFramingInfo;

    if (framing.type === 'segment' && framing.id) {
      const segId = framing.id;
      if (onUpdateSegments && scriptData?.segments) {
        const updated = scriptData.segments.map((s) => {
          const match = (s._uid && s._uid === segId) ||
                        (s.id !== undefined && s.id !== null && String(s.id) === String(segId)) ||
                        (framing.segment && (s === framing.segment || (s._uid && s._uid === framing.segment._uid) || (s.id !== undefined && s.id === framing.segment.id)));
          if (match) {
            return {
              ...s,
              cropX: clampedCrop,
              cropPosition: resolvedPos,
              manualCrop: true,
            };
          }
          return s;
        });

        // Purge any corrupted whole-episode overrides from scriptData
        if (scriptData) {
          if (Array.isArray(scriptData.framingOverrides)) {
            scriptData.framingOverrides = scriptData.framingOverrides.filter(
              (o) => !(o.startSec === 0 && o.endSec > 30)
            );
          }
        }

        onUpdateSegments(updated);
      }
    } else {
      // Localized override (only for tight intervals <= 30s)
      const rangeDur = (framing.endSec || 0) - (framing.startSec || 0);
      if (rangeDur <= 30) {
        const overrides = [...(scriptData?.framingOverrides || [])].filter((o) => !(o.startSec === 0 && o.endSec > 30));
        const existingIdx = overrides.findIndex((o) => o.id === framing.id || Math.abs(o.startSec - framing.startSec) < 0.2);
        const newOverride = {
          id: framing.id,
          startSec: framing.startSec,
          endSec: framing.endSec,
          cropX: clampedCrop,
          cropPosition: resolvedPos,
          manualCrop: true,
        };
        if (existingIdx >= 0) {
          overrides[existingIdx] = newOverride;
        } else {
          overrides.push(newOverride);
        }

        if (scriptData) {
          scriptData.framingOverrides = overrides;
        }
        if (onUpdateSegments && scriptData?.segments) {
          onUpdateSegments([...scriptData.segments]);
        }
      }
    }

    if (seriesId && episodeId) {
      try {
        await fetch('/api/video/update-segment-crop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            seriesId,
            episodeId,
            segmentId: framing.id,
            cropX: clampedCrop,
            cropPosition: resolvedPos,
            rangeStart: framing.startSec,
            rangeEnd: framing.endSec,
          }),
        });
      } catch (err) {
        console.warn('[Update Crop Backend Warning]:', err);
      }
    }
  }, [activeFramingInfo, onUpdateSegments, scriptData, seriesId, episodeId]);

  const handleVideoMouseDown = useCallback((e) => {
    if (e.button !== 0) return;

    // Only allow drag for 9:16 portrait crop framing. Normal landscape video stays 100% locked!
    if (is916Crop) {
      dragStartXRef.current = e.clientX;
      dragStartCropXRef.current = effectiveCropX;
      hasDraggedRef.current = false;
      setIsDraggingCrop(true);

      const rect = videoRef?.current?.getBoundingClientRect();
      const frameW = rect?.width || 360;
      const sensitivity = 70.0 / Math.max(120, frameW);
      let latestVal = dragStartCropXRef.current;

      const onMouseMove = (moveEvt) => {
        const deltaX = moveEvt.clientX - dragStartXRef.current;
        if (Math.abs(deltaX) > 2) {
          hasDraggedRef.current = true;
        }
        const nextCrop = Math.max(5, Math.min(95, dragStartCropXRef.current - (deltaX * sensitivity)));
        latestVal = Math.round(nextCrop * 10) / 10;
        setLiveDragCropX(latestVal);
      };

      const cleanupDrag = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };
      const onMouseUp = () => {
        setIsDraggingCrop(false);
        cleanupDrag();
        cropDragCleanupRef.current = null;

        if (hasDraggedRef.current) {
          handleUpdateActiveCrop(latestVal);
        }
        setLiveDragCropX(null);
      };

      if (typeof cropDragCleanupRef.current === 'function') cropDragCleanupRef.current();
      cropDragCleanupRef.current = cleanupDrag;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    }
  }, [is916Crop, effectiveCropX, videoRef, handleUpdateActiveCrop]);

  const handlePlayPauseWithAudioUnlock = useCallback(() => {
    unlockAudioContext?.();
    const video = videoRef?.current;
    const needsRecovery = video && video.paused && video.readyState < 2 && (
      video.readyState === 0 ||
      video.networkState === 0 ||
      video.networkState === 3
    );
    if (needsRecovery && currentVideoSrc) {
      if (videoRecoveryRef.current) return;
      const pending = { video, src: currentVideoSrc, cleanup: null };
      const finishRecovery = (resumePlayback) => {
        if (videoRecoveryRef.current !== pending) return;
        pending.cleanup();
        videoRecoveryRef.current = null;
        setIsRecoveringVideo(false);
        if (resumePlayback && video.paused) onPlayPause?.();
      };
      const onCanPlay = () => {
        if (video.readyState >= 2) finishRecovery(true);
      };
      const onError = () => finishRecovery(false);
      let recoveryTimeoutId = setTimeout(() => {
        finishRecovery(video.readyState >= 1);
      }, 6000);
      pending.cleanup = () => {
        if (recoveryTimeoutId !== null) {
          clearTimeout(recoveryTimeoutId);
          recoveryTimeoutId = null;
        }
        video.removeEventListener('loadeddata', onCanPlay);
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('playing', onCanPlay);
        video.removeEventListener('seeked', onCanPlay);
        video.removeEventListener('error', onError);
      };
      videoRecoveryRef.current = pending;
      setIsRecoveringVideo(true);
      video.addEventListener('loadeddata', onCanPlay, { once: true });
      video.addEventListener('canplay', onCanPlay, { once: true });
      video.addEventListener('playing', onCanPlay, { once: true });
      video.addEventListener('seeked', onCanPlay, { once: true });
      video.addEventListener('error', onError, { once: true });
      // Do NOT call video.load() if the browser is already actively loading the same src (networkState === 2);
      // aborting an in-flight range fetch restarts buffering from byte 0 and causes 7-8s Loading video... delays.
      const isAlreadyLoadingSameSrc = video.networkState === 2 && video.getAttribute('src') === currentVideoSrc;
      if (!isAlreadyLoadingSameSrc) {
        if (video.getAttribute('src') !== currentVideoSrc) {
          video.setAttribute('src', currentVideoSrc);
        }
        video.load();
      }
      if (video.readyState >= 2) onCanPlay();
      return;
    }
    if (onPlayPause) {
      onPlayPause();
    }
  }, [unlockAudioContext, onPlayPause, videoRef, currentVideoSrc]);

  useEffect(() => {
    if (typeof onRegisterPlayPauseHandler !== 'function') return undefined;
    onRegisterPlayPauseHandler(handlePlayPauseWithAudioUnlock);
    return () => {
      onRegisterPlayPauseHandler(null);
    };
  }, [onRegisterPlayPauseHandler, handlePlayPauseWithAudioUnlock]);

  const handleVideoClick = useCallback((e) => {
    if (hasDraggedRef.current) {
      hasDraggedRef.current = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    handlePlayPauseWithAudioUnlock();
  }, [handlePlayPauseWithAudioUnlock]);

  const handleAnalyzeFraming = useCallback(async () => {
    if (!seriesId || !episodeId || isAnalyzingFraming) return;
    setIsAnalyzingFraming(true);
    try {
      const res = await fetch('/api/video/analyze-framing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seriesId,
          episodeId,
          videoPath: selectedVideo?.path || selectedVideo?.filePath || null,
        }),
      });
      const data = await res.json();
      if (data.success && Array.isArray(data.segments) && onUpdateSegments) {
        onUpdateSegments(data.segments);
      }
    } catch (err) {
      console.error('[Analyze Framing Failed]:', err);
    } finally {
      setIsAnalyzingFraming(false);
    }
  }, [seriesId, episodeId, selectedVideo, onUpdateSegments, isAnalyzingFraming]);

  const framedStageStyle = React.useMemo(() => {
    const padPx = isFullscreen ? 24 : 16;
    const rawW = Number(canvasBounds.width) || 0;
    const rawH = Number(canvasBounds.height) || 0;
    const availW = Math.max(0, Math.floor(rawW - padPx));
    const availH = Math.max(0, Math.floor(rawH - padPx));

    // When container bounds are unmeasured (0) or collapsed, render a normal CSS aspect-ratio 16:9 box
    // without inline pixel sizes so it stays contained inside its container.
    if (rawW <= 0 || rawH <= 0 || availW <= 0 || availH <= 0) {
      const cssPad = rawW > 0 && availW <= 0 ? '0px' : `${padPx}px`;
      const cssHPad = rawH > 0 && availH <= 0 ? '0px' : `${padPx}px`;
      return {
        width: `calc(100% - ${cssPad})`,
        height: 'auto',
        aspectRatio: '16 / 9',
        maxWidth: `calc(100% - ${cssPad})`,
        maxHeight: `calc(100% - ${cssHPad})`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#000000',
      };
    }

    const fittedW = Math.floor(Math.min(availW, availH * targetRatio));
    const fittedH = Math.floor(fittedW / targetRatio);
    const stageW = Math.max(1, Math.min(availW, fittedW));
    const stageH = Math.max(1, Math.min(availH, fittedH));

    return {
      width: `${stageW}px`,
      height: `${stageH}px`,
      maxWidth: `${availW}px`,
      maxHeight: `${availH}px`,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      background: '#000000',
    };
  }, [targetRatio, isFullscreen, canvasBounds.width, canvasBounds.height]);

  const videoObjectFit = (!renderedVideo && aspectRatio === '9:16' && verticalStyle === 'crop') ? 'cover' : 'contain';
  const overlayRender = renderedVideo?.isProxyPreview ? null : renderedVideo;
  const renderProgressText = proxyStatus?.progress?.percent
    ? `កំពុង Render ${proxyStatus.progress.percent}% (${proxyStatus.elapsedSeconds || 0}s)`
    : `កំពុង Render (${proxyStatus?.elapsedSeconds || 0}s)`;
  const queuedText = (proxyStatus?.queuedSeconds ?? 0) > 0
    ? `Queued (${proxyStatus.queuedSeconds}s)`
    : 'Queued';
  const proxyActivity = proxyStatus?.state === 'superseded' ? 'Reopen episode to load newer edits' :
    proxyStatus?.state === 'rendering' ? renderProgressText : queuedText;
  const showLiveFallbackBadge = previewMode === 'proxy' && !renderedVideo?.isProxyPreview && isPlaying;

  const isLiveMode = previewMode === 'live';
  const isSourceProxyTranscoding = sourceProxy?.status === 'transcoding';
  const isSourceProxyReady = sourceProxy?.status === 'ready' && Boolean(sourceProxy?.url);

  let badgeText = '';
  let badgeState = 'stale';

  if (isLiveMode) {
    if (isSourceProxyTranscoding) {
      badgeText = `Source Proxy កំពុង Transcode ${sourceProxy.progress || 0}% (${sourceProxy.elapsedSeconds || 0}s)`;
      badgeState = 'rendering';
    } else if (isSourceProxyReady) {
      badgeText = `Live (Source Proxy 480p · ${sourceProxy.duration ? sourceProxy.duration.toFixed(1) + 's' : 'Ready'})`;
      badgeState = 'fresh';
    } else if (sourceProxy?.status === 'error') {
      badgeText = `Live (Original Source · Error: ${sourceProxy.error || 'Transcode failed'})`;
      badgeState = 'error';
    } else {
      badgeText = 'Live Preview (Original Source)';
      badgeState = 'stale';
    }
  } else {
    // Proxy Preview mode
    if (proxyStatus?.state === 'fresh') {
      badgeText = `${proxyStatus.duration.toFixed(1)}s · ${(proxyStatus.bytes / 1048576).toFixed(1)} MiB · Render ${proxyStatus.renderSeconds.toFixed(1)}s`;
      badgeState = 'fresh';
    } else {
      badgeText = `Preview មិនទាន់ថ្មី · ${proxyStatus?.error ? `Error: ${proxyStatus.error}` : proxyActivity}`;
      badgeState = proxyStatus?.state || 'stale';
      if (isSourceProxyTranscoding && !proxyStatus?.error && proxyStatus?.state !== 'rendering') {
        badgeText += ` · Source Proxy: ${sourceProxy.progress || 0}%`;
      }
    }
  }

  return (
    <div className={`capcut-player-panel ${isFullscreen ? 'is-fullscreen-active' : ''}`} ref={containerRef}>
      {(selectedVideo || currentVideoSrc) && (
        <div className="proxy-preview-controls">
          {/* Left: Playback Preview Mode + Compact Status */}
          <div className="monitor-topbar-left">
            {selectedVideo && onPreviewMode && (
              <>
                <select
                  aria-label="Preview playback mode"
                  className="monitor-mode-select"
                  value={previewMode}
                  onChange={e => onPreviewMode(e.target.value)}
                >
                  <option value="live">Live Preview</option>
                  <option value="proxy">Proxy Preview</option>
                  {canViewRender && <option value="rendered">Rendered</option>}
                </select>
                <span
                  className={`monitor-status-pill is-${badgeState}`}
                  title={badgeText}
                >
                  <span className="monitor-status-dot" aria-hidden="true" />
                  <span role="status" data-proxy-state={badgeState}>
                    {badgeState === 'fresh'
                      ? (isLiveMode ? 'Live' : 'Ready')
                      : badgeText}
                  </span>
                </span>
                {showLiveFallbackBadge && (
                  <span className="proxy-live-fallback-badge" role="status">
                    Live Fallback {isSourceProxyReady ? '(480p)' : '(Rendering...)'}
                  </span>
                )}
              </>
            )}
          </div>

          {/* Right: Unobstructed Overlay Controls (Logo / Mask / Banner) + Diagnostics Icon */}
          <div className="monitor-topbar-right">
            {currentVideoSrc && (
              <VideoTransformControls
                inline
                voiceSettings={voiceSettings}
                onUpdateVoiceSettings={onUpdateVoiceSettings}
                aspectRatio={aspectRatio}
                ocrRegion={ocrRegion}
                onUpdateOcrRegion={onUpdateOcrRegion}
                srcWidth={srcW}
                srcHeight={srcH}
                ocrDraftBox={ocrDraftBox}
                onOcrPopoverOpenChange={setShowOcrZoneOverlay}
              />
            )}
            {selectedVideo && onPreviewMode && (
              <button
                type="button"
                className={`btn-diagnostics-pill ${showDiagnostics ? 'is-active' : ''}`}
                onClick={() => setShowDiagnostics((prev) => !prev)}
                aria-label="Diagnostics"
                title={`ព័ត៌មានបច្ចេកទេស (Diagnostics${measuredFps > 0 ? ` • ${measuredFps} FPS` : ''}) — ${badgeText}`}
              >
                <Activity size={13} />
                {measuredFps > 0 && <span className="diagnostics-fps-mini">{measuredFps}</span>}
              </button>
            )}
          </div>
        </div>
      )}
      {showDiagnostics && (
        <div className="player-diagnostics-panel" data-testid="player-diagnostics-panel">
          {badgeText && (
            <div className="diagnostics-metric">
              <span className="metric-label">Preview:</span>
              <span className="metric-value">{badgeText}</span>
            </div>
          )}
          <div className="diagnostics-metric">
            <span className="metric-label">FPS:</span>
            <span className="metric-value">{measuredFps > 0 ? measuredFps : (isPlaying ? '60' : '0')} FPS</span>
          </div>
          <div className="diagnostics-metric">
            <span className="metric-label">Dropped:</span>
            <span className="metric-value">{droppedVideoFrames}</span>
          </div>
          <div className="diagnostics-metric">
            <span className="metric-label">Seek:</span>
            <span className="metric-value">{seekLatencyMs !== null ? `${seekLatencyMs}ms` : '--'}</span>
          </div>
          <div className="diagnostics-metric">
            <span className="metric-label">Drift:</span>
            <span className="metric-value">{audioDriftMs !== null ? `±${Math.abs(audioDriftMs)}ms` : '0ms'}</span>
          </div>
          <div className="diagnostics-metric diagnostics-engine-row">
            <span className="metric-label">Audio Engine:</span>
            <span className="metric-value badge-engine">{effectiveUseWebAudioRef.current && webAudioSchedulerRef.current?.isSupported() ? 'Web Audio (ConCaT)' : 'HTMLAudio Pool'}</span>
            <button
              type="button"
              className="btn-engine-toggle"
              onClick={() => setUseWebAudioState((prev) => !prev)}
              title="ប្តូររវាង Web Audio Scheduler និង HTMLAudio Element Pool"
            >
              {effectiveUseWebAudioRef.current && webAudioSchedulerRef.current?.isSupported() ? 'ប្រើ HTMLAudio' : 'ប្រើ Web Audio'}
            </button>
          </div>
        </div>
      )}
      {/* Video View Canvas (Synced dynamically to 16:9 / 9:16 / 1:1 — 100% Unobstructed) */}
      <div
        ref={canvasContainerRef}
        className={`player-canvas-container is-stage-host ${isFullscreen ? 'is-fullscreen' : ''}`}
      >
        <div
          className={`player-canvas-area ${frameModeClass} ${isFullscreen ? 'is-fullscreen' : ''}`}
          data-aspect-ratio={aspectRatio}
          data-testid="player-aspect-frame"
          style={framedStageStyle}
        >
          {currentVideoSrc ? (
            <div className="player-stage-viewport" data-testid="player-stage-viewport">

              {(() => {
                const isPreviewingRawSource = !renderedVideo || (renderedVideo?.isProxyPreview && !isFreshProxy);
                // Proxy Preview MP4 never bakes hflip/zoom/eq so CSS preview stays 60fps in BOTH Live & Proxy Preview,
                // and disables only on final exported MP4 (where FFmpeg already baked the YouTube Safe transform).
                const isPreviewingUnbakedVisual = !renderedVideo || Boolean(renderedVideo?.isProxyPreview);
                const ytMirror = Boolean(isPreviewingUnbakedVisual && voiceSettings?.enableMirrorFlip);
                const rawYtZoom = Number(voiceSettings?.zoomScale);
                const ytZoom = isPreviewingUnbakedVisual && Number.isFinite(rawYtZoom)
                  ? Math.max(1.0, Math.min(1.15, rawYtZoom))
                  : 1.0;
                const ytColorGrade = Boolean(isPreviewingUnbakedVisual && voiceSettings?.enableColorGrade);
                const ytSafeAudio = Boolean(isPreviewingRawSource && voiceSettings?.youtubeSafeAudio);
                const isClipMutedNow = isPreviewingRawSource && isVideoClipMutedAtTime(videoClips, effectiveTimelineTime);
                const bgLevel = Number(
                  voiceSettings?.bgVolume ?? voiceSettings?.duckingVolume ?? 0.15
                );
                const shouldMuteVideoEl = Boolean(
                  !isPlayingAdClip && isPreviewingRawSource && (
                    (Number.isFinite(bgLevel) && bgLevel <= 0.005) ||
                    ytSafeAudio ||
                    Boolean(externalBgAudioSrc) ||
                    isVideoTrackMuted ||
                    isClipMutedNow
                  )
                );
                const transformParts = [];
                if (ytMirror) transformParts.push('scaleX(-1)');
                if (ytZoom > 1.005) transformParts.push(`scale(${ytZoom.toFixed(3)})`);
                const videoYoutubeTransform = transformParts.length > 0 ? transformParts.join(' ') : 'none';
                const videoYoutubeFilter = ytColorGrade
                  ? 'contrast(1.05) brightness(1.015) saturate(1.08)'
                  : 'none';

                const activePosterUrl =
                  transitionPosterUrl ||
                  nextEpisodePreloaderRef.current?.getPoster(currentVideoSrc) ||
                  selectedThumbnailPosterUrl ||
                  undefined;

                return (
                  <video
                    ref={videoRef}
                    preload="auto"
                    playsInline
                    poster={activePosterUrl}
                    crossOrigin="anonymous"
                    muted={shouldMuteVideoEl}
                    onTimeUpdate={handleInternalTimeUpdate}
                    onSeeking={() => { seekStartMsRef.current = performance.now(); }}
                    onSeeked={handleInternalSeeked}
                    onLoadedData={handleVideoReady}
                    onCanPlay={handleVideoReady}
                    onPlaying={handleVideoReady}
                    onWaiting={handleVideoStallOrWaiting}
                    onStalled={handleVideoStallOrWaiting}
                    onError={handleVideoMediaError}
                    onLoadedMetadata={handleInternalLoadedMetadata}
                    onMouseDown={handleVideoMouseDown}
                    onClick={handleVideoClick}
                    onDoubleClick={toggleFullscreen}
                    onEnded={onEnded}
                    style={{
                      width: '100%',
                      height: '100%',
                      maxWidth: '100%',
                      maxHeight: '100%',
                      objectFit: videoObjectFit,
                      objectPosition: is916Crop
                        ? `${effectiveCropX}% 50%`
                        : '50% 50%',
                      transform: videoYoutubeTransform,
                      filter: videoYoutubeFilter,
                      transformOrigin: 'center center',
                      transition: (!is916Crop || isDraggingCrop || (isPlaying && (scriptData?.framingKeyframes?.length || 0) > 0))
                        ? 'none'
                        : 'object-position 0.25s cubic-bezier(0.2, 0.8, 0.4, 1)',
                      cursor: is916Crop ? (isDraggingCrop ? 'grabbing' : 'grab') : 'pointer',
                      userSelect: 'none',
                      display: 'block',
                      backgroundColor: '#000000',
                    }}
                  />
                );
              })()}
              {isRecoveringVideo && (
                <div className="player-video-recovery-indicator" role="status" aria-live="polite">
                  <Loader2 size={20} className="animate-spin" />
                  <span>Loading video…</span>
                </div>
              )}
              {!renderedVideo && legacyCleanBgmWarning && !(outdatedSegmentCount > 0 || (audioOutdated && !hasSegmentAudios && Boolean(fullAudioUrl))) && (
                <div
                  data-testid="player-legacy-bgm-warning"
                  role="status"
                  title={legacyCleanBgmWarning}
                  style={{
                    position: 'absolute',
                    top: 10,
                    left: 10,
                    zIndex: 18,
                    padding: '4px 10px',
                    borderRadius: 6,
                    background: 'rgba(120, 53, 15, 0.92)',
                    border: '1px solid rgba(251, 191, 36, 0.55)',
                    color: '#FEF3C7',
                    fontSize: '11px',
                    fontWeight: 600,
                    maxWidth: '80%',
                    pointerEvents: 'none',
                  }}
                >
                  ⚠️ {legacyCleanBgmWarning}
                </div>
              )}
              {!renderedVideo && (outdatedSegmentCount > 0 || (audioOutdated && !hasSegmentAudios && Boolean(fullAudioUrl))) && (
                <div
                  data-testid="player-audio-outdated-badge"
                  role="status"
                  style={{
                    position: 'absolute',
                    top: 10,
                    left: 10,
                    zIndex: 18,
                    padding: '4px 10px',
                    borderRadius: 6,
                    background: 'rgba(120, 53, 15, 0.94)',
                    border: '1px solid rgba(251, 191, 36, 0.55)',
                    color: '#FEF3C7',
                    fontSize: '11px',
                    fontWeight: 600,
                    pointerEvents: 'none',
                  }}
                >
                  {outdatedSegmentCount > 0
                    ? (hasSegmentAudios
                        ? `⚠️ ឃ្លា ${outdatedSegmentCount} ត្រូវការបង្កើតសំឡេងថ្មី — ឃ្លាផ្សេងទៀតចាក់ធម្មតា`
                        : `⚠️ Script ថ្មី (${outdatedSegmentCount} ឃ្លា) — សំឡេងចាស់ត្រូវបានបិទ (សូមរត់ Step 2 Voice AI)`)
                    : '⚠️ Script ថ្មី — សំឡេងចាស់ត្រូវបានបិទ (សូមរត់ Step 2 Voice AI)'}
                </div>
              )}

              {/* Real-time Synchronized Khmer AI Dubbing Audio Element (Fallback for monolithic audio when segment clips are incomplete/absent) */}
              {(!renderedVideo || (renderedVideo?.isProxyPreview && !isFreshProxy)) && !hasSegmentAudios && !audioOutdated && fullAudioUrl && narrationAudioSrc && (
                <audio
                  ref={narrationAudioRef}
                  crossOrigin="anonymous"
                  src={narrationAudioSrc || undefined}
                  preload="auto"
                  onLoadedMetadata={() => {
                    if (recoveryManagerRef.current) {
                      recoveryManagerRef.current.handleAudioSuccess();
                    }
                    const v = videoRef?.current;
                    const a = narrationAudioRef?.current;
                    if (a) {
                      if ('preservesPitch' in a) a.preservesPitch = true;
                      if ('mozPreservesPitch' in a) a.mozPreservesPitch = true;
                      if ('webkitPreservesPitch' in a) a.webkitPreservesPitch = true;
                    }
                    if (v && a) {
                      const t = Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : (v.currentTime || 0);
                      if (Number.isFinite(t)) {
                        const maxDur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : t;
                        a.currentTime = Math.max(0, Math.min(t, maxDur));
                      }
                      if (!v.paused) {
                        safePlayNarration(a);
                      }
                    }
                  }}
                  onCanPlay={() => {
                    if (recoveryManagerRef.current) {
                      recoveryManagerRef.current.handleAudioSuccess();
                    }
                  }}
                  onError={(e) => {
                    console.warn('Narration audio load/decode error detected, executing bounded recovery:', e);
                    if (recoveryManagerRef.current && fullAudioUrl) {
                      recoveryManagerRef.current.handleError(fullAudioUrl, narrationAudioRef.current);
                    }
                  }}
                />
              )}

              {/* Clean Demucs BGM or Custom Loop BGM Audio Element (Zero Chinese speech during Live Preview) */}
              {externalBgAudioSrc && (
                <audio
                  ref={cleanBgAudioRef}
                  loop={customBgmActive}
                  crossOrigin="anonymous"
                  preload="metadata"
                  onLoadedMetadata={() => {
                    const v = videoRef?.current;
                    const bg = cleanBgAudioRef?.current;
                    syncLiveDuckingAtTime(currentTimeRef.current);
                    if (v && bg) {
                      const rawT = v.currentTime || 0;
                      const isLoopBgm = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
                      bg.currentTime = (isLoopBgm && Number.isFinite(bg.duration) && bg.duration > 0)
                        ? (rawT % bg.duration)
                        : rawT;
                      if (!v.paused) bg.play().catch(() => {});
                    }
                  }}
                  onCanPlay={() => {
                    const v = videoRef?.current;
                    const bg = cleanBgAudioRef?.current;
                    syncLiveDuckingAtTime(currentTimeRef.current);
                    if (v && bg && !v.paused && bg.paused) {
                      bg.play().catch(() => {});
                    }
                  }}
                />
              )}

              {/* Narration Media Load Error / 404 Bounded Recovery Notification */}
              {narrationError && (
                <div
                  className="narration-error-banner"
                  style={{
                    position: 'absolute',
                    top: 12,
                    left: 12,
                    right: 12,
                    backgroundColor: 'rgba(220, 38, 38, 0.95)',
                    color: '#ffffff',
                    padding: '8px 14px',
                    borderRadius: '8px',
                    fontSize: '13px',
                    fontWeight: '500',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    zIndex: 40,
                    backdropFilter: 'blur(4px)',
                    boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <AlertCircle size={16} style={{ flexShrink: 0 }} />
                    <span>{narrationError.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setNarrationError(null)}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: '#ffffff',
                      cursor: 'pointer',
                      fontSize: '18px',
                      padding: '0 4px',
                      lineHeight: 1,
                    }}
                    title="បិទ"
                  >
                    ×
                  </button>
                </div>
              )}

              {/* Preview Blur Strip Approximation for 9:16 Crop with Landscape Source */}
              {showPreviewCropBlurBand && (
                <div
                  className="preview-crop-sub-blur-strip"
                  data-testid="preview-crop-sub-blur-strip"
                  aria-hidden="true"
                />
              )}

              {/* Anti-Theft Running Marquee & Watermark Live Overlay (z-index: 1) */}
              <AntiTheftOverlay
                voiceSettings={voiceSettings}
                renderedVideo={overlayRender}
                aspectRatio={aspectRatio}
                verticalStyle={verticalStyle}
                videoMeta={videoMeta}
                onUpdateVoiceSettings={onUpdateVoiceSettings}
              />

              {/* Subtitle Overlay (z-index: 20 - hidden during full-screen Sponsor Ad clips) */}
              <LiveSubtitleOverlay
                activeSegment={activeSegment}
                findActiveSegmentAt={findActiveSegmentAt}
                subscribePlayhead={subscribePlayhead}
                isPlaying={isPlaying}
                voiceSettings={voiceSettings}
                renderedVideo={overlayRender}
                isAdActive={isPlayingAdClip}
                currentTime={effectiveTimelineTime}
                aspectRatio={aspectRatio}
                verticalStyle={verticalStyle}
                videoMeta={videoMeta}
              />

              {/* Logo Watermark Live Overlay (សងខាង / ជ្រុងលើ) */}
              <LogoOverlay
                voiceSettings={voiceSettings}
                renderedVideo={overlayRender}
                aspectRatio={aspectRatio}
                verticalStyle={verticalStyle}
                videoMeta={videoMeta}
                onUpdateVoiceSettings={onUpdateVoiceSettings}
              />

              {/* Corner Disclaimer / Watermark Blocker Mask */}
              <CornerMaskOverlay
                voiceSettings={voiceSettings}
                renderedVideo={overlayRender}
                aspectRatio={aspectRatio}
                verticalStyle={verticalStyle}
                videoMeta={videoMeta}
                onUpdateVoiceSettings={onUpdateVoiceSettings}
              />

              {/* Sponsor Ads Live Overlay (Green Screen Video) */}
              <SponsorOverlay
                voiceSettings={voiceSettings}
                renderedVideo={overlayRender}
                aspectRatio={aspectRatio}
                verticalStyle={verticalStyle}
                videoMeta={videoMeta}
                currentTime={effectiveTimelineTime}
                isPlaying={isPlaying}
                onUpdateVoiceSettings={onUpdateVoiceSettings}
              />

              {/* Preview-only OCR Subtitle Scan Zone Guide (visible ONLY while OCR Zone popover is open) */}
              <OcrZoneOverlay
                visible={showOcrZoneOverlay}
                ocrRegion={ocrRegion}
                onUpdateOcrRegion={onUpdateOcrRegion}
                onDraftChange={setOcrDraftBox}
                srcWidth={srcW}
                srcHeight={srcH}
                aspectRatio={aspectRatio}
                videoObjectFit={videoObjectFit}
              />
            </div>
          ) : (
            <div className="empty-player-placeholder">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*"
                onChange={handleFileSelect}
                style={{ display: 'none' }}
              />
              <div
                onClick={triggerFileInput}
                style={{
                  width: 50,
                  height: 50,
                  borderRadius: '50%',
                  background: 'rgba(76, 141, 255, 0.12)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: 4,
                  border: '1px solid rgba(76, 141, 255, 0.35)',
                  cursor: isUploading ? 'not-allowed' : 'pointer',
                  transition: 'transform 0.15s ease'
                }}
                title="Click to Import Video File"
              >
                {isUploading ? (
                  <Loader2 size={24} className="pulse-glow" color="var(--primary-accent)" />
                ) : (
                  <Video size={24} color="var(--primary-accent)" />
                )}
              </div>
              <span style={{ fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                {isUploading ? 'កំពុង Upload វីដេអូរឿងភាគ...' : 'No Video Loaded'}
              </span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', maxWidth: 260, textAlign: 'center', lineHeight: 1.4 }}>
                {isUploading
                  ? 'សូមរង់ចាំបន្តិច ប្រព័ន្ធកំពុងដំណើរការបញ្ចូលវីដេអូ...'
                  : 'Import an MP4 or MOV video file to preview and start dubbing'}
              </span>

              {uploadError && (
                <div style={{ color: 'var(--color-error)', fontSize: '0.74rem', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                  <AlertCircle size={13} />
                  <span>{uploadError}</span>
                </div>
              )}

              <button
                type="button"
                onClick={triggerFileInput}
                disabled={isUploading}
                className="btn btn-primary"
                style={{
                  marginTop: 10,
                  height: 34,
                  padding: '0 16px',
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  cursor: isUploading ? 'not-allowed' : 'pointer'
                }}
              >
                {isUploading ? (
                  <>
                    <Loader2 size={13} className="pulse-glow" />
                    <span>Uploading...</span>
                  </>
                ) : (
                  <>
                    <Upload size={13} />
                    <span>Import Video</span>
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Player Bottom Control Bar */}
      <PlayerBottomBar
        currentTime={currentTime}
        playheadTimeRef={playheadTimeRef}
        subscribePlayhead={subscribePlayhead}
        duration={duration}
        onSeek={onSeek}
        currentVideoSrc={currentVideoSrc}
        isPlaying={isPlaying}
        onPlayPause={handlePlayPauseWithAudioUnlock}
        voiceSettings={voiceSettings}
        onUpdateVoiceSettings={onUpdateVoiceSettings}
        onAspectRatioChange={onAspectRatioChange}
        activeSegment={activeSegment}
        toggleFullscreen={toggleFullscreen}
        isFullscreen={isFullscreen}
        renderedVideo={overlayRender}
        onResetToPreview={onResetToPreview || (() => setRenderedVideo && setRenderedVideo(null))}
        onUpdateActiveCrop={handleUpdateActiveCrop}
        onAnalyzeFraming={handleAnalyzeFraming}
        isAnalyzingFraming={isAnalyzingFraming}
        activeCropX={effectiveCropX}
        framingKeyframes={scriptData?.framingKeyframes || []}
        onToggleKeyframe={handleToggleKeyframe}
        onSeekToKeyframe={handleSeekToKeyframe}
        autoNextEpisode={autoNextEpisode}
        onToggleAutoNextEpisode={onToggleAutoNextEpisode}
        playbackRate={playbackRate}
        onChangePlaybackRate={onChangePlaybackRate}
      />
    </div>
  );
}

export default React.memo(VideoPlayerPreview);
