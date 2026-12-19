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

export function parseContentDispositionFilename(headerValue, fallbackName = 'all_episodes_srt.km.srt') {
  const header = String(headerValue || '');
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\s]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].replace(/^["']|["']$/g, ''));
    } catch (_) {
      // fall through to ASCII filename
    }
  }
  const asciiMatch = header.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i);
  const raw = asciiMatch ? (asciiMatch[1] || asciiMatch[2] || '').trim() : '';
  return raw || fallbackName;
}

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

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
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

  return {
    fileName,
    includedCount,
    skippedCount,
    totalCues,
    skippedEpisodes,
    sizeBytes: blob.size,
  };
}

