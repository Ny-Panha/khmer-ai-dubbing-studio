import { useRef } from 'react';
import {
  generateSingleSegmentAudio,
  updateSegmentSpeedApi,
  persistTimelineOperationApi,
} from '../../services/api';
import {
  saveSegmentSpeedResultToLocalStorage,
  saveTimelineOperationToLocalStorage,
} from '../../utils/projectStorage';
import {
  retryEditedClipTts,
  isCustomClipSpeed,
  firstTruthy,
  resolveSegmentIndex,
  resolveSegmentVoiceId,
  resolveSegmentRawAudioFields,
  readSegmentKhmerText,
} from './audioDubbingHelpers';
import {
  createSegmentSpeedMatcher,
  resolveSegmentStartSec,
  resolveRawAudioDurationSec,
  computeEffectiveClipDuration,
  buildInstantSpeedPatch,
  applySpeedPatchToSegments,
  isSameClipAudioSource,
  applyPersistedSpeedResultToSegments,
  buildSpeedRegenCommittedSegment,
  applyGlobalSpeedToSegments,
} from './clipSpeedHelpers';

const nowTimestamp = () => Date.now();

function resolveNormalizedSpeed(newSpeed) {
  const numericSpeed = Number(newSpeed);
  const normalizedSpeed = Number.isFinite(numericSpeed)
    ? Number(Math.min(2.0, Math.max(0.5, numericSpeed)).toFixed(4))
    : newSpeed;
  return { numericSpeed, normalizedSpeed };
}

function resolveSpeedBaseline(targetSeg) {
  const parsedSpeedField = typeof targetSeg.speed === 'number' ? targetSeg.speed : (parseFloat(targetSeg.speed) || 1.0);
  const hasExistingAudio = Boolean(firstTruthy(targetSeg.audioUrl, targetSeg.audioPath, targetSeg.audioFile));
  const parsedAudioFileSpeed = Number(targetSeg.audioFileSpeed || targetSeg.appliedSpeed || 1.0);
  const currentAudioFileSpeed = Number.isFinite(parsedAudioFileSpeed) && parsedAudioFileSpeed > 0 ? parsedAudioFileSpeed : 1.0;
  const prevSpeedNum = (!targetSeg.userCustomSpeed && Number(targetSeg.appliedSpeed) > 0 && Math.abs(parsedSpeedField - 1.0) < 0.005)
    ? Number(targetSeg.appliedSpeed)
    : parsedSpeedField;
  return { hasExistingAudio, currentAudioFileSpeed, prevSpeedNum };
}

