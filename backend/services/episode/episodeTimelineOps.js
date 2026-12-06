const { getSegmentIdentityKeys, getVideoClipIdentity } = require('../../models/episodeModel');
const {
  getProjectsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  withSeriesMetadataLock,
} = require('./episodeLocking');
const { preserveSegmentAudioFromDisk } = require('./episodeAudioPreserve');
const { updateSeriesMetadataAsync } = require('./episodeStorageAsync');

function getSegmentKeysForTombstone(segment) {
  return getSegmentIdentityKeys(segment);
}

function mergeKeys(existingKeys, keysToAdd = [], keysToRemove = []) {
  const removed = new Set(keysToRemove.map(String));
  const merged = new Set(
    (Array.isArray(existingKeys) ? existingKeys : []).map(String).filter((key) => !removed.has(key))
  );
  for (const key of keysToAdd) {
    if (key !== undefined && key !== null && String(key)) merged.add(String(key));
  }
  return [...merged];
}

function validateTimelineOperationParams({ seriesId, episodeId, operation, track, items, segments, videoClips }) {
  if (!seriesId || !episodeId) throw new Error('seriesId and episodeId are required');
  if (!['delete', 'restore', 'update_segments'].includes(operation)) {
    throw new Error(`Unsupported timeline operation: ${operation}`);
  }
  if (operation === 'delete' && (!['segments', 'videoClips'].includes(track) || !Array.isArray(items))) {
    throw new Error('delete requires track and items arrays');
  }
  if (operation === 'restore' && (!Array.isArray(segments) || !Array.isArray(videoClips))) {
    throw new Error('restore requires segments and videoClips arrays');
  }
  if (operation === 'update_segments' && !Array.isArray(segments)) {
    throw new Error('update_segments requires segments array');
  }
}

function applyDeleteSegmentsOp(episode, items, deletedItem, deletedIndex, nextTrackTimestamp, tombstonesUpdatedAt) {
  const previous = Array.isArray(episode.scriptData?.segments) ? episode.scriptData.segments : [];
  const updatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
  const targetForTombstone = deletedItem || (deletedIndex !== null ? previous[deletedIndex] : null);
  const tombstones = targetForTombstone ? getSegmentKeysForTombstone(targetForTombstone) : [];

  episode.deletedSegmentKeys = mergeKeys(episode.deletedSegmentKeys, tombstones);
  episode.timelineTombstonesUpdatedAt = tombstonesUpdatedAt;
  episode.scriptData = {
    ...(episode.scriptData || {}),
    segments: items,
    hasScript: items.length > 0,
    totalSegments: items.length,
    updatedAt,
    explicitClear: items.length === 0,
  };
  return { updatedAt };
}

function applyDeleteVideoClipsOp(episode, items, deletedItem, segments, nextTrackTimestamp, tombstonesUpdatedAt) {
  const deletedId = getVideoClipIdentity(deletedItem);
  const updatedAt = nextTrackTimestamp(episode.videoClipsUpdatedAt);
  episode.videoClips = items;
  episode.videoClipsUpdatedAt = updatedAt;
  if (deletedId) {
    episode.deletedVideoClipIds = mergeKeys(episode.deletedVideoClipIds, [deletedId]);
  }
  if (Array.isArray(segments)) {
    const segUpdatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
    episode.scriptData = {
      ...(episode.scriptData || {}),
      segments,
      hasScript: segments.length > 0,
      totalSegments: segments.length,
      updatedAt: segUpdatedAt,
      explicitClear: segments.length === 0,
    };
  }
  episode.timelineTombstonesUpdatedAt = tombstonesUpdatedAt;
  return { updatedAt };
}

function applyUpdateSegmentsOp(episode, segments, nextTrackTimestamp) {
  const updatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
  const existingSegs = Array.isArray(episode.scriptData?.segments) ? episode.scriptData.segments : [];
  const safeSegments = existingSegs.length > 0
    ? preserveSegmentAudioFromDisk(segments, existingSegs)
    : segments;
  episode.scriptData = {
    ...(episode.scriptData || {}),
    segments: safeSegments,
    hasScript: safeSegments.length > 0,
    totalSegments: safeSegments.length,
    updatedAt,
    explicitClear: safeSegments.length === 0,
  };
  return { updatedAt };
}

