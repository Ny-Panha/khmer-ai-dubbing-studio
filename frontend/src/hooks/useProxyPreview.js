import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const PROXY_AUDIO_FIELDS = [
  'id', 'segmentId', 'audioPath', 'audioUrl', 'audioStartSec', 'startSec', 'startSeconds', 'start',
  'endSec', 'endSeconds', 'audioEndSec', 'audioDurationSec', 'baseAudioDurationSec',
  'rawAudioDurationSec', 'naturalAudioDuration', 'finalAudioDuration', 'duration', 'audioOffset',
  'audioTrimmed', 'userTrimmed', 'speed', 'appliedSpeed', 'audioFileSpeed', 'isMuted', 'muted',
  'trackRow', 'khmerText', 'deliveryType', 'audioEffect', 'effectConfig',
  'skipTts', 'skipTTS', 'keepOriginal', 'ttsStatus', 'status',
  'chineseText', 'originalChineseText', 'textZh', 'originalText', 'original', 'chinese', 'spokenAudioText',
  'sourceStartSec', 'sourceEndSec', 'userAdded', 'manualTextOverridden', 'translationSource',
  'isGap', 'kind', 'type',
];

export const PROXY_EDIT_DEBOUNCE_MS = 2000;

const proxyCache = new Map(); // sourceKey -> { spec, epoch, body, value }

function pick(obj, fields) {
  return Object.fromEntries(fields.filter(key => obj[key] != null).map(key => [key, obj[key]]));
}

export function resolveProxyPreviewEndpoint({ active, seriesId, episodeId, videoUrl } = {}) {
  if (!active || !seriesId || !episodeId || !videoUrl) return null;
  return '/api/series/' + encodeURIComponent(seriesId) + '/episodes/' + encodeURIComponent(episodeId) + '/proxy-preview';
}

export function shouldDeferProxyPreviewRequest(videoRef = null) {
  const isPlayingLive = typeof window !== 'undefined' && Boolean(window.__timelineIsPlaying);
  if (isPlayingLive || (videoRef?.current && !videoRef.current.paused)) {
    return true;
  }
  return false;
}

export function buildProxyPreviewBody(videoUrl, clips, segments, settings, aspectRatio, logo, stem, framing, keyframes) {
  return JSON.stringify({
    videoUrl,
    clips: (clips || [])
      .filter(c => c && Number.isFinite(c.start) && Number.isFinite(c.end) && c.start >= 0 && c.end > c.start)
      .map(c => pick(c, ['start', 'end', 'sourceStart', 'sourceEnd', 'isMuted', 'userMuted', 'isDialogue'])),
    segments: (segments || []).map(v => {
      const audio = pick(v, PROXY_AUDIO_FIELDS);
      if (!audio.audioPath && !audio.audioUrl && v.audioFile) audio.audioFile = v.audioFile;
      return audio;
    }),
    settings: { ...settings, aspectRatio },
    editSignature: { logo, stem, framing, keyframes },
  });
}

// Pin the source AND its audio/mapping status together for a playback session.
export function selectProxyPlaybackSnapshot(previous, candidate, playing) {
  return playing && previous?.sourceKey === candidate.sourceKey && previous?.base === candidate.base
    ? previous : candidate;
}

