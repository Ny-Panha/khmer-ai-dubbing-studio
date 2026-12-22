import React from 'react';
import { VolumeX, Film } from 'lucide-react';
import { parseTimeToSeconds, formatMinSec } from '../../utils/timestampUtils';
import { findAssociatedSegmentIndices, resolveSegmentIsFemale, doesClipMatchSegment } from '../../utils/timelineUtils';
import { isGapClip, isAdClip } from '../../utils/timelineOps';
import { buildNextSpokenSegmentStartMap, resolveRenderedVoiceDuration, resolveSegmentAudioUrl } from '../../utils/audioSyncUtils';
import { uploadVideoFile } from '../../services/api';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import {
  decodedPeaks,
  getCachedWaveformPeaks,
  ensureWaveformPeaks,
  ensureSingleSegmentWaveformPeaks,
  ensureAudioUrlPeaks,
} from '../../utils/waveformCache';
import {
  getActiveDraftPreview,
  getSegmentSpeedDraftPreviewKey,
  subscribeDraftPreview,
} from '../../utils/sliderDraftPreview';

// In-memory UI-only cache for audio file durations probed from segment audioUrl
// (used for legacy episodes whose segments lack stored duration metadata; never persisted).
const PROBED_AUDIO_DURATION_CACHE = new Map();
const PROBED_AUDIO_PENDING = new Set();

function resolvePeaksDuration(seg) {
  if (!seg) return null;
  if (typeof seg.waveformDuration === 'number' && seg.waveformDuration > 0 && !isNaN(seg.waveformDuration)) {
    return seg.waveformDuration;
  }
  if (typeof seg.peaksDuration === 'number' && seg.peaksDuration > 0 && !isNaN(seg.peaksDuration)) {
    return seg.peaksDuration;
  }
  if (seg.waveform && typeof seg.waveform.duration === 'number' && seg.waveform.duration > 0 && !isNaN(seg.waveform.duration)) {
    return seg.waveform.duration;
  }
  if (seg.peaks && typeof seg.peaks.duration === 'number' && seg.peaks.duration > 0 && !isNaN(seg.peaks.duration)) {
    return seg.peaks.duration;
  }
  if (Array.isArray(seg.peaks) && seg.peaks.length > 0 && typeof seg.peaksSampleRate === 'number' && seg.peaksSampleRate > 0) {
    return seg.peaks.length / seg.peaksSampleRate;
  }
  return null;
}

function hasStoredAudioDurationMeta(seg) {
  if (!seg) return false;
  if (resolvePeaksDuration(seg) !== null) return true;
  return Boolean(
    (typeof seg.finalAudioDuration === 'number' && seg.finalAudioDuration > 0) ||
    (typeof seg.audioDurationSec === 'number' && seg.audioDurationSec > 0 && !isNaN(seg.audioDurationSec)) ||
    (typeof seg.audioDuration === 'number' && seg.audioDuration > 0) ||
    (typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0) ||
    (typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0)
  );
}

// Fallback order:
// 1. Authoritative speed-adjusted finalAudioDuration (never overridden by stale 1.0x waveformDuration)
// 2. Canonical baseAudioDurationSec / rawAudioDurationSec / naturalAudioDuration scaled by appliedSpeed
// 3. Peaks / waveform-derived extent (scaled by audioFileSpeed / appliedSpeed when speed changed)
// 4. audioDurationSec / audioDuration / originalAudioDuration / rawAudioDur / browser-probed duration
// 5. null -> caller falls back to slotSpan (only when segment has no audio/peaks at all)
function resolveVoiceAudioExtent(seg, appliedSpeed, probedDuration) {
  const safeSpeed = (typeof appliedSpeed === 'number' && Number.isFinite(appliedSpeed) && appliedSpeed > 0)
    ? appliedSpeed
    : 1.0;
  const fileSpeedRaw = Number(seg?.audioFileSpeed);
  const fileSpeed = (Number.isFinite(fileSpeedRaw) && fileSpeedRaw > 0) ? fileSpeedRaw : 1.0;
  const scaleFromFile = (dur) => (
    Math.abs(safeSpeed - fileSpeed) > 0.005 ? (dur * fileSpeed) / safeSpeed : dur
  );

  if (typeof seg?.finalAudioDuration === 'number' && Number.isFinite(seg.finalAudioDuration) && seg.finalAudioDuration > 0) {
    const baseCandidatesForGuard = [seg?.baseAudioDurationSec, seg?.rawAudioDurationSec, seg?.naturalAudioDuration];
    const baseForGuard = baseCandidatesForGuard.find((cand) => typeof cand === 'number' && Number.isFinite(cand) && cand > 0);
    if (
      Math.abs(safeSpeed - 1.0) > 0.01 &&
      baseForGuard !== undefined &&
      Math.abs(seg.finalAudioDuration - baseForGuard) <= 0.02 &&
      Math.abs(seg.finalAudioDuration - (baseForGuard / safeSpeed)) > 0.04
    ) {
      return baseForGuard / safeSpeed;
    }
    return seg.finalAudioDuration;
  }

  const baseCandidates = [seg?.baseAudioDurationSec, seg?.rawAudioDurationSec, seg?.naturalAudioDuration];
  for (const cand of baseCandidates) {
    if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) {
      return cand / safeSpeed;
    }
  }

  const peaksDuration = resolvePeaksDuration(seg);
  if (peaksDuration !== null) {
    return scaleFromFile(peaksDuration);
  }
  if (typeof seg?.audioDurationSec === 'number' && seg.audioDurationSec > 0 && !isNaN(seg.audioDurationSec)) {
    return seg.audioDurationSec;
  }
  if (typeof seg?.audioDuration === 'number' && seg.audioDuration > 0) {
    return seg.audioDuration;
  }
  if (typeof seg?.originalAudioDuration === 'number' && seg.originalAudioDuration > 0) {
    return scaleFromFile(seg.originalAudioDuration);
  }
  if (typeof seg?.rawAudioDur === 'number' && seg.rawAudioDur > 0) {
    return scaleFromFile(seg.rawAudioDur);
  }
  if (typeof probedDuration === 'number' && probedDuration > 0 && !isNaN(probedDuration)) {
    return scaleFromFile(probedDuration);
  }
  return null;
}

const sharedWaveformDrawCallbacks = new Map();
let sharedWaveformResizeObserver = null;
let sharedWaveformWindowResizeAttached = false;

function handleSharedWaveformWindowResize() {
  for (const drawFn of sharedWaveformDrawCallbacks.values()) {
    drawFn();
  }
}

function observeWaveformCanvas(canvas, drawFn) {
  sharedWaveformDrawCallbacks.set(canvas, drawFn);
  if (typeof ResizeObserver !== 'undefined') {
    if (!sharedWaveformResizeObserver) {
      sharedWaveformResizeObserver = new ResizeObserver((entries) => {
        for (let i = 0; i < entries.length; i++) {
          const fn = sharedWaveformDrawCallbacks.get(entries[i].target);
          if (fn) fn();
        }
      });
    }
    sharedWaveformResizeObserver.observe(canvas);
  }
  if (!sharedWaveformWindowResizeAttached && typeof window !== 'undefined') {
    window.addEventListener('resize', handleSharedWaveformWindowResize, { passive: true });
    sharedWaveformWindowResizeAttached = true;
  }
  return () => {
    sharedWaveformDrawCallbacks.delete(canvas);
    sharedWaveformResizeObserver?.unobserve(canvas);
    if (sharedWaveformDrawCallbacks.size === 0 && sharedWaveformWindowResizeAttached && typeof window !== 'undefined') {
      window.removeEventListener('resize', handleSharedWaveformWindowResize);
      sharedWaveformWindowResizeAttached = false;
    }
  };
}

const MAX_CANVAS_PIXEL_WIDTH = 16384;

const MemoWaveformCanvas = React.memo(function MemoWaveformCanvas({
  className,
  peaksArray,
  color,
  kind,
  width,
  barCount: requestedBarCount,
  peaksStartFrac = 0,
  peaksEndFrac = 1,
}) {
  const canvasRef = React.useRef(null);

  React.useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const draw = () => {
      const logicalWidth = typeof width === 'number' && Number.isFinite(width) && width > 0
        ? width
        : canvas.clientWidth;
      const logicalHeight = canvas.clientHeight || 24;
      if (!logicalWidth || !logicalHeight) return;

      const dpr = window.devicePixelRatio || 1;
      const clampedLogicalWidth = Math.min(logicalWidth, Math.floor(MAX_CANVAS_PIXEL_WIDTH / dpr));
      const pixelWidth = Math.max(1, Math.min(MAX_CANVAS_PIXEL_WIDTH, Math.round(clampedLogicalWidth * dpr)));
      const pixelHeight = Math.max(1, Math.round(logicalHeight * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

      const context = canvas.getContext('2d');
      if (!context) return;
      const scaleX = pixelWidth / clampedLogicalWidth;
      context.setTransform(scaleX, 0, 0, dpr, 0, 0);
      context.clearRect(0, 0, clampedLogicalWidth, logicalHeight);
      context.fillStyle = color;

      if (kind === 'voice') {
        const count = Math.min(400, Math.max(4, Math.floor((clampedLogicalWidth - 8) / 4)));
        const safeStart = Math.max(0, Math.min(0.98, Number(peaksStartFrac) || 0));
        const safeEnd = Math.max(safeStart + 0.02, Math.min(1, Number.isFinite(Number(peaksEndFrac)) ? Number(peaksEndFrac) : 1));
        const startIdx = safeStart * peaksArray.length;
        const sliceLen = Math.max(1, (safeEnd - safeStart) * peaksArray.length);
        for (let i = 0; i < count; i++) {
          const sampleIdx = Math.min(peaksArray.length - 1, Math.floor(startIdx + (i * sliceLen) / count));
          const peak = Number(peaksArray[sampleIdx]) || 0;
          const height = Math.min(100, Math.max(0, peak <= 1 ? peak * 100 : peak)) * logicalHeight / 100;
          if (height > 0) context.fillRect(4 * i, (logicalHeight - height) / 2, 2, height);
        }
        return;
      }

      if (kind === 'bgm') {
        const safeStart = Math.max(0, Math.min(0.999, Number(peaksStartFrac) || 0));
        const safeEnd = Math.max(safeStart + 0.001, Math.min(1, Number.isFinite(Number(peaksEndFrac)) ? Number(peaksEndFrac) : 1));
        const startIdx = Math.floor(safeStart * peaksArray.length);
        const endIdx = Math.max(startIdx + 1, Math.min(peaksArray.length, Math.ceil(safeEnd * peaksArray.length)));
        const sliceCount = endIdx - startIdx;
        const count = Math.min(sliceCount, Math.max(8, Math.floor(clampedLogicalWidth / 2)));
        const barWidth = Math.max(1, clampedLogicalWidth / Math.max(1, count * 2));
        for (let i = 0; i < count; i++) {
          const sampleIdx = Math.min(peaksArray.length - 1, startIdx + Math.floor((i * sliceCount) / count));
          const peak = Number(peaksArray[sampleIdx]) || 0;
          const height = Math.min(100, Math.max(8, peak <= 1 ? peak * 100 : peak)) * logicalHeight / 100;
          context.fillRect((i * clampedLogicalWidth) / count, (logicalHeight - height) / 2, barWidth, height);
        }
        return;
      }

      const count = requestedBarCount || 0;
      const gap = 2;
      const barWidth = Math.max(1.5, Math.min(4, (clampedLogicalWidth - gap * (count - 1)) / count));
      for (let i = 0; i < count; i++) {
        const peak = Array.isArray(peaksArray) && peaksArray.length > 0
          ? Number(peaksArray[i % peaksArray.length])
          : Math.round(28 + 56 * Math.abs(Math.sin((i + 1) * 0.72) * Math.cos((i + 2) * 0.31)));
        const height = Math.max(18, Math.min(95, Number(peak) || 0)) * logicalHeight / 100;
        const x = i * (barWidth + gap);
        const y = (logicalHeight - height) / 2;
        const radius = Math.min(2, barWidth / 2, height / 2);
        context.beginPath();
        if (typeof context.roundRect === 'function') {
          context.roundRect(x, y, barWidth, height, radius);
        } else {
          context.rect(x, y, barWidth, height);
        }
        context.fill();
      }
    };

    draw();
    return observeWaveformCanvas(canvas, draw);
  }, [color, kind, peaksArray, requestedBarCount, peaksStartFrac, peaksEndFrac, width]);

  if (!peaksArray?.length && kind !== 'ad') return null;
  return (
    <canvas
      ref={canvasRef}
      className={className}
      aria-hidden="true"
      style={{ width: width || '100%' }}
    />
  );
}, (previous, next) => (
  previous.className === next.className &&
  previous.color === next.color &&
  previous.kind === next.kind &&
  previous.width === next.width &&
  previous.barCount === next.barCount &&
  previous.peaksStartFrac === next.peaksStartFrac &&
  previous.peaksEndFrac === next.peaksEndFrac &&
  previous.peaksArray === next.peaksArray
));

