import {
  isFilenameCompatibleWithVoice,
  isVerifiedVoiceVariantHit,
} from '../../utils/voiceCacheUtils.js';
import {
  resolveCommittedVoiceAudioMetadata,
} from './voiceSwitchMetadata.js';
import {
  firstTruthy,
  resolveVoiceAppearance,
  buildVoiceVariantEntry,
  addCacheBuster,
} from './audioDubbingHelpers.js';
import { buildAlignedAcknowledgmentTextPatch } from '../../utils/translationQuality.js';
import { resolveMediaUrl } from '../../utils/mediaUrls.js';

export function buildVoiceSnapshot(targetSeg) {
  return {
    voice: targetSeg.voice,
    voiceId: targetSeg.voiceId,
    khmerVoiceId: targetSeg.khmerVoiceId,
    speakerGender: targetSeg.speakerGender,
    voiceGender: targetSeg.voiceGender,
    gender: targetSeg.gender,
    voiceLabel: targetSeg.voiceLabel,
    avatar: targetSeg.avatar,
    badgeColor: targetSeg.badgeColor,
    voiceAssignmentSource: targetSeg.voiceAssignmentSource,
    userOverridden: targetSeg.userOverridden,
    genderConfidence: targetSeg.genderConfidence,
    speed: targetSeg.speed,
    audioUrl: targetSeg.audioUrl,
    audioFile: targetSeg.audioFile,
    audioPath: targetSeg.audioPath,
    audioDurationSec: targetSeg.audioDurationSec,
    audioOutdated: targetSeg.audioOutdated,
    textStatus: targetSeg.textStatus,
    voiceAudioVariants: targetSeg.voiceAudioVariants,
  };
}

export function resolvePreservedStartSec(targetSeg) {
  if (typeof targetSeg.audioStartSec === 'number' && !Number.isNaN(targetSeg.audioStartSec)) {
    return targetSeg.audioStartSec;
  }
  return targetSeg.startSec ?? 0;
}

export function buildInstantHitSegment(targetSeg, assignedFields, cachedVariant, existingVariants, newVoiceId) {
  const hitDur = cachedVariant.audioDurationSec || targetSeg.audioDurationSec || 2.5;
  const committedDur = firstTruthy(
    cachedVariant.audioFileDurationSec,
    cachedVariant.finalAudioDuration,
    cachedVariant.audioDurationSec,
    hitDur
  ) || hitDur;
  const preservedAudioStartSec = resolvePreservedStartSec(targetSeg);
  const hasCachedBounds = cachedVariant.audioEndSec !== undefined &&
    cachedVariant.audioEndSec !== null &&
    cachedVariant.audioStartSec !== undefined &&
    cachedVariant.audioStartSec !== null;
  const hasMatchingCachedBounds = hasCachedBounds &&
    Math.abs(Number(cachedVariant.audioStartSec) - preservedAudioStartSec) < 0.02 &&
    Number(cachedVariant.audioEndSec) > preservedAudioStartSec;
  const audioEndSec = hasMatchingCachedBounds
    ? Number(cachedVariant.audioEndSec)
    : parseFloat((preservedAudioStartSec + hitDur).toFixed(2));
  const freshInstantAudioUrl = addCacheBuster(cachedVariant.audioUrl) || cachedVariant.audioUrl;
  const nextAudioFile = cachedVariant.audioFile || targetSeg.audioFile;
  return {
    ...targetSeg,
    ...assignedFields,
    audioUrl: freshInstantAudioUrl,
    audioFile: nextAudioFile,
    audioFileName: nextAudioFile || null,
    audioPath: cachedVariant.audioPath || targetSeg.audioPath,
    audioFileMissing: false,
    rawAudioPath: null,
    rawAudioFile: null,
    rawVoiceId: newVoiceId,
    actualVoiceId: newVoiceId,
    audioSignature: cachedVariant.audioSignature ?? null,
    audioDurationSec: hitDur,
    audioDuration: hitDur,
    finalAudioDuration: cachedVariant.finalAudioDuration ?? hitDur,
    audioFileDurationSec: committedDur,
    originalAudioDuration: committedDur,
    rawAudioDur: committedDur,
    speed: cachedVariant.speed ?? assignedFields.speed ?? targetSeg.speed,
    appliedSpeed: cachedVariant.appliedSpeed ?? targetSeg.appliedSpeed,
    audioFileSpeed: cachedVariant.audioFileSpeed ?? cachedVariant.appliedSpeed ?? targetSeg.audioFileSpeed,
    autoStretch: cachedVariant.autoStretch ?? targetSeg.autoStretch,
    autoFitted: cachedVariant.autoFitted ?? targetSeg.autoFitted,
    autoStretched: cachedVariant.autoStretched ?? targetSeg.autoStretched,
    audioStartSec: preservedAudioStartSec,
    audioEndSec,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioTrimStartSec: undefined,
    audioTrimEndSec: undefined,
    renderedEnd: undefined,
    renderedDuration: undefined,
    userShifted: Boolean(targetSeg.userShifted),
    trackRow: targetSeg.trackRow,
    trackId: targetSeg.trackId,
    audioOutdated: false,
    voiceMismatch: false,
    ttsStatus: 'ready',
    textStatus: 'ready',
    isVoiceSwitching: false,
    voiceSwitchRetryCount: 0,
    voiceSwitchNextRetryAt: null,
    regenError: null,
    voiceAudioVariants: existingVariants,
  };
}

