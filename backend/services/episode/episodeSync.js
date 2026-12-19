const path = require('path');
const { reconcileSegmentTextAliasesFromPrev } = require('../../models/segmentModel');
const {
  stripLogoSettingsFromObject,
  normalizeScopedVideoEditSettings,
} = require('../globalLogoSettingsService');
const {
  getUploadsDir,
  getProjectsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  withSeriesMetadataLock,
  pathExistsAsync,
  firstTruthy,
} = require('./episodeLocking');
const {
  isAudioRefForEpisode,
  quarantineCrossScopeEpisodeAudio,
  preserveSegmentAudioFromDisk,
} = require('./episodeAudioPreserve');
const { sanitizeRenderedVideoRefAsync } = require('./episodeHydration');
const {
  readSeriesMetadataAsync,
  saveSeriesMetadataAsync,
} = require('./episodeStorageAsync');

function shouldPreferDiskScriptData(incEp, incSegs, diskSegs, incUpdatedAt, diskUpdatedAt) {
  if (incEp?.isSummary === true && diskSegs.length > 0) return true;
  if (incUpdatedAt < diskUpdatedAt) return true;
  if (incEp?.scriptData?.explicitClear || diskSegs.length === 0) return false;
  if (incUpdatedAt > 0 && incUpdatedAt === diskUpdatedAt) return true;
  return incSegs.length === 0 || (diskUpdatedAt > 0 && incUpdatedAt === 0);
}

function shouldPreserveDiskSegmentAudio(resolvedScriptData, incEp, diskSegs) {
  return resolvedScriptData === incEp.scriptData &&
    Array.isArray(resolvedScriptData?.segments) &&
    resolvedScriptData.segments.length > 0 &&
    diskSegs.length > 0 &&
    !incEp?.scriptData?.explicitClear;
}

function getEpisodeSegmentsArray(ep) {
  return Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : [];
}

function resolveMergedScriptData(incEp, diskEp, incUpdatedAt, diskUpdatedAt) {
  const diskSegs = getEpisodeSegmentsArray(diskEp);
  const incSegs = getEpisodeSegmentsArray(incEp);
  let resolvedScriptData = incEp.scriptData;
  let resolvedStatus = incEp.status;

  if (shouldPreferDiskScriptData(incEp, incSegs, diskSegs, incUpdatedAt, diskUpdatedAt)) {
    resolvedScriptData = diskEp.scriptData;
    if (!resolvedStatus || resolvedStatus === 'uploaded') resolvedStatus = diskEp.status || 'translated';
  } else if (incSegs.length === 0 && diskSegs.length === 0 && resolvedScriptData?.hasScript) {
    resolvedScriptData = { ...resolvedScriptData, hasScript: false, totalSegments: 0, segments: [] };
  }

  if (shouldPreserveDiskSegmentAudio(resolvedScriptData, incEp, diskSegs)) {
    const diskByKey = new Map();
    diskSegs.forEach((seg, idx) => {
      if (!seg || typeof seg !== 'object') return;
      if (seg._uid) diskByKey.set(`u:${seg._uid}`, seg);
      if (seg.id !== undefined && seg.id !== null) diskByKey.set(`i:${seg.id}`, seg);
      if (seg.segmentId !== undefined && seg.segmentId !== null) diskByKey.set(`s:${seg.segmentId}`, seg);
      diskByKey.set(`idx:${idx}`, seg);
    });
    const alignedSegments = resolvedScriptData.segments.map((seg, idx) => {
      if (!seg || typeof seg !== 'object') return seg;
      const diskSeg = (seg._uid && diskByKey.get(`u:${seg._uid}`))
        || (seg.id !== undefined && seg.id !== null && diskByKey.get(`i:${seg.id}`))
        || (seg.segmentId !== undefined && seg.segmentId !== null && diskByKey.get(`s:${seg.segmentId}`))
        || diskByKey.get(`idx:${idx}`);
      return diskSeg ? reconcileSegmentTextAliasesFromPrev(seg, diskSeg) : seg;
    });
    resolvedScriptData = {
      ...resolvedScriptData,
      segments: preserveSegmentAudioFromDisk(alignedSegments, diskSegs),
    };
  }
  return { resolvedScriptData, resolvedStatus };
}