const MemoizedVoiceWaveformBars = React.memo(function MemoizedVoiceWaveformBars({
  waveformWidthPx,
  peaksArray,
  isFemale,
  peaksStartFrac = 0,
  peaksEndFrac = 1,
}) {
  return (
    <MemoWaveformCanvas
      className="voice-waveform-bars"
      width={waveformWidthPx}
      peaksArray={peaksArray}
      color={isFemale ? '#f472b6' : '#60a5fa'}
      kind="voice"
      peaksStartFrac={peaksStartFrac}
      peaksEndFrac={peaksEndFrac}
    />
  );
}, (previous, next) => (
  previous.waveformWidthPx === next.waveformWidthPx &&
  previous.isFemale === next.isFemale &&
  previous.peaksStartFrac === next.peaksStartFrac &&
  previous.peaksEndFrac === next.peaksEndFrac &&
  previous.peaksArray === next.peaksArray
));

const loadedFilmstripThumbUrls = new Set();
const mountedFilmstripThumbUrls = new Set();
const FILMSTRIP_RETRY_DELAYS_MS = [600, 1500, 3000];

const FilmstripThumbImg = React.memo(function FilmstripThumbImg({ src }) {
  const [retryState, setRetryState] = React.useState({ src, attempt: 0, failed: false });
  const retryTimerRef = React.useRef(null);

  const effectiveAttempt = retryState.src === src ? retryState.attempt : 0;
  const isFailed = retryState.src === src ? retryState.failed : false;

  React.useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [src]);

  React.useEffect(() => {
    if (!isFailed || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return undefined;
    }
    const handleOnline = () => {
      setRetryState({ src, attempt: FILMSTRIP_RETRY_DELAYS_MS.length + 1, failed: false });
    };
    window.addEventListener('online', handleOnline, { once: true });
    return () => window.removeEventListener('online', handleOnline);
  }, [isFailed, src]);

  if (isFailed) {
    return <div className="filmstrip-placeholder-pattern" />;
  }

  const effectiveSrc = effectiveAttempt > 0
    ? `${src}${src.includes('?') ? '&' : '?'}retry=${effectiveAttempt}`
    : src;

  return (
    <img
      src={effectiveSrc}
      alt="frame"
      className="filmstrip-img"
      loading="lazy"
      decoding="async"
      fetchPriority="low"
      onLoad={() => {
        if (loadedFilmstripThumbUrls.size > 1500) loadedFilmstripThumbUrls.clear();
        loadedFilmstripThumbUrls.add(src);
      }}
      onError={() => {
        if (effectiveAttempt < FILMSTRIP_RETRY_DELAYS_MS.length) {
          const delayMs = FILMSTRIP_RETRY_DELAYS_MS[effectiveAttempt];
          if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            setRetryState((prev) => {
              const cur = prev.src === src ? prev.attempt : 0;
              return { src, attempt: cur + 1, failed: false };
            });
          }, delayMs);
        } else {
          setRetryState({ src, attempt: effectiveAttempt, failed: true });
        }
      }}
    />
  );
});

const MemoVideoFilmstrip = React.memo(function MemoVideoFilmstrip({
  videoThumbnails,
  clipSrcStart,
  clipSrcEnd,
  totalDuration,
  clipWidth,
  isPlaying = false,
  videoReady = true,
}) {
  if (!videoThumbnails || videoThumbnails.length === 0) {
    return <div className="filmstrip-placeholder-pattern" />;
  }
  const getThumbUrl = (item) => (item ? (typeof item === 'string' ? item : item.url) : null);
  const clipDur = Math.max(0.2, clipSrcEnd - clipSrcStart);
  const safeTotalDur = Math.max(1, totalDuration || 30);
  const frameCount = Math.max(1, Math.min(80, Math.ceil(clipWidth / 56)));
  return Array.from({ length: frameCount }).map((_, fIdx) => {
    const cellTime = clipSrcStart + (frameCount > 1 ? (fIdx / (frameCount - 1)) * clipDur : 0);
    const timeRatio = Math.max(0, Math.min(0.999, cellTime / safeTotalDur));
    const thumbIdx = Math.min(videoThumbnails.length - 1, Math.floor(timeRatio * videoThumbnails.length));
    const thumbSrc = getThumbUrl(videoThumbnails[thumbIdx]);
    // Keep already-mounted <img> nodes mounted across Play/Pause (zero DOM thrash/flicker),
    // while deferring brand-new uncached thumbnails until Pause so playback HTTP sockets stay uncontended.
    const canStartLoad = Boolean(thumbSrc && videoReady && !isPlaying);
    if (canStartLoad) {
      if (mountedFilmstripThumbUrls.size > 1500) mountedFilmstripThumbUrls.clear();
      mountedFilmstripThumbUrls.add(thumbSrc);
    }
    const canRenderImg = Boolean(thumbSrc && (canStartLoad || loadedFilmstripThumbUrls.has(thumbSrc) || mountedFilmstripThumbUrls.has(thumbSrc)));
    return (
      <div key={fIdx} className="filmstrip-thumb-cell">
        {canRenderImg ? (
          <FilmstripThumbImg src={thumbSrc} />
        ) : (
          <div className="filmstrip-placeholder-pattern" />
        )}
      </div>
    );
  });
});

const MemoCleanBgmWaveform = React.memo(function MemoCleanBgmWaveform({
  bgmPeaks,
  color,
  visibleStart = 0,
  visibleEnd = 0,
  totalDuration = 0,
  pps = 50,
}) {
  const bgmBarCount = Array.isArray(bgmPeaks) ? bgmPeaks.length : 0;
  if (bgmBarCount <= 0) {
    return <div className="clean-bgm-baseline" />;
  }
  const safeDur = Math.max(0.1, Number(totalDuration) || 0.1);
  const fullWidthPx = Math.max(2, safeDur * pps - 2);
  // Virtualize Clean BGM canvas to the visible viewport window so zoomed long episodes
  // never allocate a >32,767px texture (Chromium canvas hard cap).
  const hasViewportWindow = Number.isFinite(visibleEnd) && visibleEnd > visibleStart && safeDur > 0;
  const winStartSec = hasViewportWindow ? Math.max(0, Math.min(safeDur, visibleStart)) : 0;
  const winEndSec = hasViewportWindow ? Math.max(winStartSec + 0.1, Math.min(safeDur, visibleEnd)) : safeDur;
  const winLeftPx = winStartSec * pps;
  const winWidthPx = Math.max(2, Math.min(fullWidthPx - winLeftPx, (winEndSec - winStartSec) * pps));
  const peaksStartFrac = Math.max(0, Math.min(0.999, winStartSec / safeDur));
  const peaksEndFrac = Math.max(peaksStartFrac + 0.001, Math.min(1, winEndSec / safeDur));
  return (
    <div
      style={{
        position: 'absolute',
        left: winLeftPx,
        top: 0,
        bottom: 0,
        width: winWidthPx,
        pointerEvents: 'none',
      }}
    >
      <MemoWaveformCanvas
        className="clean-bgm-waveform-bars"
        peaksArray={bgmPeaks}
        color={color}
        kind="bgm"
        width={winWidthPx}
        peaksStartFrac={peaksStartFrac}
        peaksEndFrac={peaksEndFrac}
      />
    </div>
  );
});

const MemoTimelineRuler = React.memo(function MemoTimelineRuler({ markers, visibleStart, visibleEnd, pps }) {
  return (
    <div className="timeline-ruler">
      {(markers || [])
        .filter((m) => {
          const sec = typeof m === 'number' ? m : m.time;
          return sec >= (visibleStart - 5) && sec <= (visibleEnd + 5);
        })
        .map((m) => {
          const sec = typeof m === 'number' ? m : m.time;
          const isMajor = typeof m === 'object' ? m.isMajor : (sec % 2 === 0);
          return (
            <div
              key={sec}
              className={`ruler-marker ${isMajor ? 'major' : 'minor'}`}
              style={{ left: sec * pps }}
            >
              <div className={`ruler-tick ${isMajor ? 'major' : 'minor'}`} />
              {isMajor && <span className="ruler-time">{formatMinSec(sec)}</span>}
            </div>
          );
        })}
    </div>
  );
});

