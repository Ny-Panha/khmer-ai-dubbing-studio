/**
 * Video Media Management, Splitting, Series Sync & FFmpeg Rendering API
 * DragonDub AI Studio - Frontend Services
 */

import { parseResponseJson, notifyBackendOffline, notifyBackendOnline, fetchInteractiveApi } from './client.js';

/**
 * Extract genuine media metadata via FFprobe
 * @param {string} videoId 
 */
export async function fetchVideoMetadata(videoId) {
  const res = await fetch('/api/video-metadata', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoId }),
  });
  const data = await parseResponseJson(res, 'Failed to extract video metadata');
  return data.metadata;
}

/**
 * Extract genuine keyframe thumbnails for timeline filmstrips
 * @param {string} videoId
 * @param {number} duration
 */
export async function fetchVideoThumbnails(videoId, duration = 30, signal) {
  try {
    const res = await fetch('/api/video-thumbnails', {
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId, duration }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data.success && Array.isArray(data.thumbnails)) {
      return data.thumbnails.map(t => (typeof t === 'string' ? t : t.url));
    }
  } catch (err) {
    if (signal?.aborted) return null;
    console.warn('Backend video thumbnails fetch notice:', err.message);
  }
  return null;
}

/**
 * Upload video file to server with client validation
 * @param {File} file 
 * @param {Object} [options] - { seriesId, episodeId }
 */
export async function uploadVideoFile(file, options = {}) {
  if (!file) {
    throw new Error('Please select a video file.');
  }

  // Validate file type
  const validExtensions = ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v', '.ts', '.flv', '.wmv'];
  const dotIdx = file.name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? file.name.substring(dotIdx).toLowerCase() : '';
  if (!file.type.startsWith('video/') && !validExtensions.includes(ext)) {
    throw new Error(`Unsupported file type (${ext || file.type || 'unknown'}). Please select a valid video file (MP4, MOV, MKV, WEBM, AVI, M4V, TS, FLV, WMV).`);
  }

  // Unlimited Video Size Support (up to 25 GB)
  const maxBytes = 25 * 1024 * 1024 * 1024;
  if (file.size > maxBytes) {
    throw new Error(`File is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Maximum limit is 25 GB.`);
  }

  // Support both object: uploadVideoFile(file, { seriesId, episodeId })
  // and legacy positional arguments: uploadVideoFile(file, seriesId, episodeId)
  const opts = (typeof options === 'string' || arguments.length > 2)
    ? { seriesId: arguments[1], episodeId: arguments[2] }
    : (options || {});

  const cleanOriginalName = file.name;
  const displayTitle = (opts.displayTitle || cleanOriginalName.replace(/\.[^/.]+$/, '')).trim();

  const formData = new FormData();
  formData.append('video', file, cleanOriginalName);
  formData.append('originalFilename', cleanOriginalName);
  formData.append('displayTitle', displayTitle);
  if (opts.seriesId) formData.append('seriesId', opts.seriesId);
  if (opts.episodeId) formData.append('episodeId', opts.episodeId);
  if (opts.projectName) formData.append('projectName', opts.projectName);

  const res = await fetch('/api/upload', {
    method: 'POST',
    body: formData,
  });

  const data = await parseResponseJson(res, 'Video upload failed');

  const decodedFileName = data.originalFilename || data.fileName || cleanOriginalName;
  const finalDisplayTitle = data.displayTitle || displayTitle || decodedFileName.replace(/\.[^/.]+$/, '');

  return {
    videoId: data.videoId || data.file?.filename,
    videoUrl: data.videoUrl || data.file?.url,
    videoPath: data.videoPath || data.file?.path,
    fileName: cleanOriginalName || decodedFileName,
    originalFilename: cleanOriginalName || decodedFileName,
    displayTitle: finalDisplayTitle,
    storageFilename: data.storageFilename || data.fileName,
    size: data.size || (file.size / (1024 * 1024)).toFixed(1) + ' MB',
    sizeBytes: data.sizeBytes || file.size,
    seriesId: data.seriesId || opts.seriesId || null,
    episodeId: data.episodeId || opts.episodeId || null,
    uploadedAt: Date.now(),
  };
}

/**
 * Auto-Split a long video into episodes
 */
export async function splitVideoEpisodesApi({
  videoId,
  videoPath,
  sourceVideoPath,
  seriesId,
  episodeId,
  durationMinutes,
  chunkDurationMinutes,
  durationSeconds,
  episodeCount,
  replaceEpisodes = false,
}) {
  const actualRef = videoId || videoPath || sourceVideoPath;
  const parsedMin = (durationMinutes !== undefined && durationMinutes !== null && durationMinutes !== '')
    ? Number(durationMinutes)
    : ((chunkDurationMinutes !== undefined && chunkDurationMinutes !== null && chunkDurationMinutes !== '') ? Number(chunkDurationMinutes) : undefined);
  const parsedSec = (durationSeconds !== undefined && durationSeconds !== null && durationSeconds !== '')
    ? Number(durationSeconds)
    : undefined;
  const parsedCount = (episodeCount !== undefined && episodeCount !== null && episodeCount !== '')
    ? Number(episodeCount)
    : undefined;

  const res = await fetch('/api/split-video-episodes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoId: actualRef,
      videoPath: videoPath || sourceVideoPath || actualRef,
      seriesId,
      episodeId,
      durationMinutes: parsedMin,
      durationSeconds: parsedSec,
      episodeCount: parsedCount,
      replaceEpisodes: Boolean(replaceEpisodes),
    }),
  });
  return await parseResponseJson(res, 'Failed to auto-split video into episodes');
}

