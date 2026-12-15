import { generateSingleSegmentAudio } from '../../services/api';
import {
  normalizeEffectConfigKey,
  resolveInnerThoughtEffectConfig,
  isVerifiedSegmentAudioForVoice,
  isFilenameCompatibleWithVoice,
  isPreBakedThoughtAudioRef,
  hasValidReusableAudioForDelivery,
  resolveDryAudioFieldsForOutLoud,
} from '../../utils/voiceCacheUtils';
import { resolveSegmentAudioUrl } from '../../utils/audioSyncUtils';
import { resolveMediaUrl } from '../../utils/mediaUrls';
import { suppressNextBackendSync } from '../../utils/projectStorage';
import {
  retryEditedClipTts,
  firstTruthy,
  resolveSegmentIndex,
  resolveEffectiveDelivery,
  resolveSegmentRawAudioFields,
  buildVoiceVariantEntry,
  replaceCacheBuster,
  safeSaveTimelineLocalStorage,
  persistSegmentPatchReliably,
  isVerifiedDeliveryCacheHit,
  readSegmentKhmerText,
} from './audioDubbingHelpers';

function stripUrlQuery(url) {
  return url ? String(url).split('?')[0] : '';
}

function mediaRefsMatchVoice(audio, voiceId) {
  const mediaRefs = [audio?.audioUrl, audio?.audioPath, audio?.audioFile].filter(Boolean);
  return mediaRefs.length > 0 &&
    mediaRefs.every((mediaRef) => isFilenameCompatibleWithVoice(mediaRef, voiceId));
}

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

function notifyDeliveryAudioHotSwap({ seriesId, episodeId, oldAudioUrl, committedSeg, deliveryOnly = false }) {
  if (typeof window === 'undefined' || !committedSeg?.audioUrl) return;
  try {
    const audioFileUnchanged = Boolean(
      oldAudioUrl
      && committedSeg.audioUrl
      && stripUrlQuery(oldAudioUrl) === stripUrlQuery(committedSeg.audioUrl)
    );
    window.dispatchEvent(new CustomEvent('segment-audio-updated', {
      detail: {
        seriesId,
        episodeId,
        segmentId: committedSeg.id,
        segmentUid: committedSeg._uid,
        oldAudioUrl: oldAudioUrl ? resolveMediaUrl(oldAudioUrl) : null,
        newAudioUrl: resolveMediaUrl(committedSeg.audioUrl),
        audioStartSec: committedSeg.audioStartSec ?? committedSeg.startSec ?? 0,
        deliveryOnly: Boolean(deliveryOnly),
        audioFileUnchanged,
        deliveryType: committedSeg.deliveryType || 'out_loud',
        audioEffect: committedSeg.audioEffect || 'none',
        effectConfig: committedSeg.effectConfig || null,
        segment: committedSeg,
      },
    }));
  } catch (_err) {
    // Non-fatal custom event notification guard
  }
}

function buildCommittedVariantEntry(source, opts) {
  const {
    nextDelivery, audioEffect, effCfg, bustedUrl, activeVoiceId,
    actualVoiceId, activeSpeed, pitch, text, textHash, provenanceVerified,
  } = opts;
  return buildVoiceVariantEntry({
    voiceId: activeVoiceId,
    actualVoiceId,
    audioUrl: bustedUrl,
    audioFile: source.audioFile || null,
    audioPath: source.audioPath || null,
    audioDurationSec: firstTruthy(source.audioDurationSec, source.audioDuration, opts.fallbackDur),
    speed: activeSpeed,
    pitch: pitch || '+0Hz',
    deliveryType: nextDelivery,
    audioEffect,
    effectConfig: effCfg,
    text,
    textHash: textHash || null,
    provenanceVerified: Boolean(provenanceVerified),
  });
}