function applyRestoreTimelineOp(episode, segments, videoClips, nextTrackTimestamp, tombstonesUpdatedAt) {
  const previousSegments = Array.isArray(episode.scriptData?.segments) ? episode.scriptData.segments : [];
  const restoredSegmentKeys = new Set(segments.flatMap((segment) => getSegmentIdentityKeys(segment)));
  const removedSegmentKeys = previousSegments
    .filter((segment) => !getSegmentIdentityKeys(segment).some((key) => restoredSegmentKeys.has(key)))
    .flatMap((segment) => getSegmentIdentityKeys(segment));
  const currentDeletedSegments = new Set((episode.deletedSegmentKeys || []).map(String));
  const restoreSegmentKeys = [...restoredSegmentKeys].filter((key) => currentDeletedSegments.has(key));

  const previousClips = Array.isArray(episode.videoClips) ? episode.videoClips : [];
  const restoredClipIds = new Set(videoClips.map(getVideoClipIdentity).filter(Boolean));
  const removedClipIds = previousClips.map(getVideoClipIdentity).filter((id) => id && !restoredClipIds.has(id));
  const currentDeletedClipIds = new Set((episode.deletedVideoClipIds || []).map(String));
  const restoreClipIds = [...restoredClipIds].filter((id) => currentDeletedClipIds.has(id));

  const updatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
  const videoClipsUpdatedAt = nextTrackTimestamp(episode.videoClipsUpdatedAt);
  episode.deletedSegmentKeys = mergeKeys(episode.deletedSegmentKeys, removedSegmentKeys, restoreSegmentKeys);
  episode.deletedVideoClipIds = mergeKeys(episode.deletedVideoClipIds, removedClipIds, restoreClipIds);
  episode.timelineTombstonesUpdatedAt = tombstonesUpdatedAt;
  episode.scriptData = {
    ...(episode.scriptData || {}),
    segments,
    hasScript: segments.length > 0,
    totalSegments: segments.length,
    updatedAt,
    explicitClear: segments.length === 0,
  };
  episode.videoClips = videoClips;
  episode.videoClipsUpdatedAt = videoClipsUpdatedAt;
  return { updatedAt, videoClipsUpdatedAt };
}

function invalidateRenderedPreviewOnTimelineChange(episode, now) {
  const prevRenderedAt = Number(episode.renderedVideo?.renderedAt || 0);
  episode.renderedVideo = null;
  episode.renderInvalidatedAt = Math.max(
    now,
    Number(episode.renderInvalidatedAt || 0) + 1,
    prevRenderedAt > 0 ? prevRenderedAt + 1 : 0
  );
  if (episode.status === 'completed') {
    episode.status = episode.audioGenerated ? 'voicing' : 'translated';
  }
  episode.lastModified = Math.max(now, Number(episode.lastModified || 0) + 1);
}

/**
 * Persist a timeline delete or an undo/redo snapshot as one locked series.json write.
 * Tombstones keep older autosaves and in-flight transforms from restoring deleted IDs;
 * an explicit restore snapshot clears tombstones for the items it puts back.
 */
async function persistEpisodeTimelineOperation({
  seriesId,
  episodeId,
  operation = 'delete',
  track = null,
  items = null,
  deletedItem = null,
  deletedIndex = null,
  segments = null,
  videoClips = null,
  projectsDir = getProjectsDir(),
}) {
  validateTimelineOperationParams({ seriesId, episodeId, operation, track, items, segments, videoClips });
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);

  return await withSeriesMetadataLock(cleanSeries, async () => {
    let operationTimestamps = {};
    const saved = await updateSeriesMetadataAsync(cleanSeries, (series) => {
      const episode = (series.episodes || []).find(
        (ep) => sanitizeEpisodeId(ep.id) === cleanEpisode || String(ep.id) === String(episodeId)
      );
      if (!episode) return false;

      const now = Date.now();
      const nextTrackTimestamp = (previous) => Math.max(now, Number(previous || 0) + 1);
      const tombstonesUpdatedAt = nextTrackTimestamp(episode.timelineTombstonesUpdatedAt);

      if (operation === 'delete') {
        operationTimestamps = track === 'segments'
          ? applyDeleteSegmentsOp(episode, items, deletedItem, deletedIndex, nextTrackTimestamp, tombstonesUpdatedAt)
          : applyDeleteVideoClipsOp(episode, items, deletedItem, segments, nextTrackTimestamp, tombstonesUpdatedAt);
      } else if (operation === 'update_segments') {
        operationTimestamps = applyUpdateSegmentsOp(episode, segments, nextTrackTimestamp);
      } else {
        operationTimestamps = applyRestoreTimelineOp(episode, segments, videoClips, nextTrackTimestamp, tombstonesUpdatedAt);
      }

      invalidateRenderedPreviewOnTimelineChange(episode, now);
      return true;
    }, { projectsDir });

    if (!saved || !Array.isArray(saved.episodes)) {
      throw new Error(`Episode ${cleanEpisode} was not found in series ${cleanSeries}`);
    }
    const persistedEpisode = saved.episodes.find((ep) => sanitizeEpisodeId(ep.id) === cleanEpisode);
    if (!persistedEpisode) throw new Error(`Episode ${cleanEpisode} was not persisted`);
    return { success: true, episode: persistedEpisode, ...operationTimestamps };
  }, { projectsDir });
}

module.exports = {
  persistEpisodeTimelineOperation,
};
