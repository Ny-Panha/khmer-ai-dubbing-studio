import { useState, useRef, useLayoutEffect } from 'react';
import {
  generateSingleSegmentAudio,
} from '../../services/api';
import {
  saveTimelineOperationToLocalStorage,
  suppressNextBackendSync,
} from '../../utils/projectStorage';
import { isAlreadyVerifiedSameVoice } from '../../utils/voiceCacheUtils';
import {
  createVoiceSwitchQueue,
  VOICE_SWITCH_MAX_CONCURRENCY,
  VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
  VOICE_SWITCH_MAX_ATTEMPTS,
  VOICE_SWITCH_RETRY_DELAYS_MS,
} from '../../utils/voiceSwitchQueue';
import {
  firstTruthy,
  resolveSegmentIndex,
  resolveEffectiveDelivery,
  resolveSegmentRawAudioFields,
  readSegmentKhmerText,
  persistSegmentPatchReliably,
} from './audioDubbingHelpers';
import {
  buildSegmentVoiceVariantsSnapshot,
  findSharedAudioFiles,
  resolveAutoFitVoiceSwitchWindow,
} from './voiceSwitchHelpers';
import {
  buildVoiceSnapshot,
  buildInstantHitSegment,
  buildCommittedVoiceSeg,
  buildAssignedVoiceFields,
  assertValidVoiceSwitchResponse,
  buildPendingSwitchSegment,
  buildReloadSafeVoiceSegments,
  checkLocalVoiceVariantHit,
  isCachedVoiceVariantAvailable,
} from './singleClipVoiceHelpers';
import {
  resolveVoiceSwitchSynthesisSettings,
  preserveFittedClipSlotBounds,
} from './voiceSwitchMetadata.js';
import { resolveMediaUrl } from '../../utils/mediaUrls';

function notifyVoiceSwitchHotSwap({ seriesId, episodeId, oldAudioUrl, seg, instantCacheHit = false }) {
  if (typeof window === 'undefined' || !seg?.audioUrl) return;
  try {
    window.dispatchEvent(new CustomEvent('segment-audio-updated', {
      detail: {
        seriesId,
        episodeId,
        segmentId: seg.id,
        segmentUid: seg._uid,
        oldAudioUrl: oldAudioUrl ? resolveMediaUrl(oldAudioUrl) : null,
        newAudioUrl: resolveMediaUrl(seg.audioUrl),
        audioStartSec: seg.audioStartSec ?? seg.startSec ?? 0,
        instantCacheHit: Boolean(instantCacheHit),
        segment: seg,
      },
    }));
  } catch (_err) {
    // Non-fatal custom event guard
  }
}

function persistLocalVoiceSegments(targetSeriesId, targetEpisodeId, segments, updatedAt = null) {
  if (!targetSeriesId || !targetEpisodeId || !Array.isArray(segments)) return;
  try {
    saveTimelineOperationToLocalStorage(targetSeriesId, targetEpisodeId, {
      segments,
      updatedAt: Number(updatedAt) || Date.now(),
      invalidateMaster: true,
    });
  } catch (err) {
    console.warn('[useAudioDubbing] Voice switch localStorage notice:', err?.message || err);
  }
}

