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
  firstTruthy,
  resolveSegmentIndex,
  resolveSegmentVoiceId,
  resolveSegmentRawAudioFields,
  readSegmentKhmerText,
} from './audioDubbingHelpers';
import {
  applySpeedPatchToSegments,
  isSameClipAudioSource,
  applyPersistedSpeedResultToSegments,
  buildSpeedRegenCommittedSegment,
  prepareExistingAudioSpeedPatch,
  applyGlobalSpeedToSegments,
  computeSingleClipAutoFitLocally,
} from './clipSpeedHelpers';
import {
  resolveAutoFitTotalDuration,
  wasSegmentModifiedSinceSnapshot,
  resolveNormalizedSpeed,
  resolveSpeedBaseline,
  isSameSpeedNoOp,
  assertValidSpeedTtsResponse,
  buildNoAudioUpdatedSeg,
  bumpSpeedSeq,
  buildFallbackSpeedTtsOptions,
  isStaleRegenScope,
  hasValidAutoFitSegments,
  mergeSingleClipAutoFitResponse,
} from './autoFitMergeHelpers';

export { resolveAutoFitTotalDuration, wasSegmentModifiedSinceSnapshot };

const nowTimestamp = () => Date.now();

export function useClipSpeedAndAutoFit(props) {
  const {
    scriptData, setScriptData, scriptDataRef,
    voiceSettings, setVoiceSettings,
    videoRef = null, selectedVideo = null, videoMetadata = null, duration = 0,
    seriesId, episodeId, activeEpisode = null, activeSeries = null,
    regenScope = null, activeRegenScopeRef = null,
    audioGenerated, setAudioGenerated, setAudioOutdated, setFullAudioUrl, setFullAudioPath,
    invalidateRendered, segmentRegenSeqRef, getProjectName, getVideoId,
  } = props;
  const speedSaveTimersRef = useRef({});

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

  const persistSegmentsInBackground = (segments, updatedAt, warningContext) => {
    persistTimelineOperationApi({
      seriesId,
      episodeId,
      operation: 'update_segments',
      segments,
      updatedAt,
    }).catch((persistErr) => {
      console.warn(warningContext, persistErr?.message || persistErr);
    });
  };

  const runSpeedFallbackTtsRegen = async (params) => {
    const { targetSeg, updatedSeg, segIdx, segKey, currentSeq, targetVoiceId } = params;
    try {
      const ttsOptions = buildFallbackSpeedTtsOptions({
        ...params,
        projectName: getProjectName(),
        videoId: getVideoId(),
        episodeId,
        seriesId,
      });
      const regenerated = await retryEditedClipTts(
        () => generateSingleSegmentAudio({ ...updatedSeg, ...resolveSegmentRawAudioFields(targetSeg, targetVoiceId) }, ttsOptions),
        { isCurrent: () => segmentRegenSeqRef.current[segKey] === currentSeq }
      );
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) return null;

      const returnedVoice = assertValidSpeedTtsResponse(regenerated, targetVoiceId);
      const committedSeg = buildSpeedRegenCommittedSegment({ ...params, regenerated, segments: scriptData.segments, returnedVoice });
      const finalSegments = [...scriptData.segments];
      const matchIdx = finalSegments.findIndex((s, i) => i === segIdx || String(s.id) === String(targetSeg.id));
      if (matchIdx !== -1) finalSegments[matchIdx] = committedSeg;

      const committedAt = nowTimestamp();
      setScriptData((prev) => (prev ? { ...prev, segments: finalSegments, updatedAt: committedAt } : prev));
      setAudioGenerated(true);
      if (seriesId && episodeId) {
        saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: finalSegments, updatedAt: committedAt });
        persistSegmentsInBackground(finalSegments, committedAt, '[useAudioDubbing] Failed to persist clip speed update:');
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
    const editedAt = nowTimestamp();
    setScriptData((prev) => (prev ? { ...prev, segments: newSegments, updatedAt: editedAt } : prev));
    invalidateRendered();

    if (!autoRegen && seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: newSegments, updatedAt: editedAt });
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

      if (options.persist !== false && Boolean(seriesId && episodeId)) {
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
      targetSeg, segIdx, normalizedSpeed, numericSpeed, customFlag: true, autoRegen, targetVoiceId, currentKhmerText,
    });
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

  const applyAutoFitServerResponse = ({ res, currentScript, localRes, targetSeg, segIdx, updatedAt }) => {
    const merged = mergeSingleClipAutoFitResponse({
      latestScript: scriptDataRef.current,
      updatedAt,
      localSegments: localRes.segments,
      responseSegments: res.segments,
      targetSeg,
      segIdx,
      fallbackFittedSegment: localRes.fittedSegment,
    });
    const syncedAt = nowTimestamp();
    scriptDataRef.current = { ...(scriptDataRef.current || currentScript), segments: merged.mergedSegments, updatedAt: syncedAt };
    setScriptData((prev) => (prev ? { ...prev, segments: merged.mergedSegments, updatedAt: syncedAt } : prev));
    if (res.reviewNeeded) {
      setAudioGenerated(false);
      setAudioOutdated(true);
      setFullAudioUrl(null);
      setFullAudioPath(null);
    } else if (!merged.hasConcurrentEdit && res.fullAudioUrl) {
      setAudioGenerated(true);
      setFullAudioUrl(res.fullAudioUrl);
      setAudioOutdated(false);
    } else if (merged.markAudioOutdated) {
      setAudioOutdated(true);
    }
    saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: merged.mergedSegments, updatedAt: syncedAt });
    if (merged.needsRepersist) {
      persistSegmentsInBackground(
        merged.mergedSegments,
        syncedAt,
        '[useAudioDubbing] Failed to re-persist concurrent edits after Auto-Fit:'
      );
    }
    return merged.returnedSegment;
  };

  const syncSingleClipAutoFitWithServer = async ({ currentScript, localRes, targetSeg, segIdx, totalDuration, requestScope, updatedAt }) => {
    try {
      const res = await autoFitSpeechSpeedApi({
        seriesId,
        episodeId,
        maxSpeed: 1.25,
        targetSegmentIds: [String(targetSeg.id ?? segIdx)],
        segments: localRes.segments,
        totalDuration,
      });
      if (isStaleRegenScope(activeRegenScopeRef, requestScope)) return localRes.fittedSegment;
      if (hasValidAutoFitSegments(res, localRes.segments.length)) {
        return applyAutoFitServerResponse({ res, currentScript, localRes, targetSeg, segIdx, updatedAt });
      }
    } catch (err) {
      console.warn('[useAudioDubbing] Single-clip Auto-Fit persist notice:', err?.message || err);
    }
    return localRes.fittedSegment;
  };

  const handleAutoFitSegment = async (segIdOrIndex, targetIndex = null) => {
    const currentScript = scriptDataRef.current || scriptData;
    const currentSegments = currentScript?.segments;
    if (!Array.isArray(currentSegments) || currentSegments.length === 0) return null;
    const segIdx = resolveSegmentIndex(currentSegments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return null;

    const targetSeg = currentSegments[segIdx];
    const totalDuration = resolveAutoFitTotalDuration({
      videoRef, duration, videoMetadata, selectedVideo, activeEpisode, activeSeries, episodeId, scriptData: currentScript,
    });
    if (seriesId && episodeId) {
      // Even an unchanged estimate needs a decoded measurement. Keep editor state intact until the server responds.
      return syncSingleClipAutoFitWithServer({
        currentScript, localRes: { segments: currentSegments, fittedSegment: targetSeg }, targetSeg, segIdx,
        totalDuration, requestScope: regenScope, updatedAt: currentScript.updatedAt,
      });
    }
    const localRes = computeSingleClipAutoFitLocally(currentSegments, segIdx, { maxSpeed: 1.25, totalDuration });
    if (!localRes.changed || !localRes.fittedSegment) return null;

    const updatedAt = nowTimestamp();
    scriptDataRef.current = { ...currentScript, segments: localRes.segments, updatedAt };
    setScriptData((prev) => (prev ? { ...prev, segments: localRes.segments, updatedAt } : prev));
    invalidateRendered();
    setAudioGenerated(true);
    setFullAudioUrl(null);
    setFullAudioPath(null);
    setAudioOutdated(true);

    return localRes.fittedSegment;
  };

  return {
    handleUpdateSegmentSpeed,
    handleAutoFitSegment,
    handleUpdateVoiceSettings,
  };
}