export function buildCommittedVoiceSeg({
  targetSeg,
  regenerated,
  assignedFields,
  existingVariants,
  newVoiceId,
  activeSpeed,
  wasAutoFitted = false,
  currentDelivery,
  currentEffect,
  currentKhmerText,
}) {
  const returnedActualVoice = firstTruthy(
    regenerated.actualVoiceId,
    regenerated.voiceId,
    regenerated.khmerVoiceId,
    newVoiceId
  );
  const freshAudioUrl = addCacheBuster(regenerated.audioUrl) || regenerated.audioUrl;
  const committedDur = firstTruthy(
    regenerated.finalAudioDuration,
    regenerated.audioDurationSec,
    regenerated.audioDuration,
    targetSeg.audioDurationSec
  ) || 2.5;
  const preservedAudioStartSec = resolvePreservedStartSec(targetSeg);
  const committedStartSec = preservedAudioStartSec;
  const committedMetadata = resolveCommittedVoiceAudioMetadata({
    targetSeg,
    regenerated,
    activeSpeed,
    wasAutoFitted,
    committedAudioStartSec: committedStartSec,
    committedDurationSec: committedDur,
  });
  const {
    appliedSpeed,
    autoStretch,
    autoFitted,
    autoStretched,
    speed: committedSpeed,
    audioFileSpeed: committedAudioFileSpeed,
  } = committedMetadata;
  const committedVariants = {
    ...existingVariants,
    ...(regenerated.voiceAudioVariants || {}),
    [newVoiceId]: buildVoiceVariantEntry({
      voiceId: newVoiceId,
      actualVoiceId: returnedActualVoice,
      audioUrl: freshAudioUrl,
      audioFile: regenerated.audioFile,
      audioPath: regenerated.audioPath,
      audioDurationSec: committedDur,
      audioStartSec: committedMetadata.audioStartSec,
      audioEndSec: committedMetadata.audioEndSec,
      finalAudioDuration: committedDur,
      speed: committedSpeed,
      appliedSpeed,
      audioFileSpeed: committedAudioFileSpeed,
      autoStretch,
      autoFitted,
      autoStretched,
      pitch: firstTruthy(regenerated.pitch, targetSeg.pitch) || '+0Hz',
      deliveryType: currentDelivery,
      audioEffect: currentEffect,
      effectConfig: targetSeg.effectConfig || null,
      text: currentKhmerText,
      textHash: regenerated.textHash || null,
      audioSignature: regenerated.audioSignature ?? null,
      provenanceVerified: true,
    }),
  };
  const committedFileDur = firstTruthy(
    regenerated.audioFileDurationSec,
    regenerated.finalAudioDuration,
    regenerated.audioDurationSec,
    regenerated.audioDuration,
    committedDur
  ) || committedDur;
  return {
    ...regenerated,
    ...assignedFields,
    audioUrl: freshAudioUrl,
    audioFile: regenerated.audioFile,
    audioFileName: regenerated.audioFileName || regenerated.audioFile || null,
    audioPath: regenerated.audioPath,
    audioFileMissing: false,
    rawAudioPath: regenerated.rawAudioPath,
    rawAudioFile: regenerated.rawAudioFile,
    rawVoiceId: regenerated.rawVoiceId || returnedActualVoice,
    actualVoiceId: returnedActualVoice,
    audioDurationSec: committedDur,
    audioDuration: committedDur,
    finalAudioDuration: regenerated.finalAudioDuration ?? committedDur,
    audioFileDurationSec: committedFileDur,
    originalAudioDuration: committedFileDur,
    rawAudioDur: committedFileDur,
    ...committedMetadata,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioTrimStartSec: undefined,
    audioTrimEndSec: undefined,
    renderedEnd: undefined,
    renderedDuration: undefined,
    userShifted: Boolean(targetSeg.userShifted),
    trackRow: targetSeg.trackRow,
    trackId: targetSeg.trackId,
    ...(regenerated.autoFitStatus ? {
      audioStartSec: regenerated.audioStartSec, audioEndSec: regenerated.audioEndSec,
      speed: regenerated.speed, appliedSpeed: regenerated.appliedSpeed, audioFileSpeed: regenerated.audioFileSpeed,
      trackRow: regenerated.trackRow, trackId: regenerated.trackId,
    } : {}),
    audioOutdated: false,
    voiceMismatch: false,
    ttsStatus: 'ready',
    textStatus: 'ready',
    isVoiceSwitching: false,
    voiceSwitchRetryCount: 0,
    voiceSwitchNextRetryAt: null,
    regenError: null,
    voiceAudioVariants: committedVariants,
  };
}

