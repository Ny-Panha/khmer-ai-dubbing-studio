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
  safePersistTimelineUpdate,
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
import { isGrandparentSpeakerLabel } from '../../utils/pronounUtils';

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
    textKh: newText,
    manualTextOverride: true,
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

      const liveSegments = scriptDataRef.current?.segments || scriptData?.segments || [];
      const liveIdx = resolveSegmentIndex(liveSegments, segIdOrIndex, targetIndex);
      const currentItem = (liveIdx !== -1 ? liveSegments[liveIdx] : currentScript.segments[segIdx]) || targetSeg;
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
      const syncedAt = Math.max(Date.now(), Number(scriptDataRef.current?.updatedAt || 0) + 1);
      const allUpdatedSegments = liveSegments.map((s, i) =>
        (liveIdx !== -1 ? i === liveIdx : (s.id === segIdOrIndex || i === segIdx || String(s.id) === String(segIdOrIndex)))
          ? { ...s, ...merged }
          : s
      );
      if (scriptDataRef.current?.segments) {
        scriptDataRef.current = { ...scriptDataRef.current, segments: allUpdatedSegments, updatedAt: syncedAt };
      }

      setScriptData((prev) => {
        if (!prev?.segments) return prev;
        const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex);
        if (idx === -1) return prev;
        const nextSegs = [...prev.segments];
        nextSegs[idx] = { ...nextSegs[idx], ...merged };
        return { ...prev, segments: nextSegs, updatedAt: syncedAt };
      });
      setAudioGenerated(true);
      invalidateRendered();

      if (seriesId && episodeId) {
        const targetEpId = episodeId;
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
            segIdx: liveIdx !== -1 ? liveIdx : segIdx,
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
            isScopeCurrent: () => activeTtsEpisodeRef.current === targetEpId,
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

  const commitOptimisticTextEdit = (currentScript, segIdx, segIdOrIndex, targetIndex, updatedSeg, textPatch, syncedAt) => {
    scriptDataRef.current = {
      ...currentScript,
      segments: currentScript.segments.map((s, i) => (i === segIdx ? updatedSeg : s)),
      updatedAt: syncedAt,
    };
    setScriptData((prev) => {
      if (!prev?.segments) return prev;
      const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex);
      if (idx === -1) return prev;
      const nextSegs = [...prev.segments];
      nextSegs[idx] = { ...nextSegs[idx], ...textPatch };
      return { ...prev, segments: nextSegs, updatedAt: syncedAt };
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
    const targetEpisodeId = episodeId;
    const syncedAt = Math.max(Date.now(), Number(currentScript.updatedAt || 0) + 1);
    commitOptimisticTextEdit(currentScript, segIdx, segIdOrIndex, targetIndex, updatedSeg, textPatch, syncedAt);
    if (seriesId && targetEpisodeId) {
      const nextSegments = currentScript.segments.map((s, i) => (i === segIdx ? updatedSeg : s));
      saveTimelineOperationToLocalStorage(seriesId, targetEpisodeId, {
        segments: nextSegments,
        updatedAt: syncedAt,
        invalidateMaster: false,
      });
      persistSegmentPatchReliably({
        seriesId,
        episodeId: targetEpisodeId,
        seg: updatedSeg,
        segIdx,
        patch: textPatch,
        updatedAt: syncedAt,
        contextLabel: 'SegmentTextEdit',
        setScriptData,
        scriptDataRef,
        isScopeCurrent: () => activeTtsEpisodeRef.current === targetEpisodeId,
      });
    }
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

    const splitAt = Math.max(Date.now(), Number(scriptDataRef.current?.updatedAt || scriptData?.updatedAt || 0) + 1);
    if (scriptDataRef.current) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: reindexed, updatedAt: splitAt };
    }
    setScriptData((prev) => (prev ? { ...prev, segments: reindexed, updatedAt: splitAt } : prev));
    invalidateRendered();
    if (seriesId && episodeId) {
      saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: reindexed, updatedAt: splitAt, invalidateMaster: true });
      safePersistTimelineUpdate(seriesId, episodeId, reindexed, 'SplitSegment', { updatedAt: splitAt });
    }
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

      const finalAt = Math.max(Date.now(), splitAt + 1);
      if (scriptDataRef.current) {
        scriptDataRef.current = { ...scriptDataRef.current, segments: finalSegments, updatedAt: finalAt };
      }
      setScriptData((prev) => (prev ? { ...prev, segments: finalSegments, updatedAt: finalAt } : prev));
      if (seriesId && episodeId) {
        saveTimelineOperationToLocalStorage(seriesId, episodeId, { segments: finalSegments, updatedAt: finalAt, invalidateMaster: true });
        safePersistTimelineUpdate(seriesId, episodeId, finalSegments, 'SplitSegment:Tts', { updatedAt: finalAt });
      }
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
      const safeSpeaker = isGrandparentSpeakerLabel(targetSeg.speaker) ? undefined : targetSeg.speaker;
      const res = await retranslateSegmentApi(textToTranslate, {
        speaker: safeSpeaker,
        gender: firstTruthy(targetSeg.voiceGender, targetSeg.speakerGender, targetSeg.gender),
        durationSec: resolveTranslateDurationSec(targetSeg),
      });
      if (targetEpisodeId && targetEpisodeId !== activeTtsEpisodeRef.current) return null;

      const bestText = pickBestTranslatedKhmerText(res);
      if (!bestText) return null;

      const updated = buildTranslatedSegment(targetSeg, bestText);
      const nextScriptUpdatedAt = Math.max(Date.now(), Number(scriptDataRef.current?.updatedAt || scriptData?.updatedAt || 0) + 1);
      const liveSegs = scriptDataRef.current?.segments || scriptData?.segments || [];
      const liveIdx = resolveSegmentIndex(liveSegs, segIdOrIndex, targetIndex, true);
      const nextSegments = liveIdx !== -1
        ? liveSegs.map((seg, i) => (i === liveIdx ? buildTranslatedSegment(seg, bestText) : seg))
        : liveSegs;
      if (scriptDataRef.current?.segments && liveIdx !== -1) {
        scriptDataRef.current = { ...scriptDataRef.current, segments: nextSegments, updatedAt: nextScriptUpdatedAt };
      }
      setScriptData((prev) => {
        if (!prev?.segments) return prev;
        const idx = resolveSegmentIndex(prev.segments, segIdOrIndex, targetIndex, true);
        if (idx === -1) return prev;
        const nextSegs = [...prev.segments];
        nextSegs[idx] = buildTranslatedSegment(prev.segments[idx], bestText);
        return { ...prev, segments: nextSegs, updatedAt: nextScriptUpdatedAt };
      });
      if (seriesId && targetEpisodeId && liveIdx !== -1) {
        saveTimelineOperationToLocalStorage(seriesId, targetEpisodeId, {
          segments: nextSegments,
          updatedAt: nextScriptUpdatedAt,
          invalidateMaster: false,
        });
        persistSegmentPatchReliably({
          seriesId,
          episodeId: targetEpisodeId,
          seg: nextSegments[liveIdx],
          segIdx: liveIdx,
          patch: {
            khmer: bestText,
            khmerText: bestText,
            khmerTranslatedText: bestText,
            textKh: bestText,
            manualTextOverride: true,
            audioOutdated: true,
            textStatus: 'text_updated',
            reviewNeeded: false,
            ttsStatus: 'pending',
          },
          updatedAt: nextScriptUpdatedAt,
          contextLabel: 'TranslateSingleSegment',
          setScriptData,
          scriptDataRef,
          isScopeCurrent: () => activeTtsEpisodeRef.current === targetEpisodeId,
        });
      }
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