function resolveLatestVideoEditRecord(incVeObj, diskVeObj) {
  const incVe = incVeObj && typeof incVeObj === 'object' ? incVeObj : null;
  const diskVe = diskVeObj && typeof diskVeObj === 'object' ? diskVeObj : null;
  const incVeAt = Number(incVe?.updatedAt || 0);
  const diskVeAt = Number(diskVe?.updatedAt || 0);
  const resolved = (incVe || diskVe)
    ? (incVeAt >= diskVeAt && incVe ? incVe : (diskVe || incVe))
    : null;
  return { resolved, incVeAt, diskVeAt };
}

async function resolveMergedRenderedAndSettings(incEp, diskEp, projectsDir) {
  const checkDiskRv = projectsDir === getProjectsDir();
  const uploadsDir = getUploadsDir();
  const safeIncRv = await sanitizeRenderedVideoRefAsync(incEp.renderedVideo, { checkDisk: checkDiskRv, uploadsDir });
  const safeDiskRv = await sanitizeRenderedVideoRefAsync(diskEp.renderedVideo, { checkDisk: checkDiskRv, uploadsDir });

  const diskCutoff = Number(diskEp.renderInvalidatedAt) || 0;
  const incomingCutoff = Number(incEp.renderInvalidatedAt) || 0;
  const renderInvalidatedAt = Math.max(diskCutoff, incomingCutoff);
  const resolvedRenderedVideo = [safeIncRv, safeDiskRv]
    .filter((render) => render && (!renderInvalidatedAt || Number(render.renderedAt) > renderInvalidatedAt))
    .sort((a, b) => (Number(b.renderedAt) || 0) - (Number(a.renderedAt) || 0))[0] || null;

  const rawVoiceSource = incEp.voiceSettings !== undefined ? incEp.voiceSettings : diskEp.voiceSettings;
  let voiceSettings = stripLogoSettingsFromObject(rawVoiceSource);
  if (voiceSettings && typeof voiceSettings === 'object' && !Array.isArray(voiceSettings)) {
    const hasFlatVoiceKeys = Object.keys(voiceSettings).some(
      (k) => k !== 'audioMix' && k !== 'ttsDefaults' && k !== 'exportVideo' && k !== 'cleanBgm'
    );
    if (hasFlatVoiceKeys) {
      const cleaned = { ...voiceSettings };
      delete cleaned.audioMix;
      delete cleaned.ttsDefaults;
      delete cleaned.exportVideo;
      delete cleaned.cleanBgm;
      voiceSettings = cleaned;
    }
  }
  if (incomingCutoff < diskCutoff && voiceSettings && diskEp.voiceSettings) {
    for (const key of ['burnSubtitles', 'subtitleSize', 'subtitleStyle', 'subtitleColor']) {
      if (Object.hasOwn(diskEp.voiceSettings, key)) voiceSettings[key] = diskEp.voiceSettings[key];
      else delete voiceSettings[key];
    }
  }

  const { resolved: resolvedVideoEditSettings, incVeAt, diskVeAt } = resolveLatestVideoEditRecord(
    incEp.videoEditSettings,
    diskEp.videoEditSettings
  );
  if (resolvedVideoEditSettings && diskVeAt > incVeAt && voiceSettings && typeof voiceSettings === 'object') {
    Object.assign(voiceSettings, normalizeScopedVideoEditSettings(resolvedVideoEditSettings));
  }
  return { resolvedRenderedVideo, renderInvalidatedAt, voiceSettings, resolvedVideoEditSettings };
}

