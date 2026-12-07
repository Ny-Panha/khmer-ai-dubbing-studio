import { useRef } from 'react';
import {
  generateSingleSegmentAudio,
  updateSegmentSpeedApi,
  autoFitSpeechSpeedApi,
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
  computeSingleClipAutoFitLocally,
} from './clipSpeedHelpers';

const nowTimestamp = () => Date.now();

export function resolveAutoFitTotalDuration({
  videoRef = null,
  duration = 0,
  videoMetadata = null,
  selectedVideo = null,
  activeEpisode = null,
  activeSeries = null,
  episodeId = null,
  scriptData = null,
} = {}) {
  const resolvedEpisode = activeEpisode || (
    Array.isArray(activeSeries?.episodes) && episodeId != null
      ? activeSeries.episodes.find((ep) => String(ep?.id) === String(episodeId))
      : null
  );
  const candidates = [
    videoRef?.current?.duration,
    duration,
    videoMetadata?.duration,
    selectedVideo?.duration,
    selectedVideo?.durationSec,
    resolvedEpisode?.duration,
    resolvedEpisode?.durationSec,
    resolvedEpisode?.videoDuration,
    resolvedEpisode?.videoMetadata?.duration,
    resolvedEpisode?.video?.duration,
    resolvedEpisode?.video?.durationSec,
    scriptData?.totalDuration,
    scriptData?.videoDuration,
    scriptData?.duration,
  ];
  for (const cand of candidates) {
    const num = Number(cand);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

export function wasSegmentModifiedSinceSnapshot(curSeg, prevLocal) {
  if (!curSeg || !prevLocal) return false;
  return Boolean(
    curSeg.startSec !== prevLocal.startSec ||
    curSeg.endSec !== prevLocal.endSec ||
    curSeg.audioStartSec !== prevLocal.audioStartSec ||
    curSeg.audioEndSec !== prevLocal.audioEndSec ||
    curSeg.audioDurationSec !== prevLocal.audioDurationSec ||
    curSeg.audioOffset !== prevLocal.audioOffset ||
    Boolean(curSeg.audioTrimmed) !== Boolean(prevLocal.audioTrimmed) ||
    Boolean(curSeg.userTrimmed) !== Boolean(prevLocal.userTrimmed) ||
    curSeg.trackRow !== prevLocal.trackRow ||
    curSeg.trackId !== prevLocal.trackId ||
    Boolean(curSeg.userShifted) !== Boolean(prevLocal.userShifted) ||
    curSeg.subTrackRow !== prevLocal.subTrackRow ||
    curSeg.speed !== prevLocal.speed ||
    curSeg.appliedSpeed !== prevLocal.appliedSpeed ||
    Boolean(curSeg.userCustomSpeed) !== Boolean(prevLocal.userCustomSpeed) ||
    Boolean(curSeg.muted) !== Boolean(prevLocal.muted) ||
    Boolean(curSeg.isMuted) !== Boolean(prevLocal.isMuted) ||
    curSeg.khmer !== prevLocal.khmer ||
    curSeg.khmerText !== prevLocal.khmerText ||
    curSeg.text !== prevLocal.text ||
    curSeg.translatedText !== prevLocal.translatedText ||
    curSeg.chinese !== prevLocal.chinese ||
    curSeg.originalChineseText !== prevLocal.originalChineseText ||
    curSeg.speaker !== prevLocal.speaker ||
    curSeg.voiceId !== prevLocal.voiceId
  );
}

function getSegmentIdentityKey(seg, fallbackIdx = -1) {
  const key = firstTruthy(seg?._uid, seg?.id, seg?.segmentId);
  return key !== null && key !== undefined && key !== '' ? String(key) : `idx:${fallbackIdx}`;
}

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
  videoRef = null,
  selectedVideo = null,
  videoMetadata = null,
  duration = 0,
  seriesId,
  episodeId,
  activeEpisode = null,
  activeSeries = null,
  regenScope = null,
  activeRegenScopeRef = null,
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

  const handleAutoFitSegment = async (segIdOrIndex, targetIndex = null) => {
    const currentScript = scriptDataRef.current || scriptData;
    const currentSegments = currentScript?.segments;
    if (!Array.isArray(currentSegments) || currentSegments.length === 0) return null;
    const segIdx = resolveSegmentIndex(currentSegments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return null;

    const targetSeg = currentSegments[segIdx];
    const totalDuration = resolveAutoFitTotalDuration({
      videoRef,
      duration,
      videoMetadata,
      selectedVideo,
      activeEpisode,
      activeSeries,
      episodeId,
      scriptData: currentScript,
    });
    const localRes = computeSingleClipAutoFitLocally(currentSegments, segIdx, {
      maxSpeed: 1.5,
      totalDuration,
    });
    if (!localRes.changed || !localRes.fittedSegment) return null;

    const requestScope = regenScope;
    const updatedAt = nowTimestamp();
    scriptDataRef.current = { ...currentScript, segments: localRes.segments, updatedAt };
    setScriptData((prev) => (prev ? { ...prev, segments: localRes.segments, updatedAt } : prev));
    invalidateRendered();
    setAudioGenerated(true);
    setFullAudioUrl(null);
    setFullAudioPath(null);
    setAudioOutdated(true);

    if (seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: localRes.segments, updatedAt });
      try {
        const targetId = String(targetSeg.id ?? segIdx);
        const res = await autoFitSpeechSpeedApi({
          seriesId,
          episodeId,
          maxSpeed: 1.5,
          targetSegmentIds: [targetId],
          segments: localRes.segments,
          totalDuration,
        });
        if (activeRegenScopeRef && requestScope !== null && activeRegenScopeRef.current !== requestScope) {
          return localRes.fittedSegment;
        }
        if (res?.success && Array.isArray(res.segments) && res.segments.length === localRes.segments.length) {
          const latestScript = scriptDataRef.current;
          const latestSegments = Array.isArray(latestScript?.segments) ? latestScript.segments : null;
          const hasStructuralConcurrentEdit = Boolean(
            latestScript &&
            latestScript.updatedAt !== updatedAt &&
            latestSegments &&
            latestSegments.length !== res.segments.length
          );
          const hasConcurrentEdit = Boolean(
            latestScript &&
            latestScript.updatedAt !== updatedAt &&
            latestSegments &&
            latestSegments.length === res.segments.length
          );

          if (hasStructuralConcurrentEdit) {
            const targetKey = getSegmentIdentityKey(targetSeg, segIdx);
            const prevLocalTarget = localRes.segments[segIdx];
            const fittedTarget = res.segments[segIdx];
            const remerged = latestSegments.map((curSeg, idx) => {
              if (getSegmentIdentityKey(curSeg, idx) !== targetKey) return curSeg;
              return wasSegmentModifiedSinceSnapshot(curSeg, prevLocalTarget)
                ? curSeg
                : { ...curSeg, ...fittedTarget };
            });
            const syncedAt = nowTimestamp();
            scriptDataRef.current = { ...latestScript, segments: remerged, updatedAt: syncedAt };
            setScriptData((prev) => (prev ? { ...prev, segments: remerged, updatedAt: syncedAt } : prev));
            setAudioOutdated(true);
            saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: remerged, updatedAt: syncedAt });
            persistTimelineOperationApi({
              seriesId,
              episodeId,
              operation: 'update_segments',
              segments: remerged,
              updatedAt: syncedAt,
            }).catch((persistErr) => {
              console.warn('[useAudioDubbing] Failed to re-persist concurrent edits after Auto-Fit:', persistErr?.message || persistErr);
            });
            return remerged.find((s, idx) => getSegmentIdentityKey(s, idx) === targetKey) || localRes.fittedSegment;
          }

          let anySegmentModifiedByUser = false;
          const mergedSegments = hasConcurrentEdit
            ? latestSegments.map((curSeg, i) => {
                const prevLocal = localRes.segments[i];
                const wasModifiedByUser = wasSegmentModifiedSinceSnapshot(curSeg, prevLocal);
                if (wasModifiedByUser) {
                  anySegmentModifiedByUser = true;
                }
                if (i === segIdx) {
                  return wasModifiedByUser ? curSeg : { ...curSeg, ...res.segments[i] };
                }
                return wasModifiedByUser ? curSeg : res.segments[i];
              })
            : res.segments;
          const syncedAt = nowTimestamp();
          scriptDataRef.current = { ...(latestScript || currentScript), segments: mergedSegments, updatedAt: syncedAt };
          setScriptData((prev) => (prev ? { ...prev, segments: mergedSegments, updatedAt: syncedAt } : prev));
          if (!hasConcurrentEdit && res.fullAudioUrl) {
            setFullAudioUrl(res.fullAudioUrl);
            setAudioOutdated(false);
          } else if (anySegmentModifiedByUser) {
            setAudioOutdated(true);
          }
          saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: mergedSegments, updatedAt: syncedAt });
          if (anySegmentModifiedByUser) {
            persistTimelineOperationApi({
              seriesId,
              episodeId,
              operation: 'update_segments',
              segments: mergedSegments,
              updatedAt: syncedAt,
            }).catch((persistErr) => {
              console.warn('[useAudioDubbing] Failed to re-persist concurrent edits after Auto-Fit:', persistErr?.message || persistErr);
            });
          }
          return mergedSegments[segIdx];
        }
      } catch (err) {
        console.warn('[useAudioDubbing] Single-clip Auto-Fit persist notice:', err?.message || err);
      }
    }
    return localRes.fittedSegment;
  };

  return {
    handleUpdateSegmentSpeed,
    handleAutoFitSegment,
    handleUpdateVoiceSettings,
  };
}
