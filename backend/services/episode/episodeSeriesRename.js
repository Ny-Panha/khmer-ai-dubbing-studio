const fs = require('fs');
const path = require('path');
const {
  getProjectsDir,
  seriesMetadataCache,
  sanitizeProjectName,
  buildSeriesCacheKey,
  withSeriesMetadataLock,
  safeReadJsonSync,
  getBatchExportModuleSafe,
  getProductionJobQueueSafe,
} = require('./episodeLocking');
const {
  getSeriesMetadata,
  saveSeriesMetadata,
} = require('./episodeStorage');

const WINDOWS_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function sanitizeSeriesFolderBaseName(name) {
  let clean = sanitizeProjectName(name)
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (!clean || clean === '.' || clean === '..') {
    clean = `series_${Date.now()}`;
  }
  if (WINDOWS_RESERVED_NAMES.test(clean)) {
    clean = `${clean}_series`;
  }
  return clean.slice(0, 80);
}

function listExistingSeriesDirNames(projectsDir = getProjectsDir()) {
  if (!fs.existsSync(projectsDir)) return [];
  try {
    return fs
      .readdirSync(projectsDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .map((ent) => ent.name);
  } catch (_err) {
    return [];
  }
}

function isSeriesFolderNameTaken(candidate, existingNames, excludeCurrentId = null) {
  const isWin = process.platform === 'win32';
  const normCand = isWin ? candidate.toLowerCase() : candidate;
  const normExcl = excludeCurrentId ? (isWin ? String(excludeCurrentId).toLowerCase() : String(excludeCurrentId)) : null;
  return existingNames.some((name) => {
    const normName = isWin ? name.toLowerCase() : name;
    if (normExcl && normName === normExcl) return false;
    return normName === normCand;
  });
}

function resolveUniqueSeriesFolderId(desiredTitle, options = {}) {
  const projectsDir = options.projectsDir || getProjectsDir();
  const excludeCurrentId = options.excludeCurrentId || null;
  const base = sanitizeSeriesFolderBaseName(desiredTitle);
  const existing = listExistingSeriesDirNames(projectsDir);

  if (!isSeriesFolderNameTaken(base, existing, excludeCurrentId)) return base;
  for (let suffix = 2; suffix <= 999; suffix++) {
    const next = `${base}_${suffix}`;
    if (!isSeriesFolderNameTaken(next, existing, excludeCurrentId)) return next;
  }
  return `${base}_${Date.now()}`;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function rewriteSeriesIdInString(str, oldId, newId) {
  if (typeof str !== 'string' || !str || oldId === newId) return str;
  const encOld = encodeURIComponent(oldId);
  const encNew = encodeURIComponent(newId);
  let out = str;

  const reDir = new RegExp(`((?:^|[\\/\\\\])projects[\\/\\\\])${escapeRegExp(oldId)}(?=[\\/\\\\]|$)`, 'g');
  out = out.replace(reDir, `$1${newId}`);

  if (encOld !== oldId) {
    const reEncDir = new RegExp(`((?:^|/)projects/)${escapeRegExp(encOld)}(?=/|$)`, 'g');
    out = out.replace(reEncDir, `$1${encNew}`);
  }

  const reQueryEnc = new RegExp(`(projects%2[fF])${escapeRegExp(encOld)}(%2[fF]|$|&)`, 'g');
  out = out.replace(reQueryEnc, `$1${encNew}$2`);
  return out;
}

function rewriteSeriesIdReferences(value, oldId, newId) {
  if (!value || oldId === newId) return value;
  if (typeof value === 'string') return rewriteSeriesIdInString(value, oldId, newId);
  if (Array.isArray(value)) return value.map((item) => rewriteSeriesIdReferences(item, oldId, newId));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = rewriteSeriesIdReferences(v, oldId, newId);
    }
    return out;
  }
  return value;
}

function sleepSyncBrief(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_err) {
    const until = Date.now() + ms;
    let ticks = 0;
    while (Date.now() < until) {
      ticks += 1;
    }
    return ticks;
  }
  return 0;
}

