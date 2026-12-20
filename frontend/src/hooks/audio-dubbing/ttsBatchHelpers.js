import { detectSpeakerGender } from '../../utils/speakerUtils.js';
import {
  firstTruthy,
  firstFiniteNumber,
  resolveEffectiveDelivery,
  buildVoiceVariantEntry,
  addCacheBuster,
  isCustomClipSpeed,
} from './audioDubbingHelpers.js';

const ZERO_GEMINI_SOURCES = new Set(['chatgpt_srt_bridge', 'imported_khmer_subtitles', 'khmer_direct']);
const FEMALE_TOKENS = new Set(['FEMALE', 'GIRL', 'WOMAN']);
const MALE_TOKENS = new Set(['MALE', 'BOY', 'MAN']);

export function buildSpeakerVoiceMap(speakerRegistry) {
  const speakerMap = {};
  const sortedSpeakers = Object.values(speakerRegistry || {}).sort((a, b) => (a.lineCount || 0) - (b.lineCount || 0));
  sortedSpeakers.forEach((spk) => {
    if (!spk?.voiceId) return;
    if (spk.id) speakerMap[spk.id] = spk.voiceId;
    const isGeneric = !spk.name || spk.name === 'តួអង្គ' || String(spk.name).toLowerCase() === 'speaker';
    if (!isGeneric) speakerMap[spk.name] = spk.voiceId;
  });
  return speakerMap;
}

function resolveBatchSegmentGender(seg, isManualOverride) {
  const rawGender = String(firstTruthy(seg.voiceGender, seg.speakerGender, seg.gender) || '').toUpperCase().trim();
  const explicitKnown = FEMALE_TOKENS.has(rawGender) ? 'FEMALE' : (MALE_TOKENS.has(rawGender) ? 'MALE' : '');
  const hasVerifiedStep1Voice = Boolean(
    seg.speakerStatus === 'verified' ||
    seg.voiceAssignmentSource === 'multimodal_verified' ||
    seg.voiceAssignmentSource === 'series_glossary' ||
    (explicitKnown && !seg.unverifiedSpeaker)
  );
  // Never reassign verified Step 1 voices using translated Khmer dialogue text or transliterated name substrings
  const titleGender = hasVerifiedStep1Voice ? explicitKnown : detectSpeakerGender(seg.speaker, '', '');
  if (isManualOverride) return explicitKnown || titleGender || 'UNKNOWN';
  if (hasVerifiedStep1Voice) return explicitKnown;
  return titleGender !== 'UNKNOWN' ? titleGender : (explicitKnown || 'UNKNOWN');
}

