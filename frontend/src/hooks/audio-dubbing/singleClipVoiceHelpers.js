import { isFilenameCompatibleWithVoice, isVerifiedVoiceVariantHit } from '../../utils/voiceCacheUtils';
import {
  firstTruthy,
  resolveVoiceAppearance,
  buildVoiceVariantEntry,
  addCacheBuster,
} from './audioDubbingHelpers';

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
  const preservedAudioStartSec = resolvePreservedStartSec(targetSeg);
  const preservedTrimmed = Boolean(targetSeg.audioTrimmed || targetSeg.userTrimmed);
  const audioEndSec = preservedTrimmed && typeof targetSeg.audioEndSec === 'number'
    ? targetSeg.audioEndSec
    : parseFloat((preservedAudioStartSec + hitDur).toFixed(2));
  return {
    ...targetSeg,
    ...assignedFields,
    audioUrl: cachedVariant.audioUrl,
    audioFile: cachedVariant.audioFile || targetSeg.audioFile,
    audioPath: cachedVariant.audioPath || targetSeg.audioPath,
    rawAudioPath: null,
    rawAudioFile: null,
    rawVoiceId: newVoiceId,
    actualVoiceId: newVoiceId,
    audioSignature: null,
    audioDurationSec: hitDur,
    audioDuration: hitDur,
    finalAudioDuration: hitDur,
    audioStartSec: preservedAudioStartSec,
    audioEndSec,
    audioOffset: targetSeg.audioOffset || 0,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: targetSeg.audioTrimStartSec,
    audioTrimEndSec: targetSeg.audioTrimEndSec,
    userShifted: Boolean(targetSeg.userShifted),
    trackRow: targetSeg.trackRow,
    trackId: targetSeg.trackId,
    audioOutdated: false,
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
  const committedVariants = {
    ...existingVariants,
    ...(regenerated.voiceAudioVariants || {}),
    [newVoiceId]: buildVoiceVariantEntry({
      voiceId: newVoiceId,
      actualVoiceId: returnedActualVoice,
      audioUrl: freshAudioUrl,
      audioFile: regenerated.audioFile,
      audioPath: regenerated.audioPath,
      audioDurationSec: firstTruthy(regenerated.audioDurationSec, regenerated.audioDuration),
      speed: activeSpeed,
      pitch: firstTruthy(regenerated.pitch, targetSeg.pitch) || '+0Hz',
      deliveryType: currentDelivery,
      audioEffect: currentEffect,
      effectConfig: targetSeg.effectConfig || null,
      text: currentKhmerText,
      textHash: regenerated.textHash || null,
      provenanceVerified: true,
    }),
  };
  const committedDur = firstTruthy(regenerated.audioDurationSec, regenerated.audioDuration, targetSeg.audioDurationSec) || 2.5;
  const preservedAudioStartSec = resolvePreservedStartSec(targetSeg);
  const preservedTrimmed = Boolean(targetSeg.audioTrimmed || targetSeg.userTrimmed);
  const audioEndSec = preservedTrimmed && typeof targetSeg.audioEndSec === 'number'
    ? targetSeg.audioEndSec
    : parseFloat((preservedAudioStartSec + committedDur).toFixed(2));
  return {
    ...regenerated,
    ...assignedFields,
    audioUrl: freshAudioUrl,
    audioFile: regenerated.audioFile,
    audioPath: regenerated.audioPath,
    rawAudioPath: regenerated.rawAudioPath,
    rawAudioFile: regenerated.rawAudioFile,
    rawVoiceId: regenerated.rawVoiceId || returnedActualVoice,
    actualVoiceId: returnedActualVoice,
    audioDurationSec: committedDur,
    audioDuration: committedDur,
    finalAudioDuration: regenerated.finalAudioDuration || committedDur,
    audioStartSec: preservedAudioStartSec,
    audioEndSec,
    audioOffset: targetSeg.audioOffset || 0,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: targetSeg.audioTrimStartSec,
    audioTrimEndSec: targetSeg.audioTrimEndSec,
    userShifted: Boolean(targetSeg.userShifted),
    trackRow: targetSeg.trackRow,
    trackId: targetSeg.trackId,
    audioOutdated: false,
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
  const { voiceLabel, avatar, badgeColor } = resolveVoiceAppearance(newVoiceId);
  const preservedGender = targetSeg.voiceGender || targetSeg.gender || 'unknown';
  const defaultSpeakerGender = preservedGender === 'female' ? 'FEMALE' : (preservedGender === 'male' ? 'MALE' : 'UNKNOWN');
  const preservedSpeakerGender = targetSeg.speakerGender || defaultSpeakerGender;
  return {
    voiceLabel,
    assignedFields: {
      voice: newVoiceId,
      voiceId: newVoiceId,
      khmerVoiceId: newVoiceId,
      voiceOverride: newVoiceId,
      speakerGender: preservedSpeakerGender,
      voiceGender: preservedGender,
      gender: preservedGender,
      voiceLabel,
      avatar,
      badgeColor,
      voiceAssignmentSource: 'manual',
      userOverridden: true,
      genderConfidence: targetSeg.genderConfidence ?? (preservedGender === 'unknown' ? 0.5 : 0.85),
      speed: activeSpeed,
      voiceProvider: 'edge-tts',
      audioOutdated: true,
      previousAudioUrl,
      previousAudioFile,
      previousAudioPath,
    },
  };
}

export function assertValidVoiceSwitchResponse(regenerated, newVoiceId) {
  const returnedActualVoice = firstTruthy(
    regenerated?.actualVoiceId,
    regenerated?.voiceId,
    regenerated?.khmerVoiceId
  );
  const mediaRef = firstTruthy(regenerated?.audioFile, regenerated?.audioPath, regenerated?.audioUrl);
  const voiceMatches = returnedActualVoice === newVoiceId && isFilenameCompatibleWithVoice(mediaRef, newVoiceId);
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
  return isVerifiedVoiceVariantHit(cachedVariant, {
    targetVoiceId: newVoiceId,
    currentText: ctx.currentKhmerText,
    speed: ctx.activeSpeed,
    pitch: targetSeg.pitch || '+0Hz',
    deliveryType: ctx.currentDelivery,
    audioEffect: ctx.currentEffect,
    effectConfig: targetSeg.effectConfig || null,
  });
}
