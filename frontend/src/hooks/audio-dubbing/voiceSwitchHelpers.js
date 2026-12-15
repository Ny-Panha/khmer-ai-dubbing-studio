import { getSpeakerId, detectSpeakerGender, isNonRecurringSpeakerRole } from '../../utils/speakerUtils.js';
import {
  isVerifiedVoiceVariantHit,
  isVerifiedSegmentAudioForVoice,
} from '../../utils/voiceCacheUtils.js';
import { isSegmentAutoFitted } from './voiceSwitchMetadata.js';
import {
  firstTruthy,
  resolveVoiceAppearance,
  resolveEffectiveDelivery,
  buildVoiceVariantEntry,
  readSegmentKhmerText,
} from './audioDubbingHelpers.js';

const GENERIC_SPEAKER_NAMES = new Set(['', 'តួអង្គ', 'Unknown', 'speaker', 'ប្រព័ន្ធ']);

export function isPlaceholderSpeakerName(name) {
  const trimmed = String(name || '').trim();
  return GENERIC_SPEAKER_NAMES.has(trimmed) || trimmed.toLowerCase() === 'speaker';
}

export function findRegistryEntry(registry, key) {
  if (!registry || !key) return {};
  if (registry[key]) return registry[key];
  return (
    Object.values(registry).find(
      (entry) => entry && (entry.speakerId === key || entry.id === key || entry.characterId === key)
    ) || {}
  );
}

export function resolvePreservedGenderLower(upperGender, fallbackLower = null) {
  if (fallbackLower) return fallbackLower;
  if (upperGender === 'FEMALE') return 'female';
  if (upperGender === 'MALE') return 'male';
  return 'unknown';
}

export function resolvePreservedGenderUpper(lowerGender, fallbackUpper = null) {
  if (fallbackUpper) return fallbackUpper;
  if (lowerGender === 'female') return 'FEMALE';
  if (lowerGender === 'male') return 'MALE';
  return 'UNKNOWN';
}

export function buildSegmentVoiceVariantsSnapshot(seg, currentVoiceKey, activeSpeed, currentKhmerText) {
  const baseVariants = { ...(seg.voiceAudioVariants || {}) };
  if (!isVerifiedSegmentAudioForVoice(seg, currentVoiceKey)) return baseVariants;
  const { deliveryType, audioEffect } = resolveEffectiveDelivery(seg);
  const existingVerified = seg.voiceAudioVariants?.[currentVoiceKey]?.provenanceVerified;
  baseVariants[currentVoiceKey] = buildVoiceVariantEntry({
    voiceId: currentVoiceKey,
    actualVoiceId: seg.actualVoiceId || currentVoiceKey,
    audioUrl: seg.audioUrl,
    audioFile: seg.audioFile,
    audioPath: seg.audioPath,
    audioDurationSec: seg.audioDurationSec,
    audioStartSec: seg.audioStartSec,
    audioEndSec: seg.audioEndSec,
    finalAudioDuration: seg.finalAudioDuration,
    speed: seg.speed || activeSpeed,
    appliedSpeed: seg.appliedSpeed,
    audioFileSpeed: seg.audioFileSpeed,
    autoStretch: isSegmentAutoFitted(seg),
    autoFitted: seg.autoFitted,
    autoStretched: seg.autoStretched,
    pitch: seg.pitch || '+0Hz',
    deliveryType,
    audioEffect,
    effectConfig: seg.effectConfig || null,
    text: currentKhmerText,
    textHash: undefined,
    audioSignature: seg.audioSignature ?? null,
    provenanceVerified: Boolean(
      seg.actualVoiceId === currentVoiceKey ||
      existingVerified ||
      seg.ttsStatus === 'ready'
    ),
  });
  return baseVariants;
}

