import { useState } from 'react';
import { rescanCharactersApi } from '../../services/api';
import { saveTimelineOperationToLocalStorage } from '../../utils/projectStorage';
import { formatRescanSuccessMessage } from './speakerVoiceHelpers';

export function useCharacterRescan({
  setScriptData,
  scriptDataRef,
  setSpeakerRegistry,
  seriesId,
  episodeId,
  setAudioOutdated,
  invalidateRendered,
  onRefreshSeriesFromServer,
  onPatchEpisode,
  onRefreshEpisodeFromServer,
}) {
  const [isRescanningCharacters, setIsRescanningCharacters] = useState(false);
  const [rescanCharactersFeedback, setRescanCharactersFeedback] = useState(null);

  const applyRescanSegmentsToState = (res) => {
    if (!Array.isArray(res?.segments) || res.segments.length === 0) return;
    const nextUpdatedAt = Date.now();
    if (scriptDataRef.current) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: res.segments, updatedAt: nextUpdatedAt };
    }
    setScriptData((prev) => (prev ? { ...prev, segments: res.segments, updatedAt: nextUpdatedAt } : prev));
    if (res.speakerRegistry && setSpeakerRegistry) setSpeakerRegistry(res.speakerRegistry);
    if ((res.changedVoiceCuesCount || 0) > 0) {
      setAudioOutdated(true);
      invalidateRendered(episodeId);
    }
    if (seriesId && episodeId) {
      try {
        saveTimelineOperationToLocalStorage(seriesId, episodeId, {
          segments: res.segments,
          updatedAt: nextUpdatedAt,
        });
      } catch (err) {
        console.warn('[CharacterRescan] localStorage persist notice:', err?.message || err);
      }
    }
  };

  const syncRescanWithSeries = async (normScope, res) => {
    const hasSegments = Array.isArray(res?.segments) && res.segments.length > 0;
    if (normScope === 'episode' && typeof onPatchEpisode === 'function' && hasSegments) {
      onPatchEpisode(
        seriesId,
        episodeId,
        {
          scriptData: { segments: res.segments, updatedAt: Date.now() },
          ...(res.speakerRegistry ? { speakerRegistry: res.speakerRegistry } : {}),
          ...(Number(res.changedVoiceCuesCount || 0) > 0 ? { audioOutdated: true } : {}),
        },
        { syncWorkspace: false }
      );
      return;
    }
    if (typeof onRefreshEpisodeFromServer === 'function' && normScope === 'episode') {
      await onRefreshEpisodeFromServer(seriesId, episodeId, { syncWorkspace: false });
      return;
    }
    if (typeof onRefreshSeriesFromServer === 'function') {
      await onRefreshSeriesFromServer(seriesId, { forceDisk: true });
    }
  };

  const handleRescanCharacters = async (scope = 'episode') => {
    if (!seriesId || isRescanningCharacters) return null;
    const normScope = scope === 'series' ? 'series' : 'episode';
    if (normScope === 'episode' && !episodeId) return null;

    setIsRescanningCharacters(true);
    setRescanCharactersFeedback(null);
    try {
      const res = await rescanCharactersApi({ seriesId, episodeId, scope: normScope, clearStaleRegistry: true });
      applyRescanSegmentsToState(res);
      await syncRescanWithSeries(normScope, res);
      setRescanCharactersFeedback({ type: 'success', message: formatRescanSuccessMessage(res) });
      return res;
    } catch (err) {
      setRescanCharactersFeedback({
        type: 'error',
        message: `ស្កេនតួអង្គបរាជ័យ: ${err?.message || 'Unknown error'}`,
      });
      return null;
    } finally {
      setIsRescanningCharacters(false);
    }
  };

  return {
    handleRescanCharacters,
    isRescanningCharacters,
    rescanCharactersFeedback,
  };
}
