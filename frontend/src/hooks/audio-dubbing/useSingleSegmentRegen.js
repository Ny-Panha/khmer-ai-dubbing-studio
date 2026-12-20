import { useRef, useEffect } from 'react';
import {
  generateSingleSegmentAudio,
  syncTimelineAudioApi,
} from '../../services/api';
import {
  retryEditedClipTts,
  isCustomClipSpeed,
  firstTruthy,
  resolveSegmentIndex,
  resolveSegmentVoiceId,
  replaceCacheBuster,
  persistSegmentPatchReliably,
} from './audioDubbingHelpers';
import { saveTimelineOperationToLocalStorage } from '../../utils/projectStorage';
import { buildSingleRegenMergedSegment } from './ttsBatchHelpers';
import { findSharedAudioFiles, resolveAutoFitVoiceSwitchWindow } from './voiceSwitchHelpers';
import { resolveVoiceSwitchSynthesisSettings, preserveFittedClipSlotBounds } from './voiceSwitchMetadata.js';
import { buildAlignedAcknowledgmentTextPatch } from '../../utils/translationQuality';
import { resolveMediaUrl } from '../../utils/mediaUrls';

function focusInspectorKhmerTextarea() {
  setTimeout(() => {
    const el =
      document.getElementById('inspector-khmer-textarea') ||
      document.querySelector('textarea[placeholder*="ភាសាខ្មែរ"]');
    if (el) {
      el.focus();
      el.select?.();
    }
  }, 60);
}

function resolveCandidateText(baseSeg, overrideText) {
  const rawCandidate = typeof overrideText === 'string'
    ? overrideText
    : (firstTruthy(baseSeg.khmer, baseSeg.khmerText, baseSeg.khmerTranslatedText) || '');
  return typeof rawCandidate === 'string' ? rawCandidate.trim() : '';
}

function readSegmentDraftText(seg) {
  return String(firstTruthy(seg?.khmer, seg?.khmerText, seg?.khmerTranslatedText) || '').trim();
}

function resolveRegenSpeed(targetSeg, overrideSpeed, voiceSettings) {
  if (overrideSpeed !== null) return overrideSpeed;
  return targetSeg.userCustomSpeed ? targetSeg.speed : (voiceSettings.speed || 'normal');
}

function resolveValidCurrentItem(segments, matchesSegment, beforeText, textToUse, updatedSeg) {
  const currentItem = segments?.find(matchesSegment);
  if (!currentItem) return null;
  const currentText = readSegmentDraftText(currentItem);
  if (currentText !== beforeText && currentText !== textToUse) return null;
  if (!firstTruthy(updatedSeg.audioUrl, updatedSeg.audioPath, updatedSeg.audioFile)) return null;
  return currentItem;
}

function createSingleRegenGuards({
  baseSeg,
  segIdx,
  regenScope,
  activeRegenScopeRef,
  segmentRegenSeqRef,
  voiceSwitchQueueRef,
  segmentRegenAbortRef,
}) {
  const segKey = String(baseSeg?.id ?? segIdx);
  const currentSeq = (segmentRegenSeqRef.current[segKey] || 0) + 1;
  segmentRegenSeqRef.current[segKey] = currentSeq;
  voiceSwitchQueueRef.current?.cancel(segKey);

  // Cancel any prior in-flight regen request on this segment so rapid clicks never queue duplicates.
  segmentRegenAbortRef.current[segKey]?.abort();
  const abortController = new AbortController();
  segmentRegenAbortRef.current[segKey] = abortController;

  const isCurrent = () =>
    activeRegenScopeRef.current === regenScope &&
    segmentRegenSeqRef.current[segKey] === currentSeq &&
    !abortController.signal.aborted;
  const matchesSegment = (item, index) =>
    baseSeg.id != null ? String(item.id) === String(baseSeg.id) : index === segIdx;
  const releaseAbortController = () => {
    if (segmentRegenAbortRef.current[segKey] === abortController) {
      delete segmentRegenAbortRef.current[segKey];
    }
  };
  return { segKey, abortController, isCurrent, matchesSegment, releaseAbortController };
}

function resolveUserCustomSpeed(overrideSpeed, targetSeg) {
  return overrideSpeed !== null ? isCustomClipSpeed(overrideSpeed) : Boolean(targetSeg.userCustomSpeed);
}

function resolveCurrentScript(scriptDataRef, scriptData) {
  const currentScript = scriptDataRef.current || scriptData;
  return currentScript && Array.isArray(currentScript.segments) ? currentScript : null;
}

function resolveTargetSegmentEntry(scriptDataRef, scriptData, segId, targetIndex) {
  const currentScript = resolveCurrentScript(scriptDataRef, scriptData);
  if (!currentScript) return null;
  const segIdx = resolveSegmentIndex(currentScript.segments, segId, targetIndex);
  if (segIdx === -1) return null;
  return { currentScript, segIdx, baseSeg: currentScript.segments[segIdx] };
}