function isEpisodeChunkPath(filePath, episodeId) {
  return Boolean(filePath && (filePath.includes(`_${episodeId}_`) || filePath.includes('chunk_source')));
}

function isIncomingVideoUncutStale(diskHasChunk, incVideoPath, episodeId, incDuration, diskDuration) {
  if (!diskHasChunk || !incVideoPath) return false;
  return !isEpisodeChunkPath(incVideoPath, episodeId) && incDuration > (diskDuration * 1.5 || 1200);
}

async function resolveMergedVideoAndDuration(incEp, diskEp) {
  const diskVideoPath = firstTruthy(diskEp.sourceVideoPath, diskEp.video?.videoPath);
  const diskHasChunk = isEpisodeChunkPath(diskVideoPath, diskEp.id) && await pathExistsAsync(diskVideoPath);
  const incVideoPath = firstTruthy(incEp.sourceVideoPath, incEp.video?.videoPath);
  const incDuration = Number(incEp.duration) || 0;
  const diskDuration = Number(diskEp.duration) || 0;
  const preferDisk = isIncomingVideoUncutStale(diskHasChunk, incVideoPath, diskEp.id, incDuration, diskDuration);

  const duration = preferDisk ? diskDuration : (incDuration > 0 ? incDuration : diskDuration);
  const fallbackMeta = duration > 0 ? { duration, durationSec: duration } : null;
  return {
    video: preferDisk ? diskEp.video : firstTruthy(incEp.video, diskEp.video),
    videoFile: preferDisk ? diskEp.videoFile : firstTruthy(incEp.videoFile, diskEp.videoFile),
    sourceVideoPath: preferDisk ? diskEp.sourceVideoPath : firstTruthy(incEp.sourceVideoPath, diskEp.sourceVideoPath),
    duration,
    metadata: firstTruthy(incEp.metadata, diskEp.metadata, fallbackMeta) || null,
  };
}

function resolveEpisodeAudioField(incVal, diskVal, episodeId, preserveDiskInvalidation, seriesId = null) {
  const validDisk = isAudioRefForEpisode(diskVal, episodeId, seriesId) ? diskVal : null;
  if (preserveDiskInvalidation) return validDisk;
  if (incVal && isAudioRefForEpisode(incVal, episodeId, seriesId)) return incVal;
  return validDisk;
}

function resolveFallbackStatusAfterRenderCleared(audioGenerated, resolvedScriptData, incEp, diskEp) {
  if (audioGenerated) return 'voicing';
  if (resolvedScriptData?.segments?.length > 0) return 'translated';
  return firstTruthy(incEp.video, diskEp.video) ? 'uploaded' : 'idle';
}

function computeDiskAudioPreservationFlags(diskEp, incUpdatedAt, diskUpdatedAt) {
  if (!diskEp.audioOutdated) return { preserveInvalidation: false, preserveOutdated: false };
  const incNotNewer = !incUpdatedAt || !diskUpdatedAt || incUpdatedAt <= diskUpdatedAt;
  const preserveInvalidation = !diskEp.audioGenerated && incNotNewer;
  const preserveOutdated = !incUpdatedAt || (diskUpdatedAt > 0 && incUpdatedAt < diskUpdatedAt);
  return { preserveInvalidation, preserveOutdated };
}

