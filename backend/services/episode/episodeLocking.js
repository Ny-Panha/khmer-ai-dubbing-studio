const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

function getPathUtils() {
  return require('../../utils/pathUtils');
}

function getUploadsDir() {
  return getPathUtils().uploadsDir;
}

function getProjectsDir() {
  return path.join(getUploadsDir(), 'projects');
}

function isSafeUploadPath(targetPath, allowedRoot) {
  return getPathUtils().isSafeUploadPath(targetPath, allowedRoot);
}

const EPISODE_MANIFEST_KEYS = new Set([
  'id', 'episodeNumber', 'title', 'displayTitle', 'status', 'duration', 'generationMode',
  'hasVideo', 'video', 'audioGenerated', 'hasAudio', 'audioOutdated', 'autoFitted',
  'autoFitVersion', 'isDemucsDone', 'hasDemucs', 'separationPreset', 'cleanBgmMode', 'separationPresetsReady',
  'renderedVideo', 'renderInvalidatedAt', 'videoEditSettings', 'lastModified', 'isSummary',
  'summaryStats', 'scriptData', 'scanOnlySrtSummary', 'hasVideoClips', 'videoClipsCount', 'videoClipsUpdatedAt', 'speakerRegistryCount',
]);

const EPISODE_SIDECAR_OVERRIDE_KEYS = new Set([
  'scriptData', 'video', 'renderedVideo', 'videoEditSettings',
]);

// Shared in-memory singletons across all episode sub-modules
const seriesCreationLocks = new Map();
const seriesMetadataCache = new Map();
const loggedHydratedEpisodes = new Set();
const activeEpisodeVoiceLocks = new Map();

function buildEpisodeVoiceLockKey(seriesId, episodeId) {
  return `${sanitizeProjectName(seriesId)}:${sanitizeEpisodeId(episodeId)}`;
}

function acquireEpisodeVoiceLock(seriesId, episodeId) {
  if (!seriesId || !episodeId) return () => {};
  const key = buildEpisodeVoiceLockKey(seriesId, episodeId);
  activeEpisodeVoiceLocks.set(key, (activeEpisodeVoiceLocks.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (activeEpisodeVoiceLocks.get(key) || 1) - 1;
    if (next <= 0) activeEpisodeVoiceLocks.delete(key);
    else activeEpisodeVoiceLocks.set(key, next);
  };
}

function isEpisodeVoiceActive(seriesId, episodeId) {
  if (!seriesId || !episodeId) return false;
  return (activeEpisodeVoiceLocks.get(buildEpisodeVoiceLockKey(seriesId, episodeId)) || 0) > 0;
}

function hasAnyActiveEpisodeVoice(seriesId) {
  if (!seriesId) return false;
  const prefix = `${sanitizeProjectName(seriesId)}:`;
  for (const [key, count] of activeEpisodeVoiceLocks) {
    if (count > 0 && key.startsWith(prefix)) return true;
  }
  return false;
}

function sanitizeProjectName(name) {
  if (!name) return 'drama_project';
  const cleaned = String(name)
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\uD800-\uDFFF]/g, '')
    .replace(/[/\\?%*:|"<>~#&!$;^{}`]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'drama_project';
  return cleaned;
}

function sanitizeEpisodeId(id) {
  if (!id) return 'ep_1';
  const cleaned = String(id)
    .replace(/[/\\?%*:|"<>~#&!$;^{}`\s]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'ep_1';
  return cleaned;
}

function isTraversalIdentifier(rawId) {
  const raw = String(rawId ?? '').trim();
  if (!raw || raw === '.' || raw === '..') return true;
  return /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(raw) || raw.includes('\0');
}

function buildSeriesCacheKey(cleanSeries, projectsDir = getProjectsDir()) {
  return projectsDir === getProjectsDir() ? cleanSeries : `${projectsDir}::${cleanSeries}`;
}

function getSeriesLockKey(cleanSeries, projectsDir = getProjectsDir()) {
  return projectsDir === getProjectsDir() ? cleanSeries : `${projectsDir}::${cleanSeries}`;
}

function ensureEpisodeDirectoryPaths(seriesId, episodeId, projectsDir = getProjectsDir()) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEp = sanitizeEpisodeId(episodeId);
  const seriesDir = path.join(projectsDir, cleanSeries);
  const episodeDir = path.join(seriesDir, 'episodes', cleanEp);
  return {
    seriesDir,
    episodeDir,
    videoDir: path.join(episodeDir, 'video'),
    audioDir: path.join(episodeDir, 'audio'),
    subDir: path.join(episodeDir, 'subtitles'),
    cleanSeries,
    cleanEpisode: cleanEp,
  };
}

/**
 * Ensures isolated physical directory structure exists for an episode.
 */
function ensureEpisodeDirectories(seriesId, episodeId) {
  const dirs = ensureEpisodeDirectoryPaths(seriesId, episodeId, getProjectsDir());
  if (!fs.existsSync(dirs.videoDir)) fs.mkdirSync(dirs.videoDir, { recursive: true });
  if (!fs.existsSync(dirs.audioDir)) fs.mkdirSync(dirs.audioDir, { recursive: true });
  if (!fs.existsSync(dirs.subDir)) fs.mkdirSync(dirs.subDir, { recursive: true });
  return dirs;
}

async function ensureEpisodeDirectoriesAsync(seriesId, episodeId, projectsDir = getProjectsDir()) {
  const dirs = ensureEpisodeDirectoryPaths(seriesId, episodeId, projectsDir);
  await Promise.all([dirs.videoDir, dirs.audioDir, dirs.subDir].map((dir) =>
    fsp.mkdir(dir, { recursive: true })
  ));
  return dirs;
}

/**
 * Queued async mutex per series for all async read-modify-write operations on series.json.
 */
async function withSeriesMetadataLock(seriesId, taskFn, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const lockKey = getSeriesLockKey(cleanSeries, projectsDir);
  const prevTail = seriesCreationLocks.get(lockKey) || Promise.resolve();
  const resultPromise = prevTail.then(() => taskFn());
  const tailPromise = resultPromise.then(() => undefined, () => undefined);
  seriesCreationLocks.set(lockKey, tailPromise);
  try {
    return await resultPromise;
  } finally {
    if (seriesCreationLocks.get(lockKey) === tailPromise) {
      seriesCreationLocks.delete(lockKey);
    }
  }
}

function resetHydrationLogForTesting() {
  loggedHydratedEpisodes.clear();
}

async function pathExistsAsync(targetPath) {
  try {
    await fsp.access(targetPath);
    return true;
  } catch (err) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err.code)) return false;
    throw err;
  }
}

