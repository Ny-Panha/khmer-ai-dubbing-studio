import { parseTimeToSeconds } from '../../utils/timestampUtils';
import { mergeSegmentSpeedAudioResult } from '../../utils/audioSyncUtils';
import {
  promoteNonCollidingVoiceClips,
  computeSingleClipAutoFitLocally,
} from '../../utils/timelineOps';

export { computeSingleClipAutoFitLocally };
import {
  firstTruthy,
  buildVoiceVariantEntry,
  recomputeSegmentAudioOverrun,
  resolveNumericSpeed,
} from './audioDubbingHelpers';

export function createSegmentSpeedMatcher(targetSeg, segIdx) {
  const targetIdentity = String(firstTruthy(targetSeg._uid, targetSeg.id, targetSeg.segmentId) ?? segIdx);
  return (segment, index) => (
    targetSeg._uid
      ? String(segment?._uid) === String(targetSeg._uid)
      : String(segment?.id ?? segment?.segmentId ?? index) === targetIdentity
  );
}

export function resolveSegmentStartSec(targetSeg) {
  const audioStart = Number(targetSeg.audioStartSec);
  if (Number.isFinite(audioStart)) return audioStart;
  const segStart = Number(targetSeg.startSec);
  if (Number.isFinite(segStart)) return segStart;
  return parseTimeToSeconds(targetSeg.start, 0);
}

export function resolveRawAudioDurationSec(targetSeg, currentAudioFileSpeed, prevSpeedNum) {
  const directRaw = firstTruthy(
    targetSeg.baseAudioDurationSec,
    targetSeg.rawAudioDurationSec,
    targetSeg.naturalAudioDuration
  );
  if (directRaw) return Number(directRaw);
  const fileDur = Number(targetSeg.audioFileDurationSec || 0);
  if (fileDur > 0) return fileDur * currentAudioFileSpeed;
  const fallbackDur = Number(
    firstTruthy(
      targetSeg.finalAudioDuration,
      targetSeg.audioDurationSec,
      targetSeg.audioDuration,
      targetSeg.rawAudioDur
    ) || 0
  );
  return fallbackDur * prevSpeedNum;
}

export function computeEffectiveClipDuration(targetSeg, rawAudioDurationSec, normalizedSpeed, prevSpeedNum, startSec) {
  const fallbackDur = Number(
    firstTruthy(targetSeg.finalAudioDuration, targetSeg.audioDurationSec, targetSeg.audioDuration) || 0
  );
  let effectiveDuration = rawAudioDurationSec > 0
    ? Number((rawAudioDurationSec / normalizedSpeed).toFixed(4))
    : fallbackDur;
  const isTrimmed = Boolean(targetSeg.audioTrimmed || targetSeg.userTrimmed);
  const audioEnd = Number(targetSeg.audioEndSec);
  if (isTrimmed && Number.isFinite(audioEnd) && audioEnd > startSec) {
    const preservedTrimDuration = ((audioEnd - startSec) * prevSpeedNum) / normalizedSpeed;
    effectiveDuration = Math.min(effectiveDuration, preservedTrimDuration);
  }
  if (!Number.isFinite(effectiveDuration) || effectiveDuration < 0.1) {
    effectiveDuration = Math.max(0.1, fallbackDur || 0.5);
  }
  return effectiveDuration;
}

export function buildInstantSpeedPatch({
  normalizedSpeed,
  currentAudioFileSpeed,
  rawAudioDurationSec,
  effectiveDuration,
  persist,
}) {
  const safeFileSpeed = Number.isFinite(currentAudioFileSpeed) && currentAudioFileSpeed > 0
    ? currentAudioFileSpeed
    : 1.0;
  return {
    speed: normalizedSpeed,
    appliedSpeed: normalizedSpeed,
    audioFileSpeed: safeFileSpeed,
    baseAudioDurationSec: rawAudioDurationSec > 0 ? rawAudioDurationSec : undefined,
    rawAudioDurationSec: rawAudioDurationSec > 0 ? rawAudioDurationSec : undefined,
    audioDurationSec: effectiveDuration,
    audioDuration: effectiveDuration,
    finalAudioDuration: effectiveDuration,
    rawAudioDur: effectiveDuration,
    originalAudioDuration: effectiveDuration,
    userCustomSpeed: true,
    audioOutdated: false,
    speedPending: false,
    speedEditNeedsSave: persist === false,
    textStatus: 'ready',
  };
}