export function resolveAutoFitVoiceSwitchWindow(segments, targetIndex, { allowDefaultAutoFit = false } = {}) {
  const targetSeg = Array.isArray(segments) ? segments[targetIndex] : null;
  if (!targetSeg || targetSeg.userCustomSpeed) return null;
  if (!allowDefaultAutoFit && !isSegmentAutoFitted(targetSeg)) return null;

  const startSec = Number(targetSeg.audioStartSec ?? targetSeg.startSec);
  if (!Number.isFinite(startSec)) return null;

  const nextStartSec = segments
    .map((seg, idx) => ({
      idx,
      seg,
      startSec: Number(seg?.audioStartSec ?? seg?.startSec),
    }))
    .filter((entry) => entry.idx !== targetIndex && entry.seg &&
      !entry.seg.muted && entry.seg.ttsStatus !== 'empty_text' &&
      Number.isFinite(entry.startSec) && entry.startSec > startSec + 0.05)
    .sort((a, b) => a.startSec - b.startSec)[0]?.startSec;

  const segEndSec = Number(targetSeg.endSec);
  const hasNext = Number.isFinite(nextStartSec) && nextStartSec > startSec;
  const hasSegEnd = Number.isFinite(segEndSec) && segEndSec > startSec + 0.2;

  if (!allowDefaultAutoFit) {
    if (!hasNext) return null;
    return {
      startSec,
      endSec: nextStartSec,
      availableSlotDuration: Number((nextStartSec - startSec).toFixed(3)),
    };
  }

  if (!hasNext && !hasSegEnd) return null;
  const hardEndSec = hasNext ? nextStartSec : segEndSec;
  const prevAudioEnd = Number(targetSeg.audioEndSec);
  const wasAlreadyPastSlotEnd = hasSegEnd && Number.isFinite(prevAudioEnd) && prevAudioEnd > segEndSec + 0.25;
  const hasTrailingGap = hasNext && hasSegEnd && nextStartSec > segEndSec + 0.35;
  const targetEndSec = hasTrailingGap && !wasAlreadyPastSlotEnd
    ? segEndSec
    : (hasNext ? nextStartSec : segEndSec);

  return {
    startSec,
    endSec: hardEndSec,
    targetEndSec,
    availableSlotDuration: Number((targetEndSec - startSec).toFixed(3)),
  };
}

export function buildUpdatedSpeakerRegistryEntry(existing, speakerId, targetName, newVoiceId, newSpeed) {
  const appearance = resolveVoiceAppearance(newVoiceId);
  const preservedGender = existing.gender || 'UNKNOWN';
  const preservedVoiceGender = resolvePreservedGenderLower(preservedGender, existing.voiceGender);
  const displayName = firstTruthy(targetName, existing.speakerName, existing.name, speakerId);
  return {
    ...existing,
    id: speakerId,
    speakerId,
    ...(existing.characterId ? { characterId: existing.characterId } : {}),
    speakerName: displayName,
    name: firstTruthy(targetName, existing.name, speakerId),
    gender: preservedGender,
    voiceGender: preservedVoiceGender,
    speakerGender: preservedGender,
    voiceId: newVoiceId,
    khmerVoiceId: newVoiceId,
    voice: newVoiceId,
    voiceLabel: appearance.voiceLabel,
    avatar: appearance.avatar,
    badgeColor: appearance.badgeColor,
    speed: newSpeed,
    userOverridden: true,
    manualCharacterOverridden: !isNonRecurringSpeakerRole(displayName, speakerId),
    voiceAssignmentSource: 'manual',
  };
}

export function segmentMatchesSpeaker(seg, speakerId, existing, targetName, isPlaceholderTarget) {
  if (!seg) return false;
  if (seg.speakerId === speakerId) return true;
  if (seg.characterId && seg.characterId === speakerId) return true;
  if (existing.id && seg.speakerId === existing.id) return true;
  if (existing.speakerId && seg.speakerId === existing.speakerId) return true;
  if (isPlaceholderTarget || !targetName) return false;
  const rawName = String(firstTruthy(seg.speaker, seg.speakerName) || '').trim();
  return rawName === targetName || seg.speakerName === targetName;
}

export function buildSpeakerVoiceUpdatePlan({
  currentSegments,
  speakerId,
  existing,
  targetName,
  isPlaceholderTarget,
  newVoiceId,
  newSpeed,
  preservedVoiceGender,
}) {
  const appearance = resolveVoiceAppearance(newVoiceId);
  const segmentsToRegen = [];
  const updatedSegments = currentSegments.map((seg) => {
    if (!segmentMatchesSpeaker(seg, speakerId, existing, targetName, isPlaceholderTarget)) return seg;
    const segUpdated = buildSingleSpeakerVoiceSegment(seg, {
      newVoiceId,
      newSpeed,
      preservedVoiceGender,
      appearance,
    });
    const hasText = Boolean(readSegmentKhmerText(seg));
    if (hasText && segUpdated.audioOutdated) {
      segmentsToRegen.push(segUpdated);
    }
    return segUpdated;
  });
  return { updatedSegments, segmentsToRegen };
}

