const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  EPISODE_MANIFEST_KEYS,
  EPISODE_SIDECAR_OVERRIDE_KEYS,
  sanitizeEpisodeId,
  safeUnlinkAsync,
  safeUnlinkSync,
} = require('./episodeLocking');

function buildTempFilePath(filePath) {
  const dir = path.dirname(filePath);
  const rand = Math.random().toString(36).substring(2, 7);
  return path.join(dir, `.tmp_${path.basename(filePath)}_${Date.now()}_${rand}`);
}

async function atomicWriteJsonAsync(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tempPath = buildTempFilePath(filePath);
  await fsp.writeFile(tempPath, JSON.stringify(data), 'utf8');
  try {
    await fsp.rename(tempPath, filePath);
  } catch (renameErr) {
    try {
      await fsp.copyFile(tempPath, filePath);
      await fsp.unlink(tempPath);
    } catch (copyErr) {
      await safeUnlinkAsync(tempPath);
      copyErr.cause = renameErr;
      throw copyErr;
    }
  }
}

function atomicWriteJsonSync(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = buildTempFilePath(filePath);
  fs.writeFileSync(tempPath, JSON.stringify(data), 'utf8');
  try {
    fs.renameSync(tempPath, filePath);
  } catch (renameErr) {
    try {
      fs.copyFileSync(tempPath, filePath);
      fs.unlinkSync(tempPath);
    } catch (copyErr) {
      safeUnlinkSync(tempPath);
      copyErr.cause = renameErr;
      throw copyErr;
    }
  }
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
  getEpisodeDataPath,
  extractEpisodeData,
  ensurePhase3Backup,
  ensurePhase3BackupSync,
  compactRedundantEpisodeScriptCopies,
};
