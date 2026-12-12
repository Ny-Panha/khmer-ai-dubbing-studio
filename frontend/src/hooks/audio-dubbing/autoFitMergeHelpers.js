function pickFirstTruthy(...values) {
  for (const v of values) {
    if (v) return v;
  }
  return null;
}

const SEGMENT_SNAPSHOT_FIELDS = [
  'startSec',
  'endSec',
  'audioStartSec',
  'audioEndSec',
  'audioDurationSec',
  'audioOffset',
  'trackRow',
  'trackId',
  'subTrackRow',
  'speed',
  'appliedSpeed',
  'khmer',
  'khmerText',
  'text',
  'translatedText',
  'chinese',
  'originalChineseText',
  'speaker',
  'voiceId',
];

const SEGMENT_BOOL_SNAPSHOT_FIELDS = [
  'audioTrimmed',
  'userTrimmed',
  'userShifted',
  'userCustomSpeed',
  'muted',
  'isMuted',
];

function findEpisodeById(activeSeries, episodeId) {
  if (!Array.isArray(activeSeries?.episodes) || episodeId == null) return null;
  return activeSeries.episodes.find((ep) => String(ep?.id) === String(episodeId)) || null;
}

function pickFirstPositiveDuration(obj, keys) {
  if (!obj) return 0;
  for (const key of keys) {
    const num = Number(obj[key]);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

export function resolveAutoFitTotalDuration(opts = {}) {
  const { videoRef, duration, videoMetadata, selectedVideo, activeEpisode, activeSeries, episodeId, scriptData } = opts;
  const resolvedEpisode = activeEpisode || findEpisodeById(activeSeries, episodeId);
  const sources = [
    [videoRef?.current, ['duration']],
    [{ duration }, ['duration']],
    [videoMetadata, ['duration']],
    [selectedVideo, ['duration', 'durationSec']],
    [resolvedEpisode, ['duration', 'durationSec', 'videoDuration']],
    [resolvedEpisode?.videoMetadata, ['duration']],
    [resolvedEpisode?.video, ['duration', 'durationSec']],
    [scriptData, ['totalDuration', 'videoDuration', 'duration']],
  ];
  for (const [obj, keys] of sources) {
    const found = pickFirstPositiveDuration(obj, keys);
    if (found > 0) return found;
  }
  return 0;
}

export function wasSegmentModifiedSinceSnapshot(curSeg, prevLocal) {
  if (!curSeg || !prevLocal) return false;
  for (const field of SEGMENT_SNAPSHOT_FIELDS) {
    if (curSeg[field] !== prevLocal[field]) return true;
  }
  for (const field of SEGMENT_BOOL_SNAPSHOT_FIELDS) {
    if (Boolean(curSeg[field]) !== Boolean(prevLocal[field])) return true;
  }
  return false;
}

export function getSegmentIdentityKey(seg, fallbackIdx = -1) {
  const key = pickFirstTruthy(seg?._uid, seg?.id, seg?.segmentId);
  return key !== null && key !== undefined && key !== '' ? String(key) : `idx:${fallbackIdx}`;
}

export function resolveNormalizedSpeed(newSpeed) {
  const numericSpeed = Number(newSpeed);
  const normalizedSpeed = Number.isFinite(numericSpeed)
    ? Number(Math.min(2.0, Math.max(0.5, numericSpeed)).toFixed(4))
    : newSpeed;
  return { numericSpeed, normalizedSpeed };
}

export function resolveSpeedBaseline(targetSeg) {
  const parsedSpeedField = typeof targetSeg.speed === 'number' ? targetSeg.speed : (parseFloat(targetSeg.speed) || 1.0);
  const hasExistingAudio = Boolean(pickFirstTruthy(targetSeg.audioUrl, targetSeg.audioPath, targetSeg.audioFile));
  const parsedAudioFileSpeed = Number(targetSeg.audioFileSpeed || targetSeg.appliedSpeed || 1.0);
  const currentAudioFileSpeed = Number.isFinite(parsedAudioFileSpeed) && parsedAudioFileSpeed > 0 ? parsedAudioFileSpeed : 1.0;
  const prevSpeedNum = (!targetSeg.userCustomSpeed && Number(targetSeg.appliedSpeed) > 0 && Math.abs(parsedSpeedField - 1.0) < 0.005)
    ? Number(targetSeg.appliedSpeed)
    : parsedSpeedField;
  return { hasExistingAudio, currentAudioFileSpeed, prevSpeedNum };
}

export function isSameSpeedNoOp(targetSeg, prevSpeedNum, normalizedSpeed, hasExistingAudio, currentAudioFileSpeed) {
  const isSameSpeed = Math.abs(prevSpeedNum - normalizedSpeed) < 0.005;
  return (
    isSameSpeed &&
    Boolean(targetSeg.userCustomSpeed) &&
    hasExistingAudio &&
    Math.abs(currentAudioFileSpeed - normalizedSpeed) < 0.005 &&
    !targetSeg.speedPending &&
    !targetSeg.speedEditNeedsSave
  );
}

export function assertValidSpeedTtsResponse(regenerated, targetVoiceId) {
  const returnedVoice = pickFirstTruthy(regenerated?.actualVoiceId, regenerated?.voiceId, regenerated?.khmerVoiceId);
  if (!regenerated || regenerated.voiceMismatch || regenerated.ttsStatus !== 'ready' || returnedVoice !== targetVoiceId) {
    throw new Error(regenerated?.error || `Generated voice (${returnedVoice || 'unknown'}) did not match requested voice (${targetVoiceId})`);
  }
  return returnedVoice;
}

export function buildNoAudioUpdatedSeg(targetSeg, { normalizedSpeed, numericSpeed, customFlag, autoRegen }) {
  const preservedOffset = targetSeg.audioOffset || 0;
  const preservedTrimmed = Boolean(targetSeg.audioTrimmed || targetSeg.userTrimmed);
  const preservedDeliveryType = targetSeg.deliveryType || 'out_loud';
  const preservedEffect = targetSeg.audioEffect || 'none';
  const updatedSeg = {
    ...targetSeg,
    speed: normalizedSpeed,
    appliedSpeed: Number.isFinite(numericSpeed) ? normalizedSpeed : (targetSeg.appliedSpeed || 1.0),
    userCustomSpeed: customFlag,
    audioOffset: preservedOffset,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    deliveryType: preservedDeliveryType,
    audioEffect: preservedEffect,
    textStatus: autoRegen ? 'generating' : targetSeg.textStatus,
    audioOutdated: autoRegen ? true : Boolean(targetSeg.audioOutdated),
  };
  return { updatedSeg, preservedOffset, preservedTrimmed, preservedDeliveryType, preservedEffect };
}

export function bumpSpeedSeq(seqMap, targetSeg, segIdx) {
  const segKey = String(pickFirstTruthy(targetSeg._uid, targetSeg.id) ?? segIdx);
  const currentSeq = (seqMap[segKey] || 0) + 1;
  seqMap[segKey] = currentSeq;
  return { segKey, currentSeq };
}

export function buildFallbackSpeedTtsOptions({
  normalizedSpeed,
  customFlag,
  targetVoiceId,
  preservedDeliveryType,
  preservedEffect,
  projectName,
  videoId,
  episodeId,
  seriesId,
}) {
  return {
    speed: normalizedSpeed,
    userCustomSpeed: customFlag,
    voiceId: targetVoiceId,
    deliveryType: preservedDeliveryType,
    audioEffect: preservedEffect,
    forceRegen: false,
    preserveTrim: true,
    projectName,
    videoId,
    episodeId,
    seriesId,
  };
}

export function isStaleRegenScope(activeRegenScopeRef, requestScope) {
  return Boolean(activeRegenScopeRef && requestScope !== null && activeRegenScopeRef.current !== requestScope);
}

export function hasValidAutoFitSegments(res, expectedLength) {
  return Boolean(res?.success && Array.isArray(res.segments) && res.segments.length === expectedLength);
}

export function mergeSingleClipAutoFitResponse({
  latestScript,
  updatedAt,
  localSegments,
  responseSegments,
  targetSeg,
  segIdx,
  fallbackFittedSegment,
}) {
  const latestSegments = Array.isArray(latestScript?.segments) ? latestScript.segments : null;
  const scriptChanged = Boolean(latestScript && latestScript.updatedAt !== updatedAt && latestSegments);

  if (scriptChanged && latestSegments.length !== responseSegments.length) {
    const targetKey = getSegmentIdentityKey(targetSeg, segIdx);
    const prevLocalTarget = localSegments[segIdx];
    const fittedTarget = responseSegments[segIdx];
    const mergedSegments = latestSegments.map((curSeg, idx) => {
      if (getSegmentIdentityKey(curSeg, idx) !== targetKey) return curSeg;
      return wasSegmentModifiedSinceSnapshot(curSeg, prevLocalTarget)
        ? curSeg
        : { ...curSeg, ...fittedTarget };
    });
    return {
      mergedSegments,
      hasConcurrentEdit: true,
      needsRepersist: true,
      markAudioOutdated: true,
      returnedSegment: mergedSegments.find((s, idx) => getSegmentIdentityKey(s, idx) === targetKey) || fallbackFittedSegment,
    };
  }

  if (!scriptChanged) {
    return {
      mergedSegments: responseSegments,
      hasConcurrentEdit: false,
      needsRepersist: false,
      markAudioOutdated: false,
      returnedSegment: responseSegments[segIdx],
    };
  }

  let anySegmentModifiedByUser = false;
  const mergedSegments = latestSegments.map((curSeg, i) => {
    const wasModifiedByUser = wasSegmentModifiedSinceSnapshot(curSeg, localSegments[i]);
    if (wasModifiedByUser) anySegmentModifiedByUser = true;
    if (wasModifiedByUser) return curSeg;
    return i === segIdx ? { ...curSeg, ...responseSegments[i] } : responseSegments[i];
  });
  return {
    mergedSegments,
    hasConcurrentEdit: true,
    needsRepersist: anySegmentModifiedByUser,
    markAudioOutdated: anySegmentModifiedByUser,
    returnedSegment: mergedSegments[segIdx],
  };
}
