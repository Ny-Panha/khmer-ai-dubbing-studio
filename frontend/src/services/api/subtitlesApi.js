/**
 * Subtitles Import (.srt / .json) & Timeline Audio Sync API
 * DragonDub AI Studio - Frontend Services
 */

import { parseResponseJson, notifyBackendOffline, notifyBackendOnline, fetchInteractiveApi } from './client.js';

const inFlightSyncControllers = new Map();

function getSyncScopeKey(projectName, episodeId, seriesId) {
  return `${seriesId || projectName || 'default'}::${episodeId || 'single'}`;
}

/**
 * Fast Re-sync of Timeline Audio positions without re-generating TTS.
 * Latest-wins per episode: aborts any superseded in-flight sync so rapid clip edits
 * never clog the browser HTTP/1.1 connection pool or starve interactive TTS switches.
 * @param {Array} segments 
 * @param {string} [projectName]
 * @param {string} [videoId]
 * @param {string} [episodeId]
 * @param {string} [seriesId]
 */
export async function syncTimelineAudioApi(segments, projectName, videoId, episodeId = null, seriesId = null) {
  const scopeKey = getSyncScopeKey(projectName, episodeId, seriesId);
  const prevController = inFlightSyncControllers.get(scopeKey);
  if (prevController) {
    try { prevController.abort(); } catch (_) {}
  }
  const controller = new AbortController();
  inFlightSyncControllers.set(scopeKey, controller);

  try {
    const res = await fetch('/api/sync-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments, projectName, videoId, episodeId, seriesId }),
      signal: controller.signal,
    });
    const data = await parseResponseJson(res, 'Failed to re-sync timeline audio');
    notifyBackendOnline();
    return data;
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError') {
      return { success: true, superseded: true, fullAudioUrl: null };
    }
    if (err.status === 502 || /ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
  } finally {
    if (inFlightSyncControllers.get(scopeKey) === controller) {
      inFlightSyncControllers.delete(scopeKey);
    }
  }
}

/**
 * STEP 4: Import Subtitles (.srt / .json)
 */
export async function importSubtitlesApi({
  fileContent,
  fileType = 'srt',
  seriesId,
  episodeId,
  defaultGender = 'male',
  apiKey,
  force = false,
  confirmed = false,
  importMode = 'auto',
  skipTranslation = false,
  subtitleLanguage = 'auto',
  translationProvider = 'auto',
  genderCsvContent = null,
}) {
  const res = await fetch('/api/dubbing/import-subtitles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileContent,
      fileType,
      seriesId,
      episodeId,
      defaultGender,
      apiKey,
      force,
      confirmed,
      importMode,
      skipTranslation,
      subtitleLanguage,
      translationProvider,
      ...(genderCsvContent ? { genderCsvContent } : {}),
    }),
  });
  return await parseResponseJson(res, 'Failed to import subtitles');
}

/**
 * Import a single full-movie .srt file and auto-split + shift timestamps across episodes
 */
export async function importFullSrtSplitApi({
  fileContent,
  seriesId,
  episodeIds = null,
  defaultGender = 'male',
  importMode = 'auto',
  subtitleLanguage = 'auto',
  translationProvider = 'auto',
  genderCsvContent = null,
}) {
  const res = await fetch('/api/dubbing/import-full-srt-split', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileContent,
      seriesId,
      episodeIds,
      defaultGender,
      importMode,
      subtitleLanguage,
      translationProvider,
      ...(genderCsvContent ? { genderCsvContent } : {}),
    }),
  });
  return await parseResponseJson(res, 'Failed to split and import full SRT');
}

/**
 * Import a gender/voice CSV file (cue, start, end, gender, voice, confidence, khmer_text)
 * and auto-split + apply female/male voices across episodes.
 */
export async function importGenderCsvApi({
  fileContent,
  seriesId,
  episodeIds = null,
  defaultGender = 'male',
  autoExpandFullCsv = true,
  srtContent = null,
}) {
  const res = await fetch('/api/dubbing/import-gender-csv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fileContent,
      seriesId,
      episodeIds,
      defaultGender,
      autoExpandFullCsv,
      ...(srtContent ? { srtContent } : {}),
    }),
  });
  return await parseResponseJson(res, 'Failed to import gender CSV');
}

/**
 * Auto-translate an extracted Chinese .SRT (10-Step ocr_ready) episode via OpenAI GPT or Gemini
 */
