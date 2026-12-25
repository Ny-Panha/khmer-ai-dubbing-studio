const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  sanitizeSeriesEpisodes,
  normalizeEpisodeForStorage,
} = require('../../models/episodeModel');
const {
  getProjectsDir,
  seriesCreationLocks,
  seriesMetadataCache,
  sanitizeProjectName,
  sanitizeEpisodeId,
  buildSeriesCacheKey,
  getSeriesLockKey,
  isEpisodeVoiceActive,
} = require('./episodeLocking');
const { buildEpisodeManifest } = require('./episodeSummary');
const {
  atomicWriteJsonAsync,
  atomicWriteJsonIfChangedAsync,
  recordSidecarCacheFromDiskAsync,
  getEpisodeDataPath,
  extractEpisodeData,
  ensurePhase3Backup,
  compactRedundantEpisodeScriptCopies,
} = require('./episodeJsonStore');
const { applySafeDiskHydration } = require('./episodeHydration');
const {
  stripAutoRelationshipMetadataFromSegments,
} = require('../../utils/translationQuality');

let seriesListCacheModule = null;
function notifySeriesListCacheInvalidated(seriesId, projectsDir) {
  try {
    if (!seriesListCacheModule) {
      seriesListCacheModule = require('../seriesListCache');
    }
    seriesListCacheModule.invalidateSeriesListCache(seriesId, projectsDir);
  } catch (_) {}
}

const JSON_READ_RETRY_DELAYS_MS = [20, 45, 90];

