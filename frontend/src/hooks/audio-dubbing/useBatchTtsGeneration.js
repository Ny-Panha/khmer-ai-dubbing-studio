import { useState } from 'react';
import { generateAudioApi } from '../../services/api';
import { subscribeToStepProgress } from '../../services/stepProgressStream';
import { firstTruthy } from './audioDubbingHelpers';
import {
  buildSpeakerVoiceMap,
  sanitizeBatchTtsSegments,
  detectZeroGeminiTts,
  mergeBatchResultIntoSegment,
} from './ttsBatchHelpers';

function isSyntheticEvent(val) {
  if (!val) return false;
  return Boolean(val.nativeEvent || val._reactName || typeof val.preventDefault === 'function');
}

function buildBatchSuccessSummary(result, validCount, skippedEmptyCount) {
  if (result.alreadyCompleted) {
    return result.summaryMessage || `✅ សំឡេងខ្មែរ AI មានរួចរាល់ ${validCount} ឃ្លា (រក្សាទុកដើម)!`;
  }
  if (skippedEmptyCount > 0) {
    return `✅ បង្កើតសំឡេង AI ជោគជ័យ ${validCount} ឃ្លា (រំលង ${skippedEmptyCount} ឃ្លា គ្មានអត្ថបទ)!`;
  }
  return `✅ បង្កើតសំឡេងខ្មែរ AI ជោគជ័យ ${validCount} ឃ្លា (100%)!`;
}

function createTtsProgressPoller(seriesId, episodeId, totalSegments) {
  return async () => {
    try {
      const url = `/api/tts/progress?seriesId=${encodeURIComponent(seriesId)}&episodeId=${encodeURIComponent(episodeId)}&total=${totalSegments}`;
      const pRes = await fetch(url);
      const pData = await pRes.json();
      if (!pData?.success) return null;
      const isDone = pData.isDone || pData.stage === 'completed';
      const status = isDone ? 'completed' : (pData.isRunning ? 'running' : (pData.isFailed ? 'error' : 'idle'));
      return { ...pData, status };
    } catch (err) {
      console.warn('[TTS Progress] Poll notice:', err?.message || err);
      return null;
    }
  };
}

function resolveBatchDramaName(selectedVideo, scriptData) {
  if (selectedVideo?.fileName) return selectedVideo.fileName.replace(/\.[^/.]+$/, '').trim();
  return scriptData?.title || 'drama_project';
}