const MemoVoiceSegmentItem = React.memo(function MemoVoiceSegmentItem({
  seg,
  idx,
  segRow,
  pps,
  voiceRowCount,
  isFemale,
  isSelected,
  isLinked,
  isDragging,
  isAudioDragging,
  dragMode,
  dragOrigStart,
  dragCurrentStart,
  dragCurrentEnd,
  dragCurrentY,
  dragMinVoiceY,
  dragMaxVoiceY,
  clipMoveDelta,
  probedDuration,
  peaksArray,
  nextSpokenStartSec,
  shouldRenderVoice,
  onVoiceMouseDown,
  onVoiceClick,
}) {
  const hasAudio = Boolean(seg.audioUrl || seg.audioPath || seg.audioFile);
  const speedPreviewKey = getSegmentSpeedDraftPreviewKey(seg, idx);
  const [draftSpeed, setDraftSpeed] = React.useState(() => {
    const activePreview = getActiveDraftPreview(speedPreviewKey);
    return typeof activePreview === 'number' ? activePreview : null;
  });
  React.useEffect(() => {
    const activePreview = getActiveDraftPreview(speedPreviewKey);
    setDraftSpeed(typeof activePreview === 'number' ? activePreview : null);
    return subscribeDraftPreview(speedPreviewKey, ({ value, cleared }) => {
      const nextSpeed = !cleared && typeof value === 'number' ? value : null;
      setDraftSpeed((previous) => previous === nextSpeed ? previous : nextSpeed);
    });
  }, [speedPreviewKey]);
  if (!hasAudio && !shouldRenderVoice) return null;

  const voiceMinY = typeof dragMinVoiceY === 'number' ? dragMinVoiceY : -(segRow * 48);
  const voiceMaxY = typeof dragMaxVoiceY === 'number'
    ? dragMaxVoiceY
    : Math.max(0, (Math.max(2, voiceRowCount || 2) - 1 - segRow) * 48);
  const safeVoiceTranslateY = (isAudioDragging && dragMode === 'move' && typeof dragCurrentY === 'number')
    ? Math.max(voiceMinY, Math.min(voiceMaxY, dragCurrentY))
    : null;
  const rawStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
    ? seg.audioStartSec
    : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
      ? seg.startSec
      : parseTimeToSeconds(seg.start, idx * 4));
  const slotStart = (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) ? seg.startSec : parseTimeToSeconds(seg.start, idx * 4);
  const slotEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) ? seg.endSec : parseTimeToSeconds(seg.end, slotStart + 3.0);
  const rawAudioEndSpan = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > rawStart)
    ? (seg.audioEndSec - rawStart)
    : null;
  const canonicalSlotSpan = slotEnd > rawStart ? (slotEnd - rawStart) : 2.5;
  const nextSegStart = nextSpokenStartSec ?? null;
  const slotSpan = (draftSpeed === null && rawAudioEndSpan !== null)
    ? rawAudioEndSpan
    : canonicalSlotSpan;
  const slotDur = Math.max(0.1, slotEnd - slotStart);
  const storedSpeed = (typeof seg.appliedSpeed === 'number' && seg.appliedSpeed > 0)
    ? seg.appliedSpeed
    : ((typeof seg.speed === 'number' && seg.speed > 0) ? seg.speed : 1.0);

  const storedAudioExtent = resolveVoiceAudioExtent(seg, storedSpeed, probedDuration);
  const rawAudioDuration = Number(seg.baseAudioDurationSec || seg.rawAudioDurationSec || seg.naturalAudioDuration);
  const rawAudioExtent = draftSpeed === null
    ? storedAudioExtent
    : (
      Number.isFinite(rawAudioDuration) && rawAudioDuration > 0
        ? rawAudioDuration / draftSpeed
        : (Number.isFinite(storedAudioExtent) && storedAudioExtent > 0
          ? (storedAudioExtent * storedSpeed) / draftSpeed
          : storedAudioExtent)
    );
  const realAudioDuration = (rawAudioExtent !== null && rawAudioExtent > 0) ? rawAudioExtent : slotSpan;

  const renderedDuration = resolveRenderedVoiceDuration(seg, {
    rawStart,
    rawAudioExtent,
    slotSpan,
    storedSpeed,
    draftSpeed,
  });

  const rawEnd = rawStart + renderedDuration;
  const isClipMovingAssociated = clipMoveDelta !== null && clipMoveDelta !== undefined;
  const startSec = isDragging
    ? dragCurrentStart
    : (isClipMovingAssociated ? Math.max(0, rawStart + clipMoveDelta) : rawStart);
  const endSec = isDragging
    ? (dragMode === 'move' ? (startSec + renderedDuration) : dragCurrentEnd)
    : (isClipMovingAssociated ? Math.max(0.3, rawEnd + clipMoveDelta) : rawEnd);

  const audioLeft = startSec * pps;
  const audioWidth = Math.max(2, (endSec - startSec) * pps - 2);
  const segKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
  const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;

  const speakerName = (seg.speaker || seg.speakerName || '').trim();
  const isGeneratingVoice = seg.textStatus === 'generating';
  const isAudioOutdated = Boolean(!isGeneratingVoice && (seg.audioOutdated === true || seg.ttsStatus === 'outdated'));
  const isPlaceholderName = !speakerName || speakerName === 'តួអង្គ' || speakerName.toLowerCase() === 'unknown' || speakerName.toLowerCase() === 'speaker';
  const isReviewNeeded = Boolean(seg.speakerReviewNeeded || seg.unverifiedSpeaker || seg.speakerStatus === 'review_needed' || isPlaceholderName);

  const overSec = hasAudio ? parseFloat((realAudioDuration - slotDur).toFixed(2)) : 0;
  const isOverrun = hasAudio
    ? (nextSegStart !== null ? rawEnd > nextSegStart - 0.04 : false)
    : Boolean(seg.audioOverrun);
  const isOver = isOverrun || (hasAudio && (overSec >= 0.15 || Boolean(seg.audioTrimmed && overSec > 0.05)));
  const overrunMarker = isOverrun ? ' ⚠️' : '';
  const overMarker = isOver ? (isOverrun ? overrunMarker : ` +${overSec.toFixed(1)}s`) : '';
  const trimMarker = (seg.audioTrimmed || seg.userTrimmed) ? ' ✂' : '';
  const voiceRetryCount = Number(seg.voiceSwitchRetryCount || 0);
  const pendingMarker = isGeneratingVoice
    ? (voiceRetryCount > 0 ? ` • ⏳ Retry #${voiceRetryCount}` : ' • ⏳ កំពុងបង្កើត...')
    : (isAudioOutdated
      ? ' • ⚠ សំឡេងចាស់'
      : (!hasAudio ? ' • គ្មានសំឡេង' : ''));
  const khmerPreview = (seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || '').trim();
  const speakerGenderLabel = isFemale ? 'ស្រី' : 'ប្រុស';
  const cleanFallbackRoleLabel = isFemale ? 'តួស្រី' : 'តួប្រុស';
  const clipSpeakerLabel = !isPlaceholderName
    ? `${speakerName} (${speakerGenderLabel})${isReviewNeeded ? ' ⚠' : ''}`
    : `${cleanFallbackRoleLabel} (${speakerGenderLabel})${seg.speakerReviewNeeded ? ' ⚠' : ''}`;
  const speakerTooltipLabel = !isPlaceholderName
    ? `${speakerName}${isReviewNeeded ? ' ⚠️ ត្រូវការពិនិត្យ' : ''}`
    : `${cleanFallbackRoleLabel} (${speakerGenderLabel})`;

  const clipWidthPx = audioWidth;
  const isCompactClip = clipWidthPx < 48;
  const isWideClip = clipWidthPx >= 95;
  const compactIdLabel = `#${segmentNumber}${isAudioOutdated || isOverrun || isReviewNeeded ? '⚠' : ''}`;
  const mediumVoiceLabel = `#${segmentNumber} ${clipSpeakerLabel}${isAudioOutdated ? ' ⚠' : ''}${overMarker}${trimMarker}`;
  const fullVoiceLabel = `#${segmentNumber} ${clipSpeakerLabel}${overMarker}${trimMarker}${pendingMarker}`;
  const voiceLabel = isCompactClip ? compactIdLabel : (isWideClip ? fullVoiceLabel : mediumVoiceLabel);

  const isSliver = clipWidthPx < 5;
  const canRenderLabel = clipWidthPx >= 18;
  const waveformWidthPx = hasAudio && audioWidth >= 20
    ? Math.min(audioWidth, Math.max(16, (renderedDuration * pps) - 2))
    : 0;
  const waveformSourceOffset = Math.max(0, Number(seg.audioOffset) || 0);
  const waveformTotalAudioSec = Math.max(
    realAudioDuration || renderedDuration,
    waveformSourceOffset + renderedDuration,
    0.05
  );
  const waveformStartFrac = Math.max(0, Math.min(0.98, waveformSourceOffset / waveformTotalAudioSec));
  const waveformEndFrac = Math.max(
    waveformStartFrac + 0.02,
    Math.min(1, (waveformSourceOffset + renderedDuration) / waveformTotalAudioSec)
  );

  return (
    <React.Fragment>
      {isDragging && (
        <div
          className="video-clip-ghost"
          style={{
            left: dragOrigStart * pps,
            width: Math.max(2, (renderedDuration * pps) - 2),
            height: 'calc(100% - 6px)',
          }}
        />
      )}

      <div
        draggable={false}
        onMouseDown={(e) => onVoiceMouseDown(e, seg, idx, 'move', rawEnd, renderedDuration)}
        onClick={(e) => onVoiceClick(e, seg, idx, startSec)}
        data-segment-id={seg.id ?? idx}
        data-seg-key={String(segKey)}
        data-voice-gender={isFemale ? 'female' : 'male'}
        data-voice-generating={isGeneratingVoice ? 'true' : 'false'}
        data-audio-outdated={isAudioOutdated ? 'true' : 'false'}
        data-speaker-id={seg.speakerId || ''}
        data-character-id={seg.characterId || ''}
        data-speaker-review-needed={isReviewNeeded ? 'true' : 'false'}
        className={`voice-segment-block ${isFemale ? 'voice-female' : 'voice-male'} ${!hasAudio ? 'is-pending-audio' : ''} ${isAudioOutdated ? 'is-outdated-audio' : ''} ${isGeneratingVoice ? 'is-generating-voice' : ''} ${isSelected ? 'selected' : ''} ${isLinked ? 'is-linked-clip' : ''} ${isDragging ? 'is-dragging' : ''} ${isSliver ? 'clip-sliver' : ''} ${isCompactClip ? 'is-compact-clip' : ''} ${isOverrun ? 'has-audio-overrun' : ''}`}
        style={{
          cursor: isDragging ? 'grabbing' : 'grab',
          left: audioLeft,
          width: audioWidth,
          zIndex: isDragging ? 100 : (isSelected ? 20 : (isLinked ? 8 : 5)),
          transform: safeVoiceTranslateY !== null ? `translateY(${safeVoiceTranslateY}px)` : undefined,
          transition: isDragging ? 'none !important' : undefined,
          willChange: isDragging ? 'transform' : undefined,
          pointerEvents: isDragging && dragMode === 'move' ? 'none' : 'auto',
        }}
        title={`#${segmentNumber} [${speakerTooltipLabel}] (${startSec.toFixed(1)}s - ${endSec.toFixed(1)}s)${isAudioOutdated ? ' ⚠️ សំឡេងចាស់ត្រូវបានបិទ (Script ថ្មី — សូមរត់ Step 2 Voice AI)' : ''}${isOverrun ? ` ⚠️ Audio Overrun (${Math.round((seg.overrunRatio || 0.4) * 100)}% cut)` : ''}\n"${khmerPreview || '(មិនទាន់មានអត្ថបទ / រង់ចាំសំឡេង)'}"`}
      >
        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle left"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onVoiceMouseDown(e, seg, idx, 'trim-left', rawEnd, renderedDuration);
            }}
            title="Drag to trim start"
          >
            <div className="trim-handle-grip" />
          </div>
        )}

        {!isSliver && (
          <>
            <div className={`clip-label-line ${isCompactClip ? 'compact-centered' : ''}`}>
              {canRenderLabel && (
                <span className={`clip-label-text ${isOver ? 'is-over' : ''} ${isCompactClip ? 'clip-compact-id' : ''}`}>
                  {voiceLabel}
                </span>
              )}
            </div>

            {!isCompactClip && (
              <div className="clip-content-row voice-content-row">
                {isWideClip && khmerPreview && (
                  <span className="voice-khmer-dialogue-preview">{khmerPreview}</span>
                )}
                {hasAudio ? (
                  waveformWidthPx > 0 && (
                    <MemoizedVoiceWaveformBars
                      waveformWidthPx={waveformWidthPx}
                      peaksArray={peaksArray}
                      isFemale={isFemale}
                      peaksStartFrac={waveformStartFrac}
                      peaksEndFrac={waveformEndFrac}
                    />
                  )
                ) : (
                  !isWideClip && audioWidth >= 24 && (
                    <span className="voice-draft-hint">
                      {khmerPreview || '+ សរសេរអក្សរ & Generate'}
                    </span>
                  )
                )}
              </div>
            )}
          </>
        )}

        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle right"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onVoiceMouseDown(e, seg, idx, 'trim-right', rawEnd, renderedDuration);
            }}
            title="Drag to trim end"
          >
            <div className="trim-handle-grip" />
          </div>
        )}
      </div>
    </React.Fragment>
  );
});

const MemoSubtitleSegmentItem = React.memo(function MemoSubtitleSegmentItem({
  seg,
  idx,
  pps,
  isSelected,
  isLinked,
  isDragging,
  dragMode,
  dragOrigStart,
  dragOrigEnd,
  dragCurrentStart,
  dragCurrentEnd,
  dragCurrentY,
  clipMoveDelta,
  onSubMouseDown,
  onSubClick,
}) {
  const isSubAudioOutdated = Boolean(seg.audioOutdated === true || seg.ttsStatus === 'outdated');
  const hasVoice = !isSubAudioOutdated && Boolean(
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

  const rawStart = (hasVoice && typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
    ? seg.audioStartSec
    : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
      ? seg.startSec
      : parseTimeToSeconds(seg.start, idx * 4));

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
  const rawEnd = (isTrimmed && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec))
    ? seg.audioEndSec
    : (realAudioDur && realAudioDur > 0
      ? (rawStart + realAudioDur)
      : ((typeof seg.endSec === 'number' && !isNaN(seg.endSec))
        ? seg.endSec
        : parseTimeToSeconds(seg.end, rawStart + 2.5)));

  const isClipMovingAssociated = clipMoveDelta !== null && clipMoveDelta !== undefined;
  const startSec = isDragging
    ? dragCurrentStart
    : (isClipMovingAssociated ? Math.max(0, rawStart + clipMoveDelta) : rawStart);
  const endSec = isDragging
    ? dragCurrentEnd
    : (isClipMovingAssociated ? Math.max(0.3, rawEnd + clipMoveDelta) : rawEnd);

  const subLeft = startSec * pps;
  const subWidth = Math.max(2, (endSec - startSec) * pps - 2);
  const subKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
  const isSliver = subWidth < 5;
  const canRenderLabel = subWidth >= 32;

  return (
    <React.Fragment>
      {isDragging && (
        <div
          className="video-clip-ghost"
          style={{
            left: dragOrigStart * pps,
            width: Math.max(2, (dragOrigEnd - dragOrigStart) * pps - 2),
          }}
        />
      )}

      <div
        draggable={false}
        onMouseDown={(e) => onSubMouseDown(e, seg, idx, 'move')}
        onClick={(e) => onSubClick(e, seg, idx, startSec)}
        data-seg-key={String(subKey)}
        className={`subtitle-segment-block ${isSelected ? 'selected' : ''} ${isLinked ? 'is-linked-clip' : ''} ${isDragging ? 'is-dragging' : ''} ${isSliver ? 'clip-sliver' : ''}`}
        style={{
          cursor: isDragging ? 'grabbing' : 'grab',
          left: subLeft,
          width: subWidth,
          zIndex: isDragging ? 100 : (isSelected ? 20 : (isLinked ? 8 : 5)),
          transform: isDragging && dragMode === 'move' && typeof dragCurrentY === 'number' ? `translateY(${dragCurrentY}px)` : undefined,
          transition: isDragging ? 'none !important' : undefined,
          willChange: isDragging ? 'transform' : undefined,
          pointerEvents: isDragging && dragMode === 'move' ? 'none' : 'auto',
        }}
        title={`[${formatMinSec(startSec)} - ${formatMinSec(endSec)}] ${seg.khmer || seg.text || ''}`}
      >
        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle left"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onSubMouseDown(e, seg, idx, 'trim-left');
            }}
            title="Drag to trim start time"
          >
            <div className="trim-handle-grip" />
          </div>
        )}

        {!isSliver && (
          <>
            <div className="clip-label-line">
              {canRenderLabel && (
                <span className="clip-label-text">
                  {seg.khmer || seg.text || ''}
                </span>
              )}
            </div>
            <div className="clip-content-row sub-content-row" />
          </>
        )}

        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle right"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onSubMouseDown(e, seg, idx, 'trim-right');
            }}
            title="Drag to trim end time"
          >
            <div className="trim-handle-grip" />
          </div>
        )}
      </div>
    </React.Fragment>
  );
});