function resolveMergedAudioAndStatus(incEp, diskEp, incUpdatedAt, diskUpdatedAt, resolvedScriptData, resolvedStatus, resolvedRenderedVideo, seriesId = null) {
  const { preserveInvalidation, preserveOutdated } = computeDiskAudioPreservationFlags(diskEp, incUpdatedAt, diskUpdatedAt);
  const isIncomingExplicitInvalidation = Boolean(
    incUpdatedAt > diskUpdatedAt &&
    incEp.audioOutdated === true &&
    incEp.audioGenerated === false
  );
  const audioGenerated = (preserveInvalidation || isIncomingExplicitInvalidation)
    ? false
    : Boolean(incEp.audioGenerated || diskEp.audioGenerated);

  let status = resolvedStatus || diskEp.status;
  if (status === 'completed' && !resolvedRenderedVideo) {
    status = resolveFallbackStatusAfterRenderCleared(audioGenerated, resolvedScriptData, incEp, diskEp);
  }

  const audioOutdated = (preserveInvalidation || preserveOutdated || isIncomingExplicitInvalidation)
    ? true
    : Boolean(incEp.audioOutdated !== undefined ? incEp.audioOutdated : diskEp.audioOutdated);

  return {
    status,
    fullAudioUrl: isIncomingExplicitInvalidation
      ? null
      : resolveEpisodeAudioField(incEp.fullAudioUrl, diskEp.fullAudioUrl, diskEp.id, preserveInvalidation, seriesId),
    fullAudioPath: isIncomingExplicitInvalidation
      ? null
      : resolveEpisodeAudioField(incEp.fullAudioPath, diskEp.fullAudioPath, diskEp.id, preserveInvalidation, seriesId),
    audioGenerated,
    hasAudio: (preserveInvalidation || isIncomingExplicitInvalidation)
      ? false
      : Boolean(incEp.hasAudio || diskEp.hasAudio),
    audioOutdated,
  };
}

function resolveVideoClipsMerge(incEp, diskEp) {
  const incClips = Array.isArray(incEp.videoClips) ? incEp.videoClips : null;
  const diskClips = Array.isArray(diskEp.videoClips) ? diskEp.videoClips : [];
  const incClipsAt = Number(incEp.videoClipsUpdatedAt || 0);
  const diskClipsAt = Number(diskEp.videoClipsUpdatedAt || 0);
  const incEmptyUnhydrated = Boolean(
    incEp.isSummary ||
    (incClips && incClips.length === 0 && !incEp.videoClipsExplicitClear && diskClips.length > 0 && incClipsAt <= diskClipsAt)
  );
  let useInc = false;
  if (incClips && !incEmptyUnhydrated) {
    if (incClipsAt > diskClipsAt) {
      useInc = true;
    } else if (incClipsAt === diskClipsAt) {
      useInc = !(diskClipsAt > 0 && diskClips.length > 0);
    }
  }
  return {
    videoClips: useInc ? incClips : (diskClips.length > 0 ? diskClips : (incClips || [])),
    videoClipsUpdatedAt: useInc ? incClipsAt : diskClipsAt,
  };
}

function resolveTombstonesMerge(incEp, diskEp) {
  const incTombAt = Number(incEp.timelineTombstonesUpdatedAt || 0);
  const diskTombAt = Number(diskEp.timelineTombstonesUpdatedAt || 0);
  const source = incTombAt >= diskTombAt ? incEp : diskEp;
  return {
    deletedSegmentKeys: source.deletedSegmentKeys || [],
    deletedVideoClipIds: source.deletedVideoClipIds || [],
    timelineTombstonesUpdatedAt: Math.max(incTombAt, diskTombAt),
  };
}

function resolveMergedTimelineFields(incEp, diskEp) {
  return {
    ...resolveVideoClipsMerge(incEp, diskEp),
    ...resolveTombstonesMerge(incEp, diskEp),
  };
}

function sanitizeSyncedMediaEpisode(ep, seriesId) {
  if (!ep || typeof ep !== 'object') return ep;
  if (!seriesId && !ep.id) return ep;
  quarantineCrossScopeEpisodeAudio(ep, ep.id || null, seriesId);
  return ep;
}