function resolveSpeakerAudioSnapshot(seg, cachedVariant, isLocalCacheHit) {
  if (isLocalCacheHit) {
    const nextFile = firstTruthy(cachedVariant.audioFile, seg.audioFile);
    return {
      audioUrl: cachedVariant.audioUrl,
      audioFile: nextFile,
      audioFileName: nextFile || null,
      audioPath: firstTruthy(cachedVariant.audioPath, seg.audioPath),
      audioFileMissing: false,
      audioDurationSec: firstTruthy(cachedVariant.audioDurationSec, seg.audioDurationSec),
      previousAudioUrl: cachedVariant.audioUrl,
      previousAudioFile: nextFile,
      previousAudioPath: firstTruthy(cachedVariant.audioPath, seg.audioPath),
    };
  }
  return {
    audioUrl: seg.audioUrl,
    audioFile: seg.audioFile,
    audioPath: seg.audioPath,
    audioDurationSec: seg.audioDurationSec,
    previousAudioUrl: firstTruthy(seg.audioUrl, seg.previousAudioUrl),
    previousAudioFile: firstTruthy(seg.audioFile, seg.previousAudioFile),
    previousAudioPath: firstTruthy(seg.audioPath, seg.previousAudioPath),
  };
}

function buildSingleSpeakerVoiceSegment(seg, { newVoiceId, newSpeed, preservedVoiceGender, appearance }) {
  const segPreservedVoiceGender = seg.voiceGender || preservedVoiceGender;
  const segPreservedGender = seg.gender || segPreservedVoiceGender;
  const segPreservedSpeakerGender = resolvePreservedGenderUpper(segPreservedGender, seg.speakerGender);
  const currentSegText = readSegmentKhmerText(seg);
  const hasText = Boolean(currentSegText);
  const wasAutoFitted = isSegmentAutoFitted(seg);
  const activeSpeed = seg.userCustomSpeed && seg.speed
    ? seg.speed
    : (wasAutoFitted ? 'normal' : newSpeed);
  const currentVoice = firstTruthy(seg.voiceId, seg.khmerVoiceId, seg.voice) || 'km-KH-PisethNeural';
  const currentVariants = buildSegmentVoiceVariantsSnapshot(seg, currentVoice, activeSpeed, currentSegText);
  const cachedVariant = currentVariants[newVoiceId];
  const { deliveryType, audioEffect } = resolveEffectiveDelivery(seg);
  const isLocalCacheHit = isVerifiedVoiceVariantHit(cachedVariant, {
    targetVoiceId: newVoiceId,
    currentText: currentSegText,
    speed: activeSpeed,
    autoStretch: wasAutoFitted ? true : (seg.userCustomSpeed ? false : undefined),
    appliedSpeed: seg.userCustomSpeed ? seg.speed : undefined,
    pitch: seg.pitch || '+0Hz',
    deliveryType,
    audioEffect,
    effectConfig: seg.effectConfig || null,
    slotStartSec: seg.startSec ?? seg.audioStartSec,
    slotEndSec: seg.endSec,
  });
  const hasValidAudioForTarget =
    (currentVoice === newVoiceId && isVerifiedSegmentAudioForVoice(seg, newVoiceId)) || isLocalCacheHit;
  const audioSnap = resolveSpeakerAudioSnapshot(seg, cachedVariant, isLocalCacheHit);
  const statusFields = hasText && !hasValidAudioForTarget
    ? { textStatus: 'generating', isVoiceSwitching: true }
    : { textStatus: hasValidAudioForTarget ? 'ready' : (seg.textStatus || 'ready'), isVoiceSwitching: false };

  return {
    ...seg,
    voiceId: newVoiceId,
    khmerVoiceId: newVoiceId,
    voice: newVoiceId,
    voiceGender: segPreservedVoiceGender,
    gender: segPreservedGender,
    speakerGender: segPreservedSpeakerGender,
    voiceLabel: appearance.voiceLabel,
    avatar: appearance.avatar,
    badgeColor: appearance.badgeColor,
    voiceOverride: newVoiceId,
    voiceAssignmentSource: 'manual',
    userOverridden: true,
    speed: activeSpeed,
    voiceProvider: 'edge-tts',
    audioOutdated: !hasValidAudioForTarget,
    ...audioSnap,
    voiceAudioVariants: currentVariants,
    ...statusFields,
  };
}