function attemptRenameWithRetry(src, dst, maxRetries, retryDelay) {
  let lastErr = null;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const isRetryable = Boolean(err && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code));
      if (isRetryable && attempt < maxRetries - 1) {
        sleepSyncBrief(retryDelay);
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
}

function safeRenameDirectorySync(oldDir, newDir, maxRetries = 8, retryDelay = 80) {
  const isCaseOnlyRename =
    process.platform === 'win32' &&
    oldDir.toLowerCase() === newDir.toLowerCase() &&
    oldDir !== newDir;

  if (!isCaseOnlyRename) {
    attemptRenameWithRetry(oldDir, newDir, maxRetries, retryDelay);
    return;
  }

  const tempDir = `${oldDir}.__rename_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  attemptRenameWithRetry(oldDir, tempDir, maxRetries, retryDelay);
  try {
    attemptRenameWithRetry(tempDir, newDir, maxRetries, retryDelay);
  } catch (err) {
    try {
      attemptRenameWithRetry(tempDir, oldDir, maxRetries, retryDelay);
    } catch (_rollbackErr) {
      console.warn(`[EpisodeService] Rollback rename failed for ${tempDir}`);
    }
    throw err;
  }
}

function checkRenameJobConflicts(cleanOld) {
  const q = getProductionJobQueueSafe();
  if (q?.inMemoryJobs) {
    for (const job of q.inMemoryJobs.values()) {
      if (job?.seriesId === cleanOld && (job.status === 'running' || job.status === 'queued')) {
        return {
          success: false,
          statusCode: 409,
          error: 'កំពុងមាន Job ដំណើរការលើរឿងនេះ! សូមផ្អាក ឬរង់ចាំ Job ចប់សិន មុននឹងប្តូរឈ្មោះ Folder។',
        };
      }
    }
  }
  const batchMod = getBatchExportModuleSafe();
  if (batchMod && typeof batchMod.getLatestBatchExportJob === 'function') {
    const activeBatch = batchMod.getLatestBatchExportJob(cleanOld);
    if (activeBatch && activeBatch.status === 'running') {
      return {
        success: false,
        statusCode: 409,
        error: 'កំពុង Export/Merge រឿងនេះ! សូមផ្អាក ឬរង់ចាំ Export ចប់សិន មុននឹងប្តូរឈ្មោះ Folder។',
      };
    }
  }
  return null;
}

function rewriteJsonDirSidecars(dirPath, cleanOld, targetId, { suffix, pretty }) {
  if (!fs.existsSync(dirPath)) return;
  for (const fileName of fs.readdirSync(dirPath)) {
    if (!fileName.endsWith(suffix)) continue;
    const filePath = path.join(dirPath, fileName);
    const raw = safeReadJsonSync(filePath, null);
    if (!raw || typeof raw !== 'object') continue;
    try {
      const nextObj = rewriteSeriesIdReferences(raw, cleanOld, targetId);
      if (nextObj.seriesId === cleanOld) nextObj.seriesId = targetId;
      fs.writeFileSync(filePath, pretty ? JSON.stringify(nextObj, null, 2) : JSON.stringify(nextObj), 'utf8');
    } catch (_err) {
      continue;
    }
  }
}

function rewriteRenamedEpisodeSidecars(newDir, cleanOld, targetId) {
  const episodesRoot = path.join(newDir, 'episodes');
  if (!fs.existsSync(episodesRoot)) return;
  try {
    for (const epEnt of fs.readdirSync(episodesRoot, { withFileTypes: true })) {
      if (!epEnt.isDirectory()) continue;
      rewriteJsonDirSidecars(path.join(episodesRoot, epEnt.name, 'audio'), cleanOld, targetId, {
        suffix: '.meta.json',
        pretty: true,
      });
      rewriteJsonDirSidecars(path.join(episodesRoot, epEnt.name, 'jobs'), cleanOld, targetId, {
        suffix: '.json',
        pretty: false,
      });
    }
  } catch (_err) {
    // Non-fatal sidecar rewrite notice
  }
}

/**
 * Rename a series title AND its physical directory under backend/uploads/projects/<newName>
 * atomically, rewriting internal project directory references in series.json and audio sidecars.
 */
async function renameSeries(oldSeriesId, newTitle, options = {}) {
  const cleanTitle = typeof newTitle === 'string' ? newTitle.trim() : '';
  if (!oldSeriesId || !cleanTitle) {
    return { success: false, statusCode: 400, error: 'seriesId និងឈ្មោះថ្មីត្រូវបានទាមទារ' };
  }

  const projectsDir = options.projectsDir || getProjectsDir();
  const cleanOld = sanitizeProjectName(oldSeriesId);
  const targetId = sanitizeSeriesFolderBaseName(cleanTitle);

  return await withSeriesMetadataLock(cleanOld, () => {
    const oldDir = path.join(projectsDir, cleanOld);
    const newDir = path.join(projectsDir, targetId);

    if (cleanOld !== targetId) {
      const conflict = checkRenameJobConflicts(cleanOld);
      if (conflict) return conflict;

      const existingNames = listExistingSeriesDirNames(projectsDir);
      if (isSeriesFolderNameTaken(targetId, existingNames, cleanOld)) {
        return {
          success: false,
          statusCode: 409,
          error: `Folder រឿងឈ្មោះ "${targetId}" មានរួចហើយ! សូមដាក់ឈ្មោះផ្សេង។`,
        };
      }
    }

    const existingSeries = fs.existsSync(oldDir)
      ? getSeriesMetadata(cleanOld, { forceDisk: true, projectsDir })
      : null;
    if (!existingSeries && !fs.existsSync(oldDir)) {
      return { success: false, statusCode: 404, error: `រកមិនឃើញ Folder រឿង (${cleanOld}) ទេ` };
    }

    if (cleanOld === targetId) {
      const savedSame = saveSeriesMetadata(
        { ...existingSeries, id: cleanOld, title: cleanTitle, updatedAt: Date.now() },
        { projectsDir }
      );
      return { success: true, renamedFolder: false, oldSeriesId: cleanOld, newSeriesId: cleanOld, series: savedSame };
    }

    try {
      if (fs.existsSync(oldDir)) safeRenameDirectorySync(oldDir, newDir);
      else fs.mkdirSync(newDir, { recursive: true });
    } catch (renameErr) {
      console.error(`[EpisodeService] Failed to rename folder ${cleanOld} -> ${targetId}:`, renameErr.message);
      return {
        success: false,
        statusCode: 423,
        error: `មិនអាចប្តូរឈ្មោះ Folder លើ Disk បានទេ (${renameErr.code || renameErr.message}) — សូមបិទ File វីដេអូ ឬកម្មវិធីដែលកំពុងបើក Folder នេះសិន!`,
      };
    }

    seriesMetadataCache.delete(buildSeriesCacheKey(cleanOld, projectsDir));
    const rewritten = rewriteSeriesIdReferences(existingSeries, cleanOld, targetId);
    rewritten.id = targetId;
    rewritten.title = cleanTitle;
    rewritten.updatedAt = Date.now();

    const savedRenamed = saveSeriesMetadata(rewritten, { projectsDir });
    rewriteRenamedEpisodeSidecars(newDir, cleanOld, targetId);

    console.log(`[EpisodeService] 📁 Renamed series folder on disk: "${cleanOld}" ➜ "${targetId}" (title: "${cleanTitle}")`);
    return {
      success: true,
      renamedFolder: true,
      oldSeriesId: cleanOld,
      newSeriesId: targetId,
      series: savedRenamed,
    };
  }, { projectsDir });
}

module.exports = {
  sanitizeSeriesFolderBaseName,
  listExistingSeriesDirNames,
  isSeriesFolderNameTaken,
  resolveUniqueSeriesFolderId,
  rewriteSeriesIdInString,
  rewriteSeriesIdReferences,
  safeRenameDirectorySync,
  renameSeries,
};