function buildVoicePersistPatch(seg) {
  return {
    voice: seg.voice || seg.khmerVoiceId || seg.voiceId,
    voiceId: seg.voiceId || seg.khmerVoiceId || seg.voice,
    khmerVoiceId: seg.khmerVoiceId || seg.voiceId || seg.voice,
    ...(seg.voiceOverride ? { voiceOverride: seg.voiceOverride } : {}),
    speakerGender: seg.speakerGender,
    voiceGender: seg.voiceGender,
    gender: seg.gender,
    genderSource: seg.genderSource || 'manual',
    ...(seg.medianHz !== undefined ? { medianHz: seg.medianHz } : {}),
    ...(seg.confidence !== undefined ? { confidence: seg.confidence } : {}),
    unverifiedSpeaker: Boolean(seg.unverifiedSpeaker),
    speakerReviewNeeded: Boolean(seg.speakerReviewNeeded),
    ...(seg.speakerStatus !== undefined ? { speakerStatus: seg.speakerStatus } : {}),
    voiceLabel: seg.voiceLabel,
    avatar: seg.avatar,
    badgeColor: seg.badgeColor,
    voiceAssignmentSource: seg.voiceAssignmentSource || 'manual',
    userOverridden: Boolean(seg.userOverridden),
    ...(seg.genderConfidence !== undefined ? { genderConfidence: seg.genderConfidence } : {}),
    ...(seg.speed !== undefined ? { speed: seg.speed } : {}),
    ...(seg.voiceProvider ? { voiceProvider: seg.voiceProvider } : {}),
    audioOutdated: Boolean(seg.audioOutdated),
    voiceMismatch: Boolean(seg.voiceMismatch),
    isVoiceSwitching: Boolean(seg.isVoiceSwitching),
    ...(seg.ttsStatus !== undefined ? { ttsStatus: seg.ttsStatus } : {}),
    ...(seg.previousAudioUrl !== undefined ? { previousAudioUrl: seg.previousAudioUrl } : {}),
    ...(seg.previousAudioFile !== undefined ? { previousAudioFile: seg.previousAudioFile } : {}),
    ...(seg.previousAudioPath !== undefined ? { previousAudioPath: seg.previousAudioPath } : {}),
    ...(seg.audioUrl !== undefined ? { audioUrl: seg.audioUrl } : {}),
    ...(seg.audioFile !== undefined ? { audioFile: seg.audioFile } : {}),
    ...(seg.audioFileName !== undefined ? { audioFileName: seg.audioFileName } : {}),
    ...(seg.audioPath !== undefined ? { audioPath: seg.audioPath } : {}),
    ...(seg.audioFileMissing !== undefined ? { audioFileMissing: Boolean(seg.audioFileMissing) } : {}),
    ...(seg.rawAudioPath !== undefined ? { rawAudioPath: seg.rawAudioPath } : {}),
    ...(seg.rawAudioFile !== undefined ? { rawAudioFile: seg.rawAudioFile } : {}),
    ...(seg.rawVoiceId !== undefined ? { rawVoiceId: seg.rawVoiceId } : {}),
    ...(seg.actualVoiceId !== undefined ? { actualVoiceId: seg.actualVoiceId } : {}),
    ...(seg.audioSignature !== undefined ? { audioSignature: seg.audioSignature } : {}),
    ...(seg.audioDurationSec !== undefined ? { audioDurationSec: seg.audioDurationSec } : {}),
    ...(seg.audioDuration !== undefined ? { audioDuration: seg.audioDuration } : {}),
    ...(seg.finalAudioDuration !== undefined ? { finalAudioDuration: seg.finalAudioDuration } : {}),
    ...(seg.audioFileDurationSec !== undefined ? { audioFileDurationSec: seg.audioFileDurationSec } : {}),
    ...(seg.originalAudioDuration !== undefined ? { originalAudioDuration: seg.originalAudioDuration } : {}),
    ...(seg.rawAudioDur !== undefined ? { rawAudioDur: seg.rawAudioDur } : {}),
    ...(seg.audioStartSec !== undefined ? { audioStartSec: seg.audioStartSec } : {}),
    ...(seg.audioEndSec !== undefined ? { audioEndSec: seg.audioEndSec } : {}),
    ...(seg.audioOffset !== undefined ? { audioOffset: seg.audioOffset } : {}),
    ...(seg.audioTrimmed !== undefined ? { audioTrimmed: Boolean(seg.audioTrimmed) } : {}),
    ...(seg.userTrimmed !== undefined ? { userTrimmed: Boolean(seg.userTrimmed) } : {}),
    ...(seg.audioTrimStartSec !== undefined ? { audioTrimStartSec: seg.audioTrimStartSec } : {}),
    ...(seg.audioTrimEndSec !== undefined ? { audioTrimEndSec: seg.audioTrimEndSec } : {}),
    ...(seg.appliedSpeed !== undefined ? { appliedSpeed: seg.appliedSpeed } : {}),
    ...(seg.audioFileSpeed !== undefined ? { audioFileSpeed: seg.audioFileSpeed } : {}),
    ...(seg.baseAudioDurationSec !== undefined ? { baseAudioDurationSec: seg.baseAudioDurationSec } : {}),
    ...(seg.rawAudioDurationSec !== undefined ? { rawAudioDurationSec: seg.rawAudioDurationSec } : {}),
    ...(seg.naturalAudioDuration !== undefined ? { naturalAudioDuration: seg.naturalAudioDuration } : {}),
    ...(seg.autoStretch !== undefined ? { autoStretch: Boolean(seg.autoStretch) } : {}),
    ...(seg.autoFitted !== undefined ? { autoFitted: Boolean(seg.autoFitted) } : {}),
    ...(seg.autoStretched !== undefined ? { autoStretched: Boolean(seg.autoStretched) } : {}),
    ...(seg.trackRow !== undefined ? { trackRow: seg.trackRow } : {}),
    ...(seg.trackId !== undefined ? { trackId: seg.trackId } : {}),
    ...(seg.audioOverrun !== undefined ? { audioOverrun: Boolean(seg.audioOverrun) } : {}),
    ...(seg.textStatus !== undefined ? { textStatus: seg.textStatus } : {}),
    ...(seg.regenError !== undefined ? { regenError: seg.regenError } : {}),
    ...(seg._ackGenderAutoAligned ? {
      khmer: seg.khmer,
      khmerText: seg.khmerText,
      khmerTranslatedText: seg.khmerTranslatedText,
      ...(seg.textKh !== undefined ? { textKh: seg.textKh } : {}),
      translationWarning: null,
    } : {}),
    ...(seg.voiceAudioVariants ? { voiceAudioVariants: seg.voiceAudioVariants } : {}),
  };
}

