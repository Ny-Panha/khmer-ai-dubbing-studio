const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  getNextAvailableEpisodeNumber,
  createEpisode,
} = require('../../models/episodeModel');
const {
  normalizeScopedVideoEditSettings,
  readGlobalVideoEditSettings,
} = require('../globalLogoSettingsService');
const {
  getUploadsDir,
  getProjectsDir,
  isSafeUploadPath,
  seriesMetadataCache,
  sanitizeProjectName,
  sanitizeEpisodeId,
  isTraversalIdentifier,
  buildSeriesCacheKey,
  ensureEpisodeDirectoriesAsync,
  withSeriesMetadataLock,
  getProductionJobQueueModuleSafe,
  getProductionJobQueueSafe,
} = require('./episodeLocking');
const {
  readSeriesManifestAsync,
  readEpisodeFromManifestAsync,
  saveEpisodeDataAndManifestAsync,
  saveSeriesMetadataAsync,
} = require('./episodeStorageAsync');
const { getInheritedVideoEditSettings } = require('./episodeVideoSettings');

function applyInheritedVideoEditToNewEpisode(newEp, cleanSeries, series, options) {
  const inheritedVe = getInheritedVideoEditSettings(cleanSeries, null, {
    series,
    projectsDir: options.projectsDir,
    videoEditStoragePath: options.videoEditStoragePath,
  });
  const hasDefaultSource = Boolean(
    series?.videoEditSettings || readGlobalVideoEditSettings(options.videoEditStoragePath).initialized
  );
  if (!inheritedVe || !hasDefaultSource) return;

  const normalizedVe = normalizeScopedVideoEditSettings(inheritedVe);
  const inheritedStamp = Number(series?.videoEditSettings?.updatedAt || Date.now());
  newEp.videoEditSettings = {
    ...normalizedVe,
    updatedAt: inheritedStamp,
    scope: series?.videoEditSettings ? 'folder' : 'global',
  };
  newEp.voiceSettings = {
    ...(newEp.voiceSettings && typeof newEp.voiceSettings === 'object' ? newEp.voiceSettings : {}),
    ...normalizedVe,
  };
}

/**
 * Create a new Episode with atomic numbering and isolated directory guarantee.
 */
async function createNewEpisode(seriesId, options = {}) {
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();

  return await withSeriesMetadataLock(cleanSeries, async () => {
    const series = await readSeriesManifestAsync(cleanSeries, { projectsDir });
    if (!series) throw new Error(`Series "${cleanSeries}" not found`);
    const existing = series.episodes || [];

    const nextNum = (typeof options.requestedNumber === 'number' && options.requestedNumber > 0)
      ? options.requestedNumber
      : getNextAvailableEpisodeNumber(existing);

    const newEp = createEpisode({
      episodeNumber: nextNum,
      title: options.customTitle || `ភាគទី ${nextNum} (EP${nextNum})`,
      existingEpisodes: existing,
    });

    applyInheritedVideoEditToNewEpisode(newEp, cleanSeries, series, options);
    await ensureEpisodeDirectoriesAsync(cleanSeries, newEp.id, projectsDir);

    series.episodes = [...existing, newEp];
    await saveSeriesMetadataAsync(series, { projectsDir });

    console.log(`[EpisodeService] Created Episode #${newEp.episodeNumber} (${newEp.id}) for series "${cleanSeries}".`);
    return newEp;
  }, { projectsDir });
}

function cancelJobSafely(q, jobId) {
  try {
    q.cancelJob(jobId);
  } catch (cancelErr) {
    console.warn(`[EpisodeService] Failed to cancel job ${jobId}:`, cancelErr.message);
  }
}

function cancelSeriesJobsOnDelete(cleanSeries) {
  const q = getProductionJobQueueSafe();
  if (!q) return;
  try {
    if (q.inMemoryJobs) {
      for (const [jobId, job] of q.inMemoryJobs.entries()) {
        if (job?.seriesId !== cleanSeries) continue;
        if (job.status === 'running' || job.status === 'queued') {
          cancelJobSafely(q, jobId);
        }
      }
    }
    if (q.activeEpisodeLocks) {
      for (const lockKey of Array.from(q.activeEpisodeLocks.keys())) {
        if (lockKey.startsWith(`${cleanSeries}/`)) q.activeEpisodeLocks.delete(lockKey);
      }
    }
  } catch (err) {
    console.warn(`[EpisodeService] Non-fatal queue cleanup warning for "${cleanSeries}":`, err.message);
  }
}

