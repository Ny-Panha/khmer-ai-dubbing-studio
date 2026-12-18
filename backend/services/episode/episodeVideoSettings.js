const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  stripLogoSettingsFromObject,
  VIDEO_EDIT_SETTING_KEYS,
  normalizeVideoEditSettings,
  normalizeScopedVideoEditSettings,
  extractScopedExportSettings,
  areVideoEditSettingsEqual,
  areScopedVideoEditSettingsEqual,
  readGlobalVideoEditSettings,
  writeGlobalVideoEditSettings,
} = require('../globalLogoSettingsService');
const {
  getProjectsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  withSeriesMetadataLock,
} = require('./episodeLocking');
const { getSeriesMetadata } = require('./episodeStorage');
const {
  readSeriesManifestAsync,
  readEpisodeFromManifestAsync,
  saveEpisodeDataAndManifestAsync,
  saveSeriesMetadataAsync,
} = require('./episodeStorageAsync');

function resolveSeriesSafely(seriesId, options, projectsDir) {
  if (options.series) return options.series;
  if (!seriesId) return null;
  try {
    return getSeriesMetadata(seriesId, { projectsDir, useStatCache: true });
  } catch (_err) {
    return null;
  }
}

function extractDatedSettings(val) {
  if (!val || typeof val !== 'object') return { record: null, updatedAt: 0 };
  return { record: val, updatedAt: Number(val.updatedAt || 0) };
}

function findEpisodeById(series, episodeId) {
  if (!episodeId || !Array.isArray(series?.episodes)) return null;
  const cleanEp = sanitizeEpisodeId(episodeId);
  return series.episodes.find(
    (e) => sanitizeEpisodeId(e.id) === cleanEp || String(e.id) === String(episodeId)
  ) || null;
}

function extractGlobalDatedSettings(storagePath) {
  const globalState = readGlobalVideoEditSettings(storagePath);
  const record = globalState.initialized && globalState.settings ? globalState.settings : null;
  return { record, updatedAt: Number(globalState.updatedAt || 0) };
}

/**
 * Resolves the effective video-edit settings for an episode by comparing timestamps
 * across episode override (`scope === 'episode'`), folder default (`series.videoEditSettings`),
 * and global store (`global_video_edit_settings.json`).
 */
function getInheritedVideoEditSettings(seriesId, episodeId = null, options = {}) {
  const projectsDir = options.projectsDir || getProjectsDir();
  const { record: globalVe, updatedAt: globalAt } = extractGlobalDatedSettings(options.videoEditStoragePath);
  const series = resolveSeriesSafely(seriesId, options, projectsDir);
  const { record: folderVe, updatedAt: folderAt } = extractDatedSettings(series?.videoEditSettings);
  const { record: epVe, updatedAt: epAt } = extractDatedSettings(findEpisodeById(series, episodeId)?.videoEditSettings);

  if (epVe?.scope === 'episode' && epAt >= folderAt && epAt >= globalAt) {
    const lowerBase = folderVe && folderAt >= globalAt
      ? normalizeScopedVideoEditSettings(folderVe, globalVe)
      : normalizeScopedVideoEditSettings(globalVe);
    return normalizeScopedVideoEditSettings(epVe, lowerBase);
  }
  if (folderVe && folderAt >= globalAt) {
    return normalizeScopedVideoEditSettings(folderVe, globalVe);
  }
  return normalizeScopedVideoEditSettings(globalVe || epVe);
}

function resolvePreviousVideoEdit(ep) {
  if (ep.videoEditSettings) {
    return normalizeScopedVideoEditSettings(ep.videoEditSettings, ep.voiceSettings);
  }
  if (ep.voiceSettings) return normalizeScopedVideoEditSettings(ep.voiceSettings);
  return normalizeScopedVideoEditSettings(null);
}

function invalidateRenderForVideoEdit(ep, updatedAt) {
  const prevRenderedAt = Number(ep.renderedVideo?.renderedAt || 0);
  ep.renderedVideo = null;
  ep.renderInvalidatedAt = Math.max(
    updatedAt,
    Number(ep.renderInvalidatedAt || 0) + 1,
    prevRenderedAt > 0 ? prevRenderedAt + 1 : 0
  );
  if (ep.status !== 'completed') return;
  const hasSegs = ep.scriptData?.segments?.length > 0;
  ep.status = ep.audioGenerated ? 'voicing' : (hasSegs ? 'translated' : (ep.video ? 'uploaded' : 'idle'));
}