function persistBackendVoicePatch({
  seriesId,
  episodeId,
  seg,
  segIdx,
  updatedAt,
  label,
  setScriptData = null,
  scriptDataRef = null,
  isScopeCurrent = null,
}) {
  if (!seriesId || !episodeId || !seg) return Promise.resolve(null);
  return persistSegmentPatchReliably({
    seriesId,
    episodeId,
    seg,
    segIdx,
    patch: buildVoicePersistPatch(seg),
    updatedAt,
    contextLabel: `VoiceSwitch:${label}`,
    setScriptData,
    scriptDataRef,
    isScopeCurrent,
  });
}

function prepareVoiceSwitchContext(targetSeg, segIdx, newVoiceId, autoRegen, voiceSettings, speakerRegistry, liveSegments) {
  const { activeSpeed, wasAutoFitted, isManualSpeed, maxAutoFitSpeed } =
    resolveVoiceSwitchSynthesisSettings(targetSeg, voiceSettings);
  const shouldAutoFit = !isManualSpeed;
  const fitWindow = shouldAutoFit
    ? resolveAutoFitVoiceSwitchWindow(liveSegments, segIdx, { allowDefaultAutoFit: true })
    : null;
  const previousAudioUrl = targetSeg.audioUrl || targetSeg.previousAudioUrl || null;
  const previousAudioFile = firstTruthy(targetSeg.audioFile, targetSeg.previousAudioFile);
  const previousAudioPath = firstTruthy(targetSeg.audioPath, targetSeg.previousAudioPath);
  const prevSegSnapshot = buildVoiceSnapshot(targetSeg);
  const { voiceLabel: updatedVoiceLabel, assignedFields } = buildAssignedVoiceFields(
    targetSeg, newVoiceId, activeSpeed, previousAudioUrl, previousAudioFile, previousAudioPath
  );
  const currentKhmerText = firstTruthy(assignedFields.khmerText, readSegmentKhmerText(targetSeg)) || '';
  const willRegen = Boolean(autoRegen && currentKhmerText);
  const spkKey = firstTruthy(targetSeg.speakerId, targetSeg.speaker);
  const speakerEntryPatch = null;
  const prevSpeakerEntry = spkKey && speakerRegistry ? speakerRegistry[spkKey] : null;
  void prevSpeakerEntry;
  const { deliveryType: currentDelivery, audioEffect: currentEffect } = resolveEffectiveDelivery(targetSeg);
  const currentVoice = firstTruthy(targetSeg.voiceOverride, targetSeg.khmerVoiceId, targetSeg.voiceId, targetSeg.voice);
  const existingVariants = buildSegmentVoiceVariantsSnapshot(
    targetSeg, currentVoice || 'km-KH-PisethNeural', activeSpeed, currentKhmerText
  );
  const segDisplayNum = targetSeg.id ?? segIdx + 1;
  const segKey = String(targetSeg?.id ?? segIdx);
  return {
    segDisplayNum, segKey, currentVoice, activeSpeed, wasAutoFitted, shouldAutoFit, isManualSpeed,
    maxAutoFitSpeed, currentKhmerText, willRegen, fitWindow,
    spkKey, speakerEntryPatch, previousAudioUrl, previousAudioFile, previousAudioPath,
    prevSegSnapshot, updatedVoiceLabel, assignedFields, currentDelivery, currentEffect, existingVariants,
  };
}