const MemoVideoClipItem = React.memo(function MemoVideoClipItem({
  clip,
  idx,
  pps,
  totalDuration,
  videoThumbnails,
  isPlaying = false,
  videoReady = true,
  isSelected,
  isLinked,
  isDragging,
  dragMode,
  dragOrigStart,
  dragOrigEnd,
  dragCurrentStart,
  dragCurrentEnd,
  dragCurrentY,
  onVideoMouseDown,
  onVideoClick,
}) {
  const startSec = isDragging ? dragCurrentStart : clip.start;
  const endSec = isDragging ? dragCurrentEnd : clip.end;

  const clipWidth = Math.max(2, (endSec - startSec) * pps - 2);
  const clipLeft = startSec * pps;
  const isAd = isAdClip(clip);
  const clipDurSec = Math.max(0, endSec - startSec);
  const isSliver = clipWidth < 5;
  const canRenderLabel = clipWidth >= 22;
  const isCompactClip = clipWidth < 52;
  const rawCleanName = (clip.name || (isAd ? 'Sponsor Ad' : 'Video Clip'))
    .replace(/\s*\(\d+(\.\d+)?s\)/g, '')
    .trim();

  let videoClipLabel = isAd ? `🎬 ${rawCleanName} (${clipDurSec.toFixed(1)}s)` : rawCleanName;
  const clipDisplayNumber = clip.segmentId ?? clip.segmentIndex;
  if (!isAd && clip.isDialogue && clipDisplayNumber) {
    const normalizedCleanName = rawCleanName.replace(/^#\d+\b/, `#${clipDisplayNumber}`);
    if (isCompactClip) {
      videoClipLabel = `#${clipDisplayNumber}`;
    } else if (clipWidth < 90) {
      const hasFemale = normalizedCleanName.includes('ស្រី');
      const hasMale = normalizedCleanName.includes('ប្រុស');
      if (hasFemale) {
        videoClipLabel = `#${clipDisplayNumber} ស្រី`;
      } else if (hasMale) {
        videoClipLabel = `#${clipDisplayNumber} ប្រុស`;
      } else {
        videoClipLabel = normalizedCleanName;
      }
    } else {
      videoClipLabel = normalizedCleanName;
    }
  }

  return (
    <React.Fragment>
      {isDragging && dragMode === 'move' && (
        <div
          className="video-clip-ghost"
          style={{
            left: dragOrigStart * pps,
            width: Math.max(2, (dragOrigEnd - dragOrigStart) * pps - 2),
          }}
        />
      )}

      <div
        draggable={false}
        onMouseDown={(e) => onVideoMouseDown(e, clip, idx, 'move')}
        onClick={(e) => onVideoClick(e, clip)}
        className={`video-clip-block ${isAd ? 'is-sponsor-ad' : ''} ${isSelected ? 'selected' : ''} ${isLinked ? 'is-linked-clip' : ''} ${isDragging ? 'is-dragging' : ''} ${isSliver ? 'clip-sliver' : ''} ${clip.isMuted ? 'is-clip-muted' : ''}`}
        style={{
          cursor: isDragging ? 'grabbing' : 'grab',
          left: clipLeft,
          width: clipWidth,
          zIndex: isDragging ? 100 : (isSelected ? 10 : (isLinked ? 6 : 2)),
          transform: isDragging && dragCurrentY ? `translateY(${dragCurrentY}px)` : undefined,
          transition: isDragging ? 'none' : undefined,
          pointerEvents: isDragging ? 'none' : 'auto',
        }}
        title={`${clip.name} [${startSec.toFixed(1)}s - ${endSec.toFixed(1)}s]${clip.isMuted ? ' (Muted 🔇)' : ''}`}
      >
        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle left"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onVideoMouseDown(e, clip, idx, 'trim-left');
            }}
            title="Drag to trim start"
          >
            <div className="trim-handle-grip" />
          </div>
        )}

        {!isSliver && (
          <>
            <div className={`clip-label-line ${isCompactClip ? 'compact-centered' : ''}`}>
              {canRenderLabel && (
                <span className={`clip-label-text ${isCompactClip ? 'clip-compact-id' : ''}`} title={`${rawCleanName} (${(endSec - startSec).toFixed(1)}s)`}>
                  {videoClipLabel}
                </span>
              )}
              {clip.isMuted && (
                <span className="clip-mini-muted-badge" title="សំឡេងវីដេអូដើមត្រូវបានបិទ (Muted 🔇)">
                  <VolumeX size={10} color="#f87171" />
                </span>
              )}
            </div>

            <div className={`clip-content-row ${isAd ? 'ad-waveform-content-row' : 'filmstrip-content-row'}`}>
              {isAd ? (
                clip.hasAudio === false || clip.isMuted ? (
                  <div className="ad-no-audio-strip">🔇 {clip.isMuted ? 'Ad Muted' : 'No Audio'}</div>
                ) : (
                  <MemoWaveformCanvas
                    className="ad-gold-waveform"
                    peaksArray={clip.waveformPeaks}
                    color="rgba(253, 230, 138, 0.85)"
                    kind="ad"
                    barCount={Math.max(8, Math.min(72, Math.floor(clipWidth / 4)))}
                  />
                )
              ) : (
                <MemoVideoFilmstrip
                  videoThumbnails={videoThumbnails}
                  clipSrcStart={typeof clip.sourceStart === 'number' ? clip.sourceStart : startSec}
                  clipSrcEnd={typeof clip.sourceEnd === 'number' ? clip.sourceEnd : endSec}
                  totalDuration={totalDuration}
                  clipWidth={clipWidth}
                  isPlaying={isPlaying}
                  videoReady={videoReady}
                />
              )}
            </div>
          </>
        )}

        {isSelected && !isSliver && (
          <div
            className="clip-trim-handle right"
            draggable={false}
            onMouseDown={(e) => {
              e.stopPropagation();
              onVideoMouseDown(e, clip, idx, 'trim-right');
            }}
            title="Drag to trim end"
          >
            <div className="trim-handle-grip" />
          </div>
        )}
      </div>
    </React.Fragment>
  );
});