function applyVideoEditPatchToEpisode(ep, normalizedEdit, scopeName, updatedAt) {
  if (!ep || typeof ep !== 'object') return false;
  const prevEffective = resolvePreviousVideoEdit(ep);
  const existingEpExport = extractScopedExportSettings(ep.videoEditSettings || ep.voiceSettings);
  const incomingExport = extractScopedExportSettings(normalizedEdit);
  const mergedEdit = {
    ...normalizeVideoEditSettings(normalizedEdit),
    ...existingEpExport,
    ...incomingExport,
  };
  const changed = !areScopedVideoEditSettingsEqual(prevEffective, mergedEdit);

  ep.videoEditSettings = { ...mergedEdit, updatedAt, scope: scopeName };
  const baseVoice = ep.voiceSettings && typeof ep.voiceSettings === 'object' && !Array.isArray(ep.voiceSettings)
    ? { ...ep.voiceSettings }
    : {};
  const nextVoice = stripLogoSettingsFromObject(baseVoice);
  // Clear derived nested groups so normalizeEpisodeForStorage rebuilds them from updated flat keys
  delete nextVoice.audioMix;
  delete nextVoice.ttsDefaults;
  delete nextVoice.exportVideo;
  delete nextVoice.cleanBgm;
  for (const key of VIDEO_EDIT_SETTING_KEYS) {
    nextVoice[key] = mergedEdit[key];
  }
  for (const [key, val] of Object.entries({ ...existingEpExport, ...incomingExport })) {
    nextVoice[key] = val;
  }
  ep.voiceSettings = nextVoice;

  const rvMismatch = Boolean(
    ep.renderedVideo &&
    (!ep.renderedVideo.youtubeTransform || !areVideoEditSettingsEqual(ep.renderedVideo.youtubeTransform, mergedEdit))
  );
  if (changed || rvMismatch) {
    invalidateRenderForVideoEdit(ep, updatedAt);
  }
  ep.lastModified = Math.max(updatedAt, Number(ep.lastModified || 0) + 1);
  return true;
}

function patchSeriesEpisodesVideoEdit(freshSeries, normalizedEdit, scopeName, updatedAt) {
  let count = 0;
  if (!Array.isArray(freshSeries.episodes)) return count;
  for (const ep of freshSeries.episodes) {
    if (applyVideoEditPatchToEpisode(ep, normalizedEdit, scopeName, updatedAt)) count++;
  }
  return count;
}

