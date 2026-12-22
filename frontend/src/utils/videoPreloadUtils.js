/**
 * Next-episode video preloader & first-frame poster utilities for Studio Live Preview.
 *
 * Ensures switching episodes (manual or auto-next) never stalls on a black screen:
 * 1. Resolves the upcoming episode's video source cleanly.
 * 2. Performs a bounded byte-0 HTTP 206 range warm-up + optional detached first-frame
 *    poster capture once the current episode has painted frame 0 (idle or last 12s).
 * 3. Tears down detached probe elements immediately so zero HTTP sockets leak.
 */

export function resolveEpisodeRawVideoUrl(episode) {
  if (!episode || typeof episode !== 'object') return null;
  if (episode.video?.videoUrl) return episode.video.videoUrl;
  if (episode.videoFile) return episode.videoFile;
  if (episode.video?.videoId) {
    const vid = String(episode.video.videoId);
    return vid.startsWith('/') ? vid : `/uploads/${vid}`;
  }
  if (episode.sourceVideoPath) {
    const raw = String(episode.sourceVideoPath);
    if (raw.startsWith('/uploads/') || /^https?:\/\//i.test(raw)) return raw;
  }
  return null;
}

export function episodeHasVideo(episode) {
  if (!episode || typeof episode !== 'object') return false;
  if (episode.hasVideo) return true;
  if (resolveEpisodeRawVideoUrl(episode)) return true;
  if (episode.sourceVideoPath || episode.video?.videoPath) return true;
  if (episode.video && typeof episode.video === 'object' && Object.keys(episode.video).length > 0) {
    return true;
  }
  return false;
}

export function resolveNextAutoPlayEpisode({ episodes = [], currentEpisodeId = null } = {}) {
  if (!Array.isArray(episodes) || episodes.length < 2 || currentEpisodeId === null || currentEpisodeId === undefined) {
    return null;
  }
  const curIdx = episodes.findIndex((ep) => ep && String(ep.id) === String(currentEpisodeId));
  if (curIdx < 0 || curIdx + 1 >= episodes.length) return null;

  const remaining = episodes.slice(curIdx + 1);
  return remaining.find((ep) => episodeHasVideo(ep)) || remaining[0] || null;
}

export function resolveNextEpisodeVideoSource({ episodes = [], currentEpisodeId = null } = {}) {
  const nextEp = resolveNextAutoPlayEpisode({ episodes, currentEpisodeId });
  if (!nextEp?.id) return null;

  const rawVideoUrl = resolveEpisodeRawVideoUrl(nextEp);
  if (!rawVideoUrl) return null;

  return {
    episodeId: nextEp.id,
    rawVideoUrl,
    thumbnailUrl: nextEp.video?.thumbnailUrl || nextEp.thumbnailUrl || null,
  };
}

export function shouldPreloadNextEpisodeVideo({
  nextVideoUrl = null,
  currentVideoUrl = null,
  currentVideoReadyState = 0,
  currentTime = 0,
  duration = 0,
  isPlaying = false,
  isVideoSeeking = false,
  isVideoBuffering = false,
  leadWindowSec = 12,
} = {}) {
  if (!nextVideoUrl || typeof nextVideoUrl !== 'string') return false;
  if (currentVideoUrl && nextVideoUrl === currentVideoUrl) return false;
  if (currentVideoReadyState < 2 || isVideoSeeking || isVideoBuffering) return false;

  if (!isPlaying) return true;
  if (Number.isFinite(duration) && duration > 0 && Number.isFinite(currentTime)) {
    return (duration - currentTime) <= Math.max(2, Number(leadWindowSec) || 12);
  }
  return false;
}

export function captureVideoFrameDataUrl(video, { maxWidth = 640, quality = 0.78 } = {}) {
  if (!video || typeof document === 'undefined') return null;
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  try {
    const scale = video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
    const width = Math.max(2, Math.round(video.videoWidth * scale));
    const height = Math.max(2, Math.round(video.videoHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    return null;
  }
}

export class NextEpisodeVideoPreloader {
  constructor({
    maxPosters = 6,
    maxWarmed = 12,
    rangeBytes = 524288,
    probeTimeoutMs = 5000,
    fetchFn = null,
    createAbortControllerFn = null,
    createVideoElFn = null,
    captureFrameFn = null,
  } = {}) {
    this.maxPosters = Math.max(1, Number(maxPosters) || 6);
    this.maxWarmed = Math.max(2, Number(maxWarmed) || 12);
    this.rangeBytes = Math.max(65536, Number(rangeBytes) || 524288);
    this.probeTimeoutMs = Math.max(500, Number(probeTimeoutMs) || 5000);
    this.fetchFn = fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.createAbortControllerFn =
      createAbortControllerFn ||
      (typeof AbortController !== 'undefined' ? () => new AbortController() : null);
    this.createVideoElFn =
      createVideoElFn ||
      (typeof document !== 'undefined' && typeof document.createElement === 'function'
        ? () => document.createElement('video')
        : null);
    this.captureFrameFn = captureFrameFn || captureVideoFrameDataUrl;

    this.posters = new Map(); // resolvedUrl -> dataUrl (LRU)
    this.warmed = new Set(); // resolvedUrl (FIFO/LRU bounded)
    this.attemptedPosters = new Set(); // prevent infinite retry loops if poster capture fails
    this.activeUrl = null;
    this.activeController = null;
    this.activeProbeCleanup = null;
    this.generation = 0;
    this.destroyed = false;
  }

  getPoster(resolvedUrl) {
    if (!resolvedUrl || !this.posters.has(resolvedUrl)) return null;
    const dataUrl = this.posters.get(resolvedUrl);
    this.posters.delete(resolvedUrl);
    this.posters.set(resolvedUrl, dataUrl);
    return dataUrl;
  }

  rememberPoster(resolvedUrl, dataUrl) {
    if (!resolvedUrl || !dataUrl) return;
    if (this.posters.has(resolvedUrl)) {
      this.posters.delete(resolvedUrl);
    }
    this.posters.set(resolvedUrl, dataUrl);
    while (this.posters.size > this.maxPosters) {
      const oldestKey = this.posters.keys().next().value;
      if (oldestKey === undefined) break;
      this.posters.delete(oldestKey);
    }
  }

  _markWarmed(resolvedUrl) {
    if (this.warmed.has(resolvedUrl)) {
      this.warmed.delete(resolvedUrl);
    }
    this.warmed.add(resolvedUrl);
    while (this.warmed.size > this.maxWarmed) {
      const oldest = this.warmed.values().next().value;
      if (oldest === undefined) break;
      this.warmed.delete(oldest);
    }
  }

  _markPosterAttempted(resolvedUrl) {
    if (this.attemptedPosters.has(resolvedUrl)) {
      this.attemptedPosters.delete(resolvedUrl);
    }
    this.attemptedPosters.add(resolvedUrl);
    while (this.attemptedPosters.size > this.maxWarmed) {
      const oldest = this.attemptedPosters.values().next().value;
      if (oldest === undefined) break;
      this.attemptedPosters.delete(oldest);
    }
  }

  _captureDetachedFirstFrame(resolvedUrl, gen) {
    if (!this.createVideoElFn || this.destroyed || this.generation !== gen || this.posters.has(resolvedUrl) || this.attemptedPosters.has(resolvedUrl)) {
      return;
    }
    this._markPosterAttempted(resolvedUrl);
    const probeVideo = this.createVideoElFn();
    if (!probeVideo) return;

    let done = false;
    let timerId = null;

    const cleanup = () => {
      if (done) return;
      done = true;
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      probeVideo.removeEventListener('loadeddata', onLoadedData);
      probeVideo.removeEventListener('error', cleanup);
      try {
        probeVideo.pause();
        probeVideo.removeAttribute('src');
        probeVideo.load();
      } catch {
        // Ignore teardown errors on detached elements
      }
      if (this.activeProbeCleanup === cleanup) {
        this.activeProbeCleanup = null;
      }
    };

    const onLoadedData = () => {
      if (!this.destroyed && this.generation === gen) {
        const poster = this.captureFrameFn(probeVideo);
        if (poster) {
          this.rememberPoster(resolvedUrl, poster);
        }
      }
      cleanup();
    };

    this.activeProbeCleanup = cleanup;
    probeVideo.muted = true;
    probeVideo.playsInline = true;
    probeVideo.preload = 'auto';
    probeVideo.crossOrigin = 'anonymous';
    probeVideo.addEventListener('loadeddata', onLoadedData, { once: true });
    probeVideo.addEventListener('error', cleanup, { once: true });
    timerId = setTimeout(cleanup, this.probeTimeoutMs);
    probeVideo.setAttribute('src', resolvedUrl);
    try {
      probeVideo.load();
    } catch {
      cleanup();
    }
  }

  warm(resolvedUrl, { capturePoster = true } = {}) {
    if (this.destroyed || !resolvedUrl || typeof resolvedUrl !== 'string') return null;
    if (this.warmed.has(resolvedUrl) && (!capturePoster || this.posters.has(resolvedUrl) || this.attemptedPosters.has(resolvedUrl))) {
      return Promise.resolve(true);
    }
    if (this.activeUrl === resolvedUrl && this.activeController) {
      return null;
    }

    this.abort();
    const gen = ++this.generation;
    this.activeUrl = resolvedUrl;
    const controller = this.createAbortControllerFn ? this.createAbortControllerFn() : null;
    this.activeController = controller;

    if (!this.fetchFn) {
      if (capturePoster) this._captureDetachedFirstFrame(resolvedUrl, gen);
      return Promise.resolve(false);
    }

    const rangeHeader = `bytes=0-${this.rangeBytes - 1}`;
    const opts = {
      headers: { Range: rangeHeader },
      ...(controller ? { signal: controller.signal } : {}),
    };

    return Promise.resolve()
      .then(() => this.fetchFn(resolvedUrl, opts))
      .then(async (res) => {
        if (!res || !res.ok) return false;
        if (res.body && typeof res.body.cancel === 'function') {
          try {
            await res.body.cancel();
          } catch {
            // Ignore stream cancel errors
          }
        }
        if (this.destroyed || this.generation !== gen) return false;
        this._markWarmed(resolvedUrl);
        if (capturePoster && !this.posters.has(resolvedUrl) && !this.attemptedPosters.has(resolvedUrl)) {
          this._captureDetachedFirstFrame(resolvedUrl, gen);
        }
        return true;
      })
      .catch(() => false)
      .finally(() => {
        if (this.activeController === controller) {
          this.activeController = null;
          this.activeUrl = null;
        }
      });
  }

  abort() {
    this.generation += 1;
    if (this.activeController) {
      try {
        this.activeController.abort();
      } catch {
        // Ignore abort errors
      }
      this.activeController = null;
    }
    if (typeof this.activeProbeCleanup === 'function') {
      this.activeProbeCleanup();
      this.activeProbeCleanup = null;
    }
    this.activeUrl = null;
  }

  destroy() {
    this.destroyed = true;
    this.abort();
    this.posters.clear();
    this.warmed.clear();
    this.attemptedPosters.clear();
  }
}