export function buildSpeakerIdentityUpdate({ currentSegments, speakerRegistry, targetKey, cleanNewName, newVoiceId }) {
  const existingRegEntry = findRegistryEntry(speakerRegistry, targetKey);
  const nextSpeakerId = cleanNewName ? getSpeakerId(cleanNewName) : targetKey;
  const nextCharacterId = cleanNewName
    ? `char_${nextSpeakerId.replace(/^spk_/, '')}`
    : (existingRegEntry.characterId || targetKey);
  const matchesTargetSeg = (seg) => {
    if (String(seg.speakerId || '') === String(targetKey)) return true;
    if (existingRegEntry.characterId && String(seg.characterId || '') === String(existingRegEntry.characterId)) {
      return true;
    }
    const isIdKey = targetKey.startsWith('spk_') || targetKey.startsWith('char_');
    return !isIdKey && String(firstTruthy(seg.speaker, seg.speakerName) || '') === String(targetKey);
  };
  const firstMatchedSeg = currentSegments.find(matchesTargetSeg) || null;
  const prevVoiceId = firstTruthy(
    existingRegEntry.voiceId,
    existingRegEntry.khmerVoiceId,
    firstMatchedSeg?.khmerVoiceId,
    firstMatchedSeg?.voiceId,
    firstMatchedSeg?.voice
  ) || '';
  const voiceActuallyChanged = Boolean(newVoiceId && prevVoiceId && newVoiceId !== prevVoiceId);
  const detectedNameGender = cleanNewName ? detectSpeakerGender(cleanNewName, '', '') : 'UNKNOWN';

  const updatedSegments = currentSegments.map((seg) => {
    if (!matchesTargetSeg(seg)) return seg;
    return patchSegmentSpeakerIdentity(seg, {
      cleanNewName,
      newVoiceId,
      nextSpeakerId,
      nextCharacterId,
      detectedNameGender,
      voiceActuallyChanged,
    });
  });

  const nextReg = buildUpdatedIdentityRegistry({
    speakerRegistry,
    existingRegEntry,
    targetKey,
    nextSpeakerId,
    nextCharacterId,
    cleanNewName,
    newVoiceId,
    detectedNameGender,
    voiceActuallyChanged,
  });

  return {
    existingRegEntry,
    nextSpeakerId,
    voiceActuallyChanged,
    updatedSegments,
    nextReg,
  };
}

function resolveIdentityGenderUpper(currentUpper, detectedNameGender, voiceActuallyChanged, isFemVoice) {
  const hasKnownCurrent = Boolean(currentUpper && currentUpper !== 'UNKNOWN');
  if (detectedNameGender !== 'UNKNOWN' && !voiceActuallyChanged && !hasKnownCurrent) {
    return detectedNameGender;
  }
  if (hasKnownCurrent) return currentUpper;
  return isFemVoice ? 'FEMALE' : 'MALE';
}

