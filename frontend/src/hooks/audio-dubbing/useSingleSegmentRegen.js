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
} from './audioDubbingHelpers';
import { buildSingleRegenMergedSegment } from './ttsBatchHelpers';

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

function createSingleRegenGuards({ baseSeg, segIdx, regenScope, activeRegenScopeRef, segmentRegenSeqRef, voiceSwitchQueueRef }) {
  const segKey = String(baseSeg?.id ?? segIdx);
  const currentSeq = (segmentRegenSeqRef.current[segKey] || 0) + 1;
  segmentRegenSeqRef.current[segKey] = currentSeq;
  voiceSwitchQueueRef.current?.cancel(segKey);
  const isCurrent = () =>
    activeRegenScopeRef.current === regenScope && segmentRegenSeqRef.current[segKey] === currentSeq;
  const matchesSegment = (item, index) =>
    baseSeg.id != null ? String(item.id) === String(baseSeg.id) : index === segIdx;
  return { isCurrent, matchesSegment };
}

function resolveUserCustomSpeed(overrideSpeed, targetSeg) {
  return overrideSpeed !== null ? isCustomClipSpeed(overrideSpeed) : Boolean(targetSeg.userCustomSpeed);
}

function resolveCurrentScript(scriptDataRef, scriptData) {
  const currentScript = scriptDataRef.current || scriptData;
  return currentScript && Array.isArray(currentScript.segments) ? currentScript : null;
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
  const persistEditedDraftBeforeTts = (currentScript, targetSeg, textToUse, matchesSegment) => {
    const editedPatch = {
      khmer: textToUse,
      khmerText: textToUse,
      khmerTranslatedText: textToUse,
      audioOutdated: true,
      textStatus: 'text_updated',
      regenError: null,
    };
    scriptDataRef.current = {
      ...currentScript,
      segments: currentScript.segments.map((s, i) => (matchesSegment(s, i) ? { ...targetSeg, ...editedPatch } : s)),
    };
    setScriptData((prev) =>
      prev?.segments
        ? { ...prev, segments: prev.segments.map((s, i) => (matchesSegment(s, i) ? { ...s, ...editedPatch } : s)), updatedAt: Date.now() }
        : prev
    );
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
    const currentScript = resolveCurrentScript(scriptDataRef, scriptData);
    if (!currentScript) return null;
    const segIdx = resolveSegmentIndex(currentScript.segments, segId, targetIndex);
    if (segIdx === -1) return null;

    const baseSeg = currentScript.segments[segIdx];
    const textToUse = resolveCandidateText(baseSeg, overrideText);
    if (!textToUse) {
      handleEmptyTextGuard(baseSeg, segIdx);
      return null;
    }

    const { isCurrent, matchesSegment } = createSingleRegenGuards({
      baseSeg, segIdx, regenScope, activeRegenScopeRef, segmentRegenSeqRef, voiceSwitchQueueRef,
    });

    const targetSeg = { ...baseSeg, khmer: textToUse, khmerText: textToUse, khmerTranslatedText: textToUse };
    const beforeText = readSegmentDraftText(baseSeg);
    if (beforeText !== textToUse) {
      persistEditedDraftBeforeTts(currentScript, targetSeg, textToUse, matchesSegment);
    }

    const targetVoiceId = resolveSegmentVoiceId(targetSeg);
    const activeSpeed = resolveRegenSpeed(targetSeg, overrideSpeed, voiceSettings);
    const dramaName = getProjectName();
    const videoId = getVideoId();
    const userCustomSpeed = resolveUserCustomSpeed(overrideSpeed, targetSeg);

    try {
      const generate = () =>
        generateSingleSegmentAudio(targetSeg, {
          speed: activeSpeed,
          userCustomSpeed,
          voiceId: targetVoiceId,
          forceRegen: false,
          preserveTrim: true,
          interactive: true,
          projectName: dramaName,
          videoId,
          episodeId,
          seriesId,
        });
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

      const merged = buildSingleRegenMergedSegment({
        baseSeg,
        targetSeg,
        currentItem,
        updatedSeg: preserveReturnedAudioEnd(updatedSeg),
        targetVoiceId,
        activeSpeed,
        overrideSpeed,
        textToUse,
      });
      commitRegeneratedSegment({ merged, matchesSegment, isCurrent, dramaName, videoId });
      return merged;
    } catch (err) {
      if (!isCurrent()) return { cancelled: true };
      console.error('Failed to regenerate single segment:', err);
      markRegenSegmentError(matchesSegment, isCurrent, err);
      return null;
    }
  };

  const preserveReturnedAudioEnd = (updatedSeg) =>
    typeof updatedSeg.audioEndSec === 'number'
      ? { ...updatedSeg, audioEndSec: updatedSeg.audioEndSec }
      : updatedSeg;

  const commitRegeneratedSegment = ({ merged, matchesSegment, isCurrent, dramaName, videoId }) => {
    setScriptData((prev) => {
      if (!prev?.segments || !isCurrent()) return prev;
      const idx = prev.segments.findIndex(matchesSegment);
      if (idx === -1) return prev;
      const nextSegs = [...prev.segments];
      nextSegs[idx] = { ...nextSegs[idx], ...merged };
      return { ...prev, segments: nextSegs, updatedAt: Date.now() };
    });
    setAudioGenerated(true);
    invalidateRendered();

    const allUpdatedSegments = (scriptDataRef.current?.segments || []).map((s, i) => (matchesSegment(s, i) ? merged : s));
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