async function applyGlobalVideoEditSettings(seriesId, normalizedEdit, scopedRecord, updatedAt, options, projectsDir) {
  writeGlobalVideoEditSettings(normalizedEdit, {
    updatedAt,
    storagePath: options.videoEditStoragePath,
  });

  let entries = [];
  try {
    entries = (await fsp.readdir(projectsDir, { withFileTypes: true })).filter((e) => e.isDirectory());
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const updatedSeriesIds = [];
  let updatedEpisodeCount = 0;
  let primarySeries = null;

  for (const ent of entries) {
    const sId = ent.name;
    const metaPath = path.join(projectsDir, sId, 'series.json');
    try {
      await fsp.access(metaPath);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const saved = await withSeriesMetadataLock(sId, async () => {
      const freshSeries = await readSeriesManifestAsync(sId, { projectsDir });
      if (!freshSeries) return false;
      freshSeries.episodes = await Promise.all(
        (freshSeries.episodes || []).map((ep) =>
          readEpisodeFromManifestAsync(sId, ep, { projectsDir, skipDiskHydration: true, skipNormalize: true })
        )
      );
      freshSeries.videoEditSettings = { ...scopedRecord };
      updatedEpisodeCount += patchSeriesEpisodesVideoEdit(freshSeries, normalizedEdit, 'global', updatedAt);
      return saveSeriesMetadataAsync(freshSeries, { projectsDir });
    }, { projectsDir });
    if (saved) {
      updatedSeriesIds.push(saved.id || sId);
      if (seriesId && sanitizeProjectName(seriesId) === sanitizeProjectName(sId)) {
        primarySeries = saved;
      }
    }
  }

  return {
    success: true,
    scope: 'global',
    settings: normalizedEdit,
    updatedAt,
    updatedSeriesIds,
    updatedEpisodeCount,
    series: primarySeries,
  };
}

/**
 * Persist video-edit settings ONLY (Mirror Flip, Zoom, Color Grade, Mute Original OST)
 * at the requested explicit scope: 'episode', 'folder' | 'series', or 'global'.
 */
async function applyScopedVideoEditSettings(seriesId, episodeId, settings, options = {}) {
  const rawScope = String(options.scope || 'folder').toLowerCase();
  const scope = rawScope === 'series'
    ? 'folder'
    : (['episode', 'folder', 'global'].includes(rawScope) ? rawScope : 'folder');
  const projectsDir = options.projectsDir || getProjectsDir();
  const updatedAt = Math.max(Date.now(), Number(options.updatedAt) || 0);

  if (scope === 'global') {
    const existingGlobal = readGlobalVideoEditSettings(options.videoEditStoragePath)?.settings;
    const normalizedEdit = normalizeScopedVideoEditSettings(settings, existingGlobal);
    const scopedRecord = { ...normalizedEdit, updatedAt };
    return applyGlobalVideoEditSettings(seriesId, normalizedEdit, scopedRecord, updatedAt, options, projectsDir);
  }

  if (!seriesId) {
    throw new Error('seriesId is required for folder or episode video-edit scope');
  }

  const cleanSeries = sanitizeProjectName(seriesId);
  let updatedEpisodeCount = 0;
  let appliedNormalizedEdit = null;

  const savedSeries = await withSeriesMetadataLock(cleanSeries, async () => {
    const freshSeries = await readSeriesManifestAsync(cleanSeries, { projectsDir });
    if (!freshSeries) return false;

    if (scope === 'folder') {
      const normalizedEdit = normalizeScopedVideoEditSettings(settings, freshSeries.videoEditSettings);
      appliedNormalizedEdit = normalizedEdit;
      const scopedRecord = { ...normalizedEdit, updatedAt };
      freshSeries.episodes = await Promise.all(
        (freshSeries.episodes || []).map((ep) =>
          readEpisodeFromManifestAsync(cleanSeries, ep, { projectsDir, skipDiskHydration: true, skipNormalize: true })
        )
      );
      freshSeries.videoEditSettings = { ...scopedRecord };
      updatedEpisodeCount += patchSeriesEpisodesVideoEdit(freshSeries, normalizedEdit, 'folder', updatedAt);
      return saveSeriesMetadataAsync(freshSeries, { projectsDir });
    }

    const targetManifestEp = findEpisodeById(freshSeries, episodeId);
    if (!targetManifestEp) return false;
    const targetEp = await readEpisodeFromManifestAsync(cleanSeries, targetManifestEp, {
      projectsDir,
      skipDiskHydration: true,
      skipNormalize: true,
    });
    if (!targetEp) return false;
    const normalizedEdit = normalizeScopedVideoEditSettings(
      settings,
      targetEp.videoEditSettings || targetEp.voiceSettings
    );
    appliedNormalizedEdit = normalizedEdit;
    if (applyVideoEditPatchToEpisode(targetEp, normalizedEdit, 'episode', updatedAt)) {
      updatedEpisodeCount++;
    }
    const { manifest } = await saveEpisodeDataAndManifestAsync(freshSeries, targetEp, {
      projectsDir,
      skipNormalize: true,
    });
    return manifest;
  }, { projectsDir });

  if (!savedSeries) {
    throw new Error(`Series "${cleanSeries}" or episode "${episodeId}" not found`);
  }

  return {
    success: true,
    scope,
    settings: appliedNormalizedEdit,
    updatedAt,
    updatedSeriesIds: [cleanSeries],
    updatedEpisodeCount,
    series: savedSeries,
  };
}

module.exports = {
  getInheritedVideoEditSettings,
  applyVideoEditPatchToEpisode,
  applyScopedVideoEditSettings,
};
