import { formatTimecode, parseTimeToSeconds } from '../../utils/timestampUtils';
import {
  firstTruthy,
  firstFiniteNumber,
  resolveEffectiveDelivery,
  buildVoiceVariantEntry,
  addCacheBuster,
} from './audioDubbingHelpers';

function buildTextVariantsMap(regenerated, currentItem, { targetVoiceId, cacheBustedUrl, effAudioDur, activeSpeed, newText }) {
  const { deliveryType, audioEffect } = resolveEffectiveDelivery(currentItem);
  return {
    ...(regenerated?.voiceAudioVariants || {}),
    [targetVoiceId]: buildVoiceVariantEntry({
      voiceId: targetVoiceId,
      actualVoiceId: firstTruthy(regenerated?.actualVoiceId, targetVoiceId),
      audioUrl: cacheBustedUrl,
      audioFile: regenerated.audioFile,
      audioPath: regenerated.audioPath,
      audioDurationSec: effAudioDur,
      speed: activeSpeed,
      pitch: firstTruthy(regenerated?.pitch, currentItem?.pitch) || '+0Hz',
      deliveryType,
      audioEffect,
      effectConfig: currentItem?.effectConfig || null,
      text: newText,
      textHash: regenerated?.textHash || null,
      provenanceVerified: true,
    }),
  };
}

export function buildTextRegenMergedSegment({
  targetSeg,
  currentItem,
  regenerated,
  newText,
  cleanText,
  targetVoiceId,
  activeSpeed,
}) {
  const rawStart = firstFiniteNumber(targetSeg.audioStartSec, targetSeg.startSec) ?? 0;
  const effAudioStart = typeof regenerated?.audioStartSec === 'number' ? regenerated.audioStartSec : rawStart;
  const effAudioDur = typeof regenerated?.audioDurationSec === 'number'
    ? regenerated.audioDurationSec
    : (targetSeg.audioDurationSec || 2.5);
  const effAudioEnd = regenerated?.autoFitStatus && Number.isFinite(regenerated.audioEndSec)
    ? regenerated.audioEndSec : parseFloat((effAudioStart + effAudioDur).toFixed(2));
  const cacheBustedUrl = addCacheBuster(regenerated?.audioUrl);
  const isTextStillCurrent = String(currentItem?.khmer || '').trim() === cleanText;
  const textVariants = buildTextVariantsMap(regenerated, currentItem, {
    targetVoiceId,
    cacheBustedUrl,
    effAudioDur,
    activeSpeed,
    newText,
  });
  const merged = {
    ...currentItem,
    ...regenerated,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioUrl: cacheBustedUrl,
    khmer: newText,
    khmerText: newText,
    khmerTranslatedText: newText,
    textKh: newText,
    audioStartSec: effAudioStart,
    audioEndSec: effAudioEnd,
    audioDurationSec: effAudioDur,
    voiceId: targetVoiceId,
    speed: regenerated?.autoFitStatus ? regenerated.speed : activeSpeed,
    voiceAudioVariants: textVariants,
    audioOutdated: !isTextStillCurrent,
    textStatus: isTextStillCurrent ? 'voice_updated' : 'text_updated',
  };
  if (isTextStillCurrent) delete merged.regenError;
  return merged;
}

export function buildSplitSegmentPair(targetSeg, segIdx, part1, part2) {
  const startSec = firstFiniteNumber(targetSeg.audioStartSec, targetSeg.startSec) ?? parseTimeToSeconds(targetSeg.start, 0);
  const endSec = firstFiniteNumber(targetSeg.audioEndSec, targetSeg.endSec) ?? parseTimeToSeconds(targetSeg.end, startSec + 4.5);
  const dur = Math.max(2.0, endSec - startSec);
  const midSec = Number((startSec + dur / 2).toFixed(2));
  const halfDur = Number((dur / 2).toFixed(2));
  const uid1 = `seg_${Date.now()}_a_${Math.random().toString(36).slice(2, 6)}`;
  const uid2 = `seg_${Date.now()}_b_${Math.random().toString(36).slice(2, 6)}`;
  const hasAudio = Boolean(firstTruthy(targetSeg.audioGenerated, targetSeg.audioFile, targetSeg.audioUrl));
  const sharedAudio = {
    audioDurationSec: halfDur,
    audioGenerated: hasAudio,
    audioFile: targetSeg.audioFile || null,
    audioPath: targetSeg.audioPath || null,
    audioUrl: targetSeg.audioUrl || null,
    audioFileName: targetSeg.audioFileName || null,
    audioOutdated: false,
  };
  const seg1 = {
    ...targetSeg,
    ...sharedAudio,
    _uid: uid1,
    start: formatTimecode(startSec),
    end: formatTimecode(midSec),
    khmer: part1,
    khmerText: part1,
    khmerTranslatedText: part1,
    textKh: part1,
    audioStartSec: startSec,
    audioEndSec: midSec,
  };
  const seg2 = {
    ...targetSeg,
    ...sharedAudio,
    _uid: uid2,
    id: `${targetSeg.id || segIdx + 1}_b`,
    start: formatTimecode(midSec),
    end: formatTimecode(endSec),
    khmer: part2,
    khmerText: part2,
    khmerTranslatedText: part2,
    textKh: part2,
    audioStartSec: midSec,
    audioEndSec: endSec,
  };
  return { seg1, seg2, uid2 };
}

export function buildTranslatedSegment(baseSeg, bestText) {
  const nextSeg = {
    ...baseSeg,
    khmer: bestText,
    khmerText: bestText,
    khmerTranslatedText: bestText,
    textKh: bestText,
    audioOutdated: true,
    textStatus: 'text_updated',
    reviewNeeded: false,
    ttsStatus: 'pending',
  };
  delete nextSeg.regenError;
  if (Array.isArray(nextSeg.validationErrors)) {
    nextSeg.validationErrors = nextSeg.validationErrors.filter((e) => !e.includes('មិនទាន់មានអត្ថបទបកប្រែ'));
  }
  return nextSeg;
}

export function resolveTranslateDurationSec(targetSeg) {
  const explicitDur = Number(targetSeg.duration);
  if (explicitDur > 0) return explicitDur;
  const rawStart = Number(targetSeg.startSec ?? targetSeg.startTime ?? 0);
  const rawEnd = Number(targetSeg.endSec ?? targetSeg.endTime ?? 0);
  return rawEnd > rawStart ? Number((rawEnd - rawStart).toFixed(2)) : undefined;
}