async function mergeSingleEpisodeForSync(incEp, diskEp, projectsDir, seriesId = incEp?.seriesId || diskEp?.seriesId || null) {
  const incUpdatedAt = Number(incEp?.scriptData?.updatedAt || 0);
  const diskUpdatedAt = Number(diskEp?.scriptData?.updatedAt || 0);

  const { resolvedScriptData, resolvedStatus } = resolveMergedScriptData(incEp, diskEp, incUpdatedAt, diskUpdatedAt);
  const renderAndSettings = await resolveMergedRenderedAndSettings(incEp, diskEp, projectsDir);
  const videoFields = await resolveMergedVideoAndDuration(incEp, diskEp);
  const audioAndStatus = resolveMergedAudioAndStatus(
    incEp, diskEp, incUpdatedAt, diskUpdatedAt, resolvedScriptData, resolvedStatus, renderAndSettings.resolvedRenderedVideo, seriesId
  );
  const timelineFields = resolveMergedTimelineFields(incEp, diskEp);

  const incScanAt = Number(incEp?.scanOnlySrt?.scannedAt || 0);
  const diskScanAt = Number(diskEp?.scanOnlySrt?.scannedAt || 0);
  const resolvedScanOnlySrt = (incEp?.scanOnlySrt && !incEp.isSummary && incScanAt >= diskScanAt)
    ? incEp.scanOnlySrt
    : (diskEp?.scanOnlySrt || incEp?.scanOnlySrt || undefined);

  const merged = {
    ...diskEp,
    ...incEp,
    ...videoFields,
    ...timelineFields,
    ...audioAndStatus,
    scriptData: resolvedScriptData,
    ...(resolvedScanOnlySrt ? { scanOnlySrt: resolvedScanOnlySrt } : {}),
    generationMode: incEp.generationMode || diskEp.generationMode,
    bgmAudioUrl: resolveEpisodeAudioField(incEp.bgmAudioUrl, diskEp.bgmAudioUrl, diskEp.id, false, seriesId),
    cleanBgmPath: resolveEpisodeAudioField(incEp.cleanBgmPath, diskEp.cleanBgmPath, diskEp.id, false, seriesId),
    cleanBgmMode: incEp.cleanBgmMode || diskEp.cleanBgmMode || null,
    isDemucsDone: Boolean(incEp.isDemucsDone || diskEp.isDemucsDone),
    hasDemucs: Boolean(incEp.hasDemucs || diskEp.hasDemucs),
    renderedVideo: renderAndSettings.resolvedRenderedVideo,
    voiceSettings: renderAndSettings.voiceSettings,
  };
  if (renderAndSettings.renderInvalidatedAt > 0) {
    merged.renderInvalidatedAt = renderAndSettings.renderInvalidatedAt;
  }
  if (renderAndSettings.resolvedVideoEditSettings) {
    merged.videoEditSettings = renderAndSettings.resolvedVideoEditSettings;
  }
  return sanitizeSyncedMediaEpisode(merged, seriesId);
}

function stripLogoFromNewEpisode(ep, seriesId = null) {
  const next = ep?.voiceSettings ? { ...ep, voiceSettings: stripLogoSettingsFromObject(ep.voiceSettings) } : (ep ? { ...ep } : ep);
  return sanitizeSyncedMediaEpisode(next, seriesId);
}

async function mergeSeriesEpisodesForSync(incomingWithId, diskEpisodes, projectsDir) {
  const diskEpMap = new Map(diskEpisodes.map((ep) => [sanitizeEpisodeId(ep.id), ep]));
  const incomingEpisodes = Array.isArray(incomingWithId.episodes) ? incomingWithId.episodes : [];
  const seenDiskKeys = new Set();

  const seriesScopeId = incomingWithId?.id || null;
  const mergedEpisodes = await Promise.all(incomingEpisodes.map(async (incEp) => {
    const key = sanitizeEpisodeId(incEp?.id);
    const diskEp = diskEpMap.get(key);
    if (!diskEp) return stripLogoFromNewEpisode(incEp, seriesScopeId);
    seenDiskKeys.add(key);
    return mergeSingleEpisodeForSync(incEp, diskEp, projectsDir, seriesScopeId);
  }));

  if (!incomingWithId._allowRemoveEpisodes) {
    for (const diskEp of diskEpisodes) {
      if (!seenDiskKeys.has(sanitizeEpisodeId(diskEp.id))) {
        mergedEpisodes.push(sanitizeSyncedMediaEpisode({ ...diskEp }, seriesScopeId));
      }
    }
  }
  return mergedEpisodes;
}