export function applySpeedPatchToSegments(segments, matchesTarget, speedPatch, fallbackStartSec, effectiveDuration) {
  if (!Array.isArray(segments)) return segments;
  const index = segments.findIndex(matchesTarget);
  if (index < 0) return segments;
  const current = segments[index];
  const currentStart = Number(current.audioStartSec ?? current.startSec ?? fallbackStartSec);
  const audioEndSec = Number((currentStart + effectiveDuration).toFixed(3));
  const updated = {
    ...current,
    ...speedPatch,
    audioEndSec,
    audioOverrun: false,
  };
  delete updated.renderedEnd;
  delete updated.renderedDuration;
  updated.audioOverrun = recomputeSegmentAudioOverrun(updated, segments, index, fallbackStartSec);
  if (!updated.audioOverrun) {
    delete updated.overrunRatio;
  }
  const result = [...segments];
  result[index] = updated;
  return promoteNonCollidingVoiceClips(result).segments;
}

export function isSameClipAudioSource(current, expected) {
  const currentText = String(firstTruthy(current.khmer, current.khmerText, current.khmerTranslatedText) || '').trim();
  const currentAudioRef = firstTruthy(current.audioUrl, current.audioPath, current.audioFile);
  const fallbackVoice = current.speakerGender === 'FEMALE' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
  const currentVoiceId = firstTruthy(current.voiceId, current.khmerVoiceId, current.actualVoiceId) || fallbackVoice;
  return (
    currentText === expected.sourceText &&
    currentAudioRef === expected.sourceAudioRef &&
    currentVoiceId === expected.targetVoiceId &&
    Math.abs(Number(current.speed) - expected.normalizedSpeed) < 0.005
  );
}

export function applyPersistedSpeedResultToSegments(
  segments,
  matchesTarget,
  expected,
  resultSegment,
  fallbackStartSec
) {
  if (!Array.isArray(segments)) return segments;
  const index = segments.findIndex(matchesTarget);
  if (index < 0) return segments;
  if (!isSameClipAudioSource(segments[index], expected)) return segments;
  const mergedSegment = mergeSegmentSpeedAudioResult(segments[index], resultSegment);
  mergedSegment.audioOverrun = recomputeSegmentAudioOverrun(mergedSegment, segments, index, fallbackStartSec);
  if (!mergedSegment.audioOverrun) {
    delete mergedSegment.overrunRatio;
  }
  const responseSegments = [...segments];
  responseSegments[index] = mergedSegment;
  return promoteNonCollidingVoiceClips(responseSegments).segments;
}

function mergeSpeedRegenVariants(targetSeg, regenerated, opts) {
  const existingTargetVariant = targetSeg.voiceAudioVariants?.[opts.targetVoiceId] || {};
  return {
    ...(targetSeg.voiceAudioVariants || {}),
    ...(regenerated.voiceAudioVariants || {}),
    [opts.targetVoiceId]: {
      ...existingTargetVariant,
      ...buildVoiceVariantEntry({
        voiceId: opts.targetVoiceId,
        actualVoiceId: opts.returnedVoice,
        audioUrl: regenerated.audioUrl,
        audioFile: regenerated.audioFile,
        audioPath: regenerated.audioPath,
        audioDurationSec: firstTruthy(regenerated.audioDurationSec, regenerated.audioDuration),
        speed: opts.normalizedSpeed,
        pitch: firstTruthy(regenerated.pitch, targetSeg.pitch) || '+0Hz',
        deliveryType: opts.preservedDeliveryType,
        audioEffect: opts.preservedEffect,
        effectConfig: targetSeg.effectConfig || null,
        text: opts.currentKhmerText,
        textHash: regenerated.textHash || null,
        provenanceVerified: true,
      }),
    },
  };
}

export function buildSpeedRegenCommittedSegment({
  targetSeg,
  regenerated,
  segments,
  segIdx,
  normalizedSpeed,
  customFlag,
  targetVoiceId,
  returnedVoice,
  preservedOffset,
  preservedTrimmed,
  preservedDeliveryType,
  preservedEffect,
  currentKhmerText,
}) {
  const mergedVoiceVariants = mergeSpeedRegenVariants(targetSeg, regenerated, {
    targetVoiceId,
    returnedVoice,
    normalizedSpeed,
    preservedDeliveryType,
    preservedEffect,
    currentKhmerText,
  });
  const mergedDeliveryVariants = {
    ...(targetSeg.deliveryVariants || {}),
    ...(regenerated.deliveryVariants || {}),
  };
  const finalDuration = firstTruthy(
    regenerated.audioDurationSec,
    regenerated.audioDuration,
    targetSeg.audioDurationSec / normalizedSpeed
  );
  const segStartSec = targetSeg.audioStartSec ?? targetSeg.startSec ?? 0;
  const audioEndSec = parseFloat((segStartSec + finalDuration).toFixed(2));
  const candidate = { ...targetSeg, audioStartSec: segStartSec, audioEndSec };
  const stillOverflows = recomputeSegmentAudioOverrun(candidate, segments, segIdx, segStartSec);

  const committedSeg = {
    ...targetSeg,
    ...regenerated,
    audioOffset: preservedOffset,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: targetSeg.audioTrimStartSec,
    audioTrimEndSec: targetSeg.audioTrimEndSec,
    speed: normalizedSpeed,
    appliedSpeed: regenerated?.appliedSpeed ?? normalizedSpeed,
    userCustomSpeed: customFlag,
    audioDurationSec: finalDuration,
    audioDuration: finalDuration,
    finalAudioDuration: finalDuration,
    rawAudioDur: finalDuration,
    originalAudioDuration: finalDuration,
    audioStartSec: segStartSec,
    audioEndSec,
    audioOverrun: stillOverflows,
    audioOutdated: false,
    textStatus: 'ready',
    voiceAudioVariants: mergedVoiceVariants,
    deliveryVariants: mergedDeliveryVariants,
  };
  if (!stillOverflows) delete committedSeg.overrunRatio;
  delete committedSeg.waveformDuration;
  delete committedSeg.peaksDuration;
  delete committedSeg.peaks;
  delete committedSeg.waveform;
  return committedSeg;
}