function buildDeliveryCacheHitSegment(targetSeg, cachedTargetVariant, existingDeliveryVariants, nextDelivery, audioEffect, ctx = {}) {
  const effCfg = nextDelivery === 'inner_thought'
    ? resolveInnerThoughtEffectConfig(cachedTargetVariant.effectConfig)
    : null;
  const effKey = normalizeEffectConfigKey(nextDelivery, audioEffect, effCfg);
  const sameBaseFile = Boolean(
    targetSeg.audioUrl
    && cachedTargetVariant.audioUrl
    && stripUrlQuery(targetSeg.audioUrl) === stripUrlQuery(cachedTargetVariant.audioUrl)
  );
  const bustedUrl = sameBaseFile
    ? targetSeg.audioUrl
    : replaceCacheBuster(cachedTargetVariant.audioUrl);
  const activeVoiceId = firstTruthy(cachedTargetVariant.voiceId, ctx.activeVoiceId, targetSeg.khmerVoiceId, targetSeg.voiceId);
  const entry = buildCommittedVariantEntry(cachedTargetVariant, {
    nextDelivery,
    audioEffect,
    effCfg,
    bustedUrl,
    activeVoiceId,
    actualVoiceId: firstTruthy(cachedTargetVariant.actualVoiceId, activeVoiceId),
    activeSpeed: firstTruthy(cachedTargetVariant.speed, ctx.activeSpeed, targetSeg.speed) ?? 1,
    pitch: firstTruthy(cachedTargetVariant.pitch, targetSeg.pitch),
    text: firstTruthy(cachedTargetVariant.text, ctx.currentKhmerText),
    textHash: cachedTargetVariant.textHash || targetSeg.textHash,
    provenanceVerified: cachedTargetVariant.provenanceVerified,
    fallbackDur: targetSeg.audioDurationSec,
  });
  return {
    ...targetSeg,
    deliveryType: nextDelivery,
    deliveryOverride: true,
    deliveryConfidence: 1.0,
    deliveryReviewNeeded: false,
    audioEffect,
    effectConfig: effCfg,
    effectConfigKey: effKey,
    audioUrl: bustedUrl,
    audioFile: entry.audioFile,
    audioPath: entry.audioPath,
    audioDurationSec: entry.audioDurationSec,
    audioDuration: firstTruthy(entry.audioDurationSec, targetSeg.audioDuration),
    ttsStatus: 'ready',
    textStatus: 'ready',
    audioOutdated: false,
    audioFileMissing: false,
    deliveryVariants: { ...existingDeliveryVariants, [nextDelivery]: { ...cachedTargetVariant, ...entry } },
    voiceAudioVariants: activeVoiceId
      ? { ...(targetSeg.voiceAudioVariants || {}), [activeVoiceId]: entry }
      : { ...(targetSeg.voiceAudioVariants || {}) },
  };
}

