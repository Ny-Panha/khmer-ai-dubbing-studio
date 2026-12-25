const fs = require('fs');
const path = require('path');
const {
  createEpisode,
  sanitizeSeriesEpisodes,
  normalizeEpisodeForStorage,
} = require('../../models/episodeModel');
const {
  getProjectsDir,
  seriesCreationLocks,
  seriesMetadataCache,
  sanitizeProjectName,
  buildSeriesCacheKey,
  getSeriesLockKey,
  isEpisodeVoiceActive,
  hasAnyActiveEpisodeVoice,
} = require('./episodeLocking');
const { buildEpisodeManifest } = require('./episodeSummary');
const {
  atomicWriteJsonSync,
  atomicWriteJsonIfChangedSync,
  recordSidecarCacheFromDiskSync,
  getEpisodeDataPath,
  extractEpisodeData,
  ensurePhase3BackupSync,
  compactRedundantEpisodeScriptCopies,
} = require('./episodeJsonStore');
const { applySafeDiskHydration } = require('./episodeHydration');
const {
  stripAutoRelationshipMetadataFromSegments,
} = require('../../utils/translationQuality');
const asyncStorage = require('./episodeStorageAsync');

function sortEpisodeDirEntries(epBaseDir) {
  return fs.readdirSync(epBaseDir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory())
    .sort((a, b) => {
      const matchA = a.name.match(/^ep_(\d+)/i);
      const matchB = b.name.match(/^ep_(\d+)/i);
      const numA = matchA ? parseInt(matchA[1], 10) : Number.MAX_SAFE_INTEGER;
      const numB = matchB ? parseInt(matchB[1], 10) : Number.MAX_SAFE_INTEGER;
      if (numA !== numB) return numA - numB;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
}

function hydrateSidecarsSync(sanitized, seriesDir) {
  try {
    const seriesDataPath = path.join(seriesDir, 'series-data.json');
    const rawSeriesData = fs.readFileSync(seriesDataPath, 'utf8');
    recordSidecarCacheFromDiskSync(seriesDataPath, rawSeriesData);
    const seriesData = JSON.parse(rawSeriesData);
    Object.assign(sanitized, seriesData);
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  for (const ep of sanitized.episodes) {
    if (!ep?.id) continue;
    try {
      const epDataPath = getEpisodeDataPath(seriesDir, ep.id);
      const rawEpisodeData = fs.readFileSync(epDataPath, 'utf8');
      recordSidecarCacheFromDiskSync(epDataPath, rawEpisodeData);
      const episodeData = JSON.parse(rawEpisodeData);
      Object.assign(ep, episodeData, { isSummary: false });
      if (Array.isArray(ep?.scriptData?.segments)) {
        stripAutoRelationshipMetadataFromSegments(ep.scriptData.segments);
      }
      Object.assign(ep, normalizeEpisodeForStorage(ep));
    } catch (err) {
      if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
  }
}

function discoverMissingEpisodesOnDisk(sanitized, seriesDir) {
  const epBaseDir = path.join(seriesDir, 'episodes');
  if (!fs.existsSync(epBaseDir)) return false;
  let added = false;
  try {
    for (const ent of sortEpisodeDirEntries(epBaseDir)) {
      const alreadyExists = sanitized.episodes.some((e) => String(e.id).toLowerCase() === ent.name.toLowerCase());
      if (alreadyExists) continue;
      const epNumMatch = ent.name.match(/^ep_(\d+)/i);
      const epNum = epNumMatch ? parseInt(epNumMatch[1], 10) : sanitized.episodes.length + 1;
      sanitized.episodes.push(createEpisode({
        id: ent.name,
        episodeNumber: epNum,
        title: `ភាគទី ${epNum} (EP${epNum})`,
      }));
      added = true;
    }
  } catch (_err) {
    return added;
  }
  return added;
}

function hydrateLoadedSeriesEpisodes(sanitized, rawData, cleanSeries, seriesDir, projectsDir) {
  let needsSave = discoverMissingEpisodesOnDisk(sanitized, seriesDir);
  for (let i = 0; i < sanitized.episodes.length; i++) {
    const ep = sanitized.episodes[i];
    const rawEp = rawData.episodes?.[i];
    const rawSegmentCount = Array.isArray(rawEp?.scriptData?.segments)
      ? rawEp.scriptData.segments.length
      : Number(rawEp?.scriptData?.totalSegments || 0);
    const hydratedSegmentCount = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments.length : 0;
    if (rawSegmentCount !== hydratedSegmentCount) needsSave = true;
    if (!isEpisodeVoiceActive(cleanSeries, ep.id) && applySafeDiskHydration(ep, cleanSeries, seriesDir, projectsDir)) {
      needsSave = true;
    }
  }
  return needsSave;
}

function hasRealEpisodeMediaOnDisk(epBaseDir) {
  if (!fs.existsSync(epBaseDir)) return false;
  try {
    const epEntries = fs.readdirSync(epBaseDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    for (const ent of epEntries) {
      const vidDir = path.join(epBaseDir, ent.name, 'video');
      const audioDir = path.join(epBaseDir, ent.name, 'audio');
      const hasVideo = fs.existsSync(vidDir) && fs.readdirSync(vidDir).some((f) => /\.(mp4|mkv|avi|webm|mov)$/i.test(f));
      const hasAudio = fs.existsSync(audioDir) && fs.readdirSync(audioDir).some((f) => /\.(mp3|wav|m4a|ogg)$/i.test(f));
      if (hasVideo || hasAudio) return true;
    }
  } catch (_err) {
    return false;
  }
  return false;
}

function buildOrphanRecoverySeries(cleanSeries, seriesDir, projectsDir, cacheKey) {
  const epBaseDir = path.join(seriesDir, 'episodes');
  if (!hasRealEpisodeMediaOnDisk(epBaseDir)) return null;

  const discoveredEpisodes = [];
  try {
    for (const ent of sortEpisodeDirEntries(epBaseDir)) {
      const epNumMatch = ent.name.match(/^ep_(\d+)/i);
      const epNum = epNumMatch ? parseInt(epNumMatch[1], 10) : discoveredEpisodes.length + 1;
      const discoveredEp = createEpisode({
        id: ent.name,
        episodeNumber: epNum,
        title: `ភាគទី ${epNum} (EP${epNum})`,
      });
      applySafeDiskHydration(discoveredEp, cleanSeries, seriesDir, projectsDir);
      discoveredEpisodes.push(discoveredEp);
    }
  } catch (_err) {
    // Return any episodes already discovered before error
  }

  const fallbackData = {
    id: cleanSeries,
    title: 'រឿងភាគ (Series 1)',
    createdAt: Date.now(),
    glossary: { characters: [], terms: [] },
    seriesSpeakerMap: {},
    episodes: discoveredEpisodes.length > 0 ? discoveredEpisodes : [createEpisode({ episodeNumber: 1 })],
  };
  seriesMetadataCache.set(cacheKey, { data: fallbackData, mtimeMs: 0, size: 0, lastCheckTime: Date.now() });
  return fallbackData;
}

function persistManifestEpisodesSync(episodes, seriesDir) {
  const manifestEpisodes = [];
  for (const ep of episodes || []) {
    const canSplit = Boolean(ep?.id) && ep.isSummary !== true;
    const episodeData = canSplit ? extractEpisodeData(ep) : {};
    if (!canSplit || Object.keys(episodeData).length === 0) {
      manifestEpisodes.push(ep);
      continue;
    }
    atomicWriteJsonIfChangedSync(getEpisodeDataPath(seriesDir, ep.id), episodeData);
    manifestEpisodes.push(buildEpisodeManifest(ep));
  }
  return manifestEpisodes;
}

function updateSeriesCacheFromStat(cacheKey, sanitized, metaPath) {
  try {
    const stat = fs.statSync(metaPath);
    seriesMetadataCache.set(cacheKey, { data: sanitized, mtimeMs: stat.mtimeMs, size: stat.size, lastCheckTime: Date.now() });
  } catch (_err) {
    seriesMetadataCache.set(cacheKey, { data: sanitized, mtimeMs: Date.now(), size: 0, lastCheckTime: Date.now() });
  }
}

/**
 * Save series metadata to series.json (Atomic write + Compact JSON + cache update).
 */
function saveSeriesMetadata(series, options = {}) {
  if (!series?.id) return false;
  const cleanSeries = sanitizeProjectName(series.id);
  const projectsDir = options.projectsDir || getProjectsDir();
  const cacheKey = buildSeriesCacheKey(cleanSeries, projectsDir);
  const seriesDir = path.join(projectsDir, cleanSeries);
  if (!fs.existsSync(seriesDir)) fs.mkdirSync(seriesDir, { recursive: true });

  const sanitized = compactRedundantEpisodeScriptCopies(
    options.skipSanitize ? series : sanitizeSeriesEpisodes(series)
  );
  const metaPath = path.join(seriesDir, 'series.json');
  ensurePhase3BackupSync(metaPath);
  const manifest = { ...sanitized, episodes: [] };
  if (sanitized.seriesSpeakerMap !== undefined) {
    atomicWriteJsonIfChangedSync(path.join(seriesDir, 'series-data.json'), {
      seriesSpeakerMap: sanitized.seriesSpeakerMap,
    });
    manifest.seriesSpeakerMapCount = Object.keys(sanitized.seriesSpeakerMap || {}).length;
    delete manifest.seriesSpeakerMap;
  }
  manifest.episodes = persistManifestEpisodesSync(sanitized.episodes, seriesDir);
  atomicWriteJsonSync(metaPath, manifest);
  updateSeriesCacheFromStat(cacheKey, sanitized, metaPath);
  try {
    require('../seriesListCache').invalidateSeriesListCache(cleanSeries, projectsDir);
  } catch (_err) {}
  return sanitized;
}

function tryOpportunisticSaveSync(sanitized, metaPath, origStat, options, projectsDir, cacheKey) {
  try {
    const preWriteStat = fs.statSync(metaPath);
    if (preWriteStat.mtimeMs !== origStat.mtimeMs || preWriteStat.size !== origStat.size) {
      return true;
    }
    saveSeriesMetadata(sanitized, { ...options, projectsDir, skipSanitize: true });
    updateSeriesCacheFromStat(cacheKey, sanitized, metaPath);
    return true;
  } catch (_err) {
    return false;
  }
}

/**
 * Load series metadata file (series.json) with in-memory caching and mtime+size checks.
 */
function getSeriesMetadata(seriesId, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const cacheKey = buildSeriesCacheKey(cleanSeries, projectsDir);
  const lockKey = getSeriesLockKey(cleanSeries, projectsDir);
  const seriesDir = path.join(projectsDir, cleanSeries);
  const metaPath = path.join(seriesDir, 'series.json');

  if (fs.existsSync(metaPath)) {
    try {
      const stat = fs.statSync(metaPath);
      const cached = seriesMetadataCache.get(cacheKey);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && !options.forceDisk) {
        return cached.data;
      }

      const data = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const sanitized = sanitizeSeriesEpisodes(data);
      if (!Array.isArray(sanitized.episodes)) sanitized.episodes = [];
      hydrateSidecarsSync(sanitized, seriesDir);

      const needsSave = !options.skipHydration &&
        hydrateLoadedSeriesEpisodes(sanitized, data, cleanSeries, seriesDir, projectsDir);

      if (needsSave && !seriesCreationLocks.has(lockKey) && !hasAnyActiveEpisodeVoice(cleanSeries)) {
        if (tryOpportunisticSaveSync(sanitized, metaPath, stat, options, projectsDir, cacheKey)) {
          return sanitized;
        }
      }

      seriesMetadataCache.set(cacheKey, {
        data: sanitized,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lastCheckTime: Date.now(),
      });
      return sanitized;
    } catch (_err) {
      // Fall through to orphaned media recovery when series.json is unreadable
    }
  }

  return buildOrphanRecoverySeries(cleanSeries, seriesDir, projectsDir, cacheKey);
}

/**
 * Return lightweight disk/cache stamp (mtimeMs + size) for instant ETag / response caching.
 */
function getSeriesCacheStamp(seriesId, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const cacheKey = buildSeriesCacheKey(cleanSeries, projectsDir);
  const metaPath = path.join(projectsDir, cleanSeries, 'series.json');
  try {
    const stat = fs.statSync(metaPath);
    return `${cleanSeries}:${Math.floor(stat.mtimeMs)}:${stat.size}`;
  } catch (_err) {
    const cached = seriesMetadataCache.get(cacheKey);
    if (cached) return `${cleanSeries}:${Math.floor(cached.mtimeMs || 0)}:${cached.size || 0}`;
    return `${cleanSeries}:0:0`;
  }
}

function updateSeriesMetadata(seriesId, mutatorFn, options = {}) {
  if (!seriesId || typeof mutatorFn !== 'function') return false;
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const cacheKey = buildSeriesCacheKey(cleanSeries, projectsDir);
  const freshSeries = getSeriesMetadata(cleanSeries, {
    ...options,
    forceDisk: Boolean(options.forceDisk),
    skipHydration: options.skipHydration !== false,
  });
  if (!freshSeries) return false;

  let outcome;
  try {
    outcome = mutatorFn(freshSeries);
  } catch (err) {
    seriesMetadataCache.delete(cacheKey);
    throw err;
  }
  if (outcome === false) return freshSeries;
  const nextSeries = (outcome && typeof outcome === 'object' && outcome.id) ? outcome : freshSeries;
  return saveSeriesMetadata(nextSeries, options);
}

module.exports = {
  ...asyncStorage,
  getSeriesMetadata,
  getSeriesCacheStamp,
  saveSeriesMetadata,
  updateSeriesMetadata,
};
