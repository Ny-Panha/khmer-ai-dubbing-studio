const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const {
  EPISODE_MANIFEST_KEYS,
  EPISODE_SIDECAR_OVERRIDE_KEYS,
  sanitizeEpisodeId,
  safeUnlinkAsync,
  safeUnlinkSync,
} = require('./episodeLocking');

const MAX_SIDECAR_CACHE_ENTRIES = 4000;
const sidecarContentCache = new Map();

function hashJsonString(jsonStr) {
  return crypto.createHash('sha1').update(jsonStr).digest('hex');
}

function setSidecarCacheEntry(resolvedPath, entry) {
  if (sidecarContentCache.size >= MAX_SIDECAR_CACHE_ENTRIES && !sidecarContentCache.has(resolvedPath)) {
    const oldestKey = sidecarContentCache.keys().next().value;
    if (oldestKey !== undefined) sidecarContentCache.delete(oldestKey);
  }
  sidecarContentCache.set(resolvedPath, entry);
}

function recordSidecarCacheFromDiskSync(filePath, rawJson) {
  if (!filePath || typeof rawJson !== 'string') return;
  try {
    const resolvedPath = path.resolve(filePath);
    const stat = fs.statSync(resolvedPath);
    setSidecarCacheEntry(resolvedPath, {
      sha1: hashJsonString(rawJson),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  } catch (_err) {}
}

async function recordSidecarCacheFromDiskAsync(filePath, rawJson) {
  if (!filePath || typeof rawJson !== 'string') return;
  try {
    const resolvedPath = path.resolve(filePath);
    const stat = await fsp.stat(resolvedPath);
    setSidecarCacheEntry(resolvedPath, {
      sha1: hashJsonString(rawJson),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  } catch (_err) {}
}

function clearSidecarContentCacheForTesting() {
  sidecarContentCache.clear();
}

function buildTempFilePath(filePath) {
  const dir = path.dirname(filePath);
  const rand = Math.random().toString(36).substring(2, 7);
  return path.join(dir, `.tmp_${path.basename(filePath)}_${Date.now()}_${rand}`);
}

const WINDOWS_RENAME_RETRY_DELAYS_MS = [15, 30, 50, 80, 120, 180];

function isTransientFsLockError(err) {
  const code = err?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleepSyncBestEffort(ms) {
  const deadline = Date.now() + Math.max(1, ms);
  while (Date.now() < deadline) {
    // Brief bounded spin for Windows antivirus/reader file handle release during sync atomic rename
  }
}

async function atomicWriteJsonStringAsync(filePath, jsonStr) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tempPath = buildTempFilePath(filePath);
  await fsp.writeFile(tempPath, jsonStr, 'utf8');
  let lastRenameErr = null;
  for (let attempt = 0; attempt <= WINDOWS_RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await fsp.rename(tempPath, filePath);
      return;
    } catch (renameErr) {
      lastRenameErr = renameErr;
      if (isTransientFsLockError(renameErr) && attempt < WINDOWS_RENAME_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, WINDOWS_RENAME_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      break;
    }
  }
  try {
    await fsp.copyFile(tempPath, filePath);
    await fsp.unlink(tempPath);
  } catch (copyErr) {
    await safeUnlinkAsync(tempPath);
    copyErr.cause = lastRenameErr;
    throw copyErr;
  }
}

function atomicWriteJsonStringSync(filePath, jsonStr) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = buildTempFilePath(filePath);
  fs.writeFileSync(tempPath, jsonStr, 'utf8');
  let lastRenameErr = null;
  const syncRetryDelays = [10, 20, 40];
  for (let attempt = 0; attempt <= syncRetryDelays.length; attempt++) {
    try {
      fs.renameSync(tempPath, filePath);
      return;
    } catch (renameErr) {
      lastRenameErr = renameErr;
      if (isTransientFsLockError(renameErr) && attempt < syncRetryDelays.length) {
        sleepSyncBestEffort(syncRetryDelays[attempt]);
        continue;
      }
      break;
    }
  }
  try {
    fs.copyFileSync(tempPath, filePath);
    fs.unlinkSync(tempPath);
  } catch (copyErr) {
    safeUnlinkSync(tempPath);
    copyErr.cause = lastRenameErr;
    throw copyErr;
  }
}

async function atomicWriteJsonAsync(filePath, data) {
  const jsonStr = JSON.stringify(data);
  await atomicWriteJsonStringAsync(filePath, jsonStr);
  await recordSidecarCacheFromDiskAsync(filePath, jsonStr);
}

function atomicWriteJsonSync(filePath, data) {
  const jsonStr = JSON.stringify(data);
  atomicWriteJsonStringSync(filePath, jsonStr);
  recordSidecarCacheFromDiskSync(filePath, jsonStr);
}

async function atomicWriteJsonIfChangedAsync(filePath, data) {
  const resolvedPath = path.resolve(filePath);
  const jsonStr = JSON.stringify(data);
  const nextSha1 = hashJsonString(jsonStr);
  const cached = sidecarContentCache.get(resolvedPath);
  if (cached && cached.sha1 === nextSha1) {
    try {
      const stat = await fsp.stat(resolvedPath);
      if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs) {
        return false;
      }
    } catch (_err) {}
  }
  await atomicWriteJsonStringAsync(resolvedPath, jsonStr);
  await recordSidecarCacheFromDiskAsync(resolvedPath, jsonStr);
  return true;
}

function atomicWriteJsonIfChangedSync(filePath, data) {
  const resolvedPath = path.resolve(filePath);
  const jsonStr = JSON.stringify(data);
  const nextSha1 = hashJsonString(jsonStr);
  const cached = sidecarContentCache.get(resolvedPath);
  if (cached && cached.sha1 === nextSha1) {
    try {
      const stat = fs.statSync(resolvedPath);
      if (stat.size === cached.size && stat.mtimeMs === cached.mtimeMs) {
        return false;
      }
    } catch (_err) {}
  }
  atomicWriteJsonStringSync(resolvedPath, jsonStr);
  recordSidecarCacheFromDiskSync(resolvedPath, jsonStr);
  return true;
}

function getEpisodeDataPath(seriesDir, episodeId) {
  return path.join(seriesDir, 'episodes', sanitizeEpisodeId(episodeId), 'episode-data.json');
}

function extractEpisodeData(ep) {
  const data = {};
  for (const [key, value] of Object.entries(ep || {})) {
    const isManifestKey = EPISODE_MANIFEST_KEYS.has(key);
    const isSidecarOverride = EPISODE_SIDECAR_OVERRIDE_KEYS.has(key) && ep.isSummary !== true;
    if (!isManifestKey || isSidecarOverride) {
      data[key] = value;
    }
  }
  return data;
}

async function ensurePhase3Backup(metaPath) {
  const dir = path.dirname(metaPath);
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const baseName = path.basename(metaPath);
  if (!entries.includes(baseName)) return null;
  const prefix = `${baseName}.pre-phase3-backup-`;
  const existing = entries.find((name) => name.startsWith(prefix));
  if (existing) return path.join(dir, existing);
  const backupPath = `${metaPath}.pre-phase3-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await fsp.copyFile(metaPath, backupPath, fs.constants.COPYFILE_EXCL);
  return backupPath;
}

function ensurePhase3BackupSync(metaPath) {
  const dir = path.dirname(metaPath);
  if (!fs.existsSync(metaPath)) return null;
  const prefix = `${path.basename(metaPath)}.pre-phase3-backup-`;
  const existing = fs.readdirSync(dir).find((name) => name.startsWith(prefix));
  if (existing) return path.join(dir, existing);
  const backupPath = `${metaPath}.pre-phase3-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.copyFileSync(metaPath, backupPath, fs.constants.COPYFILE_EXCL);
  return backupPath;
}

/**
 * Strip duplicate scriptData.script mirror when scriptData.segments is already populated,
 * preventing multi-megabyte double serialization in series.json.
 */
function compactRedundantEpisodeScriptCopies(seriesObj) {
  if (!seriesObj || !Array.isArray(seriesObj.episodes)) return seriesObj;
  for (const ep of seriesObj.episodes) {
    const hasSegments = Array.isArray(ep?.scriptData?.segments) && ep.scriptData.segments.length > 0;
    if (hasSegments && Object.prototype.hasOwnProperty.call(ep.scriptData, 'script')) {
      delete ep.scriptData.script;
    }
  }
  return seriesObj;
}

module.exports = {
  atomicWriteJsonAsync,
  atomicWriteJsonSync,
  atomicWriteJsonIfChangedAsync,
  atomicWriteJsonIfChangedSync,
  recordSidecarCacheFromDiskSync,
  recordSidecarCacheFromDiskAsync,
  clearSidecarContentCacheForTesting,
  getEpisodeDataPath,
  extractEpisodeData,
  ensurePhase3Backup,
  ensurePhase3BackupSync,
  compactRedundantEpisodeScriptCopies,
};