function isSameSpeedNoOp(targetSeg, prevSpeedNum, normalizedSpeed, hasExistingAudio, currentAudioFileSpeed) {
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

function assertValidSpeedTtsResponse(regenerated, targetVoiceId) {
  const returnedVoice = firstTruthy(regenerated?.actualVoiceId, regenerated?.voiceId, regenerated?.khmerVoiceId);
  if (!regenerated || regenerated.voiceMismatch || regenerated.ttsStatus !== 'ready' || returnedVoice !== targetVoiceId) {
    throw new Error(regenerated?.error || `Generated voice (${returnedVoice || 'unknown'}) did not match requested voice (${targetVoiceId})`);
  }
  return returnedVoice;
}

function buildNoAudioUpdatedSeg(targetSeg, { normalizedSpeed, numericSpeed, customFlag, autoRegen }) {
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

function bumpSpeedSeq(seqMap, targetSeg, segIdx) {
  const segKey = String(firstTruthy(targetSeg._uid, targetSeg.id) ?? segIdx);
  const currentSeq = (seqMap[segKey] || 0) + 1;
  seqMap[segKey] = currentSeq;
  return { segKey, currentSeq };
}

function prepareExistingAudioSpeedPatch(targetSeg, segIdx, normalizedSpeed, currentAudioFileSpeed, prevSpeedNum, persist) {
  const startSec = resolveSegmentStartSec(targetSeg);
  const rawAudioDurationSec = resolveRawAudioDurationSec(targetSeg, currentAudioFileSpeed, prevSpeedNum);
  const effectiveDuration = computeEffectiveClipDuration(
    targetSeg, rawAudioDurationSec, normalizedSpeed, prevSpeedNum, startSec
  );
  const matchesTarget = createSegmentSpeedMatcher(targetSeg, segIdx);
  const speedPatch = buildInstantSpeedPatch({
    normalizedSpeed, currentAudioFileSpeed, rawAudioDurationSec, effectiveDuration, persist,
  });
  return { startSec, effectiveDuration, matchesTarget, speedPatch };
}

export function useClipSpeedAndAutoFit({
  scriptData,
  setScriptData,
  scriptDataRef,
  voiceSettings,
  setVoiceSettings,
  seriesId,
  episodeId,
  audioGenerated,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioUrl,
  setFullAudioPath,
  invalidateRendered,
  segmentRegenSeqRef,
  getProjectName,
  getVideoId,
}) {
  const speedSaveTimersRef = useRef({});
  void isCustomClipSpeed;

  const commitPersistedSpeedResponse = ({
    result,
    targetSeg,
    segIdx,
    normalizedSpeed,
    targetVoiceId,
    matchesTarget,
    startSec,
    currentScript,
  }) => {
    const latestSegments = scriptDataRef.current?.segments;
    if (!Array.isArray(latestSegments)) return;
    const responseIdx = latestSegments.findIndex((segment, idx) => matchesTarget(segment, idx));
    if (responseIdx < 0 || Math.abs(Number(latestSegments[responseIdx].speed) - normalizedSpeed) >= 0.005) return;

    const expected = {
      sourceText: readSegmentKhmerText(targetSeg),
      sourceAudioRef: firstTruthy(targetSeg.audioUrl, targetSeg.audioPath, targetSeg.audioFile),
      targetVoiceId,
      normalizedSpeed,
    };
    if (!isSameClipAudioSource(latestSegments[responseIdx], expected)) return;

    const responseSegments = applyPersistedSpeedResultToSegments(
      latestSegments,
      matchesTarget,
      expected,
      result.segment,
      startSec
    );
    const responseUpdatedAt = nowTimestamp();
    scriptDataRef.current = { ...(scriptDataRef.current || currentScript), segments: responseSegments, updatedAt: responseUpdatedAt };
    saveSegmentSpeedResultToLocalStorage({
      seriesId,
      episodeId,
      segmentId: targetSeg.id ?? targetSeg.segmentId ?? segIdx,
      segmentUid: targetSeg._uid,
      expectedSpeed: normalizedSpeed,
      expectedText: expected.sourceText,
      expectedAudioRef: expected.sourceAudioRef,
      expectedVoiceId: targetVoiceId,
      speedResult: result.segment,
    });
    setScriptData((prev) => {
      if (!prev || !Array.isArray(prev.segments)) return prev;
      const currentIdx = prev.segments.findIndex((segment, idx) => matchesTarget(segment, idx));
      if (currentIdx < 0 || Math.abs(Number(prev.segments[currentIdx].speed) - normalizedSpeed) >= 0.005) {
        return prev;
      }
      return {
        ...prev,
        segments: applyPersistedSpeedResultToSegments(prev.segments, matchesTarget, expected, result.segment, startSec),
        updatedAt: responseUpdatedAt,
      };
    });
  };

  const scheduleDebouncedSpeedPersist = (params) => {
    const { targetSeg, segIdx } = params;
    const timerKey = String(firstTruthy(targetSeg._uid, targetSeg.id) ?? segIdx);
    if (speedSaveTimersRef.current[timerKey]) {
      clearTimeout(speedSaveTimersRef.current[timerKey]);
    }
    speedSaveTimersRef.current[timerKey] = setTimeout(async () => {
      delete speedSaveTimersRef.current[timerKey];
      try {
        const result = await params.persistCall();
        if (!result?.success || result.stale || !result.segment) return;
        commitPersistedSpeedResponse({ ...params, result });
      } catch (persistErr) {
        console.warn('[useAudioDubbing] Failed to persist clip speed update:', persistErr?.message || persistErr);
      }
    }, 300);
  };

  const commitNoAudioSpeedEdit = ({
    targetSeg,
    segIdx,
    normalizedSpeed,
    numericSpeed,
    customFlag,
    autoRegen,
    targetVoiceId,
    currentKhmerText,
  }) => {
    const { segKey, currentSeq } = bumpSpeedSeq(segmentRegenSeqRef.current, targetSeg, segIdx);
    const built = buildNoAudioUpdatedSeg(targetSeg, { normalizedSpeed, numericSpeed, customFlag, autoRegen });
    const newSegments = [...scriptData.segments];
    newSegments[segIdx] = built.updatedSeg;
    setScriptData((prev) => (prev ? { ...prev, segments: newSegments, updatedAt: nowTimestamp() } : prev));
    invalidateRendered();

    if (!autoRegen && seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: newSegments, updatedAt: nowTimestamp() });
      updateSegmentSpeedApi({
        seriesId,
        episodeId,
        segmentId: targetSeg.id ?? targetSeg.segmentId ?? segIdx,
        segmentUid: targetSeg._uid,
        speed: normalizedSpeed,
        metadataOnly: true,
      }).catch((persistErr) => {
        console.warn('[useAudioDubbing] Failed to persist clip speed update:', persistErr?.message || persistErr);
      });
    }

    if (!autoRegen || !currentKhmerText) return built.updatedSeg;
    return runSpeedFallbackTtsRegen({
      targetSeg, segIdx, segKey, currentSeq, normalizedSpeed, customFlag, targetVoiceId, currentKhmerText, ...built,
    });
  };

  // Existing audio uses an immediate non-destructive speed edit; clips without audio keep the TTS path.
  const handleUpdateSegmentSpeed = async (segIdOrIndex, newSpeed, autoRegen = true, targetIndex = null, options = {}) => {
    const currentScript = scriptDataRef.current || scriptData;
    const currentSegments = currentScript?.segments;
    if (!Array.isArray(currentSegments)) return;
    const segIdx = resolveSegmentIndex(currentSegments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return;

    const targetSeg = currentSegments[segIdx];
    const targetVoiceId = resolveSegmentVoiceId(targetSeg);
    // Manual Clip Speed ALWAYS wins over Auto-Fit (including explicit 1.0x so Auto-Fit cannot silently re-stretch it)
    const customFlag = true;
    const { numericSpeed, normalizedSpeed } = resolveNormalizedSpeed(newSpeed);
    const { hasExistingAudio, currentAudioFileSpeed, prevSpeedNum } = resolveSpeedBaseline(targetSeg);

    if (isSameSpeedNoOp(targetSeg, prevSpeedNum, normalizedSpeed, hasExistingAudio, currentAudioFileSpeed)) {
      return targetSeg;
    }

    if (hasExistingAudio && Number.isFinite(numericSpeed)) {
      bumpSpeedSeq(segmentRegenSeqRef.current, targetSeg, segIdx);
      const { startSec, effectiveDuration, matchesTarget, speedPatch } = prepareExistingAudioSpeedPatch(
        targetSeg, segIdx, normalizedSpeed, currentAudioFileSpeed, prevSpeedNum, options.persist
      );

      const updatedAt = nowTimestamp();
      const latestScript = scriptDataRef.current || currentScript;
      const newSegments = applySpeedPatchToSegments(latestScript.segments, matchesTarget, speedPatch, startSec, effectiveDuration);
      scriptDataRef.current = { ...latestScript, segments: newSegments, updatedAt };
      setScriptData((prev) =>
        prev ? { ...prev, segments: applySpeedPatchToSegments(prev.segments, matchesTarget, speedPatch, startSec, effectiveDuration), updatedAt } : prev
      );
      invalidateRendered();
      setAudioGenerated(true);
      setFullAudioUrl(null);
      setFullAudioPath(null);
      setAudioOutdated(true);

      const shouldPersist = options.persist !== false && Boolean(seriesId && episodeId);
      if (shouldPersist) {
        saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: newSegments, updatedAt });
        scheduleDebouncedSpeedPersist({
          targetSeg, segIdx, normalizedSpeed, targetVoiceId, matchesTarget, startSec, currentScript,
          persistCall: () => updateSegmentSpeedApi({
            seriesId, episodeId,
            segmentId: targetSeg.id ?? targetSeg.segmentId ?? segIdx,
            segmentUid: targetSeg._uid,
            speed: normalizedSpeed,
            metadataOnly: true,
          }),
        });
      }
      return newSegments[segIdx];
    }

    const currentKhmerText = readSegmentKhmerText(targetSeg);
    return commitNoAudioSpeedEdit({
      targetSeg, segIdx, normalizedSpeed, numericSpeed, customFlag, autoRegen, targetVoiceId, currentKhmerText,
    });
  };

  const runSpeedFallbackTtsRegen = async (params) => {
    const {
      targetSeg,
      updatedSeg,
      segIdx,
      segKey,
      currentSeq,
      normalizedSpeed,
      customFlag,
      targetVoiceId,
      preservedOffset,
      preservedTrimmed,
      preservedDeliveryType,
      preservedEffect,
      currentKhmerText,
    } = params;

    try {
      const regenerated = await retryEditedClipTts(
        () =>
          generateSingleSegmentAudio(
            { ...updatedSeg, ...resolveSegmentRawAudioFields(targetSeg, targetVoiceId) },
            {
              speed: normalizedSpeed,
              userCustomSpeed: customFlag,
              voiceId: targetVoiceId,
              deliveryType: preservedDeliveryType,
              audioEffect: preservedEffect,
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

      const returnedVoice = assertValidSpeedTtsResponse(regenerated, targetVoiceId);
      const committedSeg = buildSpeedRegenCommittedSegment({
        targetSeg,
        regenerated,
        segments: scriptData.segments,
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
      });

      const finalSegments = [...scriptData.segments];
      const matchIdx = finalSegments.findIndex((s, i) => i === segIdx || String(s.id) === String(targetSeg.id));
      if (matchIdx !== -1) finalSegments[matchIdx] = committedSeg;

      setScriptData((prev) => (prev ? { ...prev, segments: finalSegments, updatedAt: nowTimestamp() } : prev));
      setAudioGenerated(true);

      if (seriesId && episodeId) {
        saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: finalSegments, updatedAt: nowTimestamp() });
        persistTimelineOperationApi({
          seriesId,
          episodeId,
          operation: 'update_segments',
          segments: finalSegments,
          updatedAt: nowTimestamp(),
        }).catch((persistErr) => {
          console.warn('[useAudioDubbing] Failed to persist clip speed update:', persistErr?.message || persistErr);
        });
      }
      invalidateRendered();

      setFullAudioUrl(null);
      setFullAudioPath(null);
      setAudioOutdated(finalSegments.some((s) => s.audioOutdated));
      return committedSeg;
    } catch (err) {
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) return null;
      console.warn('Auto-regen segment audio on speed change failed:', err);
      return null;
    }
  };

  // Update Voice Settings & synchronize segment speed instantly (CapCut-style: no TTS re-gen on speed change)
  const handleUpdateVoiceSettings = (newSettings) => {
    const speedChanged = newSettings.speed !== voiceSettings.speed;
    const voiceChanged = newSettings.voiceId !== voiceSettings.voiceId;

    if (audioGenerated && voiceChanged) {
      setAudioOutdated(true);
    }

    if (speedChanged && scriptData?.segments) {
      const updatedSegments = applyGlobalSpeedToSegments(scriptData.segments, newSettings.speed);
      setScriptData((prev) => (prev ? { ...prev, segments: updatedSegments, updatedAt: nowTimestamp() } : prev));
    }

    setVoiceSettings(newSettings);
  };

  return {
    handleUpdateSegmentSpeed,
    handleUpdateVoiceSettings,
  };
}