function TimelineTracksCanvas({
  scrollContainerRef = null,
  totalWidth,
  pps,
  markers,
  snapLineTime,
  snapLineRef = null,
  selectedVideo,
  totalDuration,
  playheadX,
  currentTime,
  isPlaying = false,
  isScrubbing = false,
  videoRef = null,
  playheadRef = null,
  playheadTimeTextRef = null,
  setIsScrubbing,
  handleScrub,
  videoClips,
  hiddenTracks,
  mutedTracks = {},
  dragState,
  activeClipId,
  handleVideoMouseDown,
  onSelectClip,
  videoThumbnails,
  audioGenerated,
  scriptSegments,
  selectedSegmentId,
  selectedClipKind = null,
  onSelectClipKind = null,
  selectedAudioId,
  setSelectedAudioId,
  onSelectSegment,
  onSeek,
  speakerRegistry,
  voiceSettings,
  handleAudioMouseDown,
  selectedSubId,
  setSelectedSubId,
  handleSubMouseDown,
  voiceRowCount = 1,
  subRowCount = 1,
  showSubtitles = true,
  videoRowCount = 1,
  segmentRows: externalSegmentRows = null,
  handleMoveVideoToTrack = null,
  dragOverTrack: externalDragOverTrack = null,
  setDragOverTrack: externalSetDragOverTrack = null,
  onImportClick = null,
  onVideoSelected = null,
  framingKeyframes = [],
  seriesId = null,
  episodeId = null,
  bgmAudioUrl = null,
  isDemucsDone = false,
}) {
  const rootRef = React.useRef(null);
  const videoFileInputRef = React.useRef(null);
  const [internalDragOverTrack, setInternalDragOverTrack] = React.useState(null);
  const dragOverTrack = externalDragOverTrack !== null ? externalDragOverTrack : internalDragOverTrack;
  const setDragOverTrack = externalSetDragOverTrack || setInternalDragOverTrack;

  const handleTriggerImport = () => {
    if (videoFileInputRef.current) {
      videoFileInputRef.current.click();
    } else if (onImportClick) {
      onImportClick();
    }
  };

  const handleDirectVideoUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const vidObj = await uploadVideoFile(file, { seriesId, episodeId });
      if (onVideoSelected) {
        onVideoSelected(vidObj);
      }
    } catch (err) {
      console.error('Timeline video upload failed:', err);
    } finally {
      if (videoFileInputRef.current) {
        videoFileInputRef.current.value = '';
      }
    }
  };

  // Timeline Windowing: compute visible time range based on scrollLeft + container width
  const [visibleRange, setVisibleRange] = React.useState(() => ({
    start: 0,
    end: 0,
  }));
  const [videoSeeking, setVideoSeeking] = React.useState(false);
  const [seekVersion, setSeekVersion] = React.useState(0);
  const [videoReady, setVideoReady] = React.useState(() => {
    const v = videoRef?.current;
    return !v || v.readyState >= 2;
  });

  // UI-only trigger when browser metadata probes resolve true audio durations for legacy segments
  const [probedDurationTick, setProbedDurationTick] = React.useState(0);
  const isMountedRef = React.useRef(true);
  const probeFlushTimerRef = React.useRef(null);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (probeFlushTimerRef.current !== null) {
        window.clearTimeout(probeFlushTimerRef.current);
        probeFlushTimerRef.current = null;
      }
    };
  }, []);

  const [, refreshPeaks] = React.useReducer(tick => tick + 1, 0);
  const isCustomBgmActive = Boolean(voiceSettings?.enableCustomBgm && voiceSettings?.customBgmUrl);
  const activeBgmAudioUrl = isCustomBgmActive ? voiceSettings.customBgmUrl : (bgmAudioUrl || null);
  const activeBgmPeaksKey = activeBgmAudioUrl ? `bgm::${seriesId || ''}::${episodeId || ''}::${activeBgmAudioUrl}` : null;

  React.useEffect(() => {
    const video = videoRef?.current;
    if (!video) {
      setVideoReady(true);
      return undefined;
    }
    const isAlreadyReady = video.readyState >= 2;
    setVideoReady(isAlreadyReady);
    const onSeeking = () => {
      setVideoSeeking(true);
      setSeekVersion((version) => version + 1);
    };
    const onSeeked = () => {
      setVideoSeeking(false);
      setSeekVersion((version) => version + 1);
    };
    const onReady = () => {
      if (video.readyState >= 2) {
        setVideoReady(true);
      }
    };
    const onEmptied = () => {
      if (video.readyState < 2) {
        setVideoReady(false);
      }
    };
    // Fallback timer so waveforms/probes still run even if video fails or takes longer than 2.5s
    const fallbackTimer = !isAlreadyReady
      ? window.setTimeout(() => setVideoReady(true), 2500)
      : null;
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('emptied', onEmptied);
    return () => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      video.removeEventListener('seeking', onSeeking);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('emptied', onEmptied);
    };
  }, [videoRef, episodeId]);

  React.useEffect(() => {
    if (!videoReady || isPlaying || isScrubbing || videoSeeking || videoRef?.current?.seeking || !activeBgmAudioUrl || !activeBgmPeaksKey) return;
    if (decodedPeaks.has(activeBgmPeaksKey)) return;
    const controller = new AbortController();
    void ensureAudioUrlPeaks({
      key: activeBgmPeaksKey,
      url: resolveMediaUrl(activeBgmAudioUrl),
      binCount: 240,
      signal: controller.signal,
      onReady: refreshPeaks,
      shouldPause: () => Boolean(
        isPlaying || isScrubbing || videoSeeking || videoRef?.current?.seeking
      ),
    });
    return () => controller.abort();
  }, [videoReady, isPlaying, isScrubbing, videoSeeking, seekVersion, videoRef, activeBgmAudioUrl, activeBgmPeaksKey]);
  React.useEffect(() => {
    if (
      !videoReady || isPlaying || isScrubbing || videoSeeking || videoRef?.current?.seeking ||
      !seriesId || !episodeId || !scriptSegments?.length ||
      visibleRange.end <= visibleRange.start ||
      (typeof window !== 'undefined' && (window.__timelineIsPlaying || window.__timelineIsActiveScrubbing))
    ) return;
    const controller = new AbortController();
    const { signal } = controller;
    const shouldPause = () => Boolean(
      isPlaying || isScrubbing || videoSeeking || videoRef?.current?.seeking ||
      (typeof window !== 'undefined' && (window.__timelineIsPlaying || window.__timelineIsActiveScrubbing))
    );
    const rafId = typeof requestAnimationFrame !== 'undefined'
      ? requestAnimationFrame(() => {
          void ensureWaveformPeaks({
            seriesId,
            episodeId,
            segments: scriptSegments,
            visibleRange,
            signal,
            onBatchReady: refreshPeaks,
            concurrency: 2,
            shouldPause,
          });
        })
      : null;
    const timer = rafId === null
      ? setTimeout(() => {
          void ensureWaveformPeaks({
            seriesId,
            episodeId,
            segments: scriptSegments,
            visibleRange,
            signal,
            onBatchReady: refreshPeaks,
            concurrency: 2,
            shouldPause,
          });
        }, 0)
      : null;
    return () => {
      controller.abort();
      if (rafId !== null && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId);
      if (timer !== null) clearTimeout(timer);
    };
  }, [videoReady, episodeId, seriesId, scriptSegments, isPlaying, isScrubbing, videoSeeking, seekVersion, videoRef, visibleRange]);

  React.useEffect(() => {
    if (!seriesId || !episodeId || typeof window === 'undefined') return undefined;
    const controller = new AbortController();
    const handleSegmentAudioUpdated = (event) => {
      const detail = event?.detail;
      if (!detail?.newAudioUrl) return;
      if (detail.seriesId && String(detail.seriesId) !== String(seriesId)) return;
      if (detail.episodeId && String(detail.episodeId) !== String(episodeId)) return;
      const targetSegment = detail.segment || {
        id: detail.segmentId,
        _uid: detail.segmentUid,
        audioUrl: detail.newAudioUrl,
      };
      void ensureSingleSegmentWaveformPeaks({
        seriesId,
        episodeId,
        segment: targetSegment,
        signal: controller.signal,
        onReady: refreshPeaks,
      });
    };
    window.addEventListener('segment-audio-updated', handleSegmentAudioUpdated);
    return () => {
      controller.abort();
      window.removeEventListener('segment-audio-updated', handleSegmentAudioUpdated);
    };
  }, [seriesId, episodeId]);

  React.useEffect(() => {
    if (!videoReady || isPlaying || isScrubbing || videoSeeking || videoRef?.current?.seeking || !scriptSegments || scriptSegments.length === 0 || typeof Audio === 'undefined') return;
    let cancelled = false;

    const scheduleFlush = () => {
      if (!isMountedRef.current || probeFlushTimerRef.current !== null) return;
      probeFlushTimerRef.current = window.setTimeout(() => {
        probeFlushTimerRef.current = null;
        if (isMountedRef.current) setProbedDurationTick((t) => t + 1);
      }, 40);
    };

    const urlsToProbe = [];
    for (let idx = 0; idx < scriptSegments.length; idx++) {
      const seg = scriptSegments[idx];
      const audioUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      if (!audioUrl) continue;
      if (hasStoredAudioDurationMeta(seg)) continue;
      if (PROBED_AUDIO_DURATION_CACHE.has(audioUrl) || PROBED_AUDIO_PENDING.has(audioUrl)) continue;

      const vStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
        ? seg.audioStartSec
        : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
          ? seg.startSec
          : parseTimeToSeconds(seg.start, idx * 4));
      const vEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) ? seg.endSec : (vStart + 3.0);
      if (vEnd < visibleRange.start || vStart > visibleRange.end) continue;

      urlsToProbe.push(audioUrl);
    }

    if (urlsToProbe.length === 0) return;

    const MAX_CONCURRENT = 3;
    let cursor = 0;
    let activeCount = 0;
    const active = new Map();

    const pump = () => {
      while (!cancelled && activeCount < MAX_CONCURRENT && cursor < urlsToProbe.length) {
        const url = urlsToProbe[cursor++];
        if (PROBED_AUDIO_DURATION_CACHE.has(url) || PROBED_AUDIO_PENDING.has(url)) continue;
        PROBED_AUDIO_PENDING.add(url);
        activeCount++;

        const audio = new Audio();
        audio.crossOrigin = 'anonymous';
        active.set(url, audio);
        audio.preload = 'metadata';

        const finalize = (dur) => {
          audio.onloadedmetadata = null;
          audio.onerror = null;
          try {
            audio.src = '';
            audio.removeAttribute('src');
          } catch {}
          active.delete(url);
          PROBED_AUDIO_PENDING.delete(url);
          PROBED_AUDIO_DURATION_CACHE.set(url, (typeof dur === 'number' && Number.isFinite(dur) && dur > 0) ? dur : null);
          activeCount--;
          if (dur > 0) scheduleFlush();
          pump();
        };

        audio.onloadedmetadata = () => finalize(audio.duration);
        audio.onerror = () => finalize(null);
        audio.src = resolveMediaUrl(url);
      }
    };

    pump();

    return () => {
      cancelled = true;
      for (const [url, audio] of active) {
        audio.onloadedmetadata = audio.onerror = null;
        audio.removeAttribute('src');
        audio.load();
        PROBED_AUDIO_PENDING.delete(url);
      }
    };
  }, [videoReady, isPlaying, isScrubbing, videoSeeking, seekVersion, videoRef, scriptSegments, seriesId, episodeId, visibleRange.start, visibleRange.end]);

  React.useEffect(() => {
    const container = scrollContainerRef?.current || rootRef.current?.parentElement;
    if (!container) return;

    let rafId = null;
    let throttleTimerId = null;
    let lastComputeMs = 0;
    const computeVisibleRange = () => {
      rafId = null;
      lastComputeMs = performance.now();
      const scrollLeft = container.scrollLeft || 0;
      const clientWidth = container.clientWidth || 1200;
      const safePps = pps > 0 ? pps : 45;

      // Generous overscan + hysteresis avoids frequent React DOM/filmstrip re-renders during zoomed 60fps playback
      const isPlayingNow = typeof window !== 'undefined' && Boolean(window.__timelineIsPlaying);
      const viewStart = scrollLeft / safePps;
      const viewEnd = (scrollLeft + clientWidth) / safePps;
      const bufferSec = isPlayingNow
        ? Math.max(16.0, (clientWidth * 3.5) / safePps)
        : Math.max(8.0, (clientWidth * 2.25) / safePps);
      const start = Math.max(0, viewStart - bufferSec);
      const end = viewEnd + bufferSec;

      const commitRange = () => {
        setVisibleRange((prev) => {
          const margin = isPlayingNow
            ? Math.max(6.0, bufferSec * 0.45)
            : Math.max(3.0, bufferSec * 0.25);
          const stillComfortablyCovered =
            prev.end > prev.start &&
            (prev.start <= 0.01 || viewStart >= prev.start + margin) &&
            viewEnd <= prev.end - margin;
          if (stillComfortablyCovered || (Math.abs(prev.start - start) < 2.0 && Math.abs(prev.end - end) < 2.0)) {
            return prev;
          }
          return { start, end };
        });
      };

      if (typeof React.startTransition === 'function') {
        React.startTransition(commitRange);
      } else {
        commitRange();
      }
    };

    computeVisibleRange();

    const scheduleRafCompute = () => {
      if (rafId === null) {
        rafId = requestAnimationFrame(computeVisibleRange);
      }
    };

    const onScrollOrResize = () => {
      const intervalMs = (typeof window !== 'undefined' && window.__timelineIsPlaying) ? 260 : 110;
      const elapsed = performance.now() - lastComputeMs;
      if (elapsed >= intervalMs) {
        if (throttleTimerId !== null) {
          window.clearTimeout(throttleTimerId);
          throttleTimerId = null;
        }
        scheduleRafCompute();
      } else if (throttleTimerId === null) {
        throttleTimerId = window.setTimeout(() => {
          throttleTimerId = null;
          scheduleRafCompute();
        }, intervalMs - elapsed);
      }
    };

    const onResizeImmediate = () => {
      if (throttleTimerId !== null) {
        window.clearTimeout(throttleTimerId);
        throttleTimerId = null;
      }
      scheduleRafCompute();
    };

    container.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onResizeImmediate, { passive: true });

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (throttleTimerId !== null) window.clearTimeout(throttleTimerId);
      container.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onResizeImmediate);
    };
  }, [scrollContainerRef, pps]);

  const nextSpokenStartMap = React.useMemo(
    () => buildNextSpokenSegmentStartMap(scriptSegments),
    [scriptSegments]
  );

  // Smart Multi-Track Layer Allocation (VOICE 1 Male / VOICE 2 Female & Stagger Routing)
  const internalSegmentRows = React.useMemo(() => {
    if (externalSegmentRows || !scriptSegments || scriptSegments.length === 0) return [];
    const endTimes = [0, 0];

    return scriptSegments.map((seg, idx) => {
      const rawStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
        ? seg.audioStartSec 
        : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
          ? seg.startSec
          : parseTimeToSeconds(seg.start, idx * 4));
      const slotStart = (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) ? seg.startSec : parseTimeToSeconds(seg.start, idx * 4);
      const slotEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) ? seg.endSec : parseTimeToSeconds(seg.end, slotStart + 3.0);
      const rawAudioEndSpan = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > rawStart)
        ? (seg.audioEndSec - rawStart)
        : null;
      const canonicalSlotSpan = slotEnd > rawStart ? (slotEnd - rawStart) : 2.5;
      const slotSpan = rawAudioEndSpan ?? canonicalSlotSpan;
      const appliedSpeed = (typeof seg.appliedSpeed === 'number' && seg.appliedSpeed > 0)
        ? seg.appliedSpeed
        : ((typeof seg.speed === 'number' && seg.speed > 0) ? seg.speed : 1.0);

      const audioUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
      const probedDuration = audioUrl ? PROBED_AUDIO_DURATION_CACHE.get(audioUrl) : null;
      const rawAudioExtent = resolveVoiceAudioExtent(seg, appliedSpeed, probedDuration);

      const renderedDuration = resolveRenderedVoiceDuration(seg, {
        rawStart,
        rawAudioExtent,
        slotSpan,
        storedSpeed: appliedSpeed,
        draftSpeed: null,
      });

      const rawEnd = rawStart + renderedDuration;

      // CapCut single-lane style: all auto-placed voice clips live sequentially on VOICE 1 (Lane 0).
      // Only userShifted clips keep their stored trackRow; non-userShifted clips auto-promote to VOICE 1
      // when overlap clears, and colliding overflow clips auto-stagger onto the first free lane.
      if (typeof seg.trackRow === 'number' && seg.userShifted) {
        const r = Math.max(0, seg.trackRow);
        endTimes[r] = Math.max(endTimes[r] || 0, rawEnd);
        return r;
      }

      let targetLane = 0;
      while (endTimes[targetLane] !== undefined && rawStart < endTimes[targetLane] - 0.08 && targetLane < 3) {
        targetLane++;
      }
      endTimes[targetLane] = Math.max(endTimes[targetLane] || 0, rawEnd);
      return targetLane;
    });
  }, [externalSegmentRows, scriptSegments, probedDurationTick, seriesId, episodeId]);

  const activeSegmentRows = externalSegmentRows || internalSegmentRows;

  // Live sync: Detect which segments belong to a video clip currently being dragged horizontally
  const associatedClipSegIndices = React.useMemo(() => {
    if (dragState?.itemType === 'video' && dragState?.mode === 'move' && videoClips && scriptSegments) {
      const clip = videoClips.find(c => c.id === dragState.id) || videoClips[dragState.index];
      if (clip) {
        return new Set(findAssociatedSegmentIndices(clip, scriptSegments));
      }
    }
    return new Set();
  }, [dragState, videoClips, scriptSegments]);

  const hasAnyVoiceAudio = React.useMemo(
    () => Boolean(audioGenerated || (scriptSegments || []).some((s) => Boolean(s?.audioUrl || s?.audioPath || s?.audioFile))),
    [audioGenerated, scriptSegments]
  );

  const shouldRenderOnVoiceTrack = React.useCallback((seg) => {
    if (!seg) return false;
    if (seg.audioUrl || seg.audioPath || seg.audioFile) return true;
    return Boolean(
      hasAnyVoiceAudio ||
      seg.userAdded ||
      seg.isDraftVoice ||
      (typeof seg.id === 'string' && seg.id.startsWith('seg_'))
    );
  }, [hasAnyVoiceAudio]);

  const { highestUsedVoiceRow, voiceLaneIndices, subLaneIndices } = React.useMemo(() => {
    let highest = 0;
    const byVoiceLane = new Map();
    const bySubLane = new Map();
    const segs = scriptSegments || [];
    for (let idx = 0; idx < segs.length; idx++) {
      const seg = segs[idx];
      const subRow = (typeof seg.subTrackRow === 'number' && seg.subTrackRow >= 0) ? seg.subTrackRow : 0;
      let subList = bySubLane.get(subRow);
      if (!subList) {
        subList = [];
        bySubLane.set(subRow, subList);
      }
      subList.push(idx);

      const explicitRow = (typeof seg.trackRow === 'number' && seg.trackRow >= 0 && seg.userShifted) ? seg.trackRow : 0;
      const lane = activeSegmentRows[idx] ?? explicitRow;
      if (lane > highest) highest = lane;
      if (!shouldRenderOnVoiceTrack(seg)) continue;
      let list = byVoiceLane.get(lane);
      if (!list) {
        list = [];
        byVoiceLane.set(lane, list);
      }
      list.push(idx);
    }
    return { highestUsedVoiceRow: highest, voiceLaneIndices: byVoiceLane, subLaneIndices: bySubLane };
  }, [scriptSegments, activeSegmentRows, shouldRenderOnVoiceTrack]);

  const videoLaneIndices = React.useMemo(() => {
    const byLane = new Map();
    const clips = videoClips || [];
    for (let idx = 0; idx < clips.length; idx++) {
      const lane = clips[idx]?.trackRow || 0;
      let list = byLane.get(lane);
      if (!list) {
        list = [];
        byLane.set(lane, list);
      }
      list.push(idx);
    }
    return byLane;
  }, [videoClips]);

  const activeVideoClip = React.useMemo(
    () => (activeClipId && videoClips?.find((c) => c.id === activeClipId && !isGapClip(c))) || null,
    [activeClipId, videoClips]
  );

  const handlerRefs = React.useRef({});
  handlerRefs.current = {
    handleAudioMouseDown,
    handleSubMouseDown,
    handleVideoMouseDown,
    onSelectClipKind,
    setSelectedAudioId,
    setSelectedSubId,
    onSelectSegment,
    onSelectClip,
    onSeek,
    isPlaying,
    videoClips,
    scriptSegments,
  };

  const onVoiceMouseDown = React.useCallback((e, seg, idx, mode, rawEnd, renderedDuration) => {
    handlerRefs.current.handleAudioMouseDown?.(e, { ...seg, renderedEnd: rawEnd, renderedDuration }, idx, mode);
  }, []);

  const onVoiceClick = React.useCallback((e, seg, idx, startSec) => {
    e.stopPropagation();
    const h = handlerRefs.current;
    const segKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
    const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;
    if (h.onSelectClipKind) h.onSelectClipKind('voice');
    h.setSelectedAudioId(segKey);
    h.setSelectedSubId(segKey);
    if (h.onSelectSegment) h.onSelectSegment(segKey);
    if (h.onSelectClip) {
      const matchClip = h.videoClips?.find((c) => !isGapClip(c) && doesClipMatchSegment(c, seg, segmentNumber));
      h.onSelectClip(matchClip ? matchClip.id : null);
    }
    if (!h.isPlaying && h.onSeek) {
      h.onSeek(startSec);
    }
  }, []);

  const onSubMouseDown = React.useCallback((e, seg, idx, mode) => {
    handlerRefs.current.handleSubMouseDown?.(e, seg, idx, mode);
  }, []);

  const onSubClick = React.useCallback((e, seg, idx, startSec) => {
    e.stopPropagation();
    const h = handlerRefs.current;
    const subKey = seg._uid || (seg.id !== undefined && seg.id !== null ? seg.id : idx);
    const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;
    if (h.onSelectClipKind) h.onSelectClipKind('subtitle');
    h.setSelectedSubId(subKey);
    h.setSelectedAudioId(subKey);
    if (h.onSelectSegment) h.onSelectSegment(subKey);
    if (h.onSelectClip) {
      const matchClip = h.videoClips?.find((c) => !isGapClip(c) && doesClipMatchSegment(c, seg, segmentNumber));
      h.onSelectClip(matchClip ? matchClip.id : null);
    }
    if (!h.isPlaying && h.onSeek) {
      h.onSeek(startSec);
    }
  }, []);

  const onVideoMouseDown = React.useCallback((e, clip, idx, mode) => {
    handlerRefs.current.handleVideoMouseDown?.(e, clip, idx, mode);
  }, []);

  const onVideoClick = React.useCallback((e, clip) => {
    e.stopPropagation();
    const h = handlerRefs.current;
    if (h.onSelectClipKind) h.onSelectClipKind('video');
    if (h.onSelectClip) h.onSelectClip(clip.id);
    if (isGapClip(clip)) {
      if (h.setSelectedAudioId) h.setSelectedAudioId(null);
      if (h.setSelectedSubId) h.setSelectedSubId(null);
      if (h.onSelectSegment) h.onSelectSegment(null);
      return;
    }
    const targetSeg = h.scriptSegments?.find((s) => doesClipMatchSegment(clip, s));
    if (targetSeg) {
      const segKey = targetSeg._uid || targetSeg.id;
      if (h.setSelectedAudioId) h.setSelectedAudioId(segKey);
      if (h.setSelectedSubId) h.setSelectedSubId(segKey);
      if (h.onSelectSegment) h.onSelectSegment(segKey);
    } else {
      if (h.setSelectedAudioId) h.setSelectedAudioId(null);
      if (h.setSelectedSubId) h.setSelectedSubId(null);
      if (h.onSelectSegment) h.onSelectSegment(null);
    }
  }, []);

  const renderVoiceSegment = (seg, idx) => {
    const hasAudio = Boolean(seg.audioUrl || seg.audioPath || seg.audioFile);
    if (!hasAudio && !shouldRenderOnVoiceTrack(seg)) return null;

    const isAudioDragging = dragState?.itemType === 'audio' && dragState?.index === idx;
    const isSubDragging = dragState?.itemType === 'subtitle' && dragState?.index === idx;
    const isDragging = isAudioDragging || isSubDragging;
    const segRow = activeSegmentRows[idx] ?? (typeof seg.trackRow === 'number' ? Math.max(0, seg.trackRow) : 0);
    const activeVoiceSelId = (selectedAudioId !== null && selectedAudioId !== undefined)
      ? selectedAudioId
      : selectedSegmentId;
    const isDirectSegMatch = Boolean(
      activeVoiceSelId !== null && activeVoiceSelId !== undefined && (
        (seg._uid && String(activeVoiceSelId) === String(seg._uid)) ||
        (seg.id !== undefined && seg.id !== null ? String(activeVoiceSelId) === String(seg.id) : Number(activeVoiceSelId) === idx)
      )
    );
    const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;
    const isAssociatedWithClip = Boolean(
      activeVideoClip && doesClipMatchSegment(activeVideoClip, seg, segmentNumber)
    );
    const isSelected = Boolean(
      (selectedClipKind === 'voice' || !selectedClipKind) && isDirectSegMatch
    );
    const isLinked = Boolean(
      !isSelected && (
        (selectedClipKind === 'video' && (isAssociatedWithClip || isDirectSegMatch)) ||
        (selectedClipKind === 'subtitle' && isDirectSegMatch)
      )
    );
    const isClipMovingAssociated = dragState?.itemType === 'video' && dragState?.mode === 'move' && associatedClipSegIndices.has(idx);
    const clipMoveDelta = isClipMovingAssociated ? (dragState.currentStart - dragState.origStart) : null;
    const audioUrl = resolveSegmentAudioUrl(seg, seriesId, episodeId);
    const probedDuration = audioUrl ? PROBED_AUDIO_DURATION_CACHE.get(audioUrl) : null;
    const peaksArray = getCachedWaveformPeaks(seriesId, episodeId, seg);
    const isFemale = resolveSegmentIsFemale(seg, speakerRegistry, voiceSettings?.voiceId);

    return (
      <MemoVoiceSegmentItem
        key={`voice-wrap-${seg._uid || `${seg.id ?? idx}-${idx}`}`}
        seg={seg}
        idx={idx}
        segRow={segRow}
        pps={pps}
        voiceRowCount={voiceRowCount}
        isFemale={isFemale}
        isSelected={isSelected}
        isLinked={isLinked}
        isDragging={isDragging}
        isAudioDragging={isAudioDragging}
        dragMode={isDragging ? dragState?.mode : null}
        dragOrigStart={isDragging ? dragState?.origStart : 0}
        dragCurrentStart={isDragging ? dragState?.currentStart : 0}
        dragCurrentEnd={isDragging ? dragState?.currentEnd : 0}
        dragCurrentY={isDragging ? dragState?.currentY : null}
        dragMinVoiceY={isDragging ? dragState?.minVoiceY : null}
        dragMaxVoiceY={isDragging ? dragState?.maxVoiceY : null}
        clipMoveDelta={clipMoveDelta}
        probedDuration={probedDuration}
        peaksArray={peaksArray}
        nextSpokenStartSec={nextSpokenStartMap.get(seg) ?? null}
        shouldRenderVoice={shouldRenderOnVoiceTrack(seg)}
        onVoiceMouseDown={onVoiceMouseDown}
        onVoiceClick={onVoiceClick}
      />
    );
  };

  const renderSubSegment = (seg, idx) => {
    const isDragging = (dragState?.itemType === 'audio' || dragState?.itemType === 'subtitle') && dragState?.index === idx;
    const segmentNumber = seg.segmentId ?? seg.id ?? idx + 1;
    const isDirectSubMatch = Boolean(
      (selectedSubId !== null && selectedSubId !== undefined && (
        (seg._uid && String(selectedSubId) === String(seg._uid)) ||
        (seg.id !== undefined && seg.id !== null ? String(selectedSubId) === String(seg.id) : Number(selectedSubId) === idx)
      )) ||
      (selectedSegmentId !== null && selectedSegmentId !== undefined && (
        (seg._uid && String(selectedSegmentId) === String(seg._uid)) ||
        (seg.id !== undefined && seg.id !== null ? String(selectedSegmentId) === String(seg.id) : Number(selectedSegmentId) === idx)
      ))
    );
    const isAssociatedWithClip = Boolean(
      activeVideoClip && doesClipMatchSegment(activeVideoClip, seg, segmentNumber)
    );
    const isSelected = Boolean(
      (selectedClipKind === 'subtitle' || !selectedClipKind) && isDirectSubMatch
    );
    const isLinked = Boolean(
      !isSelected && (
        (selectedClipKind === 'video' && (isAssociatedWithClip || isDirectSubMatch)) ||
        (selectedClipKind === 'voice' && isDirectSubMatch)
      )
    );
    const isClipMovingAssociated = dragState?.itemType === 'video' && dragState?.mode === 'move' && associatedClipSegIndices.has(idx);
    const clipMoveDelta = isClipMovingAssociated ? (dragState.currentStart - dragState.origStart) : null;

    return (
      <MemoSubtitleSegmentItem
        key={`sub-wrap-${seg._uid || `${seg.id ?? idx}-${idx}`}`}
        seg={seg}
        idx={idx}
        pps={pps}
        isSelected={isSelected}
        isLinked={isLinked}
        isDragging={isDragging}
        dragMode={isDragging ? dragState?.mode : null}
        dragOrigStart={isDragging ? dragState?.origStart : 0}
        dragOrigEnd={isDragging ? dragState?.origEnd : 0}
        dragCurrentStart={isDragging ? dragState?.currentStart : 0}
        dragCurrentEnd={isDragging ? dragState?.currentEnd : 0}
        dragCurrentY={isDragging ? dragState?.currentY : null}
        clipMoveDelta={clipMoveDelta}
        onSubMouseDown={onSubMouseDown}
        onSubClick={onSubClick}
      />
    );
  };

  const renderVideoClip = (clip, idx) => {
    const isDragging = dragState?.itemType === 'video' && (dragState?.id === clip.id || dragState?.index === idx);
    const isDirectClipMatch = Boolean(activeClipId && activeClipId === clip.id);
    const isAssociatedWithSeg = Boolean(
      !isGapClip(clip) &&
      selectedSegmentId !== null && selectedSegmentId !== undefined &&
      doesClipMatchSegment(clip, selectedSegmentId)
    );
    const isSelected = Boolean(
      (selectedClipKind === 'video' || !selectedClipKind) && isDirectClipMatch
    );
    const isLinked = Boolean(
      !isSelected && (selectedClipKind === 'voice' || selectedClipKind === 'subtitle') && isAssociatedWithSeg
    );

    return (
      <MemoVideoClipItem
        key={clip.id}
        clip={clip}
        idx={idx}
        pps={pps}
        totalDuration={totalDuration}
        videoThumbnails={videoThumbnails}
        isPlaying={isPlaying}
        videoReady={videoReady}
        isSelected={isSelected}
        isLinked={isLinked}
        isDragging={isDragging}
        dragMode={isDragging ? dragState?.mode : null}
        dragOrigStart={isDragging ? dragState?.origStart : 0}
        dragOrigEnd={isDragging ? dragState?.origEnd : 0}
        dragCurrentStart={isDragging ? dragState?.currentStart : 0}
        dragCurrentEnd={isDragging ? dragState?.currentEnd : 0}
        dragCurrentY={isDragging ? dragState?.currentY : null}
        onVideoMouseDown={onVideoMouseDown}
        onVideoClick={onVideoClick}
      />
    );
  };

  return (
    <div 
      ref={rootRef} 
      className="tracks-content" 
      style={{ 
        width: Math.max(totalWidth || 1200, 1200), 
        minWidth: Math.max(totalWidth || 1200, 1200), 
        minHeight: '100%',
        flex: '0 0 auto', 
        position: 'relative' 
      }}
    >
      {/* Ruler Line (12px mono time labels spaced >= 100px, minor ticks quieter than major) */}
      <MemoTimelineRuler
        markers={markers}
        visibleStart={visibleRange.start}
        visibleEnd={visibleRange.end}
        pps={pps}
      />

      {/* Magnetic Snapping Guide Indicator Line (1px accent blue, no neon glow) */}
      <div 
        ref={snapLineRef}
        className="timeline-snap-line"
        style={{
          left: 0,
          display: snapLineTime !== null ? 'block' : 'none',
          transform: snapLineTime !== null ? `translate3d(${snapLineTime * pps}px, 0, 0)` : 'translate3d(0, 0, 0)',
          willChange: 'transform',
        }}
      />

      {/* CapCut-style 9:16 Framing Keyframe Diamonds (💎) */}
      {Array.isArray(framingKeyframes) && framingKeyframes.length > 0 && (
        <div 
          className="timeline-keyframes-overlay"
          style={{
            position: 'absolute',
            top: 24,
            left: 0,
            right: 0,
            height: 14,
            pointerEvents: 'none',
            zIndex: 22,
          }}
        >
          {framingKeyframes.map((kf) => {
            const isNearPlayhead = Math.abs(kf.time - currentTime) <= 0.25;
            return (
              <div
                key={kf.id}
                data-testid={`timeline-keyframe-${kf.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (onSeek) onSeek(kf.time);
                }}
                title={`Keyframe (💎) ត្រង់ ${kf.time.toFixed(2)}s (${Math.round(kf.cropX)}%)`}
                style={{
                  position: 'absolute',
                  left: `${kf.time * pps}px`,
                  top: '50%',
                  transform: 'translate(-50%, -50%) rotate(45deg)',
                  width: isNearPlayhead ? 12 : 9,
                  height: isNearPlayhead ? 12 : 9,
                  backgroundColor: isNearPlayhead ? '#38BDF8' : '#F59E0B',
                  border: isNearPlayhead ? '2px solid #FFFFFF' : '1.5px solid #FFFFFF',
                  boxShadow: isNearPlayhead ? '0 0 6px rgba(56, 189, 248, 0.95)' : '0 0 4px rgba(245, 158, 11, 0.85)',
                  cursor: 'pointer',
                  pointerEvents: 'auto',
                  transition: 'all 0.15s ease',
                }}
              />
            );
          })}
        </div>
      )}

      {/* Hardware-Accelerated Playhead Line (transform: translate3d(x, 0, 0) for 60fps scrubbing) */}
      {selectedVideo && totalDuration > 0 && (
        <div 
          ref={playheadRef}
          className="timeline-playhead capcut-playhead-line"
          style={isPlaying ? { left: 0, willChange: 'transform' } : {
            left: 0,
            transform: `translate3d(${playheadX}px, 0, 0)`,
            willChange: 'transform'
          }}
        >
          <span ref={playheadTimeTextRef} className="playhead-time-pill">
            {formatMinSec(currentTime)}
          </span>
          <div 
            className="playhead-handle" 
            title="Drag to scrub playhead"
            onMouseDown={(e) => {
              e.stopPropagation();
              setIsScrubbing(true);
              handleScrub(e);
            }}
          />
          <div className="playhead-line capcut-playhead-stem" />
        </div>
      )}

      {/* Multi-Track Video Lanes (CapCut Desktop Video Rows) */}
      {Array.from({ length: Math.max(1, videoRowCount) }).map((_, rIdx) => {
        const trackKey = `video_${rIdx}`;
        const isHidden = Boolean(hiddenTracks[trackKey] || (rIdx === 0 && hiddenTracks.video));
        const isMuted = Boolean(
          mutedTracks?.[trackKey] ||
          (rIdx === 0 && mutedTracks?.video)
        );
        const isVoiceDragActive = dragState?.itemType === 'audio';
        const isDragOver = !isVoiceDragActive && (dragOverTrack === trackKey || (rIdx === 0 && dragOverTrack === 'video'));

        const isDraggedVoicePayload = (e, parsedData = null, parsedId = null) => {
          if (dragState?.itemType === 'audio') return true;
          const active = window.__activeDraggedTimelineItem;
          const checkObj = (obj) => Boolean(
            obj && (
              obj.itemType === 'audio' ||
              obj.type === 'voice-segment' ||
              obj.type === 'audio-segment' ||
              obj.segId !== undefined
            )
          );
          if (checkObj(active) || checkObj(parsedData)) return true;
          if (!parsedData && e?.dataTransfer) {
            try {
              const raw = e.dataTransfer.getData('application/json');
              if (raw && checkObj(JSON.parse(raw))) return true;
            } catch {}
          }
          if (parsedId !== null && parsedId !== undefined && parsedId !== '') {
            const matchesVideo = Boolean(videoClips?.some((c) => String(c.id) === String(parsedId)));
            const matchesSegment = Boolean(scriptSegments?.some((s) => String(s._uid ?? s.id) === String(parsedId) || String(s.id) === String(parsedId)));
            if (matchesSegment && !matchesVideo) return true;
          }
          return false;
        };

        return (
          <div 
            key={`video-lane-${rIdx}`}
            className={`track-lane video-lane ${rIdx > 0 ? 'video-lane-sub' : ''} ${isDragOver ? 'is-drag-over' : ''} ${isMuted ? 'is-track-muted' : ''}`}
            data-track-type="video"
            data-track-row={rIdx}
            data-track-key={trackKey}
            onDragOver={(e) => {
              // Video track is NEVER a valid drop target for a voice clip
              if (isDraggedVoicePayload(e)) {
                try {
                  if (e.dataTransfer) e.dataTransfer.dropEffect = 'none';
                } catch {}
                if (dragOverTrack === trackKey || dragOverTrack === 'video') {
                  setDragOverTrack(null);
                }
                return;
              }
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (dragOverTrack !== trackKey) {
                setDragOverTrack(trackKey);
              }
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget)) return;
              setDragOverTrack(null);
            }}
            onDrop={async (e) => {
              e.preventDefault();
              setDragOverTrack(null);

              // Reject any voice clip dropped onto the video track before video-edge snapping or commit
              if (isDraggedVoicePayload(e)) {
                return;
              }

              // Allow direct file drop if dropped from OS
              const files = e.dataTransfer?.files;
              if (files && files.length > 0 && files[0].type.startsWith('video/')) {
                try {
                  const vidObj = await uploadVideoFile(files[0], { seriesId, episodeId });
                  if (onVideoSelected) {
                    onVideoSelected(vidObj);
                  }
                } catch (err) {
                  console.error('Timeline video drop failed:', err);
                }
                return;
              }

              const textData = e.dataTransfer ? e.dataTransfer.getData("text/plain") : null;
              let dragData = null;
              try {
                const raw = e.dataTransfer ? e.dataTransfer.getData("application/json") : null;
                if (raw) dragData = JSON.parse(raw);
              } catch (_err) {}

              const fallback = window.__activeDraggedTimelineItem;
              const finalData = dragData || fallback;
              const finalId = textData || finalData?.clipId || finalData?.segId || finalData?.id;

              if (isDraggedVoicePayload(e, finalData, finalId)) {
                return;
              }

              const rect = e.currentTarget.getBoundingClientRect();
              const dropPixelX = Math.max(0, e.clientX - rect.left);
              let dropTime = Math.max(0, dropPixelX / pps);

              if (dropTime < 0.6 || (!videoClips || videoClips.length === 0)) {
                dropTime = 0;
              } else if (videoClips && videoClips.length > 0) {
                for (const c of videoClips) {
                  if (Math.abs(dropTime - c.end) < 0.6) {
                    dropTime = c.end;
                    break;
                  }
                }
              }

              if (handleMoveVideoToTrack) {
                handleMoveVideoToTrack(finalId, trackKey, dropTime, finalData);
              }
            }}
            style={{ 
              width: totalWidth || '100%',
              minWidth: totalWidth || '100%',
              opacity: isHidden ? 0.2 : (isMuted ? 0.45 : 1), 
              pointerEvents: isHidden ? 'none' : 'auto',
              borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            {isMuted && (
              <span className="track-muted-badge">MUTED</span>
            )}
            {/* Drop Visual Helper Badge */}
            {isDragOver && (
              <div className="track-drop-indicator-badge">
                <span>Drop to place on VIDEO {rIdx + 1}</span>
              </div>
            )}

            {!selectedVideo && rIdx === 0 ? (
              <div 
                className="empty-timeline-video-dropzone"
                onClick={handleTriggerImport}
                title="ចុចដើម្បីបញ្ចូលវីដេអូ ឬទម្លាក់ File វីដេអូមកទីនេះ (+ Import Video)"
              >
                <input
                  ref={videoFileInputRef}
                  type="file"
                  accept="video/*"
                  onChange={handleDirectVideoUpload}
                  style={{ display: 'none' }}
                />
                <Film size={14} color="#38BDF8" />
                <span>+ បញ្ចូលវីដេអូ ឬទម្លាក់ Video មកទីនេះ (+ Import Video)</span>
              </div>
            ) : (
              (videoLaneIndices.get(rIdx) || []).map((realIdx) => {
                const clip = videoClips[realIdx];
                const isDragging = dragState?.itemType === 'video' && (dragState?.id === clip.id || dragState?.index === realIdx);
                const isSelected = activeClipId === clip.id || (!isGapClip(clip) && selectedSegmentId !== null && doesClipMatchSegment(clip, selectedSegmentId));
                if (!isDragging && !isSelected) {
                  const cStart = clip.start || 0;
                  const cEnd = clip.end || (cStart + 1);
                  if (cEnd < visibleRange.start || cStart > visibleRange.end) {
                    return null;
                  }
                }
                return renderVideoClip(clip, realIdx);
              })
            )}
          </div>
        );
      })}

      {/* Khmer AI Voice Tracks (Unlimited Voice Lanes) */}
      {Array.from({ length: Math.max(2, voiceRowCount || 2) }).map((_, rIdx) => {
        const trackKey = `voice_${rIdx}`;
        const isHidden = Boolean(hiddenTracks[trackKey] || (rIdx === 0 && hiddenTracks.voice));
        const isMuted = Boolean(mutedTracks?.[trackKey] || (rIdx === 0 && mutedTracks?.voice));
        const isDragOver = dragOverTrack === trackKey;
        const isNewLane = rIdx > highestUsedVoiceRow;
        const laneIndices = voiceLaneIndices.get(rIdx) || [];

        return (
          <div 
            key={`voice-lane-${rIdx}`}
            className={`track-lane voice-lane ${rIdx > 0 ? 'voice-lane-sub' : ''} ${isDragOver ? 'is-drag-over' : ''} ${isMuted ? 'is-track-muted' : ''}`}
            data-track-type="voice"
            data-track-row={rIdx}
            data-track-key={trackKey}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (dragOverTrack !== trackKey) {
                setDragOverTrack(trackKey);
              }
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget)) return;
              setDragOverTrack(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragOverTrack(null);
              const rect = e.currentTarget.getBoundingClientRect();
              const dropPixelX = Math.max(0, e.clientX - rect.left);
              const dropTime = Math.max(0, dropPixelX / pps);

              const textData = e.dataTransfer ? e.dataTransfer.getData("text/plain") : null;
              let dragData = null;
              try {
                const raw = e.dataTransfer ? e.dataTransfer.getData("application/json") : null;
                if (raw) dragData = JSON.parse(raw);
              } catch (_err) {}

              const fallback = window.__activeDraggedTimelineItem;
              const finalData = dragData || fallback;
              const finalId = textData || finalData?.clipId || finalData?.segId || finalData?.id;

              if (handleMoveVideoToTrack) {
                handleMoveVideoToTrack(finalId, trackKey, dropTime, finalData);
              }
            }}
            style={{ 
              width: totalWidth || '100%',
              minWidth: totalWidth || '100%',
              opacity: isHidden ? 0.2 : (isMuted ? 0.45 : 1), 
              pointerEvents: isHidden ? 'none' : 'auto',
              borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            {isMuted && (
              <span className="track-muted-badge">MUTED</span>
            )}
            {isDragOver && (
              <div className="track-drop-indicator-badge voice">
                <span>{isNewLane ? `Drop to create VOICE ${rIdx + 1}` : `Drop to place on VOICE ${rIdx + 1} (A${rIdx + 1})`}</span>
              </div>
            )}
            {(laneIndices.length === 0) ? (
              <span className="empty-lane-placeholder-text">VOICE {rIdx + 1} (Khmer AI Voice Track)</span>
            ) : (
              laneIndices.map((idx) => {
                const seg = scriptSegments[idx];
                const isDragging = (dragState?.itemType === 'audio' || dragState?.itemType === 'subtitle') && dragState?.index === idx;
                const isSelected = Boolean(
                  (activeVideoClip && doesClipMatchSegment(activeVideoClip, seg, seg.segmentId ?? seg.id ?? idx + 1)) ||
                  (selectedSegmentId !== null && selectedSegmentId !== undefined && (
                    (seg._uid && String(selectedSegmentId) === String(seg._uid)) || (seg.id !== undefined && seg.id !== null ? String(selectedSegmentId) === String(seg.id) : Number(selectedSegmentId) === idx)
                  )) ||
                  (selectedAudioId !== null && selectedAudioId !== undefined && (
                    (seg._uid && String(selectedAudioId) === String(seg._uid)) || (seg.id !== undefined && seg.id !== null ? String(selectedAudioId) === String(seg.id) : Number(selectedAudioId) === idx)
                  ))
                );

                if (!isDragging && !isSelected) {
                  const vStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
                    ? seg.audioStartSec
                    : ((typeof seg.startSec === 'number' && !isNaN(seg.startSec))
                      ? seg.startSec
                      : parseTimeToSeconds(seg.start, idx * 4));
                  const vEnd = ((seg.audioTrimmed || seg.userTrimmed) && typeof seg.audioEndSec === 'number') ? seg.audioEndSec : (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) ? seg.audioEndSec : vStart + 3.0);
                  if (vEnd < visibleRange.start || vStart > visibleRange.end) {
                    return null;
                  }
                }

                return renderVoiceSegment(seg, idx);
              })
            )}
          </div>
        );
      })}

      {/* Subtitles Tracks: shown when in Step 2 (Dubbing Mode & Script) or when subtitles exist */}
      {showSubtitles && Array.from({ length: subRowCount }).map((_, rIdx) => {
        const trackKey = `subs_${rIdx}`;
        const isHidden = Boolean(hiddenTracks[trackKey] || (rIdx === 0 && hiddenTracks.subs));
        const isDragOver = dragOverTrack === trackKey;
        const hasSubSegments = Boolean(scriptSegments && scriptSegments.length > 0);

        return (
          <div 
            key={`sub-lane-${rIdx}`}
            className={`track-lane subtitle-lane ${rIdx > 0 ? 'subtitle-lane-sub' : ''} ${isDragOver ? 'is-drag-over' : ''}`}
            data-track-type="subs"
            data-track-row={rIdx}
            data-track-key={trackKey}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (dragOverTrack !== trackKey) {
                setDragOverTrack(trackKey);
              }
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget)) return;
              setDragOverTrack(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragOverTrack(null);
              const rect = e.currentTarget.getBoundingClientRect();
              const dropPixelX = Math.max(0, e.clientX - rect.left);
              const dropTime = Math.max(0, dropPixelX / pps);

              const textData = e.dataTransfer ? e.dataTransfer.getData("text/plain") : null;
              let dragData = null;
              try {
                const raw = e.dataTransfer ? e.dataTransfer.getData("application/json") : null;
                if (raw) dragData = JSON.parse(raw);
              } catch (_err) {}

              const fallback = window.__activeDraggedTimelineItem;
              const finalData = dragData || fallback;
              const finalId = textData || finalData?.clipId || finalData?.segId || finalData?.id;

              if (handleMoveVideoToTrack) {
                handleMoveVideoToTrack(finalId, trackKey, dropTime, finalData);
              }
            }}
            style={{ 
              width: totalWidth || '100%',
              minWidth: totalWidth || '100%',
              opacity: isHidden ? 0.2 : 1, 
              pointerEvents: isHidden ? 'none' : 'auto',
              borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            {isDragOver && (
              <div className="track-drop-indicator-badge sub">
                <span>Drop to place on SUBTITLES {rIdx + 1} (T{rIdx + 1})</span>
              </div>
            )}
            {!hasSubSegments ? (
              <span className="empty-lane-placeholder-text">SUBTITLES {rIdx + 1}</span>
            ) : (
              (subLaneIndices.get(rIdx) || []).map((idx) => {
                const seg = scriptSegments[idx];
                const isDragging = (dragState?.itemType === 'audio' || dragState?.itemType === 'subtitle') && dragState?.index === idx;
                const isSelected = Boolean(
                  (activeVideoClip && doesClipMatchSegment(activeVideoClip, seg, seg.segmentId ?? seg.id ?? idx + 1)) ||
                  (selectedSegmentId !== null && selectedSegmentId !== undefined && (
                    (seg._uid && String(selectedSegmentId) === String(seg._uid)) || (seg.id !== undefined && seg.id !== null ? String(selectedSegmentId) === String(seg.id) : Number(selectedSegmentId) === idx)
                  )) ||
                  (selectedSubId !== null && selectedSubId !== undefined && (
                    (seg._uid && String(selectedSubId) === String(seg._uid)) || (seg.id !== undefined && seg.id !== null ? String(selectedSubId) === String(seg.id) : Number(selectedSubId) === idx)
                  ))
                );

                if (!isDragging && !isSelected) {
                  const sStart = (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) ? seg.startSec : parseTimeToSeconds(seg.start, idx * 4);
                  const sEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) ? seg.endSec : parseTimeToSeconds(seg.end, sStart + 3.0);
                  if (sEnd < visibleRange.start || sStart > visibleRange.end) {
                    return null;
                  }
                }

                return renderSubSegment(seg, idx);
              })
            )}
          </div>
        );
      })}

      {/* Clean BGM Track Lane (Height: 40px) */}
      {(() => {
        const isBgmMuted = Boolean(
          mutedTracks?.cleanBgm || (voiceSettings && typeof voiceSettings.duckingVolume === 'number' && voiceSettings.duckingVolume === 0)
        );
        const isCleanBgmReady = Boolean(!isCustomBgmActive && (isDemucsDone || bgmAudioUrl));
        const bgmPeaks = activeBgmPeaksKey ? decodedPeaks.get(activeBgmPeaksKey) : null;
        const bgmStatusLabel = isCustomBgmActive
          ? `🎵 CUSTOM BGM${voiceSettings?.customBgmName ? ` (${voiceSettings.customBgmName})` : ''}`
          : (isCleanBgmReady
              ? '🔇 CLEAN BGM • ✓ គ្មានសំឡេងចិន'
              : '🎬 ORIGINAL BGM (មិនទាន់បំបែក)');
        const bgmClass = isCustomBgmActive
          ? 'clean-bgm-block is-custom-bgm'
          : (isCleanBgmReady ? 'clean-bgm-block is-clean-bgm-ready' : 'clean-bgm-block is-clean-bgm-pending');

        return (
          <div 
            className={`track-lane clean-bgm-lane ${isBgmMuted ? 'is-track-muted' : ''}`}
            data-track-type="clean-bgm"
            style={{ 
              width: totalWidth || '100%',
              minWidth: totalWidth || '100%',
              height: 40,
              opacity: hiddenTracks?.cleanBgm ? 0.2 : (isBgmMuted ? 0.45 : 1), 
              pointerEvents: hiddenTracks?.cleanBgm ? 'none' : 'auto',
              borderBottom: '1px solid oklch(0.25 0.01 250)',
            }}
          >
            {isBgmMuted && (
              <span className="track-muted-badge">MUTED</span>
            )}
            {selectedVideo && totalDuration > 0 ? (
              <div
                className={bgmClass}
                style={{
                  left: 0,
                  width: Math.max(2, totalDuration * pps - 2),
                  top: 4,
                  height: 32,
                }}
                title={`${bgmStatusLabel} [0.0s - ${totalDuration.toFixed(1)}s]`}
              >
                {totalDuration * pps >= 32 && (
                  <div className="clip-label-line clean-bgm-label-sticky">
                    <span className="clip-label-text">{bgmStatusLabel}</span>
                  </div>
                )}
                <div className="clip-content-row clean-bgm-content-row">
                  <MemoCleanBgmWaveform
                    bgmPeaks={bgmPeaks}
                    color={isCustomBgmActive ? '#a78bfa' : (isCleanBgmReady ? '#34d399' : 'rgba(148, 163, 184, 0.55)')}
                    visibleStart={visibleRange.start}
                    visibleEnd={visibleRange.end}
                    totalDuration={totalDuration}
                    pps={pps}
                  />
                </div>
              </div>
            ) : (
              <span className="empty-lane-placeholder-text">CLEAN BGM (Background Music & SFX Track)</span>
            )}
          </div>
        );
      })()}
    </div>
  );
}

function areTimelineTracksCanvasPropsEqual(prev, next) {
  // Re-render whenever dragState updates (including live trim-left/trim-right currentStart/currentEnd)
  if (prev.dragState !== next.dragState) return false;

  // Re-render when play/pause toggles, or when clips, segments, or settings actually change
  if (prev.isPlaying !== next.isPlaying) return false;
  if (prev.isScrubbing !== next.isScrubbing || prev.videoRef !== next.videoRef) return false;

  // NOTE: currentTime, playheadX, and callback handlers are deliberately excluded here because
  // playhead position and timecode text are updated smoothly on hardware GPU via direct requestAnimationFrame
  // translate3d transforms. Bypassing React re-renders of 1,000+ timeline DOM elements keeps playback and scrubbing at pure 60fps!
  if (prev.videoClips !== next.videoClips) return false;
  if (prev.scriptSegments !== next.scriptSegments) return false;
  if (prev.segmentRows !== next.segmentRows) return false;
  if (prev.activeClipId !== next.activeClipId) return false;
  if (prev.selectedSegmentId !== next.selectedSegmentId) return false;
  if (prev.selectedClipKind !== next.selectedClipKind) return false;
  if (prev.selectedAudioId !== next.selectedAudioId) return false;
  if (prev.selectedSubId !== next.selectedSubId) return false;
  if (prev.videoThumbnails !== next.videoThumbnails) return false;
  if (prev.speakerRegistry !== next.speakerRegistry) return false;
  if (prev.dragOverTrack !== next.dragOverTrack) return false;
  if (prev.snapLineTime !== next.snapLineTime) return false;
  if (prev.pps !== next.pps) return false;
  if (prev.markers !== next.markers) return false;
  if (prev.totalDuration !== next.totalDuration) return false;
  if (prev.totalWidth !== next.totalWidth) return false;
  if (prev.hiddenTracks !== next.hiddenTracks) return false;
  if (prev.mutedTracks !== next.mutedTracks) return false;
  if (prev.voiceRowCount !== next.voiceRowCount) return false;
  if (prev.subRowCount !== next.subRowCount) return false;
  if (prev.videoRowCount !== next.videoRowCount) return false;
  if (prev.audioGenerated !== next.audioGenerated) return false;
  if (prev.voiceSettings !== next.voiceSettings) return false;
  if (prev.showSubtitles !== next.showSubtitles) return false;
  if (prev.framingKeyframes !== next.framingKeyframes) return false;
  if (prev.selectedVideo !== next.selectedVideo) return false;
  if (prev.seriesId !== next.seriesId || prev.episodeId !== next.episodeId) return false;
  if (prev.bgmAudioUrl !== next.bgmAudioUrl || prev.isDemucsDone !== next.isDemucsDone) return false;

  return true;
}

export default React.memo(TimelineTracksCanvas, areTimelineTracksCanvasPropsEqual);
