import { generateSingleSegmentAudio } from '../../services/api';
import {
  normalizeEffectConfigKey,
  isVerifiedSegmentAudioForVoice,
} from '../../utils/voiceCacheUtils';
import {
  retryEditedClipTts,
  firstTruthy,
  resolveSegmentIndex,
  resolveEffectiveDelivery,
  resolveSegmentRawAudioFields,
  safeSaveTimelineLocalStorage,
  safePersistTimelineUpdate,
  isVerifiedDeliveryCacheHit,
  readSegmentKhmerText,
} from './audioDubbingHelpers';

function snapshotCurrentDeliveryVariant(
  targetSeg,
  existingDeliveryVariants,
  { currentDelivery, activeVoiceId, activeSpeed, currentKhmerText }
) {
  const needsSnapshot =
    !existingDeliveryVariants[currentDelivery] ||
    existingDeliveryVariants[currentDelivery]?.text !== currentKhmerText;
  if (!isVerifiedSegmentAudioForVoice(targetSeg, activeVoiceId) || !needsSnapshot) {
    return existingDeliveryVariants;
  }
  const { audioEffect: curEff } = resolveEffectiveDelivery({
    deliveryType: currentDelivery,
    audioEffect: targetSeg.audioEffect,
  });
  const verified =
    targetSeg.actualVoiceId === activeVoiceId ||
    targetSeg.deliveryVariants?.[currentDelivery]?.provenanceVerified;
  return {
    ...existingDeliveryVariants,
    [currentDelivery]: {
      deliveryType: currentDelivery,
      audioEffect: curEff,
      effectConfig: targetSeg.effectConfig || null,
      effectConfigKey: normalizeEffectConfigKey(currentDelivery, curEff, targetSeg.effectConfig || null),
      audioUrl: targetSeg.audioUrl,
      audioFile: targetSeg.audioFile,
      audioPath: targetSeg.audioPath,
      audioDurationSec: firstTruthy(targetSeg.audioDurationSec, targetSeg.audioDuration),
      voiceId: activeVoiceId,
      actualVoiceId: targetSeg.actualVoiceId || activeVoiceId,
      speed: activeSpeed,
      pitch: targetSeg.pitch || '+0Hz',
      text: currentKhmerText,
      provenanceVerified: Boolean(verified),
      timestamp: Date.now(),
    },
  };
}

function buildDeliveryCacheHitSegment(targetSeg, cachedTargetVariant, existingDeliveryVariants, nextDelivery, audioEffect) {
  const updatedDeliveryVariants = {
    ...existingDeliveryVariants,
    [nextDelivery]: { ...cachedTargetVariant, timestamp: Date.now() },
  };
  return {
    ...targetSeg,
    deliveryType: nextDelivery,
    deliveryOverride: true,
    deliveryConfidence: 1.0,
    deliveryReviewNeeded: false,
    audioEffect,
    audioUrl: cachedTargetVariant.audioUrl,
    audioFile: firstTruthy(cachedTargetVariant.audioFile, targetSeg.audioFile),
    audioPath: firstTruthy(cachedTargetVariant.audioPath, targetSeg.audioPath),
    audioDurationSec: firstTruthy(cachedTargetVariant.audioDurationSec, targetSeg.audioDurationSec),
    audioDuration: firstTruthy(cachedTargetVariant.audioDurationSec, targetSeg.audioDuration),
    textStatus: 'ready',
    audioOutdated: false,
    deliveryVariants: updatedDeliveryVariants,
  };
}

function buildDeliveryRegenCommittedSegment({
  targetSeg,
  regenerated,
  existingDeliveryVariants,
  nextDelivery,
  audioEffect,
  activeVoiceId,
  returnedDelivVoice,
  activeSpeed,
  currentKhmerText,
}) {
  const effCfg = firstTruthy(regenerated.effectConfig, targetSeg.effectConfig);
  const mergedDeliveryVariants = {
    ...existingDeliveryVariants,
    ...(regenerated.deliveryVariants || {}),
    [nextDelivery]: {
      deliveryType: nextDelivery,
      audioEffect,
      effectConfig: effCfg,
      effectConfigKey: normalizeEffectConfigKey(nextDelivery, audioEffect, effCfg),
      audioUrl: regenerated.audioUrl,
      audioFile: regenerated.audioFile,
      audioPath: regenerated.audioPath,
      audioDurationSec: firstTruthy(regenerated.audioDurationSec, regenerated.audioDuration),
      voiceId: activeVoiceId,
      actualVoiceId: returnedDelivVoice,
      speed: activeSpeed,
      pitch: firstTruthy(regenerated.pitch, targetSeg.pitch) || '+0Hz',
      text: currentKhmerText,
      textHash: regenerated.textHash || null,
      provenanceVerified: true,
      timestamp: Date.now(),
    },
  };
  return {
    ...regenerated,
    deliveryType: nextDelivery,
    deliveryOverride: true,
    audioEffect,
    textStatus: 'voice_updated',
    audioOutdated: false,
    deliveryVariants: mergedDeliveryVariants,
  };
}