function patchSegmentSpeakerIdentity(seg, ctx) {
  const resolvedVoice = firstTruthy(ctx.newVoiceId, seg.khmerVoiceId, seg.voiceId, seg.voice) || 'km-KH-PisethNeural';
  const appearance = resolveVoiceAppearance(resolvedVoice);
  const finalName = firstTruthy(ctx.cleanNewName, seg.speakerName, seg.speaker) || 'តួអង្គ';
  const genderUpper = resolveIdentityGenderUpper(
    seg.speakerGender,
    ctx.detectedNameGender,
    ctx.voiceActuallyChanged,
    appearance.isFemale
  );
  const genderLower = genderUpper === 'FEMALE' ? 'female' : 'male';
  const aliases = Array.from(new Set([...(Array.isArray(seg.aliases) ? seg.aliases : []), finalName].filter(Boolean)));
  return {
    ...seg,
    speaker: finalName,
    speakerName: finalName,
    speakerId: ctx.nextSpeakerId,
    characterId: ctx.nextCharacterId,
    aliases,
    voiceId: resolvedVoice,
    khmerVoiceId: resolvedVoice,
    voice: resolvedVoice,
    voiceGender: genderLower,
    gender: genderLower,
    speakerGender: genderUpper,
    voiceLabel: appearance.voiceLabel,
    avatar: appearance.avatar,
    badgeColor: appearance.badgeColor,
    speakerStatus: 'verified',
    speakerVerified: true,
    speakerReviewNeeded: false,
    reviewNeeded: false,
    unverifiedSpeaker: false,
    userOverridden: true,
    manualCharacterOverridden: true,
    voiceAssignmentSource: 'manual',
  };
}

function buildUpdatedIdentityRegistry({
  speakerRegistry,
  existingRegEntry,
  targetKey,
  nextSpeakerId,
  nextCharacterId,
  cleanNewName,
  newVoiceId,
  detectedNameGender,
  voiceActuallyChanged,
}) {
  const nextReg = { ...(speakerRegistry || {}) };
  if (String(targetKey) !== String(nextSpeakerId)) {
    delete nextReg[targetKey];
  }
  const prevRegName = String(firstTruthy(existingRegEntry.speakerName, existingRegEntry.name) || '').trim();
  if (cleanNewName && prevRegName && prevRegName !== cleanNewName && nextReg[prevRegName]) {
    delete nextReg[prevRegName];
  }
  const baseVoice = firstTruthy(newVoiceId, existingRegEntry.voiceId, existingRegEntry.khmerVoiceId) || 'km-KH-PisethNeural';
  const appearance = resolveVoiceAppearance(baseVoice);
  const regGenderUpper = resolveIdentityGenderUpper(
    existingRegEntry.speakerGender,
    detectedNameGender,
    voiceActuallyChanged,
    appearance.isFemale
  );
  const regGenderLower = regGenderUpper === 'FEMALE' ? 'female' : 'male';
  const existingAliases = Array.isArray(existingRegEntry.aliases) ? existingRegEntry.aliases : [];
  const nextAliases = Array.from(new Set([...existingAliases, ...(cleanNewName ? [cleanNewName] : [])].filter(Boolean)));
  nextReg[nextSpeakerId] = {
    ...existingRegEntry,
    id: nextSpeakerId,
    speakerId: nextSpeakerId,
    characterId: nextCharacterId,
    name: firstTruthy(cleanNewName, existingRegEntry.name, nextSpeakerId),
    speakerName: firstTruthy(cleanNewName, existingRegEntry.speakerName, nextSpeakerId),
    aliases: nextAliases,
    voiceId: baseVoice,
    khmerVoiceId: baseVoice,
    voice: baseVoice,
    gender: regGenderLower,
    voiceGender: regGenderLower,
    speakerGender: regGenderUpper,
    userOverridden: true,
    manualCharacterOverridden: true,
    voiceAssignmentSource: 'manual',
    reviewNeeded: false,
  };
  return nextReg;
}

export function findSharedAudioFiles(liveSegments, targetSeg, segIdx) {
  const sharedAudioFiles = [];
  const targetRef = firstTruthy(
    targetSeg.audioPath,
    targetSeg.audioFile,
    targetSeg.audioUrl ? targetSeg.audioUrl.split('?')[0] : null
  );
  if (!targetRef) return sharedAudioFiles;
  const targetBase = String(targetRef).split('/').pop().split('\\').pop();
  for (let i = 0; i < liveSegments.length; i++) {
    if (i === segIdx) continue;
    const peer = liveSegments[i];
    const peerRef = firstTruthy(
      peer?.audioPath,
      peer?.audioFile,
      peer?.audioUrl ? peer.audioUrl.split('?')[0] : null
    );
    if (peerRef && String(peerRef).split('/').pop().split('\\').pop() === targetBase) {
      sharedAudioFiles.push(peerRef);
      break;
    }
  }
  return sharedAudioFiles;
}