function isAbortOrSupersededError(err, abortController) {
  return Boolean(
    abortController?.signal?.aborted ||
    err?.code === 'TTS_CANCELLED' ||
    err?.name === 'AbortError'
  );
}

function notifySegmentAudioHotSwap({ seriesId, episodeId, oldAudioUrl, merged }) {
  if (typeof window === 'undefined' || !merged?.audioUrl) return;
  try {
    window.dispatchEvent(new CustomEvent('segment-audio-updated', {
      detail: {
        seriesId,
        episodeId,
        segmentId: merged.id,
        segmentUid: merged._uid,
        oldAudioUrl: oldAudioUrl ? resolveMediaUrl(oldAudioUrl) : null,
        newAudioUrl: resolveMediaUrl(merged.audioUrl),
        audioStartSec: merged.audioStartSec ?? merged.startSec ?? 0,
        segment: merged,
      },
    }));
  } catch (_err) {
    // Non-fatal custom event notification guard
  }
}

export function useSingleSegmentRegen({
  scriptData,
  setScriptData,
  scriptDataRef,
  voiceSettings,
  setSelectedSegmentId,
  seriesId,
  episodeId,
  regenScope,
  activeRegenScopeRef,
  segmentRegenSeqRef,
  voiceSwitchQueueRef,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioPath,
  setFullAudioUrl,
  invalidateRendered,
  getProjectName,
  getVideoId,
}) {
  const segmentRegenAbortRef = useRef({});

  useEffect(() => {
    const abortMapRef = segmentRegenAbortRef;
    return () => {
      Object.values(abortMapRef.current).forEach((controller) => controller.abort());
      abortMapRef.current = {};
    };
  }, [regenScope]);

  const persistEditedDraftBeforeTts = (currentScript, targetSeg, segIdx, textToUse, matchesSegment, isCurrent) => {
    const editedAt = Math.max(Date.now(), Number(currentScript?.updatedAt || 0) + 1);
    const editedPatch = {
      khmer: textToUse,
      khmerText: textToUse,
      khmerTranslatedText: textToUse,
      textKh: textToUse,
      manualTextOverride: true,
      audioOutdated: true,
      textStatus: 'text_updated',
      regenError: null,
    };
    const nextSegments = currentScript.segments.map((s, i) => (matchesSegment(s, i) ? { ...targetSeg, ...editedPatch } : s));
    scriptDataRef.current = {
      ...currentScript,
      segments: nextSegments,
      updatedAt: editedAt,
    };
    setScriptData((prev) =>
      prev?.segments
        ? { ...prev, segments: prev.segments.map((s, i) => (matchesSegment(s, i) ? { ...s, ...editedPatch } : s)), updatedAt: editedAt }
        : prev
    );
    if (seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, {
        segments: nextSegments,
        updatedAt: editedAt,
        invalidateMaster: false,
      });
      persistSegmentPatchReliably({
        seriesId,
        episodeId,
        seg: { ...targetSeg, ...editedPatch },
        segIdx,
        patch: editedPatch,
        updatedAt: editedAt,
        contextLabel: 'SingleRegen:DraftText',
        setScriptData,
        scriptDataRef,
        isScopeCurrent: isCurrent,
      });
    }
    setAudioOutdated(true);
    invalidateRendered();
  };

  const markRegenSegmentError = (matchesSegment, isCurrent, err) => {
    setScriptData((prev) => {
      if (!prev?.segments || !isCurrent()) return prev;
      const idx = prev.segments.findIndex(matchesSegment);
      if (idx === -1) return prev;
      const nextSegs = [...prev.segments];
      nextSegs[idx] = { ...nextSegs[idx], audioOutdated: true, textStatus: 'error', regenError: err.message };
      return { ...prev, segments: nextSegs, updatedAt: Date.now() };
    });
  };

  const handleEmptyTextGuard = (baseSeg, segIdx) => {
    const segNum = firstTruthy(baseSeg.index, baseSeg.episodeNumber) || segIdx + 1;
    const emptyMsg = `Segment #${segNum} គ្មានអត្ថបទខ្មែរទេ — សូមបកប្រែ ឬវាយអត្ថបទសិន`;
    console.warn(`[TTS Guard] ${emptyMsg}`);
    alert(emptyMsg);
    if (setSelectedSegmentId) setSelectedSegmentId(baseSeg.id ?? segIdx);
    focusInspectorKhmerTextarea();
  };

  // Regenerate Audio for a Single Segment
  const handleRegenerateSingleSegment = async (segId, overrideSpeed = null, targetIndex = null, overrideText = null, onCooldown = () => {}) => {
    const targetEntry = resolveTargetSegmentEntry(scriptDataRef, scriptData, segId, targetIndex);
    if (!targetEntry) return null;
    const { currentScript, segIdx, baseSeg } = targetEntry;
    const rawCandidateText = resolveCandidateText(baseSeg, overrideText);
    const resolvedVoiceForAck = resolveSegmentVoiceId(baseSeg);
    const ackTargetGender = String(resolvedVoiceForAck || '').toLowerCase().includes('sreymom') ? 'female' : 'male';
    const alignedAckPatch = overrideText === null
      ? buildAlignedAcknowledgmentTextPatch(baseSeg, ackTargetGender)
      : null;
    const textToUse = alignedAckPatch?.khmerText || rawCandidateText;
    if (!textToUse) {
      handleEmptyTextGuard(baseSeg, segIdx);
      return null;
    }

    const { abortController, isCurrent, matchesSegment, releaseAbortController } = createSingleRegenGuards({
      baseSeg,
      segIdx,
      regenScope,
      activeRegenScopeRef,
      segmentRegenSeqRef,
      voiceSwitchQueueRef,
      segmentRegenAbortRef,
    });

    const targetSeg = { ...baseSeg, khmer: textToUse, khmerText: textToUse, khmerTranslatedText: textToUse, textKh: textToUse };
    const beforeText = readSegmentDraftText(baseSeg);
    if (beforeText !== textToUse) {
      persistEditedDraftBeforeTts(currentScript, targetSeg, segIdx, textToUse, matchesSegment, isCurrent);
    }

    const targetVoiceId = resolveSegmentVoiceId(targetSeg);
    const regenSynth = overrideSpeed === null
      ? resolveVoiceSwitchSynthesisSettings(baseSeg, voiceSettings)
      : null;
    const activeSpeed = overrideSpeed !== null
      ? resolveRegenSpeed(targetSeg, overrideSpeed, voiceSettings)
      : regenSynth.activeSpeed;
    const wasAutoFitted = Boolean(regenSynth?.wasAutoFitted && !regenSynth?.isManualSpeed);
    const fitWindow = wasAutoFitted ? resolveAutoFitVoiceSwitchWindow(currentScript.segments, segIdx) : null;
    const dramaName = getProjectName();
    const videoId = getVideoId();
    const userCustomSpeed = resolveUserCustomSpeed(overrideSpeed, targetSeg);
    const sharedAudioFiles = findSharedAudioFiles(currentScript.segments, baseSeg, segIdx);

    try {
      const generate = () =>
        generateSingleSegmentAudio(
          fitWindow ? { ...targetSeg, availableSlotDuration: fitWindow.availableSlotDuration } : targetSeg,
          {
            speed: activeSpeed,
            userCustomSpeed,
            autoStretch: wasAutoFitted,
            ...(wasAutoFitted ? { maxSpeed: regenSynth.maxAutoFitSpeed } : {}),
            voiceId: targetVoiceId,
            forceRegen: false,
            preserveTrim: false,
            interactive: true,
            skipPeerDiskScan: true,
            sharedAudioFiles,
            signal: abortController.signal,
            projectName: dramaName,
            videoId,
            episodeId,
            seriesId,
          }
        );
      const hasMatchingDraft = () =>
        scriptDataRef.current?.segments?.some((s, i) => matchesSegment(s, i) && readSegmentDraftText(s) === textToUse);
      const updatedSeg = await retryEditedClipTts(generate, {
        isCurrent: () => isCurrent() && hasMatchingDraft(),
        onCooldown,
      });
      if (!updatedSeg || !isCurrent()) return { cancelled: true };

      const liveSegs = scriptDataRef.current ? scriptDataRef.current.segments : null;
      const currentItem = resolveValidCurrentItem(liveSegs, matchesSegment, beforeText, textToUse, updatedSeg);
      if (!currentItem) return null;

      return finalizeRegeneratedSegment({
        baseSeg, targetSeg, currentItem, updatedSeg, targetVoiceId, activeSpeed, overrideSpeed, textToUse,
        wasAutoFitted, fitWindow, matchesSegment, isCurrent, dramaName, videoId,
      });
    } catch (err) {
      if (!isCurrent()) return { cancelled: true };
      if (isAbortOrSupersededError(err, abortController)) return { cancelled: true };
      console.error('Failed to regenerate single segment:', err);
      markRegenSegmentError(matchesSegment, isCurrent, err);
      return null;
    } finally {
      releaseAbortController();
    }
  };

  const finalizeRegeneratedSegment = ({
    baseSeg, targetSeg, currentItem, updatedSeg, targetVoiceId, activeSpeed, overrideSpeed, textToUse,
    wasAutoFitted = false, fitWindow = null, matchesSegment, isCurrent, dramaName, videoId,
  }) => {
    const rawMerged = buildSingleRegenMergedSegment({
      baseSeg,
      targetSeg,
      currentItem,
      updatedSeg: preserveReturnedAudioEnd(updatedSeg),
      targetVoiceId,
      activeSpeed,
      overrideSpeed,
      textToUse,
    });
    const merged = preserveFittedClipSlotBounds(rawMerged, fitWindow, wasAutoFitted);
    const hotSwappedMerged = {
      ...merged,
      audioUrl: replaceCacheBuster(merged.audioUrl) || merged.audioUrl,
    };
    commitRegeneratedSegment({
      merged: hotSwappedMerged,
      oldAudioUrl: baseSeg.audioUrl,
      matchesSegment,
      isCurrent,
      dramaName,
      videoId,
    });
    return hotSwappedMerged;
  };

  const preserveReturnedAudioEnd = (updatedSeg) =>
    typeof updatedSeg.audioEndSec === 'number'
      ? { ...updatedSeg, audioEndSec: updatedSeg.audioEndSec }
      : updatedSeg;

  const commitRegeneratedSegment = ({ merged, oldAudioUrl, matchesSegment, isCurrent, dramaName, videoId }) => {
    const updatedAt = Date.now();
    const allUpdatedSegments = (scriptDataRef.current?.segments || []).map((s, i) =>
      matchesSegment(s, i) ? { ...s, ...merged } : s
    );
    if (scriptDataRef.current?.segments) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: allUpdatedSegments, updatedAt };
    }
    setScriptData((prev) => {
      if (!prev?.segments || !isCurrent()) return prev;
      const idx = prev.segments.findIndex(matchesSegment);
      if (idx === -1) return prev;
      const nextSegs = [...prev.segments];
      nextSegs[idx] = { ...nextSegs[idx], ...merged };
      return { ...prev, segments: nextSegs, updatedAt };
    });
    setAudioGenerated(true);
    invalidateRendered();

    // Immediately hot-swap clip audioUrl in WebAudio/HTMLAudio player cache without waiting for fullAudioUrl.
    notifySegmentAudioHotSwap({ seriesId, episodeId, oldAudioUrl, merged });

    if (seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, {
        segments: allUpdatedSegments,
        updatedAt,
        invalidateMaster: true,
      });
      if (merged?.autoFitted || merged?.autoStretch) {
        const segIdx = allUpdatedSegments.findIndex(matchesSegment);
        persistSegmentPatchReliably({
          seriesId,
          episodeId,
          seg: merged,
          segIdx: segIdx >= 0 ? segIdx : 0,
          patch: {
            speed: merged.speed,
            appliedSpeed: merged.appliedSpeed,
            audioFileSpeed: merged.audioFileSpeed,
            baseAudioDurationSec: merged.baseAudioDurationSec,
            naturalAudioDuration: merged.naturalAudioDuration,
            audioDurationSec: merged.audioDurationSec,
            audioDuration: merged.audioDuration,
            finalAudioDuration: merged.finalAudioDuration,
            audioFileDurationSec: merged.audioFileDurationSec,
            originalAudioDuration: merged.originalAudioDuration,
            rawAudioDur: merged.rawAudioDur,
            audioStartSec: merged.audioStartSec,
            audioEndSec: merged.audioEndSec,
            audioOffset: merged.audioOffset ?? 0,
            audioTrimmed: Boolean(merged.audioTrimmed),
            userTrimmed: Boolean(merged.userTrimmed),
            autoStretch: Boolean(merged.autoStretch),
            autoFitted: Boolean(merged.autoFitted),
            autoStretched: Boolean(merged.autoStretched),
          },
          updatedAt,
          contextLabel: 'SingleRegen:AutoFit',
          setScriptData,
          scriptDataRef,
          isScopeCurrent: isCurrent,
        });
      }
    }

    setFullAudioUrl(null);
    setFullAudioPath(null);
    if (!(seriesId && episodeId) && allUpdatedSegments.some((s) => s.audioFile || s.audioPath || s.audioUrl)) {
      syncTimelineAudioApi(allUpdatedSegments, dramaName, videoId, episodeId, seriesId)
        .then((syncRes) => {
          if (!isCurrent() || !syncRes?.fullAudioUrl) return;
          setFullAudioUrl(replaceCacheBuster(syncRes.fullAudioUrl));
          setFullAudioPath(syncRes.fullAudioPath);
          setAudioGenerated(true);
        })
        .catch((syncErr) => console.warn('Auto re-sync timeline audio notice:', syncErr.message));
    }
    setAudioOutdated(allUpdatedSegments.some((s) => s.audioOutdated));
  };
  // Update Voice Settings boundary marker for single-segment regen tests

  return {
    handleRegenerateSingleSegment,
  };
}
