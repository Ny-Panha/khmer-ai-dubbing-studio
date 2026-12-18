const { getSegmentIdentityKeys, getVideoClipIdentity } = require('../../models/episodeModel');
const {
  syncSegmentTextAliasesOnPatch,
  reconcileSegmentTextAliasesFromPrev,
} = require('../../models/segmentModel');
const {
  getProjectsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  withSeriesMetadataLock,
} = require('./episodeLocking');
const { preserveSegmentAudioFromDisk } = require('./episodeAudioPreserve');
const { computeEpisodeSegmentAudioState } = require('./episodeSummary');
const { updateEpisodeMetadataAsync } = require('./episodeStorageAsync');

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

const SUPPORTED_TIMELINE_OPS = new Set([
  'delete',
  'restore',
  'update_segments',
  'update_video_clips',
  'update_clips',
  'patch_video_clip',
  'patch_segment',
]);

function validateTimelineOperationParams({ seriesId, episodeId, operation, track, items, segments, videoClips, clipId, patch, segmentId, segmentUid, segmentIndex }) {
  if (!seriesId || !episodeId) throw new Error('seriesId and episodeId are required');
  if (!SUPPORTED_TIMELINE_OPS.has(operation)) {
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
  if ((operation === 'update_video_clips' || operation === 'update_clips') && !Array.isArray(videoClips || items)) {
    throw new Error(`${operation} requires videoClips or items array`);
  }
  if (operation === 'patch_video_clip' && (!clipId || !patch || typeof patch !== 'object')) {
    throw new Error('patch_video_clip requires clipId and patch object');
  }
  if (operation === 'patch_segment') {
    const hasId = (segmentId !== undefined && segmentId !== null) || Boolean(segmentUid) || (typeof segmentIndex === 'number' && segmentIndex >= 0);
    if (!hasId || !patch || typeof patch !== 'object') {
      throw new Error('patch_segment requires segment identifier and patch object');
    }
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

function classifySegmentAudioChanges(existingSegs, nextSegs) {
  let deliveryChanged = false;
  let voiceOrMuteChanged = false;
  if (!Array.isArray(existingSegs) || existingSegs.length === 0 || !Array.isArray(nextSegs)) {
    return { deliveryChanged, voiceOrMuteChanged };
  }
  const byKey = new Map();
  existingSegs.forEach((seg, idx) => {
    if (!seg) return;
    if (seg._uid) byKey.set(`u:${seg._uid}`, seg);
    if (seg.id !== undefined && seg.id !== null) byKey.set(`i:${seg.id}`, seg);
    byKey.set(`idx:${idx}`, seg);
  });
  for (let i = 0; i < nextSegs.length; i++) {
    const next = nextSegs[i];
    if (!next) continue;
    const prev = (next._uid && byKey.get(`u:${next._uid}`))
      || (next.id !== undefined && next.id !== null && byKey.get(`i:${next.id}`))
      || byKey.get(`idx:${i}`);
    if (!prev) continue;
    const prevDeliv = prev.deliveryType || 'out_loud';
    const nextDeliv = next.deliveryType || 'out_loud';
    const prevEff = prev.audioEffect || (prevDeliv === 'inner_thought' ? 'inner_thought_reverb' : 'none');
    const nextEff = next.audioEffect || (nextDeliv === 'inner_thought' ? 'inner_thought_reverb' : 'none');
    if (prevDeliv !== nextDeliv || prevEff !== nextEff || JSON.stringify(prev.effectConfig || null) !== JSON.stringify(next.effectConfig || null)) {
      deliveryChanged = true;
    }
    const prevVoice = prev.voiceOverride || prev.khmerVoiceId || prev.voiceId || prev.voice || '';
    const nextVoice = next.voiceOverride || next.khmerVoiceId || next.voiceId || next.voice || '';
    const prevMuted = Boolean(prev.muted || prev.isMuted);
    const nextMuted = Boolean(next.muted || next.isMuted);
    if ((nextVoice && prevVoice !== nextVoice) || prevMuted !== nextMuted) {
      voiceOrMuteChanged = true;
    }
  }
  return { deliveryChanged, voiceOrMuteChanged };
}

function syncEpisodeAudioFlagsFromSegments(episode) {
  const segments = Array.isArray(episode?.scriptData?.segments) ? episode.scriptData.segments : [];
  if (segments.length === 0) return;
  const segState = computeEpisodeSegmentAudioState(episode, segments);
  episode.voiceReadyCount = segState.voiceReadyCount;
  episode.totalSpokenCount = segState.totalSpokenCount;
  episode.audioOutdated = segState.hasAudioOutdated;
  episode.isAudioOutdated = segState.hasAudioOutdated;
  episode.audioGenerated = Boolean(segState.allSpokenReady || (segState.voiceReadyCount > 0 && episode.audioGenerated));
  episode.hasAudio = Boolean(segState.allSpokenReady || segState.hasAnyAudio);
}

function invalidateEpisodeMasterFields(episode, { markOutdated = false } = {}) {
  episode.fullAudioUrl = null;
  episode.fullAudioPath = null;
  episode.masterAudioSignature = null;
  if (markOutdated) {
    episode.audioOutdated = true;
    episode.isAudioOutdated = true;
  }
}

function buildSegmentLookupByIdentity(segments) {
  const byKey = new Map();
  if (!Array.isArray(segments)) return byKey;
  segments.forEach((seg, idx) => {
    if (!seg || typeof seg !== 'object') return;
    if (seg._uid) byKey.set(`u:${seg._uid}`, seg);
    if (seg.id !== undefined && seg.id !== null) byKey.set(`i:${seg.id}`, seg);
    if (seg.segmentId !== undefined && seg.segmentId !== null) byKey.set(`s:${seg.segmentId}`, seg);
    byKey.set(`idx:${idx}`, seg);
  });
  return byKey;
}

function reconcileIncomingSegmentsTextAliases(segments, existingSegs) {
  if (!Array.isArray(segments) || segments.length === 0 || !Array.isArray(existingSegs) || existingSegs.length === 0) {
    return segments;
  }
  const prevByKey = buildSegmentLookupByIdentity(existingSegs);
  return segments.map((seg, idx) => {
    if (!seg || typeof seg !== 'object') return seg;
    const prev = (seg._uid && prevByKey.get(`u:${seg._uid}`))
      || (seg.id !== undefined && seg.id !== null && prevByKey.get(`i:${seg.id}`))
      || (seg.segmentId !== undefined && seg.segmentId !== null && prevByKey.get(`s:${seg.segmentId}`))
      || prevByKey.get(`idx:${idx}`);
    return prev ? reconcileSegmentTextAliasesFromPrev(seg, prev) : seg;
  });
}

function applyUpdateSegmentsOp(episode, segments, nextTrackTimestamp) {
  const updatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
  const existingSegs = Array.isArray(episode.scriptData?.segments) ? episode.scriptData.segments : [];
  const alignedSegments = reconcileIncomingSegmentsTextAliases(segments, existingSegs);
  const { deliveryChanged, voiceOrMuteChanged } = classifySegmentAudioChanges(existingSegs, alignedSegments);
  const safeSegments = existingSegs.length > 0
    ? preserveSegmentAudioFromDisk(alignedSegments, existingSegs)
    : alignedSegments;
  episode.scriptData = {
    ...(episode.scriptData || {}),
    segments: safeSegments,
    hasScript: safeSegments.length > 0,
    totalSegments: safeSegments.length,
    updatedAt,
    explicitClear: safeSegments.length === 0,
  };
  if (deliveryChanged || voiceOrMuteChanged) {
    invalidateEpisodeMasterFields(episode, { markOutdated: false });
  }
  syncEpisodeAudioFlagsFromSegments(episode);
  return { updatedAt };
}

function normalizeClipMuteFields(clip) {
  if (!clip || typeof clip !== 'object') return clip;
  if (clip.isMuted === undefined && clip.muted === undefined) return clip;
  const mutedVal = Boolean(clip.isMuted === true || clip.muted === true);
  return { ...clip, isMuted: mutedVal, muted: mutedVal };
}

function applyUpdateVideoClipsOp(episode, rawClips, nextTrackTimestamp) {
  const deletedClipIds = new Set((Array.isArray(episode.deletedVideoClipIds) ? episode.deletedVideoClipIds : []).map(String));
  const cleanedClips = rawClips
    .filter((clip) => {
      if (!clip || typeof clip !== 'object') return false;
      const cid = getVideoClipIdentity(clip);
      return !cid || !deletedClipIds.has(cid);
    })
    .map(normalizeClipMuteFields);
  const videoClipsUpdatedAt = nextTrackTimestamp(episode.videoClipsUpdatedAt);
  episode.videoClips = cleanedClips;
  episode.videoClipsUpdatedAt = videoClipsUpdatedAt;
  episode.hasVideoClips = cleanedClips.length > 0;
  episode.videoClipsCount = cleanedClips.length;
  if (cleanedClips.length === 0) episode.videoClipsExplicitClear = true;
  else delete episode.videoClipsExplicitClear;
  return { videoClipsUpdatedAt };
}

function applyPatchVideoClipOp(episode, { clipId, patch, fallbackClips = null }, nextTrackTimestamp) {
  const targetId = String(clipId);
  const baseClips = Array.isArray(episode.videoClips) && episode.videoClips.length > 0
    ? episode.videoClips
    : (Array.isArray(fallbackClips) ? fallbackClips : []);
  const normalizedPatch = { ...patch };
  if (normalizedPatch.isMuted !== undefined || normalizedPatch.muted !== undefined) {
    const m = Boolean(normalizedPatch.isMuted !== undefined ? normalizedPatch.isMuted : normalizedPatch.muted);
    normalizedPatch.isMuted = m;
    normalizedPatch.muted = m;
  }
  let matched = false;
  const nextClips = baseClips.map((clip) => {
    if (!clip || typeof clip !== 'object') return clip;
    if (String(clip.id) !== targetId && getVideoClipIdentity(clip) !== targetId) return clip;
    matched = true;
    return normalizeClipMuteFields({ ...clip, ...normalizedPatch });
  });
  if (!matched && Array.isArray(fallbackClips) && fallbackClips.length > 0 && baseClips !== fallbackClips) {
    return applyUpdateVideoClipsOp(episode, fallbackClips, nextTrackTimestamp);
  }
  return applyUpdateVideoClipsOp(episode, nextClips, nextTrackTimestamp);
}

function findPatchSegmentIndex(segments, { segmentId, segmentUid, segmentIndex }) {
  if (segmentUid) {
    const byUid = segments.findIndex((s) => s && s._uid && String(s._uid) === String(segmentUid));
    if (byUid !== -1) return byUid;
  }
  if (segmentId !== undefined && segmentId !== null) {
    const byId = segments.findIndex((s) => s && (String(s.id) === String(segmentId) || String(s.segmentId) === String(segmentId)));
    if (byId !== -1) return byId;
  }
  if (typeof segmentIndex === 'number' && segmentIndex >= 0 && segmentIndex < segments.length) {
    return segmentIndex;
  }
  return -1;
}

function applyPatchSegmentOp(episode, { segmentId, segmentUid, segmentIndex, patch }, nextTrackTimestamp) {
  const existingSegs = Array.isArray(episode.scriptData?.segments) ? [...episode.scriptData.segments] : [];
  const idx = findPatchSegmentIndex(existingSegs, { segmentId, segmentUid, segmentIndex });
  const updatedAt = nextTrackTimestamp(episode.scriptData?.updatedAt);
  if (idx === -1) {
    return { updatedAt };
  }
  const prevSeg = existingSegs[idx] || {};
  const nextSeg = syncSegmentTextAliasesOnPatch(prevSeg, patch, { ...prevSeg, ...patch });
  const { deliveryChanged, voiceOrMuteChanged } = classifySegmentAudioChanges([prevSeg], [nextSeg]);
  existingSegs[idx] = nextSeg;
  episode.scriptData = {
    ...(episode.scriptData || {}),
    segments: existingSegs,
    hasScript: existingSegs.length > 0,
    totalSegments: existingSegs.length,
    updatedAt,
    explicitClear: existingSegs.length === 0,
  };
  if (deliveryChanged || voiceOrMuteChanged || patch.audioOutdated === true) {
    invalidateEpisodeMasterFields(episode, { markOutdated: Boolean(patch.audioOutdated === true) });
  }
  syncEpisodeAudioFlagsFromSegments(episode);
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
  syncEpisodeAudioFlagsFromSegments(episode);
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
  clipId = null,
  patch = null,
  fallbackClips = null,
  segmentId = null,
  segmentUid = null,
  segmentIndex = null,
  projectsDir = getProjectsDir(),
}) {
  validateTimelineOperationParams({
    seriesId, episodeId, operation, track, items, segments, videoClips,
    clipId, patch, segmentId, segmentUid, segmentIndex,
  });
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);

  return await withSeriesMetadataLock(cleanSeries, async () => {
    let operationTimestamps = {};
    const persistedEpisode = await updateEpisodeMetadataAsync(cleanSeries, episodeId, (episode) => {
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
      } else if (operation === 'update_video_clips' || operation === 'update_clips') {
        operationTimestamps = applyUpdateVideoClipsOp(episode, videoClips || items, nextTrackTimestamp);
      } else if (operation === 'patch_video_clip') {
        operationTimestamps = applyPatchVideoClipOp(episode, { clipId, patch, fallbackClips }, nextTrackTimestamp);
      } else if (operation === 'patch_segment') {
        operationTimestamps = applyPatchSegmentOp(episode, { segmentId, segmentUid, segmentIndex, patch }, nextTrackTimestamp);
      } else {
        operationTimestamps = applyRestoreTimelineOp(episode, segments, videoClips, nextTrackTimestamp, tombstonesUpdatedAt);
      }

      invalidateRenderedPreviewOnTimelineChange(episode, now);
      return true;
    }, { projectsDir, skipDiskHydration: true, skipNormalize: true });

    if (!persistedEpisode) {
      throw new Error(`Episode ${cleanEpisode} was not found in series ${cleanSeries}`);
    }
    return { success: true, episode: persistedEpisode, ...operationTimestamps };
  }, { projectsDir });
}

module.exports = {
  applyUpdateSegmentsOp,
  persistEpisodeTimelineOperation,
};