function resolveBatchSegmentVoice(seg, detectedGender, isManualOverride) {
  const existingVoice = firstTruthy(seg.voiceOverride, seg.khmerVoiceId, seg.voiceId, seg.voice);
  if (isManualOverride) {
    return existingVoice || (detectedGender === 'FEMALE' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural');
  }
  if (detectedGender === 'FEMALE') return 'km-KH-SreymomNeural';
  if (detectedGender === 'MALE') return 'km-KH-PisethNeural';
  return existingVoice || 'km-KH-PisethNeural';
}

export function sanitizeBatchTtsSegments(segments) {
  return (segments || []).map((seg) => {
    const isManualOverride = Boolean(
      seg.userOverridden || seg.voiceAssignmentSource === 'manual' || seg.voiceOverride
    );
    const detectedGender = resolveBatchSegmentGender(seg, isManualOverride);
    const resolvedVoice = resolveBatchSegmentVoice(seg, detectedGender, isManualOverride);
    const lowerGender = detectedGender === 'FEMALE' ? 'female' : (detectedGender === 'MALE' ? 'male' : 'unknown');
    const base = !seg.userShifted ? { ...seg, userShifted: false } : { ...seg };
    delete base.autoShifted;
    return {
      ...base,
      speakerGender: detectedGender,
      voiceGender: lowerGender,
      gender: lowerGender,
      voiceId: resolvedVoice,
      khmerVoiceId: resolvedVoice,
    };
  });
}

export function detectZeroGeminiTts(scriptData, validSegments) {
  const scriptTransSrc = String(firstTruthy(scriptData?.translationSource, scriptData?.source) || '').trim().toLowerCase();
  if (ZERO_GEMINI_SOURCES.has(scriptTransSrc)) return true;
  if (!Array.isArray(validSegments) || validSegments.length === 0) return false;
  return validSegments.every((seg) => {
    const src = String(firstTruthy(seg?.translationSource, seg?.source) || '').trim().toLowerCase();
    return ZERO_GEMINI_SOURCES.has(src);
  });
}

function buildBatchVerifiedVariant(seg, updated, segVoiceId, returnedVoice, deliveryType, audioEffect) {
  return buildVoiceVariantEntry({
    voiceId: segVoiceId,
    actualVoiceId: returnedVoice,
    audioUrl: updated.audioUrl,
    audioFile: updated.audioFile,
    audioPath: updated.audioPath,
    audioDurationSec: firstTruthy(updated.audioDurationSec, updated.audioDuration),
    speed: firstTruthy(updated.speed, seg.speed),
    pitch: firstTruthy(updated.pitch, seg.pitch) || '+0Hz',
    deliveryType,
    audioEffect,
    effectConfig: firstTruthy(updated.effectConfig, seg.effectConfig),
    text: firstTruthy(updated.khmer, updated.khmerText, seg.khmer, seg.khmerText) || '',
    textHash: updated.textHash || null,
    provenanceVerified: true,
  });
}

export function mergeBatchResultIntoSegment(seg, updated, activeVoiceId) {
  if (!updated) return seg;
  const segVoiceId = firstTruthy(updated.voiceId, updated.khmerVoiceId, seg.voiceId, seg.khmerVoiceId, activeVoiceId);
  const { deliveryType, audioEffect } = resolveEffectiveDelivery({
    deliveryType: firstTruthy(updated.deliveryType, seg.deliveryType),
    audioEffect: firstTruthy(updated.audioEffect, seg.audioEffect),
  });
  const returnedVoice = firstTruthy(updated.actualVoiceId, segVoiceId);
  const isVerifiedBatchVoice = !updated.voiceMismatch && updated.ttsStatus === 'ready' && returnedVoice === segVoiceId;
  const updatedVariants = {
    ...(seg.voiceAudioVariants || {}),
    ...(updated.voiceAudioVariants || {}),
  };
  if (updated.audioUrl && isVerifiedBatchVoice) {
    updatedVariants[segVoiceId] = buildBatchVerifiedVariant(
      seg,
      updated,
      segVoiceId,
      returnedVoice,
      deliveryType,
      audioEffect
    );
  }
  const hasFreshBatchAudio = Boolean(updated.audioUrl || updated.audioFile || updated.audioPath);
  const batchFileDur = firstTruthy(
    updated.audioFileDurationSec,
    updated.finalAudioDuration,
    updated.audioDurationSec,
    updated.audioDuration
  );
  return {
    ...seg,
    ...updated,
    ...(hasFreshBatchAudio ? {
      audioOffset: 0,
      audioTrimmed: false,
      userTrimmed: false,
      audioTrimStartSec: undefined,
      audioTrimEndSec: undefined,
      renderedEnd: undefined,
      renderedDuration: undefined,
      ...(Number.isFinite(Number(batchFileDur)) && Number(batchFileDur) > 0 ? {
        audioFileDurationSec: Number(batchFileDur),
        originalAudioDuration: Number(batchFileDur),
        rawAudioDur: Number(batchFileDur),
      } : {}),
    } : {}),
    voiceAudioVariants: updatedVariants,
  };
}

function resolveRegenTiming(targetSeg, updatedSeg) {
  const rawStart = firstFiniteNumber(targetSeg.audioStartSec, targetSeg.startSec) ?? 0;
  const effAudioStart = typeof updatedSeg.audioStartSec === 'number' ? updatedSeg.audioStartSec : rawStart;
  const effAudioDur = typeof updatedSeg.audioDurationSec === 'number'
    ? updatedSeg.audioDurationSec
    : (targetSeg.audioDurationSec || 2.5);
  const effAudioEnd = typeof updatedSeg.audioEndSec === 'number'
    ? updatedSeg.audioEndSec
    : parseFloat((effAudioStart + effAudioDur).toFixed(2));
  return { effAudioStart, effAudioDur, effAudioEnd };
}

function resolveBaseVariantsForRegen(baseSeg, targetSeg, currentItem, textToUse) {
  const prevTxt = String(firstTruthy(baseSeg.khmer, baseSeg.khmerText, baseSeg.khmerTranslatedText) || '').trim();
  if (prevTxt !== textToUse) return {};
  if (currentItem?.voiceAudioVariants && typeof currentItem.voiceAudioVariants === 'object') {
    return currentItem.voiceAudioVariants;
  }
  return targetSeg.voiceAudioVariants || {};
}

function buildSingleRegenVariants({ baseSeg, targetSeg, currentItem, updatedSeg, committedVoiceId, cacheBustedUrl, effAudioDur, activeSpeed, deliveryType, audioEffect, textToUse }) {
  const baseVariants = resolveBaseVariantsForRegen(baseSeg, targetSeg, currentItem, textToUse);
  return {
    ...baseVariants,
    ...(updatedSeg.voiceAudioVariants || {}),
    [committedVoiceId]: buildVoiceVariantEntry({
      voiceId: committedVoiceId,
      actualVoiceId: committedVoiceId,
      audioUrl: cacheBustedUrl,
      audioFile: updatedSeg.audioFile,
      audioPath: updatedSeg.audioPath,
      audioDurationSec: effAudioDur,
      speed: activeSpeed,
      pitch: firstTruthy(updatedSeg.pitch, currentItem.pitch) || '+0Hz',
      deliveryType,
      audioEffect,
      effectConfig: firstTruthy(updatedSeg.effectConfig, currentItem.effectConfig),
      text: textToUse,
      textHash: updatedSeg.textHash || null,
      provenanceVerified: true,
    }),
  };
}

export function buildSingleRegenMergedSegment({
  baseSeg,
  targetSeg,
  currentItem,
  updatedSeg,
  targetVoiceId,
  activeSpeed,
  overrideSpeed,
  textToUse,
}) {
  const { effAudioStart, effAudioDur, effAudioEnd } = resolveRegenTiming(targetSeg, updatedSeg);
  const cacheBustedUrl = addCacheBuster(updatedSeg.audioUrl);
  const committedVoiceId = firstTruthy(updatedSeg.actualVoiceId, updatedSeg.voiceId, targetVoiceId);
  const { deliveryType, audioEffect } = resolveEffectiveDelivery({
    deliveryType: firstTruthy(updatedSeg.deliveryType, currentItem.deliveryType),
    audioEffect: firstTruthy(updatedSeg.audioEffect, currentItem.audioEffect),
  });
  const updatedVariants = buildSingleRegenVariants({
    baseSeg,
    targetSeg,
    currentItem,
    updatedSeg,
    committedVoiceId,
    cacheBustedUrl,
    effAudioDur,
    activeSpeed,
    deliveryType,
    audioEffect,
    textToUse,
  });
  const committedFileDur = firstTruthy(
    updatedSeg.audioFileDurationSec,
    updatedSeg.finalAudioDuration,
    updatedSeg.audioDurationSec,
    updatedSeg.audioDuration,
    effAudioDur
  ) || effAudioDur;
  const merged = {
    ...currentItem,
    ...updatedSeg,
    audioOffset: 0,
    audioTrimmed: false,
    userTrimmed: false,
    audioTrimStartSec: undefined,
    audioTrimEndSec: undefined,
    renderedEnd: undefined,
    renderedDuration: undefined,
    audioFileDurationSec: committedFileDur,
    originalAudioDuration: committedFileDur,
    rawAudioDur: committedFileDur,
    khmer: textToUse,
    khmerText: textToUse,
    khmerTranslatedText: textToUse,
    textKh: textToUse,
    audioUrl: cacheBustedUrl,
    audioStartSec: effAudioStart,
    audioEndSec: effAudioEnd,
    audioDurationSec: effAudioDur,
    voiceId: committedVoiceId,
    speed: activeSpeed,
    userCustomSpeed: overrideSpeed !== null ? isCustomClipSpeed(overrideSpeed) : Boolean(targetSeg.userCustomSpeed),
    voiceAudioVariants: updatedVariants,
    audioOutdated: false,
    textStatus: 'voice_updated',
  };
  delete merged.regenError;
  return merged;
}