function prepareDeliverySwitchContext(targetSeg, newDeliveryType, voiceSettings) {
  const currentDelivery = targetSeg.deliveryType || 'out_loud';
  const nextDelivery = newDeliveryType || (currentDelivery === 'inner_thought' ? 'out_loud' : 'inner_thought');
  const audioEffect = nextDelivery === 'inner_thought' ? 'inner_thought_reverb' : 'none';
  const activeVoiceId = firstTruthy(targetSeg.khmerVoiceId, targetSeg.voiceId, voiceSettings.voiceId) || 'km-KH-PisethNeural';
  const activeSpeed = targetSeg.userCustomSpeed ? targetSeg.speed : (voiceSettings.speed || 'normal');
  const currentKhmerText = readSegmentKhmerText(targetSeg);
  const rawVariants = targetSeg.deliveryVariants && typeof targetSeg.deliveryVariants === 'object'
    ? { ...targetSeg.deliveryVariants }
    : {};
  const existingDeliveryVariants = snapshotCurrentDeliveryVariant(targetSeg, rawVariants, {
    currentDelivery,
    activeVoiceId,
    activeSpeed,
    currentKhmerText,
  });
  return { currentDelivery, nextDelivery, audioEffect, activeVoiceId, activeSpeed, currentKhmerText, existingDeliveryVariants };
}

function assertValidDeliveryResponse(regenerated, activeVoiceId) {
  const returnedDelivVoice = firstTruthy(regenerated?.actualVoiceId, regenerated?.voiceId, regenerated?.khmerVoiceId);
  if (!regenerated || regenerated.voiceMismatch || regenerated.ttsStatus !== 'ready' || returnedDelivVoice !== activeVoiceId) {
    throw new Error(regenerated?.error || `Generated voice (${returnedDelivVoice || 'unknown'}) did not match requested voice (${activeVoiceId})`);
  }
  return returnedDelivVoice;
}

function buildPendingDeliverySegment(targetSeg, ctx, autoRegen) {
  return {
    ...targetSeg,
    deliveryType: ctx.nextDelivery,
    deliveryOverride: true,
    deliveryConfidence: 1.0,
    deliveryReviewNeeded: false,
    audioEffect: ctx.audioEffect,
    textStatus: autoRegen ? 'generating' : targetSeg.textStatus,
    audioOutdated: true,
    deliveryVariants: ctx.existingDeliveryVariants,
  };
}

function nextDeliverySeq(seqMap, targetSeg, segIdx) {
  const segKey = String(firstTruthy(targetSeg._uid, targetSeg.id) ?? segIdx);
  const currentSeq = (seqMap[segKey] || 0) + 1;
  seqMap[segKey] = currentSeq;
  return { segKey, currentSeq };
}