/**
 * Synchronize series state with backend server
 * @param {Object} series
 */
const inFlightSeriesSyncs = new Map();
const recentSeriesSyncs = new Map();

export async function syncSeriesApi(series) {
  if (!series?.id) return { success: false };
  try {
    const body = JSON.stringify({ series });
    const seriesId = String(series.id);
    let seriesRequests = inFlightSeriesSyncs.get(seriesId);
    const existing = seriesRequests?.get(body);
    if (existing) return await existing;

    const recent = recentSeriesSyncs.get(seriesId);
    if (recent && recent.expiresAt > Date.now() && recent.body === body) {
      return { success: true };
    }

    const request = (async () => {
      const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body,
      });
      if (res.status === 502 || !res.ok) {
        notifyBackendOffline();
      } else {
        notifyBackendOnline();
      }
      const data = await parseResponseJson(res, `Failed to sync series ${seriesId}`);
      if (res.ok && data?.success !== false && body.length <= 1_000_000) {
        const cached = { body, expiresAt: Date.now() + 2000 };
        recentSeriesSyncs.set(seriesId, cached);
        setTimeout(() => {
          if (recentSeriesSyncs.get(seriesId) === cached) recentSeriesSyncs.delete(seriesId);
        }, 2000);
      }
      return data;
    })();

    if (!seriesRequests) {
      seriesRequests = new Map();
      inFlightSeriesSyncs.set(seriesId, seriesRequests);
    }
    seriesRequests.set(body, request);
    try {
      return await request;
    } finally {
      if (seriesRequests.get(body) === request) seriesRequests.delete(body);
      if (seriesRequests.size === 0 && inFlightSeriesSyncs.get(seriesId) === seriesRequests) {
        inFlightSeriesSyncs.delete(seriesId);
      }
    }
  } catch (err) {
    if (/ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  }
}

/**
 * Rename a series title AND its physical directory under backend/uploads/projects/<newName>
 * @param {string} seriesId
 * @param {string} title
 */
export async function renameSeriesApi(seriesId, title) {
  if (!seriesId || !title) return { success: false, error: 'seriesId and title are required' };
  try {
    const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/rename`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    });
    return await parseResponseJson(res, `Failed to rename series ${seriesId}`);
  } catch (err) {
    if (/ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  }
}

/**
 * Delete an entire series from backend
 * @param {string} seriesId
 */
export async function deleteSeriesApi(seriesId) {
  if (!seriesId) return { success: false };
  try {
    const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}`, {
      method: 'DELETE',
    });
    return await parseResponseJson(res, `Failed to delete series ${seriesId}`);
  } catch (err) {
    if (/ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  }
}

/**
 * Delete an episode from a series on backend
 * @param {string} seriesId
 * @param {string} episodeId
 */
