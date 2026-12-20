import { useState, useEffect } from 'react';
import {
  generateSingleSegmentAudio,
  syncTimelineAudioApi,
  persistTimelineOperationApi,
  fetchTtsVoices,
} from '../../services/api';
import {
  saveTimelineOperationToLocalStorage,
  suppressNextBackendSync,
} from '../../utils/projectStorage';
import {
  FALLBACK_VOICE_CATALOG,
  firstTruthy,
  resolveVoiceAppearance,
  replaceCacheBuster,
  resolveSegmentRawAudioFields,
} from './audioDubbingHelpers';
import {
  isPlaceholderSpeakerName,
  findRegistryEntry,
  buildUpdatedSpeakerRegistryEntry,
  buildSpeakerVoiceUpdatePlan,
  buildSpeakerIdentityUpdate,
  resolveAutoFitVoiceSwitchWindow,
} from './voiceSwitchHelpers';
import {
  buildSpeakerCommittedSeg,
  rollbackSpeakerSegment,
  assertValidSpeakerTtsResponse,
  patchSpeakerIdentityOnServer,
} from './speakerVoiceHelpers';

function safePersistIdentityLocal(seriesId, episodeId, segments, speakerRegistry, label) {
  try {
    saveTimelineOperationToLocalStorage({
      seriesId,
      episodeId,
      operation: 'update_segments',
      segments,
      speakerRegistry,
    });
  } catch (err) {
    console.warn(`[SpeakerIdentity] ${label} localStorage notice:`, err?.message || err);
  }
}

function buildNextSpeakerRegistry(activeReg, speakerId, newVoiceId, newSpeed) {
  const existing = findRegistryEntry(activeReg, speakerId);
  const isPlainName = typeof speakerId === 'string' && !speakerId.startsWith('spk_') && !speakerId.startsWith('char_');
  const targetName = String(firstTruthy(existing.speakerName, existing.name, isPlainName ? speakerId : '') || '').trim();
  const isPlaceholderTarget = isPlaceholderSpeakerName(targetName);
  const updatedSpk = buildUpdatedSpeakerRegistryEntry(existing, speakerId, targetName, newVoiceId, newSpeed);
  const newReg = { ...(activeReg || {}), [speakerId]: updatedSpk };
  if (targetName && targetName !== speakerId && !isPlaceholderTarget) {
    newReg[targetName] = { ...updatedSpk, speakerName: targetName, name: targetName };
  }
  return { existing, targetName, isPlaceholderTarget, updatedSpk, newReg };
}