export function useBatchTtsGeneration({
  scriptData,
  setScriptData,
  speakerRegistry,
  voiceSettings,
  setVoiceSettings,
  videoRef,
  setIsPlaying,
  selectedVideo,
  seriesId,
  episodeId,
  activeTtsEpisodeRef,
  audioProgressTimerRef,
  onSaveEpisodeBackground,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioPath,
  setFullAudioUrl,
  invalidateRendered,
}) {
  const [isGeneratingAudio, setIsGeneratingAudio] = useState(false);
  const [generatingAudioEpisodeId, setGeneratingAudioEpisodeId] = useState(null);
  const [audioProgress, setAudioProgress] = useState(0);
  const [audioStage, setAudioStage] = useState('');

  const stopProgressStream = () => {
    if (audioProgressTimerRef.current) {
      audioProgressTimerRef.current();
      audioProgressTimerRef.current = null;
    }
  };

  const startBatchProgressTracking = (targetSeriesId, targetEpisodeId, validLength) => {
    stopProgressStream();
    if (!targetSeriesId || !targetEpisodeId) return;
    audioProgressTimerRef.current = subscribeToStepProgress({
      step: 'tts',
      seriesId: targetSeriesId,
      episodeId: targetEpisodeId,
      minUpdatedAt: Date.now(),
      poll: createTtsProgressPoller(targetSeriesId, targetEpisodeId, validLength),
      onProgress: (pData) => {
        if (typeof pData.current !== 'number' && pData.status !== 'completed' && pData.status !== 'error') return;
        const totalCount = pData.total || validLength;
        const clampedCurrent = Math.max(0, pData.current || 0);
        const currentCount = totalCount > 0 ? Math.min(totalCount, clampedCurrent) : clampedCurrent;
        if (pData.status === 'completed') {
          setAudioProgress(100);
          setAudioStage('3/3 សំឡេង Master Narration រួចរាល់');
          return;
        }
        if (pData.status === 'error') {
          setAudioStage(pData.message || 'TTS generation failed');
          return;
        }
        if (pData.stage === 'syncing') {
          setAudioProgress((prev) => Math.max(prev, 96));
          setAudioStage('3/3 កំពុង Syncing Master Narration Timeline...');
          return;
        }
        const pct = totalCount > 0 ? Math.min(95, Math.max(12, Math.round((currentCount / totalCount) * 82) + 12)) : 12;
        const realPct = totalCount > 0 ? Math.min(100, Math.round((currentCount / totalCount) * 100)) : 0;
        setAudioProgress((prev) => Math.max(prev, pct));
        setAudioStage(`2/3 Microsoft Edge Neural AI: [${currentCount}/${totalCount} ឃ្លា] (${realPct}%)...`);
        console.log(`[TTS Progress] 🎙️ ${currentCount}/${totalCount} (${realPct}%) ${pData.lastFile || ''}`);
      },
    });
  };

  const applyBatchProgressStatus = (result, validSegments, skippedEmptyCount, failedCount) => {
    if (result.reviewNeeded) {
      setAudioProgress(100);
      setAudioStage(result.summaryMessage);
      setAudioOutdated(true);
      setAudioGenerated(false);
      return;
    }
    if (failedCount > 0) {
      const completedCount = Math.max(0, validSegments.length - failedCount);
      const partialPct = validSegments.length > 0 ? Math.round((completedCount / validSegments.length) * 100) : 0;
      setAudioProgress(partialPct);
      setAudioStage(`⚠️ សំយោគបាន ${completedCount}/${validSegments.length} ឃ្លា (${failedCount} ឃ្លាបរាជ័យ - សូមចុច Generate TTS ម្តងទៀត)`);
      setAudioOutdated(true);
      setAudioGenerated(false);
      return;
    }
    setAudioProgress(100);
    setAudioStage(buildBatchSuccessSummary(result, validSegments.length, skippedEmptyCount));
    setAudioGenerated(true);
    setAudioOutdated(false);
  };

  const applyBatchCompletionState = ({ result, validSegments, skippedEmptyCount, activeVoiceId, targetEpisodeId }) => {
    const updatedMap = new Map((result.segments || []).map((s) => [String(s.id), s]));
    const mergedSegments = (scriptData?.segments || []).map((s) => updatedMap.get(String(s.id)) || s);
    const failedCount = Number(result?.failedCount || 0);
    const hasFailures = result.reviewNeeded || failedCount > 0;

    if (targetEpisodeId && targetEpisodeId !== activeTtsEpisodeRef.current) {
      console.log(`[Stale TTS Guard] Dropping audio state overwrite for episode ${targetEpisodeId} (active is ${activeTtsEpisodeRef.current})`);
      if (onSaveEpisodeBackground && !result.placementChecked) {
        onSaveEpisodeBackground(targetEpisodeId, {
          scriptData: { ...scriptData, segments: mergedSegments, updatedAt: Date.now() },
          fullAudioPath: result.fullAudioPath,
          fullAudioUrl: result.fullAudioUrl,
          audioGenerated: !hasFailures,
          audioOutdated: hasFailures,
          ...(!result.alreadyCompleted || hasFailures ? { renderedVideo: null, renderInvalidatedAt: Date.now() } : {}),
        });
      }
      return;
    }

    applyBatchProgressStatus(result, validSegments, skippedEmptyCount, failedCount);
    setScriptData((prev) => {
      if (!prev?.segments) return prev;
      return {
        ...prev,
        segments: prev.segments.map((s) => {
          if (!result.placementChecked) return mergeBatchResultIntoSegment(s, updatedMap.get(String(s.id)), activeVoiceId);
          const original = scriptData.segments.find(item => String(item.id) === String(s.id));
          return original === s || JSON.stringify(original) === JSON.stringify(s) ? updatedMap.get(String(s.id)) || s : s;
        }),
        ...(result.placementChecked ? { autoFitted: !result.reviewNeeded, autoFitVersion: "decoded_slots_v1" } : {}),
        updatedAt: result.updatedAt ?? Date.now(),
      };
    });
    setFullAudioPath(result.fullAudioPath);
    setFullAudioUrl(result.fullAudioUrl);
    if (!result.alreadyCompleted || hasFailures) {
      invalidateRendered(targetEpisodeId);
    }
    if (!hasFailures) {
      setTimeout(() => {
        setAudioProgress(0);
        setAudioStage('');
      }, 3000);
    }
  };

  const prepareBatchInputs = (overrideParams) => {
    const cleanParams = isSyntheticEvent(overrideParams) ? {} : (overrideParams || {});
    const activeVoiceId = cleanParams.voiceId || voiceSettings.voiceId || 'km-KH-PisethNeural';
    const activeSpeed = cleanParams.speed || voiceSettings.speed || 'normal';
    const forceRegen = Boolean(cleanParams.forceRegen);
    if (videoRef?.current && !videoRef.current.paused) {
      videoRef.current.pause();
      if (setIsPlaying) setIsPlaying(false);
    }
    const voiceOrSpeedChanged = activeVoiceId !== voiceSettings.voiceId || activeSpeed !== voiceSettings.speed;
    if (voiceOrSpeedChanged && setVoiceSettings) {
      setVoiceSettings((prev) => ({ ...prev, voiceId: activeVoiceId, speed: activeSpeed }));
    }
    return { activeVoiceId, activeSpeed, forceRegen };
  };

  // Generate Speech Audio for All Segments via Multi-Voice TTS API
  const handleGenerateAudio = async (overrideParams = {}) => {
    if (!scriptData?.segments?.length) {
      alert('សូមបង្កើត Script ឬបកប្រែជាមុនសិន!');
      return;
    }

    const { activeVoiceId, activeSpeed, forceRegen } = prepareBatchInputs(overrideParams);
    const speakerMap = buildSpeakerVoiceMap(speakerRegistry);
    const targetEpisodeId = episodeId;
    const targetSeriesId = seriesId;

    setGeneratingAudioEpisodeId(targetEpisodeId);
    setIsGeneratingAudio(true);
    setAudioProgress(10);
    setAudioStage('1/3 កំពុងរៀបចំឃ្លាសន្ទនា និង Voice Mapping...');
    stopProgressStream();

    try {
      const sanitizedSegments = sanitizeBatchTtsSegments(scriptData.segments);
      const validSegments = sanitizedSegments.filter((seg) =>
        Boolean(String(firstTruthy(seg.khmer, seg.khmerText, seg.khmerTranslatedText) || '').trim())
      );
      const skippedEmptyCount = sanitizedSegments.length - validSegments.length;
      if (validSegments.length === 0) {
        alert('មិនមានឃ្លាណាដែលមានអត្ថបទខ្មែរសម្រាប់បង្កើតសំឡេងទេ! សូមបកប្រែ ឬវាយអត្ថបទជាមុនសិន។');
        return;
      }

      setAudioProgress(12);
      const stageMsg = skippedEmptyCount > 0
        ? `2/3 Microsoft Edge Neural AI កំពុងបង្កើតសំឡេង (0/${validSegments.length} ឃ្លា, រំលង ${skippedEmptyCount} ឃ្លាខ្វះអត្ថបទ)...`
        : `2/3 Microsoft Edge Neural AI កំពុងបង្កើតសំឡេងខ្មែរ (0/${validSegments.length})...`;
      setAudioStage(stageMsg);

      const dramaName = resolveBatchDramaName(selectedVideo, scriptData);
      startBatchProgressTracking(targetSeriesId, targetEpisodeId, validSegments.length);

      const isZeroGeminiTts = detectZeroGeminiTts(scriptData, validSegments);
      const result = await generateAudioApi({
        segments: targetEpisodeId ? scriptData.segments : validSegments,
        fitScriptSlots: Boolean(targetEpisodeId),
        voiceId: activeVoiceId,
        speed: activeSpeed,
        speakerMap,
        projectName: dramaName,
        videoId: selectedVideo?.videoId,
        seriesId: targetSeriesId,
        episodeId: targetEpisodeId,
        forceRegen,
        ...(isZeroGeminiTts ? { disableAiAutoShorten: true, isZeroGemini: true } : {}),
      });

      stopProgressStream();
      if (!result.alreadyCompleted) {
        setAudioProgress((prev) => Math.max(prev, 96));
        setAudioStage('3/3 កំពុង Syncing Master Narration Timeline...');
      }
      applyBatchCompletionState({ result, validSegments, skippedEmptyCount, activeVoiceId, targetEpisodeId });
    } catch (err) {
      stopProgressStream();
      setAudioProgress(0);
      setAudioStage('');
      console.error(err);
      alert('Error generating audio: ' + err.message);
    } finally {
      stopProgressStream();
      setIsGeneratingAudio(false);
      setGeneratingAudioEpisodeId(null);
    }
  };

  return {
    isGeneratingAudio,
    generatingAudioEpisodeId,
    setIsGeneratingAudio,
    audioProgress,
    audioStage,
    handleGenerateAudio,
  };
}