function readLiveVoiceSegments(scriptDataRef, scriptData) {
  const segs = firstTruthy(scriptDataRef.current?.segments, scriptData?.segments);
  return Array.isArray(segs) ? segs : null;
}

export function useSingleClipVoiceSwitch({
  scriptData,
  setScriptData,
  scriptDataRef,
  speakerRegistry,
  setSpeakerRegistry,
  voiceSettings,
  seriesId,
  episodeId,
  regenScope,
  activeRegenScopeRef,
  segmentRegenSeqRef,
  segmentVoiceAbortRef,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioUrl,
  setFullAudioPath,
  invalidateRendered,
  getProjectName,
  getVideoId,
}) {
  const [voiceSwitchError, setVoiceSwitchError] = useState(null);
  const [pendingVoiceSwitches, setPendingVoiceSwitches] = useState(() => new Map());
  const voiceSwitchQueueRef = useRef(null);
  const voiceSwitchErrorTimerRef = useRef(null);

  const ensureVoiceSwitchQueue = () => {
    if (!voiceSwitchQueueRef.current) {
      voiceSwitchQueueRef.current = createVoiceSwitchQueue({
        maxConcurrency: VOICE_SWITCH_MAX_CONCURRENCY,
        attemptTimeoutMs: VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
        maxAttempts: VOICE_SWITCH_MAX_ATTEMPTS,
        retryDelaysMs: VOICE_SWITCH_RETRY_DELAYS_MS,
        onStateChange: (snapshotMap) => setPendingVoiceSwitches(snapshotMap),
      });
    }
    return voiceSwitchQueueRef.current;
  };

  useLayoutEffect(() => {
    if (!voiceSwitchQueueRef.current) {
      voiceSwitchQueueRef.current = createVoiceSwitchQueue({
        maxConcurrency: VOICE_SWITCH_MAX_CONCURRENCY,
        attemptTimeoutMs: VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
        maxAttempts: VOICE_SWITCH_MAX_ATTEMPTS,
        retryDelaysMs: VOICE_SWITCH_RETRY_DELAYS_MS,
        onStateChange: (snapshotMap) => setPendingVoiceSwitches(snapshotMap),
      });
    }
    return () => {
      if (voiceSwitchErrorTimerRef.current) {
        clearTimeout(voiceSwitchErrorTimerRef.current);
        voiceSwitchErrorTimerRef.current = null;
      }
    };
  }, []);

  const cancelAllPendingVoiceSwitches = () => {
    voiceSwitchQueueRef.current?.cancelAll();
    Object.values(segmentVoiceAbortRef.current).forEach((controller) => controller.abort());
    segmentVoiceAbortRef.current = {};
    if (voiceSwitchErrorTimerRef.current) {
      clearTimeout(voiceSwitchErrorTimerRef.current);
      voiceSwitchErrorTimerRef.current = null;
    }
  };

  const clearVoiceSwitchError = () => {
    if (voiceSwitchErrorTimerRef.current) {
      clearTimeout(voiceSwitchErrorTimerRef.current);
      voiceSwitchErrorTimerRef.current = null;
    }
    setVoiceSwitchError(null);
  };

  const showVoiceSwitchError = (msg) => {
    if (voiceSwitchErrorTimerRef.current) clearTimeout(voiceSwitchErrorTimerRef.current);
    setVoiceSwitchError(msg);
    voiceSwitchErrorTimerRef.current = setTimeout(() => {
      voiceSwitchErrorTimerRef.current = null;
      setVoiceSwitchError(null);
    }, 6500);
  };

  const createSegmentPatcher = (matchesTargetSeg) => (patchOrUpdater) => {
    let latestSegments = null;
    const prevUpdatedAt = Number(scriptDataRef.current?.updatedAt || scriptData?.updatedAt || 0);
    const nowTs = Math.max(Date.now(), prevUpdatedAt + 1);
    const applyMap = (list) =>
      list.map((s, idx) => {
        if (!matchesTargetSeg(s, idx)) return s;
        const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(s) : patchOrUpdater;
        return { ...s, ...patch };
      });
    const baseSegs = firstTruthy(scriptDataRef.current?.segments, scriptData?.segments) || [];
    if (Array.isArray(baseSegs) && baseSegs.length > 0) {
      latestSegments = applyMap(baseSegs);
      if (scriptDataRef.current) {
        scriptDataRef.current = { ...scriptDataRef.current, segments: latestSegments, updatedAt: nowTs };
      }
    }
    setScriptData((prev) => {
      if (!prev?.segments) return prev;
      const nextSegs = applyMap(prev.segments);
      latestSegments = nextSegs;
      const monoTs = Math.max(nowTs, Number(prev.updatedAt || 0) + 1);
      if (scriptDataRef.current) {
        scriptDataRef.current = { ...prev, segments: nextSegs, updatedAt: monoTs };
      }
      return { ...prev, segments: nextSegs, updatedAt: monoTs };
    });
    return latestSegments;
  };

  const commitInstantVoiceCacheHit = (p) => {
    console.log(`[useAudioDubbing] ⚡ Client-side instant verified voice switch cache hit for seg #${p.segDisplayNum} (${p.newVoiceId})`);
    const instantSeg = buildInstantHitSegment(p.targetSeg, p.assignedFields, p.cachedVariant, p.existingVariants, p.newVoiceId);
    if (p.spkKey && p.speakerEntryPatch) {
      setSpeakerRegistry((prev) => ({ ...prev, [p.spkKey]: { ...(prev[p.spkKey] || {}), ...p.speakerEntryPatch } }));
    }
    const instantSegments = p.patchTargetSegment(instantSeg) || p.liveSegments;
    const commitTs = Number(scriptDataRef.current?.updatedAt || Date.now());
    invalidateRendered();
    notifyVoiceSwitchHotSwap({
      seriesId: p.seriesIdAtStart,
      episodeId: p.episodeAtStart,
      oldAudioUrl: p.previousAudioUrl || p.targetSeg?.audioUrl || null,
      seg: instantSeg,
      instantCacheHit: true,
    });
    persistLocalVoiceSegments(p.seriesIdAtStart, p.episodeAtStart, instantSegments, commitTs);
    persistBackendVoicePatch({
      seriesId: p.seriesIdAtStart,
      episodeId: p.episodeAtStart,
      seg: instantSeg,
      segIdx: p.segIdx,
      updatedAt: commitTs,
      label: 'Cache-hit',
      setScriptData,
      scriptDataRef,
    });
    setFullAudioUrl(null);
    setFullAudioPath(null);
    setAudioGenerated(true);
    setAudioOutdated(instantSegments.some((s) => s.audioOutdated));
    return instantSeg;
  };

  // Override an individual segment's voice (non-blocking per-clip background queue + automatic retry; never reverts user's chosen voice)
  const handleUpdateSegmentVoice = async (segIdOrIndex, newVoiceId, autoRegen = true, targetIndex = null) => {
    const liveSegments = readLiveVoiceSegments(scriptDataRef, scriptData);
    if (!liveSegments) return null;
    const segIdx = resolveSegmentIndex(liveSegments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return null;

    clearVoiceSwitchError();
    const targetSeg = liveSegments[segIdx];
    const ctx = prepareVoiceSwitchContext(targetSeg, segIdx, newVoiceId, autoRegen, voiceSettings, speakerRegistry, liveSegments);
    if (isAlreadyVerifiedSameVoice(targetSeg, ctx.currentVoice, newVoiceId)) return targetSeg;

    const { segKey, segDisplayNum, willRegen, existingVariants } = ctx;
    const scopeAtStart = regenScope;
    const seriesIdAtStart = seriesId;
    const episodeAtStart = episodeId;
    const currentSeq = (segmentRegenSeqRef.current[segKey] || 0) + 1;
    segmentRegenSeqRef.current[segKey] = currentSeq;
    const isCurrentVoiceRequest = () =>
      segmentRegenSeqRef.current[segKey] === currentSeq && activeRegenScopeRef.current === scopeAtStart;
    segmentVoiceAbortRef.current[segKey]?.abort();
    delete segmentVoiceAbortRef.current[segKey];
    voiceSwitchQueueRef.current?.cancel(segKey);

    if (willRegen && seriesIdAtStart && episodeAtStart) {
      suppressNextBackendSync(5000, `${seriesIdAtStart}:${episodeAtStart}`);
    } else if (willRegen) {
      suppressNextBackendSync(5000);
    }
    const matchesTargetSeg = (item, idx) =>
      targetSeg.id != null ? String(item?.id) === String(targetSeg.id) : idx === segIdx;
    const patchTargetSegment = createSegmentPatcher(matchesTargetSeg);

    const cachedVariant = existingVariants[newVoiceId];
    if (checkLocalVoiceVariantHit(cachedVariant, newVoiceId, ctx, targetSeg)) {
      if (await isCachedVoiceVariantAvailable(cachedVariant)) {
        if (!isCurrentVoiceRequest()) return null;
        const instantSeg = commitInstantVoiceCacheHit({
          ...ctx, targetSeg, segIdx, cachedVariant, newVoiceId, patchTargetSegment, liveSegments, seriesIdAtStart, episodeAtStart,
        });
        return instantSeg;
      }
      delete existingVariants[newVoiceId];
    }

    const updatedSeg = buildPendingSwitchSegment(targetSeg, ctx.assignedFields, existingVariants, willRegen);
    const newSegments = patchTargetSegment(updatedSeg) || liveSegments;
    const pendingSwitchTs = Number(scriptDataRef.current?.updatedAt || Date.now());
    invalidateRendered();

    const reloadSafeSegments = buildReloadSafeVoiceSegments(newSegments, matchesTargetSeg, updatedSeg, ctx.prevSegSnapshot);
    const reloadSafeSeg = reloadSafeSegments.find(matchesTargetSeg) || updatedSeg;
    persistLocalVoiceSegments(seriesIdAtStart, episodeAtStart, reloadSafeSegments, pendingSwitchTs);
    if (!willRegen) {
      persistBackendVoicePatch({
        seriesId: seriesIdAtStart,
        episodeId: episodeAtStart,
        seg: reloadSafeSeg,
        segIdx,
        updatedAt: pendingSwitchTs,
        label: 'Non-regen',
        setScriptData,
        scriptDataRef,
      });
      return updatedSeg;
    }

    return enqueueVoiceSwitchSynthesis({
      ...ctx,
      segIdx,
      segKey,
      segDisplayNum,
      targetSeg,
      updatedSeg,
      newVoiceId,
      currentSeq,
      isCurrentVoiceRequest,
      sharedAudioFiles: findSharedAudioFiles(liveSegments, targetSeg, segIdx),
      projectNameAtStart: getProjectName(),
      videoIdAtStart: getVideoId(),
      episodeAtStart,
      seriesIdAtStart,
      patchTargetSegment,
    });
  };

  const executeVoiceSwitchAttempt = async (p) => {
    if (!p.isCurrentVoiceRequest()) return null;
    const voiceSwitchController = new AbortController();
    const forwardAbort = () => voiceSwitchController.abort();
    p.signal.addEventListener('abort', forwardAbort, { once: true });
    if (p.signal.aborted) voiceSwitchController.abort();
    segmentVoiceAbortRef.current[p.segKey] = voiceSwitchController;

    try {
      const regenerated = await generateSingleSegmentAudio(
        {
          ...p.updatedSeg,
          ...(p.fitWindow ? { availableSlotDuration: p.fitWindow.availableSlotDuration } : {}),
          textStatus: 'ready',
          audioFile: p.prevSegSnapshot.audioFile,
          audioPath: p.prevSegSnapshot.audioPath,
          ...resolveSegmentRawAudioFields(p.targetSeg, p.newVoiceId),
        },
        {
          speed: p.activeSpeed,
          userCustomSpeed: p.isManualSpeed,
          autoStretch: Boolean(p.shouldAutoFit),
          ...(p.shouldAutoFit ? { maxSpeed: p.maxAutoFitSpeed } : {}),
          voiceId: p.newVoiceId,
          forceVoice: true,
          forceRegen: false,
          preserveTrim: false,
          interactive: true,
          projectName: p.projectNameAtStart,
          videoId: p.videoIdAtStart,
          episodeId: p.episodeAtStart,
          seriesId: p.seriesIdAtStart,
          skipPeerDiskScan: true,
          sharedAudioFiles: p.sharedAudioFiles,
          signal: voiceSwitchController?.signal,
          voiceSwitch: true,
          timeoutMs: VOICE_SWITCH_ATTEMPT_TIMEOUT_MS,
          maxAttempts: 1,
          ...(p.spkKey && p.speakerEntryPatch ? { speakerUpdate: { key: p.spkKey, entry: p.speakerEntryPatch } } : {}),
        }
      );
      if (!p.isCurrentVoiceRequest()) {
        console.log(`[useAudioDubbing] Discarding stale voice response for segment #${p.segKey} (seq mismatch ${p.currentSeq} vs ${segmentRegenSeqRef.current[p.segKey]})`);
        return null;
      }
      assertValidVoiceSwitchResponse(regenerated, p.newVoiceId);
      return regenerated;
    } finally {
      p.signal.removeEventListener('abort', forwardAbort);
      if (segmentVoiceAbortRef.current[p.segKey] === voiceSwitchController) {
        delete segmentVoiceAbortRef.current[p.segKey];
      }
    }
  };

  const enqueueVoiceSwitchSynthesis = (p) => {
    ensureVoiceSwitchQueue();
    return voiceSwitchQueueRef.current.enqueue({
      segmentId: p.segKey,
      targetVoiceId: p.newVoiceId,
      requestSeq: p.currentSeq,
      runAttempt: ({ signal }) => executeVoiceSwitchAttempt({ ...p, signal }),
      onAttemptUpdate: (statusSnapshot) => {
        if (!p.isCurrentVoiceRequest()) return;
        p.patchTargetSegment({
          textStatus: 'generating',
          isVoiceSwitching: true,
          voiceSwitchRetryCount: statusSnapshot.retryCount || 0,
          voiceSwitchNextRetryAt: statusSnapshot.nextRetryAt || null,
        });
      },
      onSuccess: (regenerated) => {
        if (!regenerated || !p.isCurrentVoiceRequest()) return;
        suppressNextBackendSync(2500, `${p.seriesIdAtStart}:${p.episodeAtStart}`);
        let committedSeg = null;
        let liveIdx = p.segIdx;
        const updatedSegments = p.patchTargetSegment((liveSeg) => {
          const rawCommittedSeg = buildCommittedVoiceSeg({
            targetSeg: liveSeg || p.targetSeg, regenerated, assignedFields: p.assignedFields, existingVariants: p.existingVariants,
            newVoiceId: p.newVoiceId, activeSpeed: p.activeSpeed, wasAutoFitted: p.shouldAutoFit, currentDelivery: p.currentDelivery,
            currentEffect: p.currentEffect, currentKhmerText: p.currentKhmerText,
          });
          committedSeg = preserveFittedClipSlotBounds(rawCommittedSeg, p.fitWindow, p.shouldAutoFit);
          return committedSeg;
        });
        if (Array.isArray(updatedSegments) && typeof p.matchesTargetSeg === 'function') {
          const foundIdx = updatedSegments.findIndex((s, i) => p.matchesTargetSeg(s, i));
          if (foundIdx >= 0) {
            liveIdx = foundIdx;
            if (!committedSeg) committedSeg = updatedSegments[foundIdx];
          }
        }
        if (!committedSeg) {
          const rawFallback = buildCommittedVoiceSeg({
            targetSeg: p.targetSeg, regenerated, assignedFields: p.assignedFields, existingVariants: p.existingVariants,
            newVoiceId: p.newVoiceId, activeSpeed: p.activeSpeed, wasAutoFitted: p.shouldAutoFit, currentDelivery: p.currentDelivery,
            currentEffect: p.currentEffect, currentKhmerText: p.currentKhmerText,
          });
          committedSeg = preserveFittedClipSlotBounds(rawFallback, p.fitWindow, p.shouldAutoFit);
        }
        const committedTs = Number(scriptDataRef.current?.updatedAt || Date.now());
        const stillOutdated = Array.isArray(updatedSegments) ? updatedSegments.some((s) => s.audioOutdated) : false;
        notifyVoiceSwitchHotSwap({
          seriesId: p.seriesIdAtStart,
          episodeId: p.episodeAtStart,
          oldAudioUrl: p.previousAudioUrl || p.targetSeg?.audioUrl || null,
          seg: committedSeg,
        });
        persistLocalVoiceSegments(p.seriesIdAtStart, p.episodeAtStart, updatedSegments, committedTs);
        persistBackendVoicePatch({
          seriesId: p.seriesIdAtStart,
          episodeId: p.episodeAtStart,
          seg: committedSeg,
          segIdx: liveIdx,
          updatedAt: committedTs,
          label: 'Committed-tts',
          setScriptData,
          scriptDataRef,
          isScopeCurrent: p.isCurrentVoiceRequest,
        });
        setFullAudioUrl(null);
        setFullAudioPath(null);
        setAudioGenerated(true);
        setAudioOutdated(stillOutdated);
      },
      onExhausted: (err, statusSnapshot) => {
        if (!p.isCurrentVoiceRequest()) return;
        console.warn(`[useAudioDubbing] Voice switch for #${p.segDisplayNum} exhausted ${statusSnapshot.maxAttempts} attempts (keeping chosen voice):`, err);
        const errDetail = err?.message || 'មិនអាចភ្ជាប់ទៅ Backend បានទេ';
        const exhaustedPatch = {
          ...p.assignedFields,
          audioUrl: p.previousAudioUrl || p.targetSeg.audioUrl,
          audioFile: p.previousAudioFile || p.targetSeg.audioFile,
          audioPath: p.previousAudioPath || p.targetSeg.audioPath,
          isVoiceSwitching: false,
          audioOutdated: true,
          textStatus: 'error',
          voiceSwitchRetryCount: statusSnapshot.retryCount || 0,
          voiceSwitchNextRetryAt: null,
          regenError: `សាកល្បង ${statusSnapshot.attempt} ដងមិនជោគជ័យ (${errDetail})`,
        };
        const keptSegments = p.patchTargetSegment(exhaustedPatch);
        const exhaustedTs = Number(scriptDataRef.current?.updatedAt || Date.now());
        const liveIdx = (Array.isArray(keptSegments) && typeof p.matchesTargetSeg === 'function')
          ? keptSegments.findIndex((s, i) => p.matchesTargetSeg(s, i))
          : p.segIdx;
        const keptSeg = (Array.isArray(keptSegments) && liveIdx >= 0 && keptSegments[liveIdx])
          ? keptSegments[liveIdx]
          : { ...p.targetSeg, ...exhaustedPatch };
        persistLocalVoiceSegments(p.seriesIdAtStart, p.episodeAtStart, keptSegments, exhaustedTs);
        persistBackendVoicePatch({
          seriesId: p.seriesIdAtStart,
          episodeId: p.episodeAtStart,
          seg: keptSeg,
          segIdx: liveIdx >= 0 ? liveIdx : p.segIdx,
          updatedAt: exhaustedTs,
          label: 'Exhausted-keep-voice',
          setScriptData,
          scriptDataRef,
          isScopeCurrent: p.isCurrentVoiceRequest,
        });
        showVoiceSwitchError(
          `⚠️ #${p.segDisplayNum} (${p.updatedVoiceLabel}) បង្កើតសំឡេងមិនបានក្រោយសាក ${statusSnapshot.attempt} ដង — រក្សាសំឡេងដែលអ្នកជ្រើសទុកដដែល (${errDetail})`
        );
      },
    });
  };

  return {
    voiceSwitchError,
    clearVoiceSwitchError,
    pendingVoiceSwitches,
    voiceSwitchQueueRef,
    cancelAllPendingVoiceSwitches,
    handleUpdateSegmentVoice,
  };
}