/**
 * Concurrency-safe merge for client /sync requests under the per-series mutex.
 * Prevents stale UI offloads (segments: []) or outdated timestamps from overwriting
 * backend-persisted episode segments, audio outputs, or sibling episodes.
 */
async function syncSeriesMetadataSafely(seriesId, incomingSeries, options = {}) {
  if (!seriesId || !incomingSeries || typeof incomingSeries !== 'object') {
    throw new Error('seriesId and valid incoming series object are required');
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const projectsDir = options.projectsDir || getProjectsDir();

  return await withSeriesMetadataLock(cleanSeries, async () => {
    const metaPath = path.join(projectsDir, cleanSeries, 'series.json');
    const incomingWithId = { ...incomingSeries, id: cleanSeries };
    const metaExists = await pathExistsAsync(metaPath);

    if (!metaExists) {
      const cleanedNewSeries = {
        ...incomingWithId,
        episodes: (Array.isArray(incomingWithId.episodes) ? incomingWithId.episodes : []).map(stripLogoFromNewEpisode),
      };
      return saveSeriesMetadataAsync(cleanedNewSeries, { projectsDir });
    }

    const diskSeries = await readSeriesMetadataAsync(cleanSeries, { projectsDir });
    const diskEpisodes = Array.isArray(diskSeries?.episodes) ? diskSeries.episodes : [];
    const mergedEpisodes = await mergeSeriesEpisodesForSync(incomingWithId, diskEpisodes, projectsDir);
    const { resolved: resolvedSeriesVe } = resolveLatestVideoEditRecord(
      incomingWithId.videoEditSettings,
      diskSeries?.videoEditSettings
    );

    const resolvedSeriesOcrRegion = Object.prototype.hasOwnProperty.call(incomingWithId, 'ocrRegion')
      ? (incomingWithId.ocrRegion || null)
      : (diskSeries?.ocrRegion || null);

    const resolvedGlossary = (incomingWithId.glossary && typeof incomingWithId.glossary === 'object')
      ? {
          ...(diskSeries?.glossary && typeof diskSeries.glossary === 'object' ? diskSeries.glossary : {}),
          ...incomingWithId.glossary,
          ...(Object.prototype.hasOwnProperty.call(incomingWithId.glossary, 'relationships')
            ? {
                relationships: Array.isArray(incomingWithId.glossary.relationships)
                  ? incomingWithId.glossary.relationships
                  : [],
              }
            : (Array.isArray(diskSeries?.glossary?.relationships)
                ? { relationships: diskSeries.glossary.relationships }
                : {})),
        }
      : diskSeries?.glossary;

    const mergedSeries = {
      ...diskSeries,
      ...incomingWithId,
      id: cleanSeries,
      ...(resolvedGlossary ? { glossary: resolvedGlossary } : {}),
      genre: incomingWithId.genre || diskSeries?.genre,
      detectedGenre: incomingWithId.detectedGenre || diskSeries?.detectedGenre,
      ...(resolvedSeriesVe ? { videoEditSettings: resolvedSeriesVe } : {}),
      ...(resolvedSeriesOcrRegion ? { ocrRegion: resolvedSeriesOcrRegion } : {}),
      episodes: mergedEpisodes,
    };
    if (!resolvedSeriesOcrRegion) {
      delete mergedSeries.ocrRegion;
    }
    delete mergedSeries._allowRemoveEpisodes;

    return saveSeriesMetadataAsync(mergedSeries, { projectsDir });
  }, { projectsDir });
}

module.exports = {
  syncSeriesMetadataSafely,
};