export async function deleteEpisodeApi(seriesId, episodeId) {
  if (!seriesId || !episodeId) return { success: false };
  try {
    const res = await fetch(`/api/series/${seriesId}/episodes/${episodeId}`, {
      method: 'DELETE',
    });
    return await parseResponseJson(res, `Failed to delete episode ${episodeId}`);
  } catch (err) {
    if (/ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  }
}

/** Persist a track delete, clip/segment patch, or an undo/redo timeline snapshot to episode-data.json & series.json. */
export async function persistTimelineOperationApi({ seriesId, episodeId, keepalive = false, ...operation }) {
  if (!seriesId || !episodeId) return { success: false };
  try {
    const body = JSON.stringify(operation);
    // Browsers reject fetch({ keepalive: true }) above 64 KiB; enable keepalive when payload is compact.
    const canKeepalive = Boolean(keepalive) && body.length < 60000;
    const res = await fetchInteractiveApi(`/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/timeline`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      ...(canKeepalive ? { keepalive: true } : {}),
    });
    if (res.status === 502 || !res.ok) notifyBackendOffline();
    else notifyBackendOnline();
    return await parseResponseJson(res, `Failed to persist timeline for episode ${episodeId}`);
  } catch (err) {
    if (/ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  }
}

/**
 * Render complete video with FFmpeg, burning subtitles and blending audio
 */
export async function renderVideoApi({
  videoId,
  projectName,
  seriesId,
  episodeId,
  segments = [],
  videoClips = [],
  fullAudioPath,
  duckingVolume = 0.15,
  bgVolume = null,
  khmerVolume = 1.3,
  exactBgVolume = false,
  enableDemucs = false,
  separationPreset = null,
  cleanBgmMode = null,
  fightSfxOnly = false,
  enableCustomBgm = false,
  customBgmPath = null,
  customBgmUrl = null,
  burnSubtitles = true,
  subtitleColor = 'white',
  subtitleSize = 'medium',
  subtitleStyle = 'banner',
  aspectRatio = null,
  verticalStyle = 'pad',
  sourceDimensions = null,
  subtitleOptions = {},
  voiceId = 'km-KH-PisethNeural',
  speed = 'normal',
  speakerMap = {},
  antiTheft = null,
  logoSettings = null,
  cornerMask = null,
  sponsorSettings = null,
  videoAdSettings = null,
  youtubeTransform = null,
  videoTitle = null,
}) {
  let effectiveAspectRatio = aspectRatio;
  if (!effectiveAspectRatio) {
    const w = Number(sourceDimensions?.width) || 0;
    const h = Number(sourceDimensions?.height) || 0;
    if (w && h) {
      effectiveAspectRatio = h > w ? '9:16' : (w > h ? '16:9' : '1:1');
    } else {
      console.warn('[renderVideoApi] Source video metadata genuinely missing dimensions, falling back to 16:9 last-resort.');
      effectiveAspectRatio = '16:9';
    }
  }

  const res = await fetch('/api/render-video', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoId,
      projectName,
      videoTitle,
      seriesId,
      episodeId,
      segments,
      videoClips,
      fullAudioPath,
      duckingVolume,
      ...(bgVolume !== null && bgVolume !== undefined ? { bgVolume } : {}),
      khmerVolume,
      exactBgVolume: Boolean(exactBgVolume),
      enableDemucs: Boolean(enableDemucs),
      ...(separationPreset ? { separationPreset } : {}),
      ...(cleanBgmMode ? { cleanBgmMode } : {}),
      fightSfxOnly: Boolean(fightSfxOnly),
      enableCustomBgm: Boolean(enableCustomBgm),
      customBgmPath: customBgmPath || null,
      customBgmUrl: customBgmUrl || null,
      burnSubtitles,
      subtitleColor,
      subtitleSize,
      subtitleStyle,
      aspectRatio: effectiveAspectRatio,
      verticalStyle: verticalStyle || 'pad',
      subtitleOptions: {
        ...subtitleOptions,
        aspectRatio: effectiveAspectRatio,
        verticalStyle: verticalStyle || 'pad',
      },
      voiceId,
      speed,
      speakerMap,
      antiTheft,
      logoSettings,
      cornerMask,
      sponsorSettings,
      videoAdSettings,
      youtubeTransform,
    }),
  });

  return await parseResponseJson(res, 'Failed to render video with FFmpeg');
}

/**
 * Safely reset an episode's generated script or voice state on backend.
 * @param {Object} options - { seriesId, episodeId, resetType: 'script' | 'voice' }
 */
export async function resetEpisodeStateApi({ seriesId, episodeId, resetType = 'script' }) {
  if (!seriesId || !episodeId) {
    throw new Error('seriesId and episodeId are required for episode reset');
  }
  const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resetType }),
  });
  return await parseResponseJson(res, `Failed to reset episode ${resetType}`);
}

export async function fetchGlobalVideoEditSettingsApi() {
  try {
    const res = await fetch('/api/video-edit-settings');
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.success) return null;
    return {
      initialized: Boolean(data.initialized && data.settings),
      settings: data.settings || null,
      updatedAt: Number(data.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

export async function saveGlobalVideoEditSettingsApi(settings, updatedAt = Date.now()) {
  const res = await fetch('/api/video-edit-settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings, updatedAt }),
  });
  return await parseResponseJson(res, 'Failed to save global video edit settings');
}

export async function applyScopedVideoEditSettingsApi({
  seriesId,
  episodeId = null,
  scope = 'folder',
  settings,
  updatedAt = Date.now(),
}) {
  if (scope === 'global' && !seriesId) {
    return saveGlobalVideoEditSettingsApi(settings, updatedAt);
  }
  const targetSeriesId = seriesId || '_global';
  const res = await fetch(`/api/series/${encodeURIComponent(targetSeriesId)}/video-edit-settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ episodeId, scope, settings, updatedAt }),
  });
  return await parseResponseJson(res, 'Failed to apply video edit settings');
}

export async function saveSeriesOcrRegionApi({ seriesId, ocrRegion }) {
  if (!seriesId) return { success: false, error: 'seriesId is required' };
  const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/ocr-region`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ocrRegion: ocrRegion || null }),
  });
  return await parseResponseJson(res, 'Failed to save OCR Zone');
}

export async function saveSeriesTranslationProviderApi({ seriesId, translationProvider }) {
  if (!seriesId) return { success: false, error: 'seriesId is required' };
  const res = await fetch(`/api/series/${encodeURIComponent(seriesId)}/translation-provider`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ translationProvider }),
  });
  return await parseResponseJson(res, 'Failed to save translation provider');
}