export async function translateOcrEpisodeApi({
  seriesId,
  episodeId,
  translationProvider = 'auto',
  apiKey,
  modelName,
  narratorGender,
  genre,
  customPrompt,
}) {
  const res = await fetch('/api/scripts/translate-ocr-episode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      seriesId,
      episodeId,
      translationProvider,
      apiKey,
      modelName,
      narratorGender,
      genre,
      customPrompt,
    }),
  });
  return await parseResponseJson(res, 'Failed to auto-translate episode subtitles');
}

/**
 * ChatGPT 1-Click SRT Bridge — Save translated Khmer segments directly (0 Gemini API calls)
 */
export async function applyBridgeScriptApi({
  seriesId,
  episodeId,
  segments,
  sourceMode = 'episode',
  defaultGender = 'male',
}) {
  const res = await fetch('/api/dubbing/apply-bridge-script', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      seriesId,
      episodeId,
      segments,
      sourceMode,
      defaultGender,
    }),
  });
  return await parseResponseJson(res, 'Failed to apply ChatGPT Bridge script');
}

/**
 * Parse a download filename from an HTTP Content-Disposition header.
 * Supports RFC 5987 (`filename*=UTF-8''...`) and quoted/unquoted `filename=...`.
 */
export function parseContentDispositionFilename(contentDisposition, fallbackName = 'all_episodes_zh.srt') {
  if (!contentDisposition || typeof contentDisposition !== 'string') {
    return fallbackName;
  }
  const utf8Match = contentDisposition.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
      const clean = decoded.replace(/[/\\]+/g, '_').trim();
      if (clean) return clean;
    } catch (_) {
      // fall through to standard filename=
    }
  }
  const stdMatch = contentDisposition.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
  const raw = (stdMatch && (stdMatch[1] || stdMatch[2])) || '';
  const clean = raw.trim().replace(/^["']|["']$/g, '').replace(/[/\\]+/g, '_').trim();
  return clean || fallbackName;
}

function triggerBrowserBlobDownload(blob, fileName) {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => {
    try { URL.revokeObjectURL(url); } catch (_) {}
  }, 5000);
}

/**
 * Scan Subtitle Only (Chinese OCR/SRT extraction with ZERO translation API calls).
 */