export function useSpeakerVoiceActions({
  scriptData,
  setScriptData,
  scriptDataRef,
  speakerRegistry,
  setSpeakerRegistry,
  speakerRegistryRef,
  setVoiceSettings,
  seriesId,
  episodeId,
  fullAudioUrl,
  setAudioGenerated,
  setAudioOutdated,
  setFullAudioPath,
  setFullAudioUrl,
  invalidateRendered,
  onSaveEpisodeBackground,
  handleSaveEpisodeBackground,
  speakerRegenSeqRef,
  activeTtsEpisodeRef,
  syncAudioTimeoutRef,
  audioProgressTimerRef,
  getProjectName,
  getVideoId,
}) {
  const [ttsVoiceCatalog, setTtsVoiceCatalog] = useState(null);

  useEffect(() => {
    let isMounted = true;
    let retryTimer = null;
    const clearTimeoutRef = syncAudioTimeoutRef;
    const clearProgressRef = audioProgressTimerRef;

    const loadVoices = (attempt = 1) => {
      fetchTtsVoices()
        .then((data) => {
          if (!isMounted || !data) return;
          setTtsVoiceCatalog(data);
          if (data.defaultVoice && setVoiceSettings) {
            setVoiceSettings((prev) => ({ ...prev, voiceId: prev.voiceId || data.defaultVoice }));
          }
        })
        .catch((err) => {
          if (!isMounted) return;
          console.warn(`[TTS] Voices load attempt ${attempt} notice:`, err.message);
          setTtsVoiceCatalog((prev) => prev || FALLBACK_VOICE_CATALOG);
          if (attempt < 3) {
            retryTimer = setTimeout(() => {
              if (isMounted) loadVoices(attempt + 1);
            }, 2000);
          }
        });
    };

    loadVoices(1);
    return () => {
      isMounted = false;
      if (retryTimer) clearTimeout(retryTimer);
      if (clearTimeoutRef.current) clearTimeout(clearTimeoutRef.current);
      if (clearProgressRef.current) clearProgressRef.current();
    };
  }, [setVoiceSettings, syncAudioTimeoutRef, audioProgressTimerRef]);

  const applyScriptSegmentMutation = (updater) => {
    const nowTs = Date.now();
    setScriptData((prev) => {
      if (!prev?.segments) return prev;
      const nextSegs = prev.segments.map(updater);
      if (scriptDataRef.current) {
        scriptDataRef.current = { ...prev, segments: nextSegs, updatedAt: nowTs };
      }
      return { ...prev, segments: nextSegs, updatedAt: nowTs };
    });
  };

  const persistLocalSegments = (targetEpId, segments) => {
    if (!seriesId || !targetEpId) return;
    try {
      saveTimelineOperationToLocalStorage(seriesId, targetEpId, { segments, updatedAt: Date.now() });
    } catch (err) {
      console.warn('[CastVoiceSwitch] localStorage persist notice:', err?.message || err);
    }
  };

  const triggerBackgroundSave = (segments, registry, outdatedFlag) => {
    const saveFn = onSaveEpisodeBackground || handleSaveEpisodeBackground;
    if (!saveFn) return;
    saveFn({
      scriptData: {
        ...(scriptDataRef.current || scriptData || {}),
        segments,
        ...(registry ? { speakerRegistry: registry } : {}),
        updatedAt: Date.now(),
      },
      speakerRegistry: registry,
      ...(outdatedFlag !== undefined ? { audioOutdated: outdatedFlag } : {}),
    });
  };

  const runSpeakerRegenQueue = async ({
    segmentsToRegen,
    spkToken,
    currentSeq,
    episodeAtStart,
    newVoiceId,
    newSpeed,
    dramaName,
    videoId,
    appearance,
  }) => {
    const CONCURRENCY_LIMIT = 2;
    let nextIndex = 0;
    const isStale = () =>
      speakerRegenSeqRef.current[spkToken] !== currentSeq || activeTtsEpisodeRef.current !== episodeAtStart;

    const processOneSegment = async (seg) => {
      try {
        const isManualSpeed = Boolean(seg.userCustomSpeed);
        const activeSpeed = isManualSpeed && seg.speed ? seg.speed : newSpeed;
        const liveSegments = scriptDataRef.current?.segments || [];
        const segIdx = liveSegments.findIndex((s) => String(s?.id) === String(seg.id));
        const fitWindow = !isManualSpeed && segIdx >= 0
          ? resolveAutoFitVoiceSwitchWindow(liveSegments, segIdx, { allowDefaultAutoFit: true })
          : null;
        const res = await generateSingleSegmentAudio(
          {
            ...seg,
            ...(fitWindow ? { availableSlotDuration: fitWindow.availableSlotDuration } : {}),
            voiceId: newVoiceId,
            textStatus: 'ready',
            ...resolveSegmentRawAudioFields(seg, newVoiceId),
          },
          {
            speed: activeSpeed,
            userCustomSpeed: isManualSpeed,
            autoStretch: !isManualSpeed,
            voiceId: newVoiceId,
            forceVoice: true,
            forceRegen: false,
            preserveTrim: false,
            interactive: false,
            voiceSwitch: true,
            timeoutMs: 120000,
            maxAttempts: 4,
            projectName: dramaName,
            videoId,
            episodeId: episodeAtStart,
            seriesId,
          }
        );
        if (isStale()) return;
        const returnedSpeakerVoice = assertValidSpeakerTtsResponse(res, newVoiceId);
        applyScriptSegmentMutation((s) =>
          String(s.id) === String(seg.id)
            ? buildSpeakerCommittedSeg(s, res, { newVoiceId, returnedSpeakerVoice, activeSpeed, appearance })
            : s
        );
      } catch (err) {
        console.warn(`[CastVoiceSwitch] Auto-regen failed for segment #${seg.id}:`, err?.message || err);
        if (isStale()) return;
        applyScriptSegmentMutation((s) => (String(s.id) === String(seg.id) ? rollbackSpeakerSegment(s, err) : s));
      }
    };

    const runNext = async () => {
      while (nextIndex < segmentsToRegen.length) {
        if (isStale()) {
          console.log(`[CastVoiceSwitch] Discarding stale audio queue for speaker ${spkToken}`);
          return;
        }
        await processOneSegment(segmentsToRegen[nextIndex++]);
      }
    };

    const workerCount = Math.min(CONCURRENCY_LIMIT, segmentsToRegen.length);
    await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  };

  const finalizeSpeakerVoiceSync = ({ latestSegments, dramaName, videoId, episodeAtStart, spkToken, currentSeq, newReg }) => {
    setAudioGenerated(true);
    invalidateRendered();
    const stillOutdated = latestSegments.some((s) => s.audioOutdated);
    setAudioOutdated(stillOutdated || Boolean(fullAudioUrl));

    if (latestSegments.some((s) => s.audioFile || s.audioPath || s.audioUrl)) {
      syncTimelineAudioApi(latestSegments, dramaName, videoId, episodeAtStart, seriesId)
        .then((syncRes) => {
          const isStale = speakerRegenSeqRef.current[spkToken] !== currentSeq || activeTtsEpisodeRef.current !== episodeAtStart;
          if (isStale || !syncRes?.fullAudioUrl) return;
          setFullAudioUrl(replaceCacheBuster(syncRes.fullAudioUrl));
          setFullAudioPath(syncRes.fullAudioPath);
          setAudioGenerated(true);
          setAudioOutdated(stillOutdated);
        })
        .catch((syncErr) => console.warn('Auto re-sync timeline audio error:', syncErr?.message || syncErr));
    }

    persistLocalSegments(episodeAtStart, latestSegments);
    triggerBackgroundSave(latestSegments, newReg, stillOutdated);
  };

  const commitOptimisticSpeakerVoice = (updatedSegments, newReg, hasToRegen) => {
    const nowTs = Date.now();
    if (scriptDataRef.current) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: updatedSegments, updatedAt: nowTs };
    }
    setScriptData((prev) => ({ ...(prev || {}), segments: updatedSegments, updatedAt: nowTs }));
    setAudioOutdated(hasToRegen);
    invalidateRendered();
    persistLocalSegments(episodeId, updatedSegments);
    triggerBackgroundSave(updatedSegments, newReg, hasToRegen);
  };

  // Update a Character's assigned voice across the whole project and auto-regenerate matching segments in current episode
  const handleUpdateSpeakerVoice = async (speakerId, newVoiceId, newSpeed = 'normal') => {
    const appearance = resolveVoiceAppearance(newVoiceId);
    const activeReg = speakerRegistryRef.current || speakerRegistry;
    const { existing, targetName, isPlaceholderTarget, updatedSpk, newReg } =
      buildNextSpeakerRegistry(activeReg, speakerId, newVoiceId, newSpeed);
    setSpeakerRegistry(newReg);

    const currentSegments = firstTruthy(scriptDataRef.current?.segments, scriptData?.segments) || [];
    if (!Array.isArray(currentSegments) || currentSegments.length === 0) return currentSegments;

    const { updatedSegments, segmentsToRegen } = buildSpeakerVoiceUpdatePlan({
      currentSegments,
      speakerId,
      existing,
      targetName,
      isPlaceholderTarget,
      newVoiceId,
      newSpeed,
      preservedVoiceGender: updatedSpk.voiceGender,
    });
    commitOptimisticSpeakerVoice(updatedSegments, newReg, segmentsToRegen.length > 0);
    if (segmentsToRegen.length === 0) return updatedSegments;

    const spkToken = String(firstTruthy(speakerId, targetName) || 'all');
    const currentSeq = (speakerRegenSeqRef.current[spkToken] || 0) + 1;
    speakerRegenSeqRef.current[spkToken] = currentSeq;
    const episodeAtStart = episodeId;
    const dramaName = getProjectName();
    const videoId = getVideoId();
    const isStaleSpeakerQueue = () =>
      speakerRegenSeqRef.current[spkToken] !== currentSeq || activeTtsEpisodeRef.current !== episodeAtStart;

    try {
      await runSpeakerRegenQueue({
        segmentsToRegen,
        spkToken,
        currentSeq,
        episodeAtStart,
        newVoiceId,
        newSpeed,
        dramaName,
        videoId,
        appearance,
      });
      if (isStaleSpeakerQueue()) return null;
      const latestSegments = scriptDataRef.current?.segments || [];
      finalizeSpeakerVoiceSync({ latestSegments, dramaName, videoId, episodeAtStart, spkToken, currentSeq, newReg });
      return latestSegments;
    } catch (batchErr) {
      console.warn('[CastVoiceSwitch] Auto-regen queue error:', batchErr);
      return updatedSegments;
    }
  };

  const commitIdentityState = (segs, reg, updatedAt) => {
    speakerRegistryRef.current = reg;
    setSpeakerRegistry(reg);
    if (scriptDataRef.current) {
      scriptDataRef.current = { ...scriptDataRef.current, segments: segs, speakerRegistry: reg, updatedAt };
    }
    setScriptData((prev) => (prev ? { ...prev, segments: segs, speakerRegistry: reg, updatedAt } : prev));
  };

  const persistSpeakerIdentityChange = async ({
    targetKey,
    existingRegEntry,
    cleanNewName,
    voiceActuallyChanged,
    newVoiceId,
    applyAcrossSeries,
    updatedSegments,
    nextReg,
    nextSpeakerId,
    optimisticUpdatedAt,
  }) => {
    let finalSegments = updatedSegments;
    let finalRegistry = nextReg;
    let finalSpeakerId = nextSpeakerId;

    suppressNextBackendSync(5000, `${seriesId}:${episodeId}`);
    safePersistIdentityLocal(seriesId, episodeId, updatedSegments, nextReg, 'save');

    const data = await patchSpeakerIdentityOnServer({
      seriesId,
      episodeId,
      targetKey,
      targetCharacterId: existingRegEntry.characterId,
      cleanNewName,
      voiceActuallyChanged,
      newVoiceId,
      applyAcrossSeries,
    });
    const patchedOnBackend = Boolean(data);
    if (patchedOnBackend) {
      if (Array.isArray(data.segments) && data.segments.length > 0) finalSegments = data.segments;
      if (data.speakerRegistry && typeof data.speakerRegistry === 'object') finalRegistry = data.speakerRegistry;
      if (data.speakerId) finalSpeakerId = data.speakerId;
      commitIdentityState(finalSegments, finalRegistry, Math.max(Date.now(), optimisticUpdatedAt + 1));
      safePersistIdentityLocal(seriesId, episodeId, finalSegments, finalRegistry, 'sync');
    }
    if (!patchedOnBackend) {
      try {
        await persistTimelineOperationApi({
          seriesId,
          episodeId,
          operation: 'update_segments',
          segments: finalSegments,
        });
      } catch (fallbackErr) {
        console.warn('[SpeakerIdentity] Fallback timeline persist warning:', fallbackErr?.message || fallbackErr);
      }
    }
    triggerBackgroundSave(finalSegments, finalRegistry);
    return { finalSegments, finalSpeakerId };
  };

  // Manual correction of a character's identity (name, characterId/speakerId, and optional voice) across matching cues
  const handleUpdateSpeakerIdentity = async (targetKey, options = {}) => {
    const cleanNewName = String(options.name || '').trim();
    const newVoiceId = options.voiceId ?? null;
    const applyAcrossSeries = options.applyAcrossSeries ?? true;
    if (!targetKey || (!cleanNewName && !newVoiceId)) return null;

    const currentSegments = firstTruthy(scriptDataRef.current?.segments, scriptData?.segments) || [];
    const { existingRegEntry, nextSpeakerId, voiceActuallyChanged, updatedSegments, nextReg } =
      buildSpeakerIdentityUpdate({ currentSegments, speakerRegistry, targetKey, cleanNewName, newVoiceId });

    const optimisticUpdatedAt = Date.now();
    commitIdentityState(updatedSegments, nextReg, optimisticUpdatedAt);

    let finalSegments = updatedSegments;
    let finalSpeakerId = nextSpeakerId;

    if (seriesId && episodeId) {
      const persisted = await persistSpeakerIdentityChange({
        targetKey,
        existingRegEntry,
        cleanNewName,
        voiceActuallyChanged,
        newVoiceId,
        applyAcrossSeries,
        updatedSegments,
        nextReg,
        nextSpeakerId,
        optimisticUpdatedAt,
      });
      finalSegments = persisted.finalSegments;
      finalSpeakerId = persisted.finalSpeakerId;
    }

    if (voiceActuallyChanged && newVoiceId) {
      await handleUpdateSpeakerVoice(finalSpeakerId, newVoiceId);
    }
    return finalSegments;
  };

  return {
    ttsVoiceCatalog,
    handleUpdateSpeakerVoice,
    handleUpdateSpeakerIdentity,
  };
}