export function buildAssignedVoiceFields(
  targetSeg,
  newVoiceId,
  activeSpeed,
  previousAudioUrl,
  previousAudioFile,
  previousAudioPath
) {
  const { isFemale, voiceLabel, avatar, badgeColor } = resolveVoiceAppearance(newVoiceId);
  const derivedGender = isFemale ? 'female' : 'male';
  const derivedSpeakerGender = isFemale ? 'FEMALE' : 'MALE';
  const alignedAckPatch = buildAlignedAcknowledgmentTextPatch(targetSeg, derivedGender);
  return {
    voiceLabel,
    assignedFields: {
      voice: newVoiceId,
      voiceId: newVoiceId,
      khmerVoiceId: newVoiceId,
      voiceOverride: newVoiceId,
      speakerGender: derivedSpeakerGender,
      voiceGender: derivedGender,
      gender: derivedGender,
      genderSource: 'manual',
      voiceLabel,
      avatar,
      badgeColor,
      voiceAssignmentSource: 'manual',
      userOverridden: true,
      unverifiedSpeaker: false,
      speakerReviewNeeded: false,
      speakerStatus: 'verified',
      genderConfidence: targetSeg.genderConfidence ?? 1.0,
      speed: activeSpeed,
      voiceProvider: 'edge-tts',
      audioOutdated: true,
      previousAudioUrl,
      previousAudioFile,
      previousAudioPath,
      ...(alignedAckPatch || {}),
    },
  };
}

export function assertValidVoiceSwitchResponse(regenerated, newVoiceId) {
  const returnedActualVoice = firstTruthy(
    regenerated?.actualVoiceId,
    regenerated?.voiceId,
    regenerated?.khmerVoiceId
  );
  const mediaRefs = [regenerated?.audioFile, regenerated?.audioPath, regenerated?.audioUrl].filter(Boolean);
  const voiceMatches = returnedActualVoice === newVoiceId &&
    mediaRefs.length > 0 &&
    mediaRefs.every((mediaRef) => isFilenameCompatibleWithVoice(mediaRef, newVoiceId));
  if (!regenerated || regenerated.voiceMismatch || regenerated.ttsStatus !== 'ready' || !voiceMatches) {
    const detail = regenerated?.error || `Generated voice (${returnedActualVoice || 'unknown'}) did not match requested voice (${newVoiceId})`;
    throw new Error(detail);
  }
}

export function buildPendingSwitchSegment(targetSeg, assignedFields, existingVariants, willRegen) {
  const switchingStatus = willRegen
    ? { textStatus: 'generating', isVoiceSwitching: true, voiceSwitchRetryCount: 0, voiceSwitchNextRetryAt: null, regenError: null }
    : { isVoiceSwitching: false, voiceSwitchRetryCount: 0, voiceSwitchNextRetryAt: null };
  return { ...targetSeg, ...assignedFields, voiceAudioVariants: existingVariants, ...switchingStatus };
}

export function buildReloadSafeVoiceSegments(newSegments, matchesTargetSeg, updatedSeg, prevSegSnapshot) {
  const safeStatus = prevSegSnapshot.audioUrl ? 'ready' : 'pending';
  return newSegments.map((s, idx) => (matchesTargetSeg(s, idx) ? { ...updatedSeg, textStatus: safeStatus } : s));
}

export function checkLocalVoiceVariantHit(cachedVariant, newVoiceId, ctx, targetSeg) {
  const mediaRefs = [cachedVariant?.audioUrl, cachedVariant?.audioPath, cachedVariant?.audioFile].filter(Boolean);
  if (!mediaRefs.length || !mediaRefs.every((mediaRef) => isFilenameCompatibleWithVoice(mediaRef, newVoiceId))) {
    return false;
  }
  const shouldAutoFit = Boolean(ctx.shouldAutoFit ?? ctx.wasAutoFitted);
  return isVerifiedVoiceVariantHit(cachedVariant, {
    targetVoiceId: newVoiceId,
    currentText: ctx.currentKhmerText,
    speed: ctx.activeSpeed,
    autoStretch: shouldAutoFit ? true : (targetSeg.userCustomSpeed ? false : undefined),
    appliedSpeed: targetSeg.userCustomSpeed ? targetSeg.speed : undefined,
    pitch: targetSeg.pitch || '+0Hz',
    deliveryType: ctx.currentDelivery,
    audioEffect: ctx.currentEffect,
    effectConfig: targetSeg.effectConfig || null,
    slotStartSec: ctx.fitWindow?.startSec ?? targetSeg.startSec ?? targetSeg.audioStartSec,
    slotEndSec: ctx.fitWindow?.targetEndSec ?? ctx.fitWindow?.endSec ?? targetSeg.endSec,
    allowDryVoiceForRealtimeInnerThought: true,
  });
}

export async function isCachedVoiceVariantAvailable(cachedVariant) {
  if (!cachedVariant?.audioUrl) return false;
  try {
    const response = await fetch(resolveMediaUrl(cachedVariant.audioUrl), { method: 'HEAD' });
    return response.ok;
  } catch (err) {
    console.warn('[useAudioDubbing] Cached voice audio could not be verified; regenerating instead:', err);
    return false;
  }
}