async function safeUnlinkAsync(targetPath) {
  try {
    await fsp.unlink(targetPath);
    return true;
  } catch (_err) {
    return false;
  }
}

function safeUnlinkSync(targetPath) {
  try {
    fs.unlinkSync(targetPath);
    return true;
  } catch (_err) {
    return false;
  }
}

function safeReadJsonSync(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_err) {
    return fallback;
  }
}

function firstTruthy(...values) {
  for (const val of values) {
    if (val) return val;
  }
  return values.length > 0 ? values[values.length - 1] : undefined;
}

function firstDefined(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

// Lazy loaders for sibling services to prevent circular requires
let batchExportModuleRef = null;
function getBatchExportModuleSafe() {
  if (!batchExportModuleRef) {
    try {
      batchExportModuleRef = require('../batchExportService');
    } catch (_err) {
      return null;
    }
  }
  return batchExportModuleRef;
}

let queueModuleRef = null;
function getProductionJobQueueModuleSafe() {
  if (!queueModuleRef) {
    try {
      queueModuleRef = require('../pipeline/productionJobQueue');
    } catch (_err) {
      return null;
    }
  }
  return queueModuleRef;
}

function getProductionJobQueueSafe() {
  return getProductionJobQueueModuleSafe()?.productionJobQueue || null;
}

module.exports = {
  getUploadsDir,
  getProjectsDir,
  isSafeUploadPath,
  EPISODE_MANIFEST_KEYS,
  EPISODE_SIDECAR_OVERRIDE_KEYS,
  seriesCreationLocks,
  seriesMetadataCache,
  loggedHydratedEpisodes,
  activeEpisodeVoiceLocks,
  acquireEpisodeVoiceLock,
  isEpisodeVoiceActive,
  hasAnyActiveEpisodeVoice,
  sanitizeProjectName,
  sanitizeEpisodeId,
  isTraversalIdentifier,
  buildSeriesCacheKey,
  getSeriesLockKey,
  ensureEpisodeDirectoryPaths,
  ensureEpisodeDirectories,
  ensureEpisodeDirectoriesAsync,
  withSeriesMetadataLock,
  resetHydrationLogForTesting,
  pathExistsAsync,
  safeUnlinkAsync,
  safeUnlinkSync,
  safeReadJsonSync,
  firstTruthy,
  firstDefined,
  getBatchExportModuleSafe,
  getProductionJobQueueModuleSafe,
  getProductionJobQueueSafe,
};
