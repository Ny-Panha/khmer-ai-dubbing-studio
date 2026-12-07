import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import {
  retryEditedClipTts,
  firstTruthy,
  resolveProjectName,
  resolveVideoId,
} from './audio-dubbing/audioDubbingHelpers';
import { useSpeakerVoiceActions } from './audio-dubbing/useSpeakerVoiceActions';
import { useCharacterRescan } from './audio-dubbing/useCharacterRescan';
import { useClipSpeedAndAutoFit } from './audio-dubbing/useClipSpeedAndAutoFit';
import { useSingleClipVoiceSwitch } from './audio-dubbing/useSingleClipVoiceSwitch';
import { useDeliveryToggle } from './audio-dubbing/useDeliveryToggle';
import { useSegmentTextAndSplit } from './audio-dubbing/useSegmentTextAndSplit';
import { useBatchTtsGeneration } from './audio-dubbing/useBatchTtsGeneration';
import { useSingleSegmentRegen } from './audio-dubbing/useSingleSegmentRegen';

export { retryEditedClipTts };

function useControlledPair(propValue, propSetter, initialValue) {
  const [internalValue, setInternalValue] = useState(initialValue);
  return [propValue !== undefined ? propValue : internalValue, propSetter || setInternalValue];
}

/**
 * Custom hook to manage all Khmer AI Speech synthesis, voice switching, and audio sync.
 * Composes focused single-responsibility sub-hooks under `./audio-dubbing/`.
 */
export function useAudioDubbing({
  scriptData,
  setScriptData,
  speakerRegistry,
  setSpeakerRegistry,
  voiceSettings,
  setVoiceSettings,
  videoRef,
  setIsPlaying,
  setSelectedSegmentId = null,
  selectedVideo = null,
  videoMetadata = null,
  duration = 0,
  seriesId = null,
  episodeId = null,
  activeEpisode = null,
  activeSeries = null,
  onSaveEpisodeBackground = null,
  handleSaveEpisodeBackground = null,
  audioGenerated: propAudioGenerated,
  setAudioGenerated: propSetAudioGenerated,
  audioOutdated: propAudioOutdated,
  setAudioOutdated: propSetAudioOutdated,
  fullAudioPath: propFullAudioPath,
  setFullAudioPath: propSetFullAudioPath,
  fullAudioUrl: propFullAudioUrl,
  setFullAudioUrl: propSetFullAudioUrl,
  onInvalidateRenderedPreview = null,
  onRefreshSeriesFromServer = null,
  onPatchEpisode = null,
  onRefreshEpisodeFromServer = null,
}) {
  const invalidateRendered = (targetEpId = null) => {
    if (typeof onInvalidateRenderedPreview === 'function') {
      onInvalidateRenderedPreview(targetEpId || episodeId || null);
    }
  };

  const [audioGenerated, setAudioGenerated] = useControlledPair(propAudioGenerated, propSetAudioGenerated, false);
  const [audioOutdated, setAudioOutdated] = useControlledPair(propAudioOutdated, propSetAudioOutdated, false);
  const [fullAudioPath, setFullAudioPath] = useControlledPair(propFullAudioPath, propSetFullAudioPath, null);
  const [fullAudioUrl, setFullAudioUrl] = useControlledPair(propFullAudioUrl, propSetFullAudioUrl, null);

  const syncAudioTimeoutRef = useRef(null);
  const audioProgressTimerRef = useRef(null);
  const segmentRegenSeqRef = useRef({});
  const segmentVoiceAbortRef = useRef({});
  const speakerRegenSeqRef = useRef({});
  const activeTtsEpisodeRef = useRef(episodeId);
  const videoScopeKey = firstTruthy(selectedVideo?.videoId, selectedVideo?.videoUrl, selectedVideo?.fileName);
  const regenScope = JSON.stringify([seriesId, episodeId, videoScopeKey]);
  const activeRegenScopeRef = useRef(regenScope);
  const scriptDataRef = useRef(scriptData);
  const speakerRegistryRef = useRef(speakerRegistry);

  useLayoutEffect(() => {
    activeTtsEpisodeRef.current = episodeId;
    activeRegenScopeRef.current = regenScope;
    scriptDataRef.current = scriptData;
    speakerRegistryRef.current = speakerRegistry;
  }, [episodeId, regenScope, scriptData, speakerRegistry]);

  const sharedCtx = {
    scriptData,
    setScriptData,
    scriptDataRef,
    speakerRegistry,
    setSpeakerRegistry,
    speakerRegistryRef,
    voiceSettings,
    setVoiceSettings,
    videoRef,
    setIsPlaying,
    setSelectedSegmentId,
    selectedVideo,
    videoMetadata,
    duration,
    seriesId,
    episodeId,
    activeEpisode,
    activeSeries,
    regenScope,
    audioGenerated,
    setAudioGenerated,
    audioOutdated,
    setAudioOutdated,
    fullAudioPath,
    setFullAudioPath,
    fullAudioUrl,
    setFullAudioUrl,
    invalidateRendered,
    onSaveEpisodeBackground,
    handleSaveEpisodeBackground,
    onRefreshSeriesFromServer,
    onPatchEpisode,
    onRefreshEpisodeFromServer,
    syncAudioTimeoutRef,
    audioProgressTimerRef,
    segmentRegenSeqRef,
    segmentVoiceAbortRef,
    speakerRegenSeqRef,
    activeTtsEpisodeRef,
    activeRegenScopeRef,
    getProjectName: () => resolveProjectName(selectedVideo, scriptDataRef.current || scriptData),
    getVideoId: () => resolveVideoId(selectedVideo),
  };

  const singleClipVoice = useSingleClipVoiceSwitch(sharedCtx);
  const { voiceSwitchQueueRef, cancelAllPendingVoiceSwitches, ...singleClipVoiceApi } = singleClipVoice;
  const cancelRef = useRef(cancelAllPendingVoiceSwitches);

  useLayoutEffect(() => {
    cancelRef.current = cancelAllPendingVoiceSwitches;
  }, [cancelAllPendingVoiceSwitches]);

  useEffect(() => {
    activeRegenScopeRef.current = regenScope;
    return () => {
      activeRegenScopeRef.current = null;
      cancelRef.current();
    };
  }, [regenScope]);

  const speakerActions = useSpeakerVoiceActions(sharedCtx);
  const characterRescan = useCharacterRescan(sharedCtx);
  const clipSpeed = useClipSpeedAndAutoFit(sharedCtx);
  const deliveryToggle = useDeliveryToggle(sharedCtx);
  const textAndSplit = useSegmentTextAndSplit(sharedCtx);
  const batchTts = useBatchTtsGeneration(sharedCtx);
  const singleRegen = useSingleSegmentRegen({ ...sharedCtx, voiceSwitchQueueRef });

  return {
    audioGenerated,
    setAudioGenerated,
    audioOutdated,
    setAudioOutdated,
    fullAudioPath,
    setFullAudioPath,
    fullAudioUrl,
    setFullAudioUrl,
    syncAudioTimeoutRef,
    ...batchTts,
    ...singleRegen,
    ...singleClipVoiceApi,
    ...speakerActions,
    ...characterRescan,
    ...clipSpeed,
    ...deliveryToggle,
    ...textAndSplit,
  };
}