async function readJsonFileWithRetryAsync(filePath) {
  let lastErr = null;
  for (let attempt = 0; attempt <= JSON_READ_RETRY_DELAYS_MS.length; attempt++) {
    try {
      const raw = await fsp.readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return { raw, parsed };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      lastErr = err;
      const isTransient = err instanceof SyntaxError ||
        err.code === 'EPERM' ||
        err.code === 'EBUSY' ||
        err.code === 'EACCES';
      if (isTransient && attempt < JSON_READ_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, JSON_READ_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function readSeriesManifestAsync(seriesId, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const metaPath = path.join(projectsDir, cleanSeries, 'series.json');
  const loaded = await readJsonFileWithRetryAsync(metaPath);
  if (!loaded) return null;
  const manifest = sanitizeSeriesEpisodes(loaded.parsed);
  if (!Array.isArray(manifest.episodes)) manifest.episodes = [];
  return manifest;
}

async function persistHydratedEpisodeBestEffort(loaded, dataPath, preReadStat = null, lockKey = null) {
  try {
    if (lockKey && seriesCreationLocks.has(lockKey)) return;
    if (preReadStat) {
      const currentStat = await fsp.stat(dataPath);
      if (currentStat.mtimeMs !== preReadStat.mtimeMs || currentStat.size !== preReadStat.size) {
        return;
      }
    }
    const epData = extractEpisodeData(loaded);
    if (Object.keys(epData).length > 0) {
      if (lockKey && seriesCreationLocks.has(lockKey)) return;
      await atomicWriteJsonAsync(dataPath, epData);
    }
  } catch (_err) {
    // Opportunistic hydration persistence failure is non-fatal
  }
}

async function readEpisodeFromManifestAsync(seriesId, episode, options = {}) {
  if (!episode) return null;
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);
  const dataPath = getEpisodeDataPath(seriesDir, episode.id);
  let loaded = episode;
  let hadDataFile = false;
  let preReadStat = null;
  try {
    preReadStat = await fsp.stat(dataPath);
  } catch (_err) {
    preReadStat = null;
  }
  const loadedData = await readJsonFileWithRetryAsync(dataPath);
  if (loadedData) {
    await recordSidecarCacheFromDiskAsync(dataPath, loadedData.raw);
    loaded = { ...episode, ...loadedData.parsed, id: episode.id, isSummary: false };
    hadDataFile = true;
  }

  const voiceInFlight = isEpisodeVoiceActive(cleanSeries, episode.id);
  const shouldSkipDiskHydration = options.skipDiskHydration === true || options.skipHydration === true || voiceInFlight;
  const lockKey = getSeriesLockKey(cleanSeries, projectsDir);
  let strippedAutoRelationships = false;
  if (hadDataFile && !voiceInFlight && Array.isArray(loaded?.scriptData?.segments)) {
    strippedAutoRelationships = stripAutoRelationshipMetadataFromSegments(loaded.scriptData.segments);
  }
  if (hadDataFile && !shouldSkipDiskHydration) {
    const mutated = applySafeDiskHydration(loaded, cleanSeries, seriesDir, projectsDir) || strippedAutoRelationships;
    if (mutated && !seriesCreationLocks.has(lockKey) && !isEpisodeVoiceActive(cleanSeries, episode.id)) {
      await persistHydratedEpisodeBestEffort(loaded, dataPath, preReadStat, lockKey);
    }
  }
  if (hadDataFile && options.skipNormalize !== true) {
    loaded = normalizeEpisodeForStorage(loaded);
  }
  return loaded;
}

async function readSeriesMetadataAsync(seriesId, options = {}) {
  const manifest = await readSeriesManifestAsync(seriesId, options);
  if (!manifest || options.manifestOnly) return manifest;
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDataPath = path.join(projectsDir, sanitizeProjectName(seriesId), 'series-data.json');
  let seriesData = {};
  try {
    seriesData = JSON.parse(await fsp.readFile(seriesDataPath, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const episodes = await Promise.all(
    (manifest.episodes || []).map((ep) => readEpisodeFromManifestAsync(seriesId, ep, {
      ...options,
      seriesGlossary: manifest.glossary,
    }))
  );
  return { ...manifest, ...seriesData, episodes };
}

async function readEpisodeMetadataAsync(seriesId, episodeId, options = {}) {
  const manifest = await readSeriesManifestAsync(seriesId, options);
  if (!manifest) return null;
  const episode = (manifest.episodes || []).find(
    (ep) => sanitizeEpisodeId(ep.id) === sanitizeEpisodeId(episodeId)
  );
  return readEpisodeFromManifestAsync(seriesId, episode, {
    ...options,
    seriesGlossary: manifest.glossary,
  });
}

async function mergeAndWriteEpisodeDataAsync(episodePath, episodeData) {
  try {
    const current = JSON.parse(await fsp.readFile(episodePath, 'utf8'));
    Object.assign(current, episodeData);
    await atomicWriteJsonAsync(episodePath, current);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    await atomicWriteJsonAsync(episodePath, episodeData);
  }
}

async function ensureSplitStorageAsync(seriesId, series, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);
  const metaPath = path.join(seriesDir, 'series.json');
  const hasLegacyEpisodeData = (series.episodes || []).some(
    (ep) => ep && Object.keys(extractEpisodeData(ep)).length > 0
  );
  const hasLegacySeriesData = series.seriesSpeakerMap !== undefined;
  if (!hasLegacyEpisodeData && !hasLegacySeriesData) return series;

  await ensurePhase3Backup(metaPath);
  const manifest = { ...series, episodes: [] };
  for (const ep of series.episodes || []) {
    const episodeData = ep?.id ? extractEpisodeData(ep) : {};
    if (!ep?.id || Object.keys(episodeData).length === 0) {
      manifest.episodes.push(ep);
      continue;
    }
    await mergeAndWriteEpisodeDataAsync(getEpisodeDataPath(seriesDir, ep.id), episodeData);
    manifest.episodes.push(buildEpisodeManifest(ep));
  }
  if (hasLegacySeriesData) {
    await atomicWriteJsonAsync(path.join(seriesDir, 'series-data.json'), {
      seriesSpeakerMap: series.seriesSpeakerMap,
    });
    manifest.seriesSpeakerMapCount = Object.keys(series.seriesSpeakerMap || {}).length;
    delete manifest.seriesSpeakerMap;
  }
  await atomicWriteJsonAsync(metaPath, manifest);
  return manifest;
}

async function saveEpisodeDataAndManifestAsync(series, episode, options = {}) {
  const cleanSeries = sanitizeProjectName(series.id);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);
  const metaPath = path.join(seriesDir, 'series.json');
  await fsp.mkdir(seriesDir, { recursive: true });
  const migratedSeries = await ensureSplitStorageAsync(cleanSeries, series, { projectsDir });
  const normalizedEpisode = options.skipNormalize ? episode : normalizeEpisodeForStorage(episode);
  const episodeData = extractEpisodeData(normalizedEpisode);
  const episodePath = getEpisodeDataPath(seriesDir, normalizedEpisode.id);
  await atomicWriteJsonIfChangedAsync(episodePath, episodeData);
  const manifest = {
    ...migratedSeries,
    episodes: (migratedSeries.episodes || []).map((ep) =>
      String(ep.id) === String(normalizedEpisode.id) ? buildEpisodeManifest(normalizedEpisode) : ep
    ),
  };
  await atomicWriteJsonAsync(metaPath, manifest);
  notifySeriesListCacheInvalidated(cleanSeries, projectsDir);
  return { manifest, episodePath, metaPath, normalizedEpisode };
}

async function persistManifestEpisodesAsync(episodes, seriesDir) {
  const manifestEpisodes = [];
  for (const ep of episodes || []) {
    const canSplit = Boolean(ep?.id) && ep.isSummary !== true;
    const episodeData = canSplit ? extractEpisodeData(ep) : {};
    if (!canSplit || Object.keys(episodeData).length === 0) {
      manifestEpisodes.push(ep);
      continue;
    }
    await atomicWriteJsonIfChangedAsync(getEpisodeDataPath(seriesDir, ep.id), episodeData);
    manifestEpisodes.push(buildEpisodeManifest(ep));
  }
  return manifestEpisodes;
}

async function saveSeriesMetadataAsync(series, options = {}) {
  if (!series?.id) return false;
  const cleanSeries = sanitizeProjectName(series.id);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);
  const metaPath = path.join(seriesDir, 'series.json');
  await fsp.mkdir(seriesDir, { recursive: true });
  await ensurePhase3Backup(metaPath);

  const fullSeries = compactRedundantEpisodeScriptCopies(
    options.skipSanitize ? series : sanitizeSeriesEpisodes(series)
  );
  const hasSpeakerMap = Object.prototype.hasOwnProperty.call(fullSeries, 'seriesSpeakerMap');
  const manifest = { ...fullSeries };
  if (fullSeries.seriesSpeakerMap !== undefined) {
    manifest.seriesSpeakerMapCount = Object.keys(fullSeries.seriesSpeakerMap || {}).length;
  }
  delete manifest.seriesSpeakerMap;

  const manifestEpisodes = await persistManifestEpisodesAsync(manifest.episodes, seriesDir);
  if (hasSpeakerMap) {
    await atomicWriteJsonIfChangedAsync(path.join(seriesDir, 'series-data.json'), {
      seriesSpeakerMap: fullSeries.seriesSpeakerMap,
    });
  }
  const nextManifest = { ...manifest, episodes: manifestEpisodes };
  await atomicWriteJsonAsync(metaPath, nextManifest);
  seriesMetadataCache.delete(buildSeriesCacheKey(cleanSeries, projectsDir));
  notifySeriesListCacheInvalidated(cleanSeries, projectsDir);
  return nextManifest;
}

async function getSeriesCacheStampAsync(seriesId, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  try {
    const stat = await fsp.stat(path.join(projectsDir, cleanSeries, 'series.json'));
    return `${cleanSeries}:${Math.floor(stat.mtimeMs)}:${stat.size}`;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return `${cleanSeries}:0:0`;
  }
}

async function updateSeriesMetadataAsync(seriesId, mutatorFn, options = {}) {
  if (!seriesId || typeof mutatorFn !== 'function') return false;
  const cleanSeries = sanitizeProjectName(seriesId);
  const cacheKey = buildSeriesCacheKey(cleanSeries, options.projectsDir || getProjectsDir());
  const freshSeries = await readSeriesMetadataAsync(cleanSeries, options);
  if (!freshSeries) return false;
  let outcome;
  try {
    outcome = await mutatorFn(freshSeries);
  } catch (err) {
    seriesMetadataCache.delete(cacheKey);
    throw err;
  }
  if (outcome === false) return freshSeries;
  const nextSeries = outcome && typeof outcome === 'object' && outcome.id ? outcome : freshSeries;
  return saveSeriesMetadataAsync(nextSeries, options);
}

async function updateEpisodeMetadataAsync(seriesId, episodeId, mutatorFn, options = {}) {
  if (!seriesId || !episodeId || typeof mutatorFn !== 'function') return false;
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const cacheKey = buildSeriesCacheKey(cleanSeries, projectsDir);

  const manifest = await readSeriesManifestAsync(cleanSeries, { ...options, projectsDir });
  if (!manifest || !Array.isArray(manifest.episodes)) return false;

  const targetManifestEp = manifest.episodes.find(
    (ep) => sanitizeEpisodeId(ep.id) === cleanEpisode || String(ep.id) === String(episodeId)
  );
  if (!targetManifestEp) return false;

  const targetEp = await readEpisodeFromManifestAsync(cleanSeries, targetManifestEp, {
    ...options,
    projectsDir,
    skipDiskHydration: options.skipDiskHydration !== false,
  });
  if (!targetEp) return false;

  let outcome;
  try {
    outcome = await mutatorFn(targetEp, manifest);
  } catch (err) {
    seriesMetadataCache.delete(cacheKey);
    throw err;
  }
  if (outcome === false) return targetEp;

  const nextEpisode = (outcome && typeof outcome === 'object' && outcome.id) ? outcome : targetEp;
  const saved = await saveEpisodeDataAndManifestAsync(manifest, nextEpisode, { ...options, projectsDir });
  const cachedSeries = seriesMetadataCache.get(cacheKey);
  if (cachedSeries?.data && Array.isArray(cachedSeries.data.episodes)) {
    const epIdx = cachedSeries.data.episodes.findIndex(
      (ep) => sanitizeEpisodeId(ep.id) === cleanEpisode || String(ep.id) === String(episodeId)
    );
    if (epIdx >= 0) {
      cachedSeries.data.episodes[epIdx] = saved.normalizedEpisode || nextEpisode;
      try {
        const stat = await fsp.stat(saved.metaPath);
        cachedSeries.mtimeMs = stat.mtimeMs;
        cachedSeries.size = stat.size;
        cachedSeries.lastCheckTime = Date.now();
      } catch (_err) {
        seriesMetadataCache.delete(cacheKey);
      }
    } else {
      seriesMetadataCache.delete(cacheKey);
    }
  }
  return saved.normalizedEpisode || nextEpisode;
}

module.exports = {
  readSeriesManifestAsync,
  readEpisodeFromManifestAsync,
  readSeriesMetadataAsync,
  readEpisodeMetadataAsync,
  ensureSplitStorageAsync,
  saveEpisodeDataAndManifestAsync,
  saveSeriesMetadataAsync,
  getSeriesCacheStampAsync,
  updateSeriesMetadataAsync,
  updateEpisodeMetadataAsync,
};