export function useDeliveryToggle({
  scriptData,
  setScriptData,
  voiceSettings,
  seriesId,
  episodeId,
  segmentRegenSeqRef,
  setAudioGenerated,
  invalidateRendered,
  getProjectName,
  getVideoId,
}) {
  const replaceSegmentAt = (segments, segIdx, targetId, replacement) => {
    const next = [...segments];
    const matchIdx = next.findIndex((s, i) => i === segIdx || String(s.id) === String(targetId));
    if (matchIdx !== -1) next[matchIdx] = replacement;
    return next;
  };

  const runDeliveryRegen = async ({
    targetSeg,
    updatedSeg,
    segIdx,
    segKey,
    currentSeq,
    activeVoiceId,
    activeSpeed,
    nextDelivery,
    audioEffect,
    currentKhmerText,
    existingDeliveryVariants,
  }) => {
    try {
      const regenerated = await retryEditedClipTts(
        () =>
          generateSingleSegmentAudio(
            { ...updatedSeg, ...resolveSegmentRawAudioFields(updatedSeg, activeVoiceId) },
            {
              speed: activeSpeed,
              voiceId: activeVoiceId,
              deliveryType: nextDelivery,
              audioEffect,
              deliveryOverride: true,
              forceRegen: false,
              preserveTrim: true,
              projectName: getProjectName(),
              videoId: getVideoId(),
              episodeId,
              seriesId,
            }
          ),
        { isCurrent: () => segmentRegenSeqRef.current[segKey] === currentSeq }
      );
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) return null;

      const returnedDelivVoice = assertValidDeliveryResponse(regenerated, activeVoiceId);
      const committedSeg = buildDeliveryRegenCommittedSegment({
        targetSeg,
        regenerated,
        existingDeliveryVariants,
        nextDelivery,
        audioEffect,
        activeVoiceId,
        returnedDelivVoice,
        activeSpeed,
        currentKhmerText,
      });

      const finalSegments = replaceSegmentAt(scriptData.segments, segIdx, targetSeg.id, committedSeg);
      setScriptData((prev) => (prev ? { ...prev, segments: finalSegments, updatedAt: Date.now() } : prev));
      setAudioGenerated(true);
      invalidateRendered();
      safeSaveTimelineLocalStorage(seriesId, episodeId, { segments: finalSegments, updatedAt: Date.now() });
      safePersistTimelineUpdate(seriesId, episodeId, finalSegments, 'DeliveryToggle');
      return committedSeg;
    } catch (err) {
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) return null;
      console.warn('Auto-regen inner thought audio failed:', err);
      const errorSeg = { ...targetSeg, textStatus: 'error', regenError: err.message || 'Inner thought generation failed' };
      const errorSegments = replaceSegmentAt(scriptData.segments, segIdx, targetSeg.id, errorSeg);
      setScriptData((prev) => (prev ? { ...prev, segments: errorSegments, updatedAt: Date.now() } : prev));
      return null;
    }
  };

  const commitDeliveryCacheHit = (targetSeg, segIdx, cachedTargetVariant, ctx) => {
    const committedSeg = buildDeliveryCacheHitSegment(
      targetSeg, cachedTargetVariant, ctx.existingDeliveryVariants, ctx.nextDelivery, ctx.audioEffect
    );
    const newSegments = [...scriptData.segments];
    newSegments[segIdx] = committedSeg;
    setScriptData((prev) => (prev ? { ...prev, segments: newSegments, updatedAt: Date.now() } : prev));
    safeSaveTimelineLocalStorage(seriesId, episodeId, { segments: newSegments, updatedAt: Date.now() });
    safePersistTimelineUpdate(seriesId, episodeId, newSegments, 'DeliveryToggle');
    setAudioGenerated(true);
    return committedSeg;
  };

  // 1-Click Fast Toggle Delivery Style (ធម្មតា ↔ ក្នុងចិត្ត) with Cache-First Instant Switching
  const handleToggleDeliveryType = async (segIdOrIndex, newDeliveryType = null, autoRegen = true, targetIndex = null) => {
    if (!scriptData?.segments) return null;
    const segIdx = resolveSegmentIndex(scriptData.segments, segIdOrIndex, targetIndex, true);
    if (segIdx === -1) return null;

    const targetSeg = scriptData.segments[segIdx];
    const ctx = prepareDeliverySwitchContext(targetSeg, newDeliveryType, voiceSettings);
    const hasAudioOrNoRegen = Boolean(firstTruthy(targetSeg.audioUrl, targetSeg.audioPath) || !autoRegen);
    if (ctx.currentDelivery === ctx.nextDelivery && hasAudioOrNoRegen) return targetSeg;

    const cachedTargetVariant = ctx.existingDeliveryVariants[ctx.nextDelivery];
    const isLocalDeliveryHit = isVerifiedDeliveryCacheHit(cachedTargetVariant, {
      currentKhmerText: ctx.currentKhmerText,
      activeVoiceId: ctx.activeVoiceId,
      activeSpeed: ctx.activeSpeed,
      pitch: targetSeg.pitch || '+0Hz',
      nextDelivery: ctx.nextDelivery,
      audioEffect: ctx.audioEffect,
      effectConfig: targetSeg.effectConfig || null,
    });
    const { segKey, currentSeq } = nextDeliverySeq(segmentRegenSeqRef.current, targetSeg, segIdx);

    if (isLocalDeliveryHit) {
      return commitDeliveryCacheHit(targetSeg, segIdx, cachedTargetVariant, ctx);
    }

    const updatedSeg = buildPendingDeliverySegment(targetSeg, ctx, autoRegen);
    const newSegments = [...scriptData.segments];
    newSegments[segIdx] = updatedSeg;
    setScriptData((prev) => (prev ? { ...prev, segments: newSegments, updatedAt: Date.now() } : prev));
    invalidateRendered();

    if (!autoRegen || !ctx.currentKhmerText) return updatedSeg;
    return runDeliveryRegen({ targetSeg, updatedSeg, segIdx, segKey, currentSeq, ...ctx });
  };

  return {
    handleToggleDeliveryType,
  };
}
