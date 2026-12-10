import {
  generateSingleSegmentAudio,
  syncTimelineAudioApi,
  retranslateSegmentApi,
} from '../../services/api';
import { splitKhmerTextIntoHalves, cleanKhmerText } from '../../utils/khmerTextSplitter';
import {
  firstTruthy,
  resolveSegmentIndex,
  replaceCacheBuster,
  persistSegmentPatchReliably,
} from './audioDubbingHelpers';
import { saveTimelineOperationToLocalStorage } from '../../utils/projectStorage';
import {
  buildTextRegenMergedSegment,
  buildSplitSegmentPair,
  buildTranslatedSegment,
  resolveTranslateDurationSec,
} from './segmentTextHelpers';
import { resolveAutoFitVoiceSwitchWindow } from './voiceSwitchHelpers';
import { resolveVoiceSwitchSynthesisSettings, preserveFittedClipSlotBounds } from './voiceSwitchMetadata.js';

function pickBestTranslatedKhmerText(res) {
  if (!res || !Array.isArray(res.options) || res.options.length === 0) return '';
  const compactOpt =
    res.options.find((opt) => opt?.style === 'compact' || String(opt?.label || '').includes('ខ្លីចំអត្ថន័យ')) ||
    res.options[1] ||
    res.options[0];
  return cleanKhmerText(compactOpt?.text || res.options[0].text);
}

function buildOptimisticTextPatch(newText, autoRegen) {
  return {
    khmer: newText,
    khmerText: newText,
    khmerTranslatedText: newText,
    audioOutdated: true,
    textStatus: autoRegen ? 'generating' : 'text_updated',
  };
}

function isSegmentTextUnchanged(targetSeg, newText, autoRegen) {
  if (autoRegen) return false;
  const previousText = String(firstTruthy(targetSeg.khmer, targetSeg.khmerText, targetSeg.khmerTranslatedText) ?? '');
  return previousText === String(newText ?? '');
}

function bumpTextSeq(seqMap, targetSeg, segIdx) {
  const segKey = String(targetSeg?.id ?? segIdx);
  const currentSeq = (seqMap[segKey] || 0) + 1;
  seqMap[segKey] = currentSeq;
  return { segKey, currentSeq };
}