async function cancelSourceProxiesSafe(targetPath) {
  if (!targetPath) return 0;
  try {
    const proxyMod = require('../sourceProxyService');
    if (typeof proxyMod?.cancelProxiesUnderPath === 'function') {
      return await proxyMod.cancelProxiesUnderPath(targetPath);
    }
  } catch (err) {
    console.warn('[EpisodeService] Non-fatal source-proxy cancel warning:', err.message);
  }
  return 0;
}

/**
 * Delete an entire series and remove its directory from disk atomically.
 */
async function deleteSeries(seriesId, options = {}) {
  if (isTraversalIdentifier(seriesId)) {
    return { success: false, error: 'Invalid seriesId' };
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);

  seriesMetadataCache.delete(buildSeriesCacheKey(cleanSeries, projectsDir));
  cancelSeriesJobsOnDelete(cleanSeries);
  await cancelSourceProxiesSafe(seriesDir);

  if (fs.existsSync(projectsDir)) {
    if (!isSafeUploadPath(seriesDir, projectsDir)) {
      return { success: false, error: `Refused to delete path outside projects directory: ${cleanSeries}` };
    }
    try {
      await fsp.rm(seriesDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  console.log(`[EpisodeService] 🗑️ Deleted series "${cleanSeries}" from disk.`);
  return {
    success: true,
    seriesId: cleanSeries,
    message: `Series ${cleanSeries} deleted successfully.`,
  };
}

function isGenericEpisodeTitle(title, oldNum) {
  if (!title) return true;
  const trimmed = title.trim();
  return (
    new RegExp(`^ភាគទី\\s*${oldNum}\\s*\\(EP${oldNum}\\)$`, 'i').test(trimmed) ||
    /^ភាគទី\s*[\d០-៩]+\s*\(EP[\d០-៩]+\)$/i.test(trimmed) ||
    /^\(EP[\d០-៩]+\)$/i.test(trimmed) ||
    /^ភាគទី\s*[\d០-៩]+$/i.test(trimmed) ||
    /^Episode\s*[\d]+$/i.test(trimmed)
  );
}

function renumberRemainingEpisodes(episodes) {
  const prefixRegex = /^(?:ភាគទី|ភាគ|EP|Episode)\s*[:#\s]*\d+\s*[:\-\s]*/i;
  episodes.forEach((ep, idx) => {
    const newNum = idx + 1;
    const oldNum = ep.episodeNumber;
    ep.episodeNumber = newNum;

    if (isGenericEpisodeTitle(ep.title, oldNum)) {
      ep.title = `ភាគទី ${newNum} (EP${newNum})`;
      ep.displayTitle = ep.title;
      return;
    }
    if (typeof ep.title === 'string' && prefixRegex.test(ep.title)) {
      const rest = ep.title.replace(prefixRegex, '').trim();
      ep.title = `ភាគទី ${newNum}: ${rest}`;
      if (ep.displayTitle) {
        const restDisplay = ep.displayTitle.replace(prefixRegex, '').trim();
        ep.displayTitle = `ភាគទី ${newNum}: ${restDisplay}`;
      }
    }
  });
}

/**
 * Delete an episode while preserving all other episodes and assets.
 */
async function deleteEpisode(seriesId, episodeId, options = {}) {
  if (isTraversalIdentifier(seriesId) || isTraversalIdentifier(episodeId)) {
    return { success: false, error: 'Invalid seriesId or episodeId' };
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEp = sanitizeEpisodeId(episodeId);
  const projectsDir = options.projectsDir || getProjectsDir();
  const seriesDir = path.join(projectsDir, cleanSeries);

  const series = await readSeriesManifestAsync(cleanSeries, { projectsDir });
  if (!series) {
    return { success: false, error: `Series ${cleanSeries} not found.` };
  }

  const episodesRoot = path.join(seriesDir, 'episodes');
  const epDir = path.join(episodesRoot, cleanEp);
  const targetEp = (series.episodes || []).find((e) => String(e.id) === cleanEp);
  if (!targetEp) {
    if (fs.existsSync(episodesRoot) && isSafeUploadPath(epDir, episodesRoot)) {
      await cancelSourceProxiesSafe(epDir);
      await fsp.rm(epDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    return {
      success: true,
      alreadyDeleted: true,
      message: `Episode ${cleanEp} is already deleted or not found in series ${cleanSeries}.`,
      remainingEpisodes: series.episodes || [],
    };
  }

  series.episodes = (series.episodes || []).filter((e) => String(e.id) !== cleanEp);
  if (series.episodes.length === 0) {
    const defaultEp = createEpisode(1, 'ភាគទី 1 (EP1)', null, []);
    series.episodes = [defaultEp];
    await ensureEpisodeDirectoriesAsync(cleanSeries, defaultEp.id, projectsDir);
  } else {
    renumberRemainingEpisodes(series.episodes);
  }

  await saveSeriesMetadataAsync(series, { projectsDir });

  if (fs.existsSync(episodesRoot) && isSafeUploadPath(epDir, episodesRoot)) {
    await cancelSourceProxiesSafe(epDir);
    await fsp.rm(epDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  console.log(`[EpisodeService] Deleted Episode ${cleanEp} from series "${cleanSeries}". Remaining episodes re-indexed sequentially (1..${series.episodes.length}).`);
  return { success: true, remainingEpisodes: series.episodes };
}

async function backupBeforeEpisodeReset(targetEp, resetType, backupsDir, metaPath, seriesDir) {
  try {
    await fsp.mkdir(backupsDir, { recursive: true });
    const now = Date.now();
    if (targetEp.scriptData) {
      await fsp.writeFile(
        path.join(backupsDir, `reset_${resetType}_script_${now}.json`),
        JSON.stringify(targetEp.scriptData, null, 2),
        'utf8'
      );
    }
    await fsp.copyFile(metaPath, path.join(seriesDir, `series.json.backup_${now}`));
  } catch (bErr) {
    console.warn('[ResetEpisodeState] Backup notice:', bErr.message);
  }
}

function cancelActiveEpisodeJob(cleanSeries, cleanEp) {
  const queueMod = getProductionJobQueueModuleSafe();
  const q = queueMod?.productionJobQueue || null;
  if (!q || typeof q.hasActiveJobForEpisode !== 'function' || !q.hasActiveJobForEpisode(cleanSeries, cleanEp)) {
    return;
  }
  try {
    const active = q.getActiveJobForEpisode(cleanSeries, cleanEp);
    if (active?.jobId && typeof queueMod?.cancelJob === 'function') {
      queueMod.cancelJob(active.jobId);
    }
  } catch (err) {
    console.warn('[ResetEpisodeState] Cancel active job notice:', err.message);
  }
  try {
    q.releaseEpisodeLock(cleanSeries, cleanEp);
  } catch (err) {
    console.warn('[ResetEpisodeState] Release episode lock notice:', err.message);
  }
}

async function clearDirFilesMatching(dirPath, predicate, { warnOnError = false, warnLabel = '' } = {}) {
  try {
    const files = (await fsp.readdir(dirPath)).filter(predicate);
    for (const file of files) {
      await fsp.unlink(path.join(dirPath, file));
    }
  } catch (err) {
    if (err.code === 'ENOENT') return;
    if (warnOnError) {
      console.warn(warnLabel, err.message);
      return;
    }
    throw err;
  }
}

function clearSegmentAudioRefsForVoiceReset(targetEp) {
  if (!Array.isArray(targetEp.scriptData?.segments)) return;
  targetEp.scriptData.segments = targetEp.scriptData.segments.map((seg) => ({
    ...seg,
    audioPath: null,
    audioFile: null,
    audioUrl: null,
    audioFileName: null,
    ttsStatus: 'pending',
    audioDuration: null,
    audioDurationSec: null,
    audioDurationMs: null,
    rawAudioDur: null,
    originalAudioDuration: null,
    finalAudioDuration: null,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioGenerated: false,
    audioOutdated: false,
  }));
  targetEp.scriptData.updatedAt = Date.now();
}

/**
 * Safely reset an episode's generated script or voice state.
 * - 'script': Clears scriptData, audio references, disk audio, and old jobs. Original video is NEVER touched.
 * - 'voice': Keeps translated scriptData, but clears audio references and disk audio files.
 */
async function resetEpisodeState(seriesId, episodeId, options = {}) {
  const resetType = options.resetType === 'voice' ? 'voice' : 'script';
  const projectsDir = options.projectsDir || getProjectsDir();
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEp = sanitizeEpisodeId(episodeId);

  return await withSeriesMetadataLock(cleanSeries, async () => {
    const seriesDir = path.join(projectsDir, cleanSeries);
    const metaPath = path.join(seriesDir, 'series.json');
    try {
      await fsp.access(metaPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      throw new Error(`Series not found: ${cleanSeries}`);
    }

    const series = await readSeriesManifestAsync(cleanSeries, { projectsDir });
    if (!series || !Array.isArray(series.episodes)) {
      throw new Error(`Series not found: ${cleanSeries}`);
    }

    const targetManifestEp = series.episodes.find(
      (e) => sanitizeEpisodeId(e.id) === cleanEp || String(e.id) === String(episodeId)
    );
    if (!targetManifestEp) {
      throw new Error(`Episode ${cleanEp} not found in series ${cleanSeries}`);
    }
    const targetEp = await readEpisodeFromManifestAsync(cleanSeries, targetManifestEp, { projectsDir });
    const epDir = path.join(seriesDir, 'episodes', cleanEp);

    await backupBeforeEpisodeReset(targetEp, resetType, path.join(epDir, 'backups'), metaPath, seriesDir);
    cancelActiveEpisodeJob(cleanSeries, cleanEp);

    await clearDirFilesMatching(
      path.join(epDir, 'audio'),
      (f) => f.endsWith('.mp3') || f.endsWith('.wav') || f.endsWith('.json'),
      { warnOnError: true, warnLabel: '[ResetEpisodeState] Audio cleanup notice:' }
    );

    targetEp.audioGenerated = false;
    targetEp.audioOutdated = false;
    targetEp.hasAudio = false;
    targetEp.fullAudioUrl = null;
    targetEp.fullAudioPath = null;
    targetEp.renderedVideo = null;

    if (resetType === 'script') {
      await clearDirFilesMatching(path.join(epDir, 'jobs'), (f) => f.endsWith('.json'));
      // Remove only chunk cache files belonging to this specific series + episode (never wipe other series)
      const chunksCacheDir = path.resolve(getUploadsDir(), 'cache', 'chunks');
      try {
        const chunkFiles = await fsp.readdir(chunksCacheDir);
        for (const f of chunkFiles) {
          if (!f.startsWith('chunk_') || !f.endsWith('.json')) continue;
          const fullChunkPath = path.join(chunksCacheDir, f);
          try {
            const raw = await fsp.readFile(fullChunkPath, 'utf8');
            const parsed = JSON.parse(raw);
            const fileSeries = parsed?.seriesId ? sanitizeProjectName(parsed.seriesId) : null;
            const fileEp = parsed?.episodeId ? sanitizeEpisodeId(parsed.episodeId) : null;
            if (fileSeries === cleanSeries && fileEp === cleanEp) {
              await fsp.unlink(fullChunkPath);
            }
          } catch (_chunkErr) {
            // Skip unreadable/unrelated chunk cache entries
          }
        }
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      targetEp.scriptData = null;
      targetEp.status = 'uploaded';
      try {
        await fsp.unlink(path.join(epDir, 'script.json'));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    } else {
      clearSegmentAudioRefsForVoiceReset(targetEp);
    }

    targetEp.lastModified = Date.now();
    series.episodes = series.episodes.map((ep) => (String(ep.id) === String(targetEp.id) ? targetEp : ep));
    await saveEpisodeDataAndManifestAsync(series, targetEp, { projectsDir });

    console.log(`[ResetEpisodeState] ✅ Episode ${cleanEp} in "${cleanSeries}" reset successfully (${resetType}).`);
    return {
      success: true,
      seriesId: cleanSeries,
      episodeId: cleanEp,
      resetType,
      episode: targetEp,
    };
  }, { projectsDir });
}

module.exports = {
  createNewEpisode,
  deleteSeries,
  deleteEpisode,
  resetEpisodeState,
};