export async function scanEpisodeSubtitleOnlyApi({
  seriesId,
  episodeId,
  pipelineMode = 'fast_ocr',
  ocrZone = null,
  signal,
} = {}) {
  const payload = { pipelineMode };
  if (ocrZone) payload.ocrZone = ocrZone;
  const res = await fetch(
    `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/scan-subtitle-only`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  return await parseResponseJson(res, 'Failed to scan episode subtitles');
}

/**
 * Download a single episode's Scan Subtitle Only Chinese SRT (`EP001.zh.srt`).
 */
export async function downloadEpisodeScanSrtApi({
  seriesId,
  episodeId,
  fallbackFileName = 'episode.zh.srt',
  signal,
} = {}) {
  const res = await fetch(
    `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}/scan-srt`,
    {
      method: 'GET',
      cache: 'no-store',
      signal,
    }
  );
  if (!res.ok) {
    await parseResponseJson(res, 'Failed to download scanned SRT');
  }
  notifyBackendOnline();
  const fileName = parseContentDispositionFilename(res.headers.get('Content-Disposition'), fallbackFileName);
  const blob = await res.blob();
  triggerBrowserBlobDownload(blob, fileName);
  return {
    success: true,
    fileName,
    size: blob.size,
  };
}

/**
 * Download ONE merged Chinese-only `.zh.srt` file across all selected episodes.
 */
export async function downloadAllChineseSrtApi({
  seriesId,
  episodeIds = [],
  projectName = '',
  signal,
} = {}) {
  const payload = { episodeIds };
  if (projectName) payload.projectName = projectName;
  const res = await fetch(
    `/api/series/${encodeURIComponent(seriesId)}/download-scan-srt`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    await parseResponseJson(res, 'Failed to download Chinese SRT');
  }
  notifyBackendOnline();
  const safeProject = String(projectName || '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '');
  const fallbackName = safeProject ? `${safeProject}_all_zh.srt` : 'all_episodes_zh.srt';
  const fileName = parseContentDispositionFilename(res.headers.get('Content-Disposition'), fallbackName);
  const includedCount = Number(res.headers.get('X-SRT-Included-Count') || 0);
  const skippedCount = Number(res.headers.get('X-SRT-Skipped-Count') || 0);
  const totalCues = Number(res.headers.get('X-SRT-Total-Cues') || 0);
  let skippedEpisodes = [];
  const skippedRaw = res.headers.get('X-SRT-Skipped-Episodes');
  if (skippedRaw) {
    try {
      const parsed = JSON.parse(decodeURIComponent(skippedRaw));
      if (Array.isArray(parsed)) skippedEpisodes = parsed;
    } catch (_) {
      skippedEpisodes = [];
    }
  }
  const blob = await res.blob();
  triggerBrowserBlobDownload(blob, fileName);
  return {
    success: true,
    fileName,
    includedCount,
    skippedCount,
    totalCues,
    skippedEpisodes,
    size: blob.size,
  };
}

export const downloadAllScanSrtZipApi = downloadAllChineseSrtApi;

/**
 * Download all selected episodes' Khmer SRT merged into ONE continuous `.km.srt` file.
 */
export async function downloadAllEpisodesSrtApi({
  seriesId,
  episodeIds,
  projectName = '',
  signal,
}) {
  if (!seriesId) {
    throw new Error('Series ID is required');
  }
  if (!Array.isArray(episodeIds) || episodeIds.length === 0) {
    throw new Error('សូមជ្រើសរើសយ៉ាងតិច 1 ភាគ (No episodes selected)');
  }

  const res = await fetchInteractiveApi(`/api/series/${encodeURIComponent(seriesId)}/download-all-srt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ episodeIds, projectName }),
    signal,
  });

  if (!res.ok) {
    await parseResponseJson(res, 'Failed to download merged SRT');
  }

  const fileName = parseContentDispositionFilename(
    res.headers.get('Content-Disposition'),
    projectName ? `${projectName}_all_srt.km.srt` : 'all_episodes_srt.km.srt'
  );
  const includedCount = Number(res.headers.get('X-SRT-Included-Count') || 0);
  const skippedCount = Number(res.headers.get('X-SRT-Skipped-Count') || 0);
  const totalCues = Number(res.headers.get('X-SRT-Total-Cues') || 0);
  let skippedEpisodes = [];
  const rawSkipped = res.headers.get('X-SRT-Skipped-Episodes');
  if (rawSkipped) {
    try {
      const parsed = JSON.parse(decodeURIComponent(rawSkipped));
      if (Array.isArray(parsed)) skippedEpisodes = parsed;
    } catch (_) {
      skippedEpisodes = [];
    }
  }

  const blob = await res.blob();
  notifyBackendOnline();
  triggerBrowserBlobDownload(blob, fileName);

  return {
    fileName,
    includedCount,
    skippedCount,
    totalCues,
    skippedEpisodes,
    sizeBytes: blob.size,
  };
}

/**
 * Download ONE merged Chinese-only `.csv` file (muse.ai boy/girl workflow schema)
 * across all specified episodes:
 *   cue,episode,start,end,boy_girl,voice,confidence,pitch_hz,khmer_text,chinese_text
 */
export async function downloadAllChineseCsvApi({
  seriesId,
  episodeIds = [],
  projectName = '',
  signal,
} = {}) {
  const payload = { episodeIds };
  if (projectName) payload.projectName = projectName;
  const res = await fetch(
    `/api/series/${encodeURIComponent(seriesId)}/download-scan-csv`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    }
  );
  if (!res.ok) {
    await parseResponseJson(res, 'Failed to download Chinese CSV');
  }
  notifyBackendOnline();
  const safeProject = String(projectName || '').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '');
  const fallbackName = safeProject ? `${safeProject}_zh_boy_girl.csv` : 'all_episodes_zh_boy_girl.csv';
  const fileName = parseContentDispositionFilename(res.headers.get('Content-Disposition'), fallbackName);
  const includedCount = Number(res.headers.get('X-CSV-Included-Count') || 0);
  const skippedCount = Number(res.headers.get('X-CSV-Skipped-Count') || 0);
  const totalCues = Number(res.headers.get('X-CSV-Total-Cues') || 0);
  let skippedEpisodes = [];
  const skippedRaw = res.headers.get('X-CSV-Skipped-Episodes');
  if (skippedRaw) {
    try {
      const parsed = JSON.parse(decodeURIComponent(skippedRaw));
      if (Array.isArray(parsed)) skippedEpisodes = parsed;
    } catch (_) {
      skippedEpisodes = [];
    }
  }
  const blob = await res.blob();
  triggerBrowserBlobDownload(blob, fileName);
  return {
    success: true,
    fileName,
    includedCount,
    skippedCount,
    totalCues,
    skippedEpisodes,
    size: blob.size,
  };
}