export function useSegmentTextAndSplit({
  scriptData,
  setScriptData,
  scriptDataRef,
  voiceSettings,
  setSelectedSegmentId,
  seriesId,
  episodeId,
  fullAudioUrl,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioUrl,
  setFullAudioPath,
  invalidateRendered,
  segmentRegenSeqRef,
  activeTtsEpisodeRef,
  getProjectName,
  getVideoId,
}) {
  const triggerMasterAudioResync = (segments, dramaName, videoId, stillOutdated) => {
    const hasPlayableAudio = segments.some((s) => s.audioFile || s.audioPath || s.audioUrl);
    if (!hasPlayableAudio) return;
    syncTimelineAudioApi(segments, dramaName, videoId, episodeId, seriesId)
      .then((syncRes) => {
        if (episodeId && activeTtsEpisodeRef.current !== episodeId) return;
        if (!syncRes?.fullAudioUrl) return;
        setFullAudioUrl(replaceCacheBuster(syncRes.fullAudioUrl));
        setFullAudioPath(syncRes.fullAudioPath);
        setAudioGenerated(true);
        setAudioOutdated(stillOutdated);
      })
      .catch((syncErr) => {
        console.warn('Auto re-sync timeline audio notice:', syncErr?.message || syncErr);
      });
  };

  const runTextAutoRegen = async ({
    currentScript,
    targetSeg,
    updatedSeg,
    segIdx,
    segIdOrIndex,
    targetIndex,
    segKey,
    currentSeq,
    newText,
    cleanText,
  }) => {
    const dramaName = getProjectName();
    const videoId = getVideoId();
    const fallbackVoice = updatedSeg.speakerGender === 'FEMALE' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
    const targetVoiceId = updatedSeg.voiceId || fallbackVoice;
    const synthSettings = resolveVoiceSwitchSynthesisSettings(targetSeg, voiceSettings);
    const activeSpeed = synthSettings.activeSpeed;
    const wasAutoFitted = Boolean(synthSettings.wasAutoFitted && !synthSettings.isManualSpeed);
    const fitWindow = wasAutoFitted ? resolveAutoFitVoiceSwitchWindow(currentScript.segments, segIdx) : null;

    try {
      console.log(`🎙️ [Auto-Regen] Generating audio for segment #${segKey} ("${cleanText}")...`);
      const regenerated = await generateSingleSegmentAudio(
        {
          ...updatedSeg,
          ...(fitWindow ? { availableSlotDuration: fitWindow.availableSlotDuration } : {}),
          projectName: dramaName,
          videoId,
          seriesId,
          episodeId,
        },
        {
          speed: activeSpeed,
          userCustomSpeed: synthSettings.isManualSpeed,
          autoStretch: wasAutoFitted,
          ...(wasAutoFitted ? { maxSpeed: synthSettings.maxAutoFitSpeed } : {}),
          voiceId: targetVoiceId,
          projectName: dramaName,
          videoId,
          seriesId,
          episodeId,
          forceRegen: true,
        }
      );
      if (segmentRegenSeqRef.current[segKey] !== currentSeq) {
        console.log(`[Auto-Regen] Discarding stale audio response for segment #${segKey} (seq mismatch ${currentSeq} vs ${segmentRegenSeqRef.current[segKey]})`);
        return null;
      }

      const currentItem = (scriptData?.segments && currentScript.segments[segIdx]) || targetSeg;
      const rawMerged = buildTextRegenMergedSegment({
        targetSeg,
        currentItem,
        regenerated,
        newText,
        cleanText,
        targetVoiceId,
        activeSpeed,
      });
      const merged = preserveFittedClipSlotBounds(rawMerged, fitWindow, wasAutoFitted);

      setScriptData((prev) => {
        if (!prev?.segments) return prev;
        const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex);
        if (idx === -1) return prev;
        const nextSegs = [...prev.segments];
        nextSegs[idx] = { ...nextSegs[idx], ...merged };
        return { ...prev, segments: nextSegs, updatedAt: Date.now() };
      });
      setAudioGenerated(true);
      invalidateRendered();

      const allUpdatedSegments = (scriptData?.segments || []).map((s, i) =>
        s.id === segIdOrIndex || i === segIdx || String(s.id) === String(segIdOrIndex) ? merged : s
      );
      if (seriesId && episodeId) {
        const syncedAt = Date.now();
        saveTimelineOperationToLocalStorage(seriesId, episodeId, {
          segments: allUpdatedSegments,
          updatedAt: syncedAt,
          invalidateMaster: true,
        });
        if (merged?.autoFitted || merged?.autoStretch) {
          persistSegmentPatchReliably({
            seriesId,
            episodeId,
            seg: merged,
            segIdx,
            patch: {
              speed: merged.speed,
              appliedSpeed: merged.appliedSpeed,
              audioFileSpeed: merged.audioFileSpeed,
              baseAudioDurationSec: merged.baseAudioDurationSec,
              naturalAudioDuration: merged.naturalAudioDuration,
              audioDurationSec: merged.audioDurationSec,
              audioDuration: merged.audioDuration,
              finalAudioDuration: merged.finalAudioDuration,
              audioStartSec: merged.audioStartSec,
              audioEndSec: merged.audioEndSec,
              autoStretch: Boolean(merged.autoStretch),
              autoFitted: Boolean(merged.autoFitted),
              autoStretched: Boolean(merged.autoStretched),
            },
            updatedAt: syncedAt,
            contextLabel: 'TextRegen:AutoFit',
            setScriptData,
            scriptDataRef,
          });
        }
      }
      const stillOutdated = allUpdatedSegments.some((s) => s.audioOutdated);
      triggerMasterAudioResync(allUpdatedSegments, dramaName, videoId, stillOutdated);
      setAudioOutdated(stillOutdated || Boolean(fullAudioUrl));
      return merged;
    } catch (err) {
      console.warn('Auto-regen text speech error:', err);
      setScriptData((prev) => {
        if (!prev?.segments) return prev;
        const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, null);
        if (idx === -1) return prev;
        const nextSegs = [...prev.segments];
        nextSegs[idx] = { ...nextSegs[idx], audioOutdated: true, textStatus: 'error', regenError: err.message };
        return { ...prev, segments: nextSegs, updatedAt: Date.now() };
      });
      return null;
    }
  };

  const commitOptimisticTextEdit = (currentScript, segIdx, segIdOrIndex, targetIndex, updatedSeg, textPatch) => {
    scriptDataRef.current = {
      ...currentScript,
      segments: currentScript.segments.map((s, i) => (i === segIdx ? updatedSeg : s)),
    };
    setScriptData((prev) => {
      if (!prev?.segments) return prev;
      const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex);
      if (idx === -1) return prev;
      const nextSegs = [...prev.segments];
      nextSegs[idx] = { ...nextSegs[idx], ...textPatch };
      return { ...prev, segments: nextSegs, updatedAt: Date.now() };
    });
    invalidateRendered();
  };

  // Update an individual segment's Khmer subtitle text with optional auto-regeneration
  const handleUpdateSegmentText = async (segIdOrIndex, newText, autoRegen = false, targetIndex = null) => {
    const currentScript = scriptDataRef.current || scriptData;
    if (!currentScript?.segments) return null;
    const segIdx = resolveSegmentIndex(currentScript.segments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return null;

    const targetSeg = currentScript.segments[segIdx];
    const cleanText = String(newText || '').trim();
    if (isSegmentTextUnchanged(targetSeg, newText, autoRegen)) return targetSeg;

    const { segKey, currentSeq } = bumpTextSeq(segmentRegenSeqRef.current, targetSeg, segIdx);
    const textPatch = buildOptimisticTextPatch(newText, autoRegen);
    const updatedSeg = { ...targetSeg, ...textPatch };
    commitOptimisticTextEdit(currentScript, segIdx, segIdOrIndex, targetIndex, updatedSeg, textPatch);
    if (!autoRegen || !cleanText) return updatedSeg;

    return runTextAutoRegen({
      currentScript, targetSeg, updatedSeg, segIdx, segIdOrIndex, targetIndex, segKey, currentSeq, newText, cleanText,
    });
  };

  // Split a long segment into two consecutive segments (e.g. 10-18 words each)
  const handleSplitSegment = async (segIdOrIndex, targetIndex = null) => {
    if (!scriptData?.segments) return null;
    const segIdx = resolveSegmentIndex(scriptData.segments, segIdOrIndex, targetIndex);
    if (segIdx === -1) return null;

    const targetSeg = scriptData.segments[segIdx];
    const [part1, part2] = splitKhmerTextIntoHalves((targetSeg.khmer || '').trim());
    if (!part2) {
      alert('ឃ្លានេះខ្លីល្មមហើយ មិនចាំបាច់ពុះទៀតទេ!');
      return null;
    }

    const { seg1, seg2, uid2 } = buildSplitSegmentPair(targetSeg, segIdx, part1, part2);
    const newSegments = [...scriptData.segments];
    newSegments.splice(segIdx, 1, seg1, seg2);
    const reindexed = newSegments.map((sItem, idx) => ({ ...sItem, id: idx + 1, segmentId: idx + 1 }));

    setScriptData((prev) => (prev ? { ...prev, segments: reindexed, updatedAt: Date.now() } : prev));
    invalidateRendered();
    if (setSelectedSegmentId) setSelectedSegmentId(uid2);

    const fallbackVoice = targetSeg.speakerGender === 'FEMALE' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
    const targetVoiceId = targetSeg.voiceId || fallbackVoice;
    const activeSpeed = targetSeg.userCustomSpeed ? targetSeg.speed : (voiceSettings.speed || 'normal');

    try {
      const [res1, res2] = await Promise.all([
        generateSingleSegmentAudio(seg1, { speed: activeSpeed, voiceId: targetVoiceId, forceRegen: true })
          .catch((e) => { console.warn('[SplitSegment] Part 1 TTS notice:', e?.message || e); return null; }),
        generateSingleSegmentAudio(seg2, { speed: activeSpeed, voiceId: targetVoiceId, forceRegen: true })
          .catch((e) => { console.warn('[SplitSegment] Part 2 TTS notice:', e?.message || e); return null; }),
      ]);
      const finalSegments = [...reindexed];
      if (res1) finalSegments[segIdx] = { ...finalSegments[segIdx], ...res1, audioOutdated: false };
      if (res2) finalSegments[segIdx + 1] = { ...finalSegments[segIdx + 1], ...res2, audioOutdated: false };

      setScriptData((prev) => (prev ? { ...prev, segments: finalSegments, updatedAt: Date.now() } : prev));
      setAudioGenerated(true);
      const stillOutdated = finalSegments.some((segment) => segment.audioOutdated);
      setAudioOutdated(true);
      triggerMasterAudioResync(finalSegments, getProjectName(), getVideoId(), stillOutdated);
    } catch (err) {
      console.warn('Auto-regen split segments error:', err);
    }
    return reindexed;
  };

  // ✨ One-Click AI Translation Remedy for Missing-Text Segments
  const handleTranslateSingleSegment = async (segIdOrIndex, targetIndex = null) => {
    if (!scriptData?.segments) return null;
    const segIdx = resolveSegmentIndex(scriptData.segments, segIdOrIndex, targetIndex, true);
    if (segIdx === -1) return null;

    const targetEpisodeId = episodeId;
    const targetSeg = scriptData.segments[segIdx];
    const segLabel = targetSeg.id || segIdx + 1;
    const textToTranslate = String(
      firstTruthy(
        targetSeg.chineseText,
        targetSeg.originalChineseText,
        targetSeg.originalText,
        targetSeg.original,
        targetSeg.chinese
      ) || ''
    ).trim();
    if (!textToTranslate) {
      alert(`Segment #${segLabel} មិនមានអត្ថបទចិនដើមសម្រាប់បកប្រែទេ!`);
      return null;
    }

    try {
      console.log(`[Translate Segment] Retranslating segment #${segLabel} ("${textToTranslate}")...`);
      const res = await retranslateSegmentApi(textToTranslate, {
        speaker: targetSeg.speaker,
        gender: firstTruthy(targetSeg.voiceGender, targetSeg.speakerGender, targetSeg.gender),
        durationSec: resolveTranslateDurationSec(targetSeg),
      });
      if (targetEpisodeId && targetEpisodeId !== activeTtsEpisodeRef.current) return null;

      const bestText = pickBestTranslatedKhmerText(res);
      if (!bestText) return null;

      const updated = buildTranslatedSegment(targetSeg, bestText);
      const nextScriptUpdatedAt = Date.now();
      setScriptData((prev) => {
        if (!prev?.segments) return prev;
        const liveIdx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex, true);
        if (liveIdx === -1) return prev;
        const nextSegs = [...prev.segments];
        nextSegs[liveIdx] = buildTranslatedSegment(prev.segments[liveIdx], bestText);
        return { ...prev, segments: nextSegs, updatedAt: nextScriptUpdatedAt };
      });
      setAudioOutdated(true);
      invalidateRendered(targetEpisodeId);
      return updated;
    } catch (err) {
      console.error('[Translate Segment] Failed:', err);
      alert(`បរាជ័យក្នុងការបកប្រែឃ្លា #${segLabel}: ${err.message}`);
    }
    return null;
  };

  return {
    handleUpdateSegmentText,
    handleSplitSegment,
    handleTranslateSingleSegment,
  };
}
