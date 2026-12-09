/**
 * Subtitles Import (.srt / .json) & Timeline Audio Sync API
 * DragonDub AI Studio - Frontend Services
 */

import { parseResponseJson, notifyBackendOffline, notifyBackendOnline } from './client.js';

/**
 * Fast Re-sync of Timeline Audio positions without re-generating TTS
 * @param {Array} segments 
 * @param {string} [projectName]
 * @param {string} [videoId]
 * @param {string} [episodeId]
 * @param {string} [seriesId]
 */
export async function syncTimelineAudioApi(segments, projectName, videoId, episodeId = null, seriesId = null) {
  try {
    const res = await fetch('/api/sync-audio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments, projectName, videoId, episodeId, seriesId }),
    });
    const data = await parseResponseJson(res, 'Failed to re-sync timeline audio');
    notifyBackendOnline();
    return data;
  } catch (err) {
    if (err.status === 502 || /ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
      notifyBackendOffline();
    }
    throw err;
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