export function prepareExistingAudioSpeedPatch(targetSeg, segIdx, normalizedSpeed, currentAudioFileSpeed, prevSpeedNum, persist) {
  const startSec = resolveSegmentStartSec(targetSeg);
  const rawAudioDurationSec = resolveRawAudioDurationSec(targetSeg, currentAudioFileSpeed, prevSpeedNum);
  const effectiveDuration = computeEffectiveClipDuration(
    targetSeg,
    rawAudioDurationSec,
    normalizedSpeed,
    prevSpeedNum,
    startSec
  );
  const matchesTarget = createSegmentSpeedMatcher(targetSeg, segIdx);
  const speedPatch = buildInstantSpeedPatch({
    normalizedSpeed,
    currentAudioFileSpeed,
    rawAudioDurationSec,
    effectiveDuration,
    persist,
  });
  return { startSec, effectiveDuration, matchesTarget, speedPatch };
}

export function applyGlobalSpeedToSegments(segments, nextSpeedValue) {
  const nextNumericSpeed = resolveNumericSpeed(nextSpeedValue);
  const updated = segments.map((seg) => {
    if (seg.userCustomSpeed) return seg;
    const fileSpeed = Number(seg.audioFileSpeed) > 0 ? Number(seg.audioFileSpeed) : 1.0;
    const baseDur = resolveBaseDurForGlobalSpeed(seg, fileSpeed);
    const nextDur = baseDur ? parseFloat((baseDur / nextNumericSpeed).toFixed(3)) : null;
    const segStart = typeof seg.audioStartSec === 'number'
      ? seg.audioStartSec
      : (typeof seg.startSec === 'number' ? seg.startSec : null);
    if (nextDur === null) return { ...seg, speed: nextSpeedValue };
    const nextSeg = {
      ...seg,
      speed: nextSpeedValue,
      appliedSpeed: nextNumericSpeed,
      audioFileSpeed: fileSpeed,
      baseAudioDurationSec: baseDur,
      rawAudioDurationSec: baseDur,
      finalAudioDuration: nextDur,
      audioDurationSec: nextDur,
      audioDuration: nextDur,
      rawAudioDur: nextDur,
      originalAudioDuration: nextDur,
      ...(segStart !== null ? { audioEndSec: parseFloat((segStart + nextDur).toFixed(3)) } : {}),
    };
    delete nextSeg.renderedEnd;
    delete nextSeg.renderedDuration;
    return nextSeg;
  });
  return promoteNonCollidingVoiceClips(updated).segments;
}

function resolveBaseDurForGlobalSpeed(seg, fileSpeed) {
  if (typeof seg.baseAudioDurationSec === 'number' && seg.baseAudioDurationSec > 0) {
    return seg.baseAudioDurationSec;
  }
  if (typeof seg.rawAudioDurationSec === 'number' && seg.rawAudioDurationSec > 0) {
    return seg.rawAudioDurationSec;
  }
  if (typeof seg.naturalAudioDuration === 'number' && seg.naturalAudioDuration > 0) {
    return seg.naturalAudioDuration;
  }
  if (typeof seg.audioFileDurationSec === 'number' && seg.audioFileDurationSec > 0) {
    return seg.audioFileDurationSec * fileSpeed;
  }
  if (typeof seg.rawAudioDur === 'number' && seg.rawAudioDur > 0) return seg.rawAudioDur * fileSpeed;
  if (typeof seg.originalAudioDuration === 'number' && seg.originalAudioDuration > 0) {
    return seg.originalAudioDuration;
  }
  return null;
}