function buildDeliveryRegenCommittedSegment({
  targetSeg, regenerated, existingDeliveryVariants, nextDelivery, audioEffect,
  activeVoiceId, returnedDelivVoice, activeSpeed, currentKhmerText,
}) {
  const effCfg = nextDelivery === 'inner_thought'
    ? resolveInnerThoughtEffectConfig(firstTruthy(regenerated.effectConfig, targetSeg.effectConfig))
    : null;
  const freshAudioUrl = replaceCacheBuster(regenerated.audioUrl);
  const entry = buildCommittedVariantEntry(regenerated, {
    nextDelivery,
    audioEffect,
    effCfg,
    bustedUrl: freshAudioUrl,
    activeVoiceId,
    actualVoiceId: returnedDelivVoice,
    activeSpeed,
    pitch: firstTruthy(regenerated.pitch, targetSeg.pitch),
    text: currentKhmerText,
    textHash: regenerated.textHash,
    provenanceVerified: true,
    fallbackDur: targetSeg.audioDurationSec,
  });
  return {
    ...regenerated,
    audioUrl: freshAudioUrl,
    deliveryType: nextDelivery,
    deliveryOverride: true,
    audioEffect,
    effectConfig: effCfg,
    effectConfigKey: entry.effectConfigKey,
    ttsStatus: regenerated.ttsStatus || 'ready',
    textStatus: 'voice_updated',
    audioOutdated: false,
    audioFileMissing: false,
    deliveryVariants: { ...existingDeliveryVariants, ...(regenerated.deliveryVariants || {}), [nextDelivery]: entry },
    voiceAudioVariants: { ...(targetSeg.voiceAudioVariants || {}), ...(regenerated.voiceAudioVariants || {}), [activeVoiceId]: entry },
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
  const mediaMatchesVoice = mediaRefsMatchVoice(regenerated, activeVoiceId);
  if (!regenerated || regenerated.voiceMismatch || regenerated.ttsStatus !== 'ready' ||
      returnedDelivVoice !== activeVoiceId || !mediaMatchesVoice) {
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
    effectConfig: ctx.nextDelivery === 'inner_thought'
      ? resolveInnerThoughtEffectConfig(targetSeg.effectConfig)
      : null,
    textStatus: autoRegen ? 'generating' : targetSeg.textStatus,
    audioOutdated: true,
    deliveryVariants: ctx.existingDeliveryVariants,
  };
}

function nextDeliverySeq(seqMap, targetSeg, segIdx) {
  const segKey = String(targetSeg.id ?? segIdx);
  const currentSeq = (seqMap[segKey] || 0) + 1;
  seqMap[segKey] = currentSeq;
  return { segKey, currentSeq };
}

function buildInstantDeliverySegment(targetSeg, resolvedAudio, existingDeliveryVariants, nextDelivery, audioEffect, ctx = {}) {
  const effCfg = nextDelivery === 'inner_thought'
    ? resolveInnerThoughtEffectConfig(targetSeg.effectConfig)
    : null;
  const effKey = normalizeEffectConfigKey(nextDelivery, audioEffect, effCfg);
  const nextUrl = resolvedAudio.audioUrl || targetSeg.audioUrl;
  const nextMedia = {
    audioUrl: nextUrl,
    audioPath: resolvedAudio.audioPath ?? targetSeg.audioPath,
    audioFile: resolvedAudio.audioFile ?? targetSeg.audioFile,
  };
  if (!mediaRefsMatchVoice(nextMedia, ctx.activeVoiceId)) {
    throw new Error(`Reusable audio does not match requested voice (${ctx.activeVoiceId})`);
  }
  const entry = buildCommittedVariantEntry(
    {
      audioFile: resolvedAudio.audioFile ?? targetSeg.audioFile,
      audioPath: resolvedAudio.audioPath ?? targetSeg.audioPath,
      audioDurationSec: firstTruthy(resolvedAudio.audioDurationSec, targetSeg.audioDurationSec, targetSeg.audioDuration),
    },
    {
      nextDelivery,
      audioEffect,
      effCfg,
      bustedUrl: nextUrl,
      activeVoiceId: ctx.activeVoiceId,
      actualVoiceId: firstTruthy(targetSeg.actualVoiceId, ctx.activeVoiceId),
      activeSpeed: firstTruthy(resolvedAudio.speed, ctx.activeSpeed, targetSeg.speed) ?? 1,
      pitch: targetSeg.pitch || '+0Hz',
      text: ctx.currentKhmerText,
      textHash: targetSeg.textHash,
      provenanceVerified: Boolean(targetSeg.actualVoiceId === ctx.activeVoiceId || targetSeg.deliveryVariants?.[ctx.currentDelivery]?.provenanceVerified),
      fallbackDur: targetSeg.audioDurationSec,
    }
  );
  return {
    ...targetSeg,
    deliveryType: nextDelivery,
    deliveryOverride: true,
    deliveryConfidence: 1.0,
    deliveryReviewNeeded: false,
    audioEffect,
    effectConfig: effCfg,
    effectConfigKey: effKey,
    audioUrl: nextUrl,
    audioPath: entry.audioPath ?? targetSeg.audioPath ?? null,
    audioFile: entry.audioFile ?? targetSeg.audioFile ?? null,
    audioDurationSec: firstTruthy(entry.audioDurationSec, targetSeg.audioDurationSec),
    audioDuration: firstTruthy(entry.audioDurationSec, targetSeg.audioDuration),
    ...(resolvedAudio.audioFileSpeed !== undefined && resolvedAudio.audioFileSpeed !== null
      ? { audioFileSpeed: resolvedAudio.audioFileSpeed }
      : {}),
    rawAudioPath: firstTruthy(resolvedAudio.rawAudioPath, targetSeg.rawAudioPath),
    rawAudioFile: firstTruthy(resolvedAudio.rawAudioFile, targetSeg.rawAudioFile),
    rawDurationSec: firstTruthy(resolvedAudio.rawDurationSec, targetSeg.rawDurationSec),
    ttsStatus: 'ready',
    textStatus: 'ready',
    audioOutdated: false,
    audioFileMissing: false,
    regenError: null,
    deliveryVariants: { ...existingDeliveryVariants, [nextDelivery]: entry },
    voiceAudioVariants: ctx.activeVoiceId
      ? { ...(targetSeg.voiceAudioVariants || {}), [ctx.activeVoiceId]: entry }
      : { ...(targetSeg.voiceAudioVariants || {}) },
  };
}

export function useDeliveryToggle({
  scriptData,
  setScriptData,
  scriptDataRef,
  voiceSettings,
  seriesId,
  episodeId,
  segmentRegenSeqRef,
  segmentVoiceAbortRef,
  setAudioGenerated,
  setFullAudioUrl,
  setFullAudioPath,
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

  const buildDeliveryPersistPatch = (seg) => ({
    deliveryType: seg.deliveryType || 'out_loud',
    deliveryOverride: Boolean(seg.deliveryOverride),
    deliveryConfidence: seg.deliveryConfidence ?? 1.0,
    deliveryReviewNeeded: Boolean(seg.deliveryReviewNeeded),
    audioEffect: seg.audioEffect || 'none',
    effectConfig: seg.effectConfig || null,
    effectConfigKey: seg.effectConfigKey || null,
    ...(seg.audioUrl !== undefined ? { audioUrl: seg.audioUrl } : {}),
    ...(seg.audioPath !== undefined ? { audioPath: seg.audioPath } : {}),
    ...(seg.audioFile !== undefined ? { audioFile: seg.audioFile } : {}),
    ...(seg.audioDurationSec !== undefined ? { audioDurationSec: seg.audioDurationSec } : {}),
    ...(seg.audioDuration !== undefined ? { audioDuration: seg.audioDuration } : {}),
    ...(seg.rawAudioPath !== undefined ? { rawAudioPath: seg.rawAudioPath } : {}),
    ...(seg.rawAudioFile !== undefined ? { rawAudioFile: seg.rawAudioFile } : {}),
    ...(seg.rawDurationSec !== undefined ? { rawDurationSec: seg.rawDurationSec } : {}),
    ...(seg.ttsStatus !== undefined ? { ttsStatus: seg.ttsStatus } : {}),
    ...(seg.textStatus !== undefined ? { textStatus: seg.textStatus } : {}),
    ...(seg.audioOutdated !== undefined ? { audioOutdated: Boolean(seg.audioOutdated) } : {}),
    ...(seg.deliveryVariants ? { deliveryVariants: seg.deliveryVariants } : {}),
    ...(seg.voiceAudioVariants ? { voiceAudioVariants: seg.voiceAudioVariants } : {}),
  });

  const commitSegmentsToStateAndDisk = (segIdx, targetId, replacement, { updatedAt = null, patchOverride = null } = {}) => {
    const liveSegments = scriptDataRef?.current?.segments || scriptData?.segments || [];
    const prevUpdatedAt = Number(scriptDataRef?.current?.updatedAt || scriptData?.updatedAt || 0);
    const nextUpdatedAt = Math.max(Date.now(), prevUpdatedAt + 1, Number(updatedAt || 0));
    const newSegments = replaceSegmentAt(liveSegments, segIdx, targetId, replacement);
    if (scriptDataRef?.current) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: newSegments, updatedAt: nextUpdatedAt };
    }
    setScriptData((prev) => {
      if (!prev) return prev;
      const nextState = {
        ...prev,
        segments: replaceSegmentAt(prev.segments, segIdx, targetId, replacement),
        updatedAt: Math.max(nextUpdatedAt, Number(prev.updatedAt || 0) + 1),
      };
      if (scriptDataRef?.current) {
        scriptDataRef.current = nextState;
      }
      return nextState;
    });
    setFullAudioUrl?.(null);
    setFullAudioPath?.(null);
    invalidateRendered?.();
    if (seriesId && episodeId) {
      suppressNextBackendSync(2500, `${seriesId}:${episodeId}`);
    }
    safeSaveTimelineLocalStorage(seriesId, episodeId, {
      segments: newSegments,
      updatedAt: nextUpdatedAt,
      invalidateMaster: true,
    });
    persistSegmentPatchReliably({
      seriesId,
      episodeId,
      seg: replacement,
      segIdx,
      patch: patchOverride || buildDeliveryPersistPatch(replacement),
      updatedAt: nextUpdatedAt,
      contextLabel: 'DeliveryToggle',
      setScriptData,
      scriptDataRef,
    });
    return newSegments;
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
    controller,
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
              signal: controller.signal,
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

      const liveSegmentsNow = scriptDataRef?.current?.segments || scriptData?.segments || [];
      const prevTs = Number(scriptDataRef?.current?.updatedAt || scriptData?.updatedAt || 0);
      const committedUpdatedAt = Math.max(Date.now(), prevTs + 1);
      const finalSegments = replaceSegmentAt(liveSegmentsNow, segIdx, targetSeg.id, committedSeg);
      if (scriptDataRef?.current) {
        scriptDataRef.current = { ...scriptDataRef.current, segments: finalSegments, updatedAt: committedUpdatedAt };
      }
      setScriptData((prev) => {
        if (!prev) return prev;
        const nextState = {
          ...prev,
          segments: replaceSegmentAt(prev.segments, segIdx, targetSeg.id, committedSeg),
          updatedAt: Math.max(committedUpdatedAt, Number(prev.updatedAt || 0) + 1),
        };
        if (scriptDataRef?.current) scriptDataRef.current = nextState;
        return nextState;
      });
      setAudioGenerated(true);
      invalidateRendered();
      notifyDeliveryAudioHotSwap({
        seriesId,
        episodeId,
        oldAudioUrl: targetSeg.audioUrl,
        committedSeg,
      });
      safeSaveTimelineLocalStorage(seriesId, episodeId, {
        segments: finalSegments,
        updatedAt: committedUpdatedAt,
        invalidateMaster: true,
      });
      persistSegmentPatchReliably({
        seriesId,
        episodeId,
        seg: committedSeg,
        segIdx,
        patch: buildDeliveryPersistPatch(committedSeg),
        updatedAt: committedUpdatedAt,
        contextLabel: 'DeliveryToggle',
        setScriptData,
        scriptDataRef,
      });
      return committedSeg;
    } catch (err) {
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) return null;
      console.warn('Auto-regen inner thought audio failed:', err);
      const errorSeg = { ...targetSeg, textStatus: 'error', regenError: err.message || 'Inner thought generation failed' };
      setScriptData((prev) => (
        prev
          ? { ...prev, segments: replaceSegmentAt(prev.segments, segIdx, targetSeg.id, errorSeg), updatedAt: Date.now() }
          : prev
      ));
      return null;
    } finally {
      if (segmentVoiceAbortRef.current[segKey] === controller) {
        delete segmentVoiceAbortRef.current[segKey];
      }
    }
  };

  const commitDeliveryCacheHit = (targetSeg, segIdx, cachedTargetVariant, ctx) => {
    const committedSeg = buildDeliveryCacheHitSegment(
      targetSeg, cachedTargetVariant, ctx.existingDeliveryVariants, ctx.nextDelivery, ctx.audioEffect, ctx
    );
    commitSegmentsToStateAndDisk(segIdx, targetSeg.id, committedSeg);
    notifyDeliveryAudioHotSwap({
      seriesId,
      episodeId,
      oldAudioUrl: targetSeg.audioUrl,
      committedSeg,
      deliveryOnly: true,
    });
    setAudioGenerated(true);
    return committedSeg;
  };

  const resolveInstantReusableAudio = (targetSeg, ctx) => {
    const resolveForSeg = (ref, seg) => resolveSegmentAudioUrl(
      { ...seg, audioUrl: null, audioPath: ref, audioFile: null },
      seriesId,
      episodeId
    );
    if (ctx.nextDelivery === 'out_loud') {
      return resolveDryAudioFieldsForOutLoud(targetSeg, {
        activeVoiceId: ctx.activeVoiceId,
        currentKhmerText: ctx.currentKhmerText,
        resolveAudioUrl: resolveForSeg,
      });
    }
    // Switching to inner_thought: reuse active audio (dry audio gets real-time Web Audio reverb; pre-baked _thought_ skips double-reverb)
    if (isVerifiedSegmentAudioForVoice(targetSeg, ctx.activeVoiceId)) {
      return {
        sourceKind: isPreBakedThoughtAudioRef(targetSeg.audioUrl || targetSeg.audioPath) ? 'active_thought' : 'active_dry',
        audioUrl: targetSeg.audioUrl || resolveSegmentAudioUrl(targetSeg, seriesId, episodeId),
        audioPath: targetSeg.audioPath || null,
        audioFile: targetSeg.audioFile || null,
        audioDurationSec: targetSeg.audioDurationSec ?? null,
        audioFileSpeed: targetSeg.audioFileSpeed ?? null,
        speed: targetSeg.speed ?? null,
        rawAudioPath: targetSeg.rawAudioPath || null,
        rawAudioFile: targetSeg.rawAudioFile || null,
        rawDurationSec: targetSeg.rawDurationSec ?? null,
      };
    }
    const voiceVar = targetSeg.voiceAudioVariants?.[ctx.activeVoiceId];
    if (voiceVar && (voiceVar.audioUrl || voiceVar.audioPath || voiceVar.audioFile)) {
      return {
        sourceKind: 'voice_variant',
        audioUrl: voiceVar.audioUrl || resolveForSeg(voiceVar.audioPath || voiceVar.audioFile, targetSeg),
        audioPath: voiceVar.audioPath || null,
        audioFile: voiceVar.audioFile || null,
        audioDurationSec: voiceVar.audioDurationSec ?? targetSeg.audioDurationSec ?? null,
        audioFileSpeed: voiceVar.audioFileSpeed ?? 1,
        speed: voiceVar.speed ?? targetSeg.speed ?? 'normal',
        rawAudioPath: voiceVar.rawAudioPath || targetSeg.rawAudioPath || null,
        rawAudioFile: voiceVar.rawAudioFile || targetSeg.rawAudioFile || null,
        rawDurationSec: voiceVar.rawDurationSec ?? targetSeg.rawDurationSec ?? null,
      };
    }
    return resolveDryAudioFieldsForOutLoud(targetSeg, {
      activeVoiceId: ctx.activeVoiceId,
      currentKhmerText: ctx.currentKhmerText,
      resolveAudioUrl: resolveForSeg,
    });
  };

  // 1-Click Fast Toggle Delivery Style (ធម្មតា ↔ ក្នុងចិត្ត) — 0ms Instant Toggle whenever valid audio exists
  const handleToggleDeliveryType = async (segIdOrIndex, newDeliveryType = null, autoRegen = true, targetIndex = null) => {
    const liveSegments = scriptDataRef?.current?.segments || scriptData?.segments;
    if (!liveSegments) return null;
    const segIdx = resolveSegmentIndex(liveSegments, segIdOrIndex, targetIndex, true);
    if (segIdx === -1) return null;

    const targetSeg = liveSegments[segIdx];
    const ctx = prepareDeliverySwitchContext(targetSeg, newDeliveryType, voiceSettings);
    const hasAudioOrNoRegen = Boolean(firstTruthy(targetSeg.audioUrl, targetSeg.audioPath, targetSeg.rawAudioPath) || !autoRegen);
    if (ctx.currentDelivery === ctx.nextDelivery && hasAudioOrNoRegen) return targetSeg;

    const { segKey, currentSeq } = nextDeliverySeq(segmentRegenSeqRef.current, targetSeg, segIdx);
    segmentVoiceAbortRef.current[segKey]?.abort();
    delete segmentVoiceAbortRef.current[segKey];

    const cachedTargetVariant = ctx.existingDeliveryVariants[ctx.nextDelivery];
    const isLocalDeliveryHit = isVerifiedDeliveryCacheHit(cachedTargetVariant, {
      currentKhmerText: ctx.currentKhmerText,
      activeVoiceId: ctx.activeVoiceId,
      activeSpeed: ctx.activeSpeed,
      pitch: targetSeg.pitch || '+0Hz',
      nextDelivery: ctx.nextDelivery,
      audioEffect: ctx.audioEffect,
      effectConfig: targetSeg.effectConfig || null,
    }) && mediaRefsMatchVoice(cachedTargetVariant, ctx.activeVoiceId);
    if (isLocalDeliveryHit) {
      return commitDeliveryCacheHit(targetSeg, segIdx, cachedTargetVariant, ctx);
    }

    // 0ms Instant Toggle when valid audio already exists for current voice & text (zero Edge-TTS API call, zero generating spinner)
    if (hasValidReusableAudioForDelivery(targetSeg, { activeVoiceId: ctx.activeVoiceId, currentKhmerText: ctx.currentKhmerText })) {
      const reusableAudio = resolveInstantReusableAudio(targetSeg, ctx);
      if (reusableAudio && reusableAudio.audioUrl && mediaRefsMatchVoice(reusableAudio, ctx.activeVoiceId)) {
        const committedSeg = buildInstantDeliverySegment(
          targetSeg,
          reusableAudio,
          ctx.existingDeliveryVariants,
          ctx.nextDelivery,
          ctx.audioEffect,
          ctx
        );
        commitSegmentsToStateAndDisk(segIdx, targetSeg.id, committedSeg);
        notifyDeliveryAudioHotSwap({
          seriesId,
          episodeId,
          oldAudioUrl: targetSeg.audioUrl,
          committedSeg,
          deliveryOnly: true,
        });
        setAudioGenerated(true);
        return committedSeg;
      }
    }

    const updatedSeg = buildPendingDeliverySegment(targetSeg, ctx, autoRegen);
    const persistPendingSeg = {
      ...updatedSeg,
      textStatus: targetSeg.audioUrl ? 'ready' : (targetSeg.textStatus || 'pending'),
    };
    commitSegmentsToStateAndDisk(segIdx, targetSeg.id, updatedSeg, {
      patchOverride: buildDeliveryPersistPatch(persistPendingSeg),
    });

    if (!autoRegen || !ctx.currentKhmerText) return updatedSeg;
    const controller = new AbortController();
    segmentVoiceAbortRef.current[segKey] = controller;
    return runDeliveryRegen({ targetSeg, updatedSeg, segIdx, segKey, currentSeq, controller, ...ctx });
  };

  return {
    handleToggleDeliveryType,
  };
}