export function useProxyPreview({ seriesId, episodeId, videoUrl, clips, segments, settings, logo, framing, keyframes, aspectRatio, stem, active, videoRef }) {
  const [result, setResult] = useState(null);
  const [epoch, setEpoch] = useState(0);
  const publishedRef = useRef(null);
  const sourceKey = JSON.stringify([seriesId, episodeId, videoUrl]);
  const lastObservedSourceKeyRef = useRef(null);

  const invalidate = useCallback(() => {
    proxyCache.delete(sourceKey);
    setEpoch(n => n + 1);
  }, [sourceKey]);
  const base = resolveProxyPreviewEndpoint({ active, seriesId, episodeId, videoUrl });
  const spec = useMemo(
    () => ({ videoUrl, clips, segments, settings, logo, framing, keyframes, aspectRatio, stem }),
    [videoUrl, clips, segments, settings, logo, framing, keyframes, aspectRatio, stem]
  );
  const specRef = useRef(spec);
  specRef.current = spec;

  useEffect(() => {
    // Guarantee ZERO background /proxy-preview POST/GET requests when not in Proxy Preview mode
    if (!base) return undefined;
    const firstCheckForSource = lastObservedSourceKeyRef.current !== sourceKey;
    lastObservedSourceKeyRef.current = sourceKey;
    const controller = new AbortController();
    let timer;
    let builtBody = null;
    const getBody = () => {
      if (builtBody === null) {
        const s = specRef.current;
        builtBody = buildProxyPreviewBody(s.videoUrl, s.clips, s.segments, s.settings, s.aspectRatio, s.logo, s.stem, s.framing, s.keyframes);
      }
      return builtBody;
    };
    async function check(revision) {
      try {
        const isPlayingLive = typeof window !== 'undefined' && Boolean(window.__timelineIsPlaying);
        if (isPlayingLive || (videoRef?.current && !videoRef.current.paused)) {
          timer = setTimeout(() => check(revision), revision ? 12000 : 3000);
          return;
        }
        const body = revision ? null : getBody();
        const response = await fetch(revision ? base + '?revision=' + encodeURIComponent(revision) : base, {
          method: revision ? 'GET' : 'POST', cache: 'no-store', signal: controller.signal,
          ...(revision ? {} : { headers: { 'Content-Type': 'application/json' }, body }),
        });
        const value = await response.json();
        if (!response.ok) throw new Error(value.error || 'Proxy unavailable');
        if (controller.signal.aborted) return;
        const entryBody = getBody();
        if (value?.state === 'fresh' && value?.url) {
          proxyCache.delete(sourceKey);
          proxyCache.set(sourceKey, { spec, epoch, body: entryBody, value });
          if (proxyCache.size > 8) proxyCache.delete(proxyCache.keys().next().value);
        }
        setResult(prev => prev?.base === base && prev.spec === spec && prev.epoch === epoch &&
          JSON.stringify(prev.value) === JSON.stringify(value) ? prev : { base, sourceKey, spec, epoch, value });

        // While queued or rendering, keep polling GET with revision (relax during active live playback to free CPU)
        if (value.state === 'queued' || value.state === 'rendering') {
          const rev = value.revision || revision;
          const playingNow = shouldDeferProxyPreviewRequest(videoRef);
          timer = setTimeout(() => check(rev), playingNow ? 6000 : 1200);
          return;
        }

        // Fresh or superseded: recheck every 5000ms (relax to 12000ms during active playback)
        if (value.state === 'fresh' || value.state === 'superseded') {
          const playingNow = shouldDeferProxyPreviewRequest(videoRef);
          timer = setTimeout(() => check(value.revision || revision), playingNow ? 12000 : 5000);
          return;
        }

        // Stale or error: wait before re-submitting POST (never spam FFmpeg)
        const retryDelay = value.state === 'error' ? 15000 : PROXY_EDIT_DEBOUNCE_MS;
        timer = setTimeout(() => check(null), retryDelay);
      } catch (error) {
        if (controller.signal.aborted) return;
        setResult({ base, sourceKey, spec, epoch, value: { state: 'error', error: error.message } });
        timer = setTimeout(() => check(null), 15000);
      }
    }
    const cached = proxyCache.get(sourceKey);
    const cachedRevision = cached?.epoch === epoch && cached.spec === spec ? cached.value?.revision : null;
    // Always enforce >= 2000ms edit debounce so rapid dragging/tweaking never spams FFmpeg renders
    const delay = cachedRevision ? 2500 : (firstCheckForSource ? PROXY_EDIT_DEBOUNCE_MS : Math.max(PROXY_EDIT_DEBOUNCE_MS, 2500));
    timer = setTimeout(() => check(cachedRevision || null), delay);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [base, sourceKey, spec, epoch, videoRef]);

  const cachedEntry = proxyCache.get(sourceKey);
  const value = result?.sourceKey === sourceKey && result.base === base
    ? (result.spec === spec && result.epoch === epoch ? result.value : { state: 'queued', queuedSeconds: 0 })
    : (cachedEntry && cachedEntry.epoch === epoch && cachedEntry.spec === spec ? cachedEntry.value : null);
  // An outdated proxy is not a valid live source after an edit; use the raw
  // preview until the requested revision is fresh. While playing, keep the
  // entire previous snapshot rather than mixing old video and new audio mode.
  const effectiveProxyUrl = base && value?.state === 'fresh' ? value.url : null;
  const media = useMemo(() => effectiveProxyUrl
    ? { outputVideoUrl: effectiveProxyUrl, aspectRatio, isProxyPreview: true } : null, [effectiveProxyUrl, aspectRatio]);
  const playing = Boolean(videoRef?.current && !videoRef.current.paused && !videoRef.current.ended);
  const snapshot = selectProxyPlaybackSnapshot(publishedRef.current, { sourceKey, base, value: base ? value : null, media }, playing);
  publishedRef.current = snapshot;
  return { value: snapshot.value, media: snapshot.media, invalidate };
}
