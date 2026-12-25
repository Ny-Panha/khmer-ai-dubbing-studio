import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { fetchResilientGet } from '../services/api/client.js';
import {
  loadSeriesList,
  saveSeriesList,
  scheduleSaveSeriesList,
  getActiveSeriesId,
  setActiveSeriesId,
  getActiveEpisodeId,
  setActiveEpisodeId,
  getActiveEpisodeIdForSeries,
  setActiveEpisodeIdForSeries,
  loadActiveSeriesAndEpisode,
  saveEpisodeState,
  addNewEpisodeToSeries,
  deleteEpisodeFromSeries,
  deleteSeriesFromList,
  updateSeriesTitle,
  createDefaultSeries,
  loadSavedVoiceSettings,
  resolveStickyVoiceSettings,
  sanitizeRenderedVideo,
  isRenderedYoutubeTransformMismatch,
  normalizeScopedVideoEditSettings,
  resolveEffectiveVideoEditSettings,
  applyVideoEditSettingsToSeriesList,
  loadGlobalVideoEditSettingsRecord,
  saveGlobalVideoEditSettings,
  stripDerivedVoiceSettingGroups,
  sanitizeAndHealSeriesList,
  flushAllPendingTimelinePersists,
  restorePendingEpisodeSyncs,
  cancelPendingSeriesSync,
} from '../utils/projectStorage';
import { stripLogoSettings } from '../utils/logoSettingsStorage';
import { generateVideoThumbnails } from '../utils/thumbnailUtils';
import { fetchVideoThumbnails, deleteSeriesApi, renameSeriesApi, applyScopedVideoEditSettingsApi, saveSeriesOcrRegionApi } from '../services/api';
import { normalizeClips, sanitizeScriptData } from '../utils/timelineUtils';
import { isAudioUrlForEpisodeScope } from '../utils/audioSyncUtils';
import { loadEpisodeTimelineViewState } from '../utils/timelineViewState';
import { applySpeakerVoiceToSegments, isNonRecurringSpeakerRole } from '../utils/speakerUtils';
import { prefetchSourceProxyStatus } from './useSourceProxy';

function prepareEpisode(ep, targetSeries) {
  const seriesSpeakerMap = {};
  const isIgnoredEntry = (name, id) => {
    const nm = String(name || '').trim().toLowerCase();
    const sid = String(id || '').trim();
    if (!nm || nm === 'តួអង្គ' || nm === 'unknown' || nm === 'speaker' || /^speaker[\s_-]*\d+$/i.test(nm)) return true;
    if (/^spk_(?:ocr|review|generic|unknown)_\d+$/i.test(sid) || /^spk_\d+$/i.test(sid)) return true;
    if (isNonRecurringSpeakerRole(name, sid)) return true;
    return false;
  };
  if (targetSeries?.seriesSpeakerMap && typeof targetSeries.seriesSpeakerMap === 'object') {
    Object.values(targetSeries.seriesSpeakerMap).forEach((c) => {
      if (!c) return;
      const key = c.speakerId || c.id || c.name;
      const cName = c.khmerName || c.name || c.speakerName || '';
      if (key && !isIgnoredEntry(cName, key) && (c.voiceId || c.khmerVoiceId)) {
        seriesSpeakerMap[key] = c;
      }
    });
  }
  if (Array.isArray(targetSeries?.glossary?.characters)) {
    targetSeries.glossary.characters.forEach((c) => {
      const key = c.id || c.speakerId || c.name;
      const cName = c.khmerName || c.name || '';
      if (key && !isIgnoredEntry(cName, key) && (c.voiceId || c.khmerVoiceId) && !seriesSpeakerMap[key]) {
        const isFemale = (c.gender === 'female' || c.gender === 'FEMALE');
        const isMale = (c.gender === 'male' || c.gender === 'MALE');
        const resolvedVoice = c.voiceId || c.khmerVoiceId;
        const voiceIsFemale = String(resolvedVoice || '').toLowerCase().includes('sreymom');
        const voiceContradictsGender = (isFemale && !voiceIsFemale) || (isMale && voiceIsFemale);
        // Legacy glossary entries poisoned by single-clip overrides have userOverridden=true
        // without manualCharacterOverridden=true and a voice contradicting their declared gender.
        if (!c.manualCharacterOverridden && voiceContradictsGender) {
          return;
        }
        const isCharManual = Boolean(c.manualCharacterOverridden);
        seriesSpeakerMap[key] = {
          id: key,
          speakerId: key,
          characterId: c.characterId || null,
          speakerName: cName || key,
          name: cName || key,
          gender: isFemale ? 'FEMALE' : (isMale ? 'MALE' : 'UNKNOWN'),
          voiceGender: isFemale ? 'female' : (isMale ? 'male' : 'unknown'),
          voiceId: resolvedVoice,
          khmerVoiceId: c.khmerVoiceId || c.voiceId,
          voiceAssignmentSource: isCharManual ? 'manual' : 'series_glossary',
          userOverridden: isCharManual,
          manualCharacterOverridden: isCharManual,
        };
      }
    });
  }
  const cleanEpRegistry = {};
  if (ep.speakerRegistry && typeof ep.speakerRegistry === 'object') {
    Object.entries(ep.speakerRegistry).forEach(([k, v]) => {
      if (!v || typeof v !== 'object') return;
      const vName = v.speakerName || v.name || '';
      const vId = v.speakerId || v.id || k;
      if (isNonRecurringSpeakerRole(vName, vId) && !v.manualCharacterOverridden) {
        // Strip poisoned manual lock on generic role registry entries while keeping display metadata
        cleanEpRegistry[k] = {
          ...v,
          userOverridden: false,
          voiceAssignmentSource: v.voiceAssignmentSource === 'manual' ? 'automatic' : (v.voiceAssignmentSource || 'automatic'),
        };
        return;
      }
      cleanEpRegistry[k] = v;
    });
  }
  const activeRegistry = {
    ...seriesSpeakerMap,
    ...cleanEpRegistry,
  };
  const script = sanitizeScriptData(ep.scriptData);
  if (script?.segments && (Object.keys(activeRegistry).length || script.segments.length)) {
    script.segments = applySpeakerVoiceToSegments(script.segments, activeRegistry, {
      preserveGeneratedAudio: true,
      healPoisonedVoiceMismatch: true,
    });
  }
  const scriptMaxEnd = (ep.scriptData?.segments || []).reduce((max, s) => {
    const end = Number(s.audioEndSec) || Number(s.endSec) || (Number(s.startSec) || 0) + (Number(s.audioDurationSec) || 3.0);
    return Math.max(max, end);
  }, 0);
  const epDur = Math.max(
    ep.duration || 0,
    ep.metadata?.durationSec || 0,
    ep.video?.durationSec || 0,
    ep.video?.duration || 0,
    scriptMaxEnd
  );
  const existingClips = Array.isArray(ep.videoClips) ? ep.videoClips : [];
  let preparedClips;
  if (existingClips.length === 0 && ep.video && epDur > 0) {
    preparedClips = [
      {
        id: `clip-${ep.id || 'ep'}-full`,
        trackId: 'video-1',
        trackRow: 0,
        start: 0,
        end: epDur,
        sourceStart: 0,
        sourceEnd: epDur,
        duration: epDur,
        name: ep.video.originalFilename || ep.video.fileName || 'Full Video',
        videoUrl: ep.video.videoUrl || ep.videoFile || null,
        videoId: ep.video.videoId,
      },
    ];
  } else {
    const normalized = normalizeClips(existingClips, epDur);
    if (normalized.length === 1 && normalized[0].start === 0 && epDur > 15 && normalized[0].end < epDur - 2) {
      normalized[0].end = epDur;
      normalized[0].sourceEnd = epDur;
      normalized[0].duration = epDur;
    }
    preparedClips = normalized;
  }
  return { episode: ep, script, registry: activeRegistry, epDur, clips: preparedClips };
}

function mergeGlossaryPreservingFields(incomingGlossary, prevGlossary) {
  const inc = incomingGlossary && typeof incomingGlossary === 'object' ? incomingGlossary : null;
  const prev = prevGlossary && typeof prevGlossary === 'object' ? prevGlossary : null;
  if (!inc && !prev) return { characters: [], terms: [], relationships: [] };
  if (!inc) return prev;
  if (!prev) return inc;
  const incChars = Array.isArray(inc.characters) && inc.characters.length > 0 ? inc.characters : null;
  const prevChars = Array.isArray(prev.characters) && prev.characters.length > 0 ? prev.characters : null;
  const incTerms = Array.isArray(inc.terms) && inc.terms.length > 0 ? inc.terms : null;
  const prevTerms = Array.isArray(prev.terms) && prev.terms.length > 0 ? prev.terms : null;
  const incRels = Array.isArray(inc.relationships) ? inc.relationships : null;
  const prevRels = Array.isArray(prev.relationships) ? prev.relationships : null;
  return {
    ...prev,
    ...inc,
    characters: incChars || prevChars || [],
    terms: incTerms || prevTerms || [],
    relationships: incRels !== null ? incRels : (prevRels || []),
  };
}

function mergeServerSummarySeriesList(prevList, incomingList, options = {}) {
  const forceServerTruth = Boolean(options && options.forceServerTruth);
  const prevById = new Map((Array.isArray(prevList) ? prevList : []).filter(Boolean).map((s) => [s.id, s]));
  return (Array.isArray(incomingList) ? incomingList : []).map((srvSeries) => {
    if (!srvSeries) return srvSeries;
    const prevSeries = prevById.get(srvSeries.id);
    if (!prevSeries) return srvSeries;

    const prevEpById = new Map((prevSeries.episodes || []).filter(Boolean).map((ep) => [String(ep.id), ep]));
    const mergedGlossary = mergeGlossaryPreservingFields(srvSeries.glossary, prevSeries.glossary);

    const mergedEpisodes = (srvSeries.episodes || []).map((srvEp) => {
      if (!srvEp) return srvEp;
      const prevEp = prevEpById.get(String(srvEp.id));
      if (!prevEp) return srvEp;

      // On forced server refresh (e.g. after explicit SRT/CSV upload-replace), never retain stale local episode data
      if (forceServerTruth) {
        return srvEp;
      }

      // Keep already-hydrated heavy payload only when summary state matches server state cleanly
      if (srvEp.isSummary && !prevEp.isSummary && Array.isArray(prevEp.scriptData?.segments)) {
        const srvMod = Number(srvEp.lastModified || 0);
        const prevMod = Number(prevEp.lastModified || 0);
        const srvScriptAt = Number(srvEp.scriptData?.updatedAt || 0);
        const prevScriptAt = Number(prevEp.scriptData?.updatedAt || 0);
        const srvSegs = Number(srvEp.summaryStats?.n ?? srvEp.segmentCount ?? srvEp.scriptData?.totalSegments ?? 0);
        const prevSegs = prevEp.scriptData.segments.length;
        const sameFlags =
          Boolean(srvEp.audioGenerated) === Boolean(prevEp.audioGenerated) &&
          Boolean(srvEp.audioOutdated) === Boolean(prevEp.audioOutdated) &&
          Boolean(srvEp.autoFitted) === Boolean(prevEp.autoFitted) &&
          Boolean(srvEp.isDemucsDone) === Boolean(prevEp.isDemucsDone) &&
          Boolean(srvEp.renderedVideo) === Boolean(prevEp.renderedVideo) &&
          (srvEp.cleanBgmMode || null) === (prevEp.cleanBgmMode || null) &&
          (srvEp.separationPreset || null) === (prevEp.separationPreset || null);
        const srvClipsAt = Number(srvEp.videoClipsUpdatedAt || 0);
        const prevClipsAt = Number(prevEp.videoClipsUpdatedAt || 0);
        const missingLocalClips = Boolean(
          srvEp.hasVideoClips && (!Array.isArray(prevEp.videoClips) || prevEp.videoClips.length === 0)
        );
        const missingLocalVideo = Boolean(
          srvEp.hasVideo && !(prevEp.video?.videoUrl || prevEp.videoUrl || prevEp.videoFile || prevEp.video?.videoId)
        );
        const missingLocalBgm = Boolean(
          (srvEp.isDemucsDone || srvEp.hasDemucs) && !prevEp.bgmAudioUrl
        );
        const localScriptStrictlyNewer = prevSegs > 0 && prevScriptAt > srvScriptAt;
        if (
          !missingLocalClips &&
          !missingLocalVideo &&
          !missingLocalBgm &&
          srvClipsAt <= prevClipsAt &&
          srvScriptAt <= prevScriptAt &&
          (localScriptStrictlyNewer || (sameFlags && srvMod <= prevMod && srvSegs === prevSegs))
        ) {
          return {
            ...prevEp,
            status: localScriptStrictlyNewer ? prevEp.status : (srvEp.status || prevEp.status),
            title: srvEp.title || prevEp.title,
            displayTitle: srvEp.displayTitle || prevEp.displayTitle,
            separationPreset: srvEp.separationPreset || prevEp.separationPreset,
            cleanBgmMode: srvEp.cleanBgmMode || prevEp.cleanBgmMode,
            bgmAudioUrl: prevEp.bgmAudioUrl || srvEp.bgmAudioUrl || null,
            separationPresetsReady: Array.isArray(srvEp.separationPresetsReady)
              ? srvEp.separationPresetsReady
              : (srvEp.isDemucsDone ? prevEp.separationPresetsReady : []),
            isSummary: false,
          };
        }
      }
      return srvEp;
    });

    const srvOcrAt = Number(srvSeries.ocrRegion?.updatedAt || 0);
    const prevOcrAt = Number(prevSeries.ocrRegion?.updatedAt || 0);
    const mergedOcrRegion = prevOcrAt > srvOcrAt
      ? prevSeries.ocrRegion
      : (Object.prototype.hasOwnProperty.call(srvSeries, 'ocrRegion') ? srvSeries.ocrRegion : prevSeries.ocrRegion);
    const mergedTranslationProvider = Object.prototype.hasOwnProperty.call(srvSeries, 'translationProvider')
      ? srvSeries.translationProvider
      : prevSeries.translationProvider;

    return {
      ...srvSeries,
      ...(mergedOcrRegion ? { ocrRegion: mergedOcrRegion } : {}),
      ...(mergedTranslationProvider ? { translationProvider: mergedTranslationProvider } : {}),
      glossary: mergedGlossary,
      episodes: mergedEpisodes,
    };
  });
}

const episodeEtags = new WeakMap();
const STORAGE_SERIES_LIST_ETAG_KEY = 'KHMER_AI_SERIES_LIST_SWR_ETAG_V1';
const SERIES_LIST_FRESH_TTL_MS = 10_000;

function readCachedSeriesListEtag() {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(STORAGE_SERIES_LIST_ETAG_KEY) || null) : null;
  } catch (_) {
    return null;
  }
}

function writeCachedSeriesListEtag(etag) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (etag) {
      localStorage.setItem(STORAGE_SERIES_LIST_ETAG_KEY, etag);
    } else {
      localStorage.removeItem(STORAGE_SERIES_LIST_ETAG_KEY);
    }
  } catch (_) {}
}

function isLocalPlaceholderEpisode(ep) {
  if (!ep || ep.isSummary) return false;
  const hasAnyMedia = Boolean(
    ep.hasVideo ||
    ep.video ||
    ep.videoPath ||
    ep.sourceVideoPath ||
    ep.videoFile ||
    ep.hasScript ||
    ep.hasAudio ||
    ep.audioGenerated ||
    ep.fullAudioUrl ||
    ep.renderedVideo ||
    (Array.isArray(ep.scriptData?.segments) && ep.scriptData.segments.length > 0) ||
    Number(ep.scriptData?.totalSegments || ep.totalSegments || 0) > 0
  );
  return !hasAnyMedia && (ep.status === 'idle' || !ep.status);
}

function needsFullEpisodeHydration(ep) {
  if (!ep || isLocalPlaceholderEpisode(ep)) return false;
  if (ep.isSummary || !Array.isArray(ep.scriptData?.segments)) return true;
  const hasPlayableVideoRef = Boolean(
    ep.video?.videoUrl || ep.videoUrl || ep.videoFile || ep.video?.videoId
  );
  if (ep.hasVideo && !hasPlayableVideoRef) return true;
  if ((ep.isDemucsDone || ep.hasDemucs) && !ep.bgmAudioUrl) return true;
  return false;
}

async function fetchEpisode(seriesId, episodeId, signal, priority, previous) {
  const url = `/api/series/${encodeURIComponent(seriesId)}/episodes/${encodeURIComponent(episodeId)}`;
  const etag = previous && episodeEtags.get(previous);
  const res = await fetchResilientGet(url, {
    signal, priority, cache: 'no-store',
    headers: etag ? { 'If-None-Match': etag } : undefined,
  });
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(`Failed to load episode (${res.status})`);
  const { episode } = await res.json();
  if (episode && res.headers.get('ETag')) episodeEtags.set(episode, res.headers.get('ETag'));
  return episode;
}

/**
 * Custom Hook for Series & Multi-Episode Management
 */
export function useSeriesManager({
  selectedVideo,
  setSelectedVideo,
  videoMetadata,
  setVideoMetadata,
  scriptData,
  setScriptData,
  speakerRegistry,
  setSpeakerRegistry,
  audioGenerated,
  setAudioGenerated,
  audioOutdated,
  setAudioOutdated,
  fullAudioPath,
  setFullAudioPath,
  fullAudioUrl,
  setFullAudioUrl,
  duration,
  setDuration,
  videoClips,
  setVideoClips,
  hydrateVideoClips = null,
  videoClipsUpdatedAt,
  setVideoClipsUpdatedAt,
  activeClipId,
  setActiveClipId,
  selectedSegmentId,
  setSelectedSegmentId,
  renderedVideo,
  setRenderedVideo,
  voiceSettings,
  setVoiceSettings,
  setVideoThumbnails,
  setMediaAssets,
  setCurrentTime,
  setLeftTab,
  activeRequestRef,
  clearHistory,
  handleClearVideo,
}) {
  const [seriesList, setSeriesList] = useState(loadSeriesList);
  const [activeSeriesIdState, setActiveSeriesIdState] = useState(getActiveSeriesId);
  const [activeEpisodeIdState, setActiveEpisodeIdState] = useState(getActiveEpisodeId);

  // Reference to current active series/episode IDs to prevent stale closures in async effects
  const activeSeriesIdRef = useRef(activeSeriesIdState);
  activeSeriesIdRef.current = activeSeriesIdState;
  const activeEpisodeIdRef = useRef(activeEpisodeIdState);
  activeEpisodeIdRef.current = activeEpisodeIdState;

  // Initialization flag: prevents auto-save effect from wiping localStorage on initial mount
  const isInitializedRef = useRef(false);
  // Transition guard: prevents debounced auto-save from writing stale workspace state during episode switch/delete
  const isTransitioningRef = useRef(false);

  const activeSeries = seriesList.find((s) => s.id === activeSeriesIdState) || seriesList[0] || null;
  const activeEpisode = (activeSeries?.episodes || []).find((e) => e.id === activeEpisodeIdState) || activeSeries?.episodes?.[0] || null;

  const latestSeriesListRef = useRef(seriesList);
  latestSeriesListRef.current = seriesList;
  const latestScriptDataRef = useRef(scriptData);
  latestScriptDataRef.current = scriptData;
  const latestVideoClipsUpdatedAtRef = useRef(videoClipsUpdatedAt);
  latestVideoClipsUpdatedAtRef.current = videoClipsUpdatedAt;
  const switchSeriesSeqRef = useRef(0);
  const lastVideoEditMutationAtRef = useRef(0);
  const lastSeriesListSyncAtRef = useRef(0);
  const seriesListEtagRef = useRef(readCachedSeriesListEtag());
  const inFlightSeriesListFetchRef = useRef(null);

  const episodeRequest = useRef(null);
  const compactEpisodes = useRef(new WeakSet());
  const workspaces = useRef(new Map());
  const thumbnails = useRef(new Map());
  const thumbnailRequest = useRef(null);
  const workspaceBaseline = useRef(null);
  const lastSavedSnapshot = useRef(null);
  const currentSnapshot = useRef(null);
  const readWorkspace = useCallback((series, record, fullEpisode = null) => {
    const revision = [record.lastModified, record.scriptData?.updatedAt, record.videoClipsUpdatedAt];
    const key = JSON.stringify([series?.id, record.id, ...revision]);
    const cache = workspaces.current;
    let entry = cache.get(key);
    if (!entry || entry.record !== record || entry.glossary !== series?.glossary || fullEpisode) {
      entry = { ...prepareEpisode(fullEpisode || record, series), record, glossary: series?.glossary,
        complete: Boolean(fullEpisode || (!record.isSummary && !compactEpisodes.current.has(record) && !(record.scriptData?.totalSegments > (record.scriptData?.segments?.length || 0)))) };
    }
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > 6) cache.delete(cache.keys().next().value);
    return entry;
  }, []);

  // Stable reference to external setters to prevent applyEpisodeToWorkspace from recreating on every render
  const callbacksRef = useRef({});
  callbacksRef.current = {
    setSelectedVideo,
    setVideoMetadata,
    setScriptData,
    setSpeakerRegistry,
    setAudioGenerated,
    setAudioOutdated,
    setFullAudioPath,
    setFullAudioUrl,
    setDuration,
    setCurrentTime,
    setVideoClips,
    hydrateVideoClips,
    setVideoClipsUpdatedAt,
    setActiveClipId,
    setSelectedSegmentId,
    setRenderedVideo,
    setVoiceSettings,
    setMediaAssets,
    setVideoThumbnails,
    setLeftTab,
    clearHistory,
    handleClearVideo,
  };

  // Helper to apply an episode state to the React workspace (stable reference)
  const applyEpisodeToWorkspace = useCallback((ep, explicitSeriesId = null, options = {}) => {
    if (!ep) return;
    const preservePlaybackContext = Boolean(options.preservePlaybackContext);
    const cb = callbacksRef.current;
    const resolvedSeriesId = explicitSeriesId || activeSeriesIdRef.current || getActiveSeriesId();

    if (preservePlaybackContext) {
      if (options.forceResetBaseline) {
        workspaceBaseline.current = null;
      }
      const series = latestSeriesListRef.current.find((s) => s.id === resolvedSeriesId);
      const workspace = options.prepared || readWorkspace(series, ep);
      const cleanScript = workspace.script && Array.isArray(workspace.script.segments)
        ? {
            ...workspace.script,
            segments: workspace.script.segments.map((seg) => {
              if (!seg || typeof seg !== 'object') return seg;
              const badAudio = (seg.audioUrl && !isAudioUrlForEpisodeScope(seg.audioUrl, resolvedSeriesId, ep.id)) ||
                (seg.audioPath && !isAudioUrlForEpisodeScope(seg.audioPath, resolvedSeriesId, ep.id));
              if (!badAudio && !(seg.rawAudioPath && !isAudioUrlForEpisodeScope(seg.rawAudioPath, resolvedSeriesId, ep.id))) {
                return seg;
              }
              return {
                ...seg,
                ...(badAudio ? { audioUrl: null, audioPath: null, audioFile: null, audioGenerated: false } : {}),
                ...(seg.rawAudioPath && !isAudioUrlForEpisodeScope(seg.rawAudioPath, resolvedSeriesId, ep.id)
                  ? { rawAudioPath: null, rawAudioFile: null }
                  : {}),
              };
            }),
          }
        : workspace.script;
      if (workspace.registry && Object.keys(workspace.registry).length > 0) {
        cb.setSpeakerRegistry?.(workspace.registry);
      }
      if (cleanScript) {
        cb.setScriptData?.(cleanScript);
      }
      if (cb.setAudioGenerated) {
        cb.setAudioGenerated(Boolean(ep.audioGenerated));
      }
      if (cb.setAudioOutdated) {
        cb.setAudioOutdated(Boolean(ep.audioOutdated || ep.isAudioOutdated));
      }
      const isMatchingEpAudio = (audioRef) => {
        if (!audioRef || typeof audioRef !== 'string') return false;
        if (!isAudioUrlForEpisodeScope(audioRef, resolvedSeriesId, ep.id)) return false;
        if (audioRef.includes('/episodes/') || audioRef.includes('\\episodes\\')) {
          return audioRef.includes(`/episodes/${ep.id}/`) || audioRef.includes(`\\episodes\\${ep.id}\\`);
        }
        return false;
      };
      if (cb.setFullAudioPath) {
        cb.setFullAudioPath(isMatchingEpAudio(ep.fullAudioPath) ? ep.fullAudioPath : null);
      }
      if (cb.setFullAudioUrl) {
        cb.setFullAudioUrl(isMatchingEpAudio(ep.fullAudioUrl) ? ep.fullAudioUrl : null);
      }
      if (options.videoClipsChanged) {
        if (cb.hydrateVideoClips) {
          cb.hydrateVideoClips(workspace.clips || [], ep.videoClipsUpdatedAt || 0);
        } else {
          cb.setVideoClips?.(workspace.clips || []);
          cb.setVideoClipsUpdatedAt?.(Number(ep.videoClipsUpdatedAt || 0));
        }
      }
      if (options.renderedVideoChanged && cb.setRenderedVideo) {
        const resolvedVe = resolveEffectiveVideoEditSettings({ episode: ep, series });
        const cleanRv = sanitizeRenderedVideo(ep.renderedVideo);
        cb.setRenderedVideo(
          cleanRv && isRenderedYoutubeTransformMismatch(cleanRv, resolvedVe) ? null : cleanRv
        );
      }
      return;
    }

    workspaceBaseline.current = null;
    thumbnailRequest.current?.abort();
    const controller = new AbortController();
    thumbnailRequest.current = controller;

    // If episode has no video yet (e.g. freshly created or reset episode), purge workspace cleanly
    if (!ep.video && !(ep.isSummary && ep.hasVideo)) {
      if (cb.handleClearVideo) {
        cb.handleClearVideo();
      } else {
        if (cb.setSelectedVideo) cb.setSelectedVideo(null);
        if (cb.setVideoMetadata) cb.setVideoMetadata(null);
        if (cb.setScriptData) cb.setScriptData(null);
        if (cb.setSpeakerRegistry) cb.setSpeakerRegistry({});
        if (cb.setAudioGenerated) cb.setAudioGenerated(false);
        if (cb.setAudioOutdated) cb.setAudioOutdated(false);
        if (cb.setFullAudioPath) cb.setFullAudioPath(null);
        if (cb.setFullAudioUrl) cb.setFullAudioUrl(null);
        if (cb.setDuration) cb.setDuration(0);
        if (cb.setCurrentTime) cb.setCurrentTime(0);
        if (cb.setVideoClips) cb.setVideoClips([]);
        if (cb.setActiveClipId) cb.setActiveClipId(null);
        if (cb.setSelectedSegmentId) cb.setSelectedSegmentId(null);
        if (cb.setRenderedVideo) cb.setRenderedVideo(null);
        if (cb.setMediaAssets) cb.setMediaAssets([]);
        if (cb.setVideoThumbnails) cb.setVideoThumbnails([]);
        if (cb.clearHistory) cb.clearHistory();
        if (cb.setLeftTab) cb.setLeftTab('media');
      }
      if (cb.setVoiceSettings) {
        const emptySeries = latestSeriesListRef.current.find((s) => s.id === resolvedSeriesId);
        const resolvedVe = resolveEffectiveVideoEditSettings({ episode: ep, series: emptySeries });
        cb.setVoiceSettings((prev) =>
          resolveStickyVoiceSettings({
            prevSettings: prev,
            savedGlobalSettings: loadSavedVoiceSettings(),
            episodeVoiceSettings: null,
            resolvedVideoEditSettings: resolvedVe,
          })
        );
      }
      return;
    }

    // Wait for full episode fetch instead of overwriting workspace with incomplete summary record
    if (ep.isSummary && !ep.video?.videoUrl && !ep.videoFile && !Array.isArray(ep.scriptData?.segments)) {
      return;
    }

    if (cb.setSelectedVideo) {
      const topVideoUrl = ep.videoUrl || ep.videoFile || null;
      const resolvedVid = ep.video ? {
        ...ep.video,
        videoUrl: ep.video.videoUrl || topVideoUrl || (ep.video.videoId ? (ep.video.videoId.startsWith('/') ? ep.video.videoId : `/uploads/${ep.video.videoId}`) : null),
      } : (topVideoUrl ? {
        videoId: ep.id,
        fileName: ep.originalFilename || ep.title,
        videoUrl: topVideoUrl,
        videoPath: ep.sourceVideoPath,
      } : null);
      cb.setSelectedVideo(resolvedVid);
    }
    if (cb.setVideoMetadata) {
      cb.setVideoMetadata(ep.metadata || null);
    }
    const series = latestSeriesListRef.current.find((s) => s.id === resolvedSeriesId);
    const workspace = options.prepared || readWorkspace(series, ep);
    const cleanScript = workspace.script && Array.isArray(workspace.script.segments)
      ? {
          ...workspace.script,
          segments: workspace.script.segments.map((seg) => {
            if (!seg || typeof seg !== 'object') return seg;
            const badAudio = (seg.audioUrl && !isAudioUrlForEpisodeScope(seg.audioUrl, resolvedSeriesId, ep.id)) ||
              (seg.audioPath && !isAudioUrlForEpisodeScope(seg.audioPath, resolvedSeriesId, ep.id));
            if (!badAudio && !(seg.rawAudioPath && !isAudioUrlForEpisodeScope(seg.rawAudioPath, resolvedSeriesId, ep.id))) {
              return seg;
            }
            return {
              ...seg,
              ...(badAudio ? { audioUrl: null, audioPath: null, audioFile: null, audioGenerated: false } : {}),
              ...(seg.rawAudioPath && !isAudioUrlForEpisodeScope(seg.rawAudioPath, resolvedSeriesId, ep.id)
                ? { rawAudioPath: null, rawAudioFile: null }
                : {}),
            };
          }),
        }
      : workspace.script;
    cb.setSpeakerRegistry?.(workspace.registry);
    cb.setScriptData?.(cleanScript || null);
    if (cb.setAudioGenerated) {
      cb.setAudioGenerated(Boolean(ep.audioGenerated));
    }
    if (cb.setAudioOutdated) {
      cb.setAudioOutdated(Boolean(ep.audioOutdated || ep.isAudioOutdated));
    }
    // Episode Audio Isolation: verify audio references belong to BOTH this series AND this episode
    const isMatchingEpAudio = (audioRef) => {
      if (!audioRef || typeof audioRef !== 'string') return false;
      if (!isAudioUrlForEpisodeScope(audioRef, resolvedSeriesId, ep.id)) return false;
      if (audioRef.includes('/episodes/') || audioRef.includes('\\episodes\\')) {
        return audioRef.includes(`/episodes/${ep.id}/`) || audioRef.includes(`\\episodes\\${ep.id}\\`);
      }
      return false;
    };

    if (cb.setFullAudioPath) {
      cb.setFullAudioPath(isMatchingEpAudio(ep.fullAudioPath) ? ep.fullAudioPath : null);
    }
    if (cb.setFullAudioUrl) {
      cb.setFullAudioUrl(isMatchingEpAudio(ep.fullAudioUrl) ? ep.fullAudioUrl : null);
    }
    const epDur = workspace.epDur ?? (ep.duration || 0);

    if (cb.setDuration) {
      cb.setDuration(epDur || ep.duration || 0);
    }
    if (cb.setCurrentTime) {
      // Restore persisted per-episode playhead time from localStorage (never from series.json)
      const savedView = loadEpisodeTimelineViewState(resolvedSeriesId, ep.id);
      const rawSavedTime = savedView && Number.isFinite(savedView.playheadSec) ? savedView.playheadSec : 0;
      const restoredTime = rawSavedTime > 0
        ? (epDur > 0 ? Math.min(rawSavedTime, epDur) : rawSavedTime)
        : 0;
      cb.setCurrentTime(parseFloat(restoredTime.toFixed(2)));
    }
    if (cb.hydrateVideoClips) {
      cb.hydrateVideoClips(workspace.clips || [], ep.videoClipsUpdatedAt || 0);
    } else {
      if (cb.setVideoClips) {
        cb.setVideoClips(workspace.clips || []);
      }
      if (cb.setVideoClipsUpdatedAt) {
        cb.setVideoClipsUpdatedAt(Number(ep.videoClipsUpdatedAt || 0));
      }
    }
    if (cb.setActiveClipId) {
      cb.setActiveClipId(ep.activeClipId || null);
    }
    if (cb.setSelectedSegmentId) {
      cb.setSelectedSegmentId(ep.selectedSegmentId || null);
    }
    const resolvedVe = resolveEffectiveVideoEditSettings({ episode: ep, series });
    if (cb.setRenderedVideo) {
      const cleanRv = sanitizeRenderedVideo(ep.renderedVideo);
      cb.setRenderedVideo(
        cleanRv && isRenderedYoutubeTransformMismatch(cleanRv, resolvedVe) ? null : cleanRv
      );
    }
    if (cb.setVoiceSettings) {
      const savedGlobal = loadSavedVoiceSettings();
      cb.setVoiceSettings((prev) => {
        const resolved = resolveStickyVoiceSettings({
          prevSettings: prev,
          savedGlobalSettings: savedGlobal,
          episodeVoiceSettings: ep.voiceSettings || null,
          resolvedVideoEditSettings: resolvedVe,
        });
        return {
          ...resolved,
          enableDemucs: true,
        };
      });
    }
    if (cb.setMediaAssets) {
      if (ep.video) {
        cb.setMediaAssets([
          {
            id: `asset-${ep.id}`,
            videoId: ep.video.videoId,
            videoUrl: ep.video.videoUrl || ep.videoFile || null,
            fileName: ep.video.originalFilename || ep.video.fileName,
            originalFilename: ep.video.originalFilename || ep.video.fileName,
            displayTitle: ep.video.displayTitle || ep.displayTitle || (ep.video.fileName ? ep.video.fileName.replace(/\.[^/.]+$/, '').trim() : ''),
            size: ep.video.size,
            durationSec: ep.duration || ep.metadata?.durationSec || 0,
            resolution: ep.metadata?.resolution,
          },
        ]);
      } else {
        cb.setMediaAssets([]);
      }
    }
    if (cb.setVideoThumbnails) {
      const resolvedVidUrl = ep.video?.videoUrl || ep.videoFile || (ep.video?.videoId ? (ep.video.videoId.startsWith('/') ? ep.video.videoId : `/uploads/${ep.video.videoId}`) : null);
      const vidRef = ep.video?.videoId || resolvedVidUrl;
      const dur = ep.duration || 30;
      const key = JSON.stringify([resolvedSeriesId, ep.id, vidRef, resolvedVidUrl, dur]);
      const cached = thumbnails.current.get(key);
      cb.setVideoThumbnails(cached || []);
      if (vidRef && !cached) {
        const timer = setTimeout(async () => {
          let result = await fetchVideoThumbnails(vidRef, dur, controller.signal);
          if (controller.signal.aborted) return;
          if (!result?.length && resolvedVidUrl) {
            result = await generateVideoThumbnails(resolvedVidUrl, dur, null, controller.signal);
          }
          if (!controller.signal.aborted && result?.length) {
            thumbnails.current.set(key, result);
            if (thumbnails.current.size > 6) thumbnails.current.delete(thumbnails.current.keys().next().value);
            cb.setVideoThumbnails(result);
          }
        }, 350);
        controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      }
    }
    if (cb.clearHistory) {
      cb.clearHistory();
    }
    // Auto-align left workflow tab to the episode's actual stage:
    // If episode has no video yet, automatically open Step 1 (media) so user can import video directly!
    if (cb.setLeftTab && !options.preserveTab) {
      if (!ep.video?.videoId && !ep.video?.videoUrl && !ep.videoUrl && !ep.videoFile) {
        cb.setLeftTab('media');
      } else if (ep.scriptData?.segments?.length > 0) {
        cb.setLeftTab('subtitles');
      } else {
        cb.setLeftTab('script');
      }
    }
  }, [readWorkspace]);

  // Sync state on initial mount (runs once on mount)
  useEffect(() => {
    let cancelled = false;
    const storedSeriesId = getActiveSeriesId();
    const storedEpisodeId = getActiveEpisodeId();
    const { seriesList: sList, series, episode } = loadActiveSeriesAndEpisode();
    for (const local of sList) {
      for (const ep of local.episodes || []) compactEpisodes.current.add(ep);
    }
    const initialSequence = switchSeriesSeqRef.current;
    setSeriesList(sList);
    setActiveSeriesIdState(series.id);
    setActiveEpisodeIdState(episode.id);
    activeEpisodeIdRef.current = episode.id;

    // Apply initial episode state to workspace
    if (episode) {
      activeSeriesIdRef.current = series?.id || activeSeriesIdRef.current;
      applyEpisodeToWorkspace(episode, series?.id);
    }

    const markInitialized = () => {
      if (!cancelled && !isInitializedRef.current) {
        isInitializedRef.current = true;
      }
    };

    // Safety fallback so initialization never stalls indefinitely if backend is offline
    const fallbackTimer = setTimeout(markInitialized, 1500);

    // Flush any pending recovered timeline writes from a previous session or sudden reload
    // Recover captured edits before the initial server read so reload displays the persisted version.
    restorePendingEpisodeSyncs()
      .then(() => flushAllPendingTimelinePersists())
      .then(() => {
        const hasCachedList = Array.isArray(latestSeriesListRef.current) && latestSeriesListRef.current.length > 0;
        const headers = hasCachedList && seriesListEtagRef.current
          ? { 'If-None-Match': seriesListEtagRef.current }
          : undefined;
        return fetch('/api/series?summary=1', { headers });
      })
      .then(async (res) => {
        lastSeriesListSyncAtRef.current = Date.now();
        if (res.status === 304) {
          return { notModified: true };
        }
        const nextEtag = res.headers?.get?.('ETag') || null;
        if (nextEtag) {
          seriesListEtagRef.current = nextEtag;
          writeCachedSeriesListEtag(nextEtag);
        }
        return res.json();
      })
      .then(async (data) => {
        if (cancelled || initialSequence !== switchSeriesSeqRef.current) return;
        if (data?.notModified) {
          // 304 Not Modified: localStorage cache already matches backend truth in 0ms;
          // still hydrate active series glossary / active episode if currently summary-only.
          const cachedList = latestSeriesListRef.current || [];
          const currentStoredId = getActiveSeriesId();
          const resolvedSeriesId = currentStoredId || storedSeriesId || series?.id;
          const targetSeries = cachedList.find((s) => s.id === resolvedSeriesId) || cachedList[0];
          const userMovedOffInitial = activeEpisodeIdRef.current && activeEpisodeIdRef.current !== episode?.id;
          const preferredEpId = userMovedOffInitial
            ? activeEpisodeIdRef.current
            : (storedEpisodeId || episode?.id);
          const targetEp = targetSeries
            ? ((targetSeries.episodes || []).find((e) => e.id === preferredEpId) || targetSeries.episodes?.[0])
            : null;
          if (targetSeries && targetEp) {
            try {
              const isLocalPlaceholderSeries =
                /^series_\d+$/.test(String(targetSeries.id || '')) &&
                !targetEp.isSummary &&
                !targetEp.hasVideo &&
                !targetEp.video;
              const needGlossary = !isLocalPlaceholderSeries && (!Array.isArray(targetSeries.glossary?.characters) || targetSeries.glossary.characters.length === 0);
              const needFullEp = needsFullEpisodeHydration(targetEp);
              if (needGlossary || needFullEp) {
                const [seriesSumRes, fullEp] = await Promise.all([
                  needGlossary
                    ? fetch(`/api/series/${encodeURIComponent(targetSeries.id)}?summary=1&includeGlossary=1`).then((r) => r.json()).catch(() => null)
                    : Promise.resolve(null),
                  needFullEp
                    ? fetchEpisode(targetSeries.id, targetEp.id, undefined, 'high', targetEp).catch(() => null)
                    : Promise.resolve(null),
                ]);
                if (cancelled || initialSequence !== switchSeriesSeqRef.current) return;
                const serverGlossary = seriesSumRes?.success && seriesSumRes.series?.glossary ? seriesSumRes.series.glossary : null;
                if (serverGlossary || fullEp) {
                  setSeriesList((prevList) => {
                    const nextList = (prevList || []).map((s) => {
                      if (s.id !== targetSeries.id) return s;
                      return {
                        ...s,
                        ...(serverGlossary ? { glossary: mergeGlossaryPreservingFields(serverGlossary, s.glossary) } : {}),
                        episodes: (s.episodes || []).map((item) => (
                          item.id === targetEp.id && fullEp ? { ...fullEp, isSummary: false } : item
                        )),
                      };
                    });
                    try { saveSeriesList(nextList); } catch (_) {}
                    return nextList;
                  });
                }
                if (fullEp) {
                  const isPlayingSameEp = Boolean(
                    typeof window !== 'undefined' &&
                    window.__timelineIsPlaying &&
                    String(targetEp.id) === String(activeEpisodeIdRef.current)
                  );
                  applyEpisodeToWorkspace(
                    fullEp,
                    targetSeries.id,
                    isPlayingSameEp ? { preservePlaybackContext: true, preserveTab: true } : {}
                  );
                }
              }
            } catch (_) {}
          }
          return;
        }
        if (data?.success && Array.isArray(data.series)) {
          if (data.series.length === 0) {
            // When server returns 0 series (e.g. uploads/projects folder was wiped or deleted on disk),
            // reset frontend state & localStorage so deleted series do not persist as ghosts.
            const freshSeries = createDefaultSeries('រឿងភាគ (Series 1)');
            setActiveSeriesId(freshSeries.id);
            setActiveSeriesIdState(freshSeries.id);
            activeSeriesIdRef.current = freshSeries.id;
            setActiveEpisodeId(freshSeries.episodes[0].id);
            setActiveEpisodeIdState(freshSeries.episodes[0].id);
            activeEpisodeIdRef.current = freshSeries.episodes[0].id;
            setSeriesList([freshSeries]);
            try {
              saveSeriesList([freshSeries]);
            } catch (_) {}
            applyEpisodeToWorkspace(freshSeries.episodes[0], freshSeries.id);
          } else {
            const summaryList = sanitizeAndHealSeriesList(data.series);
            const mergedList = mergeServerSummarySeriesList(latestSeriesListRef.current, summaryList);
            const currentStoredId = getActiveSeriesId();
            const resolvedSeriesId = currentStoredId || storedSeriesId || series?.id;
            const targetSeries = mergedList.find((s) => s.id === resolvedSeriesId) || mergedList[0];
            const userMovedOffInitial = activeEpisodeIdRef.current && activeEpisodeIdRef.current !== episode?.id;
            const preferredEpId = userMovedOffInitial
              ? activeEpisodeIdRef.current
              : (storedEpisodeId || episode?.id);
            const targetEp = targetSeries
              ? ((targetSeries.episodes || []).find((e) => e.id === preferredEpId) || targetSeries.episodes?.[0])
              : null;

            if (targetSeries) {
              setActiveSeriesId(targetSeries.id);
              setActiveSeriesIdState(targetSeries.id);
              activeSeriesIdRef.current = targetSeries.id;
            }
            if (targetEp) {
              setActiveEpisodeId(targetEp.id);
              setActiveEpisodeIdState(targetEp.id);
              activeEpisodeIdRef.current = targetEp.id;
            }

            setSeriesList(mergedList);
            try {
              saveSeriesList(mergedList);
            } catch (_) {}

            if (targetEp && !targetEp.isSummary && Array.isArray(targetEp.scriptData?.segments)) {
              const isPlayingSameEp = Boolean(
                typeof window !== 'undefined' &&
                window.__timelineIsPlaying &&
                String(targetEp.id) === String(activeEpisodeIdRef.current)
              );
              applyEpisodeToWorkspace(
                targetEp,
                targetSeries?.id,
                isPlayingSameEp ? { preservePlaybackContext: true, preserveTab: true } : {}
              );
            }

            // Hydrate active series glossary + ONLY the single active Studio episode on startup
            if (targetSeries && targetEp) {
              try {
                const needGlossary = !Array.isArray(targetSeries.glossary?.characters) || targetSeries.glossary.characters.length === 0;
                const needFullEp = needsFullEpisodeHydration(targetEp);
                const [seriesSumRes, fullEp] = await Promise.all([
                  needGlossary
                    ? fetch(`/api/series/${encodeURIComponent(targetSeries.id)}?summary=1&includeGlossary=1`).then((r) => r.json()).catch(() => null)
                    : Promise.resolve(null),
                  needFullEp
                    ? fetchEpisode(targetSeries.id, targetEp.id, undefined, 'high', targetEp).catch(() => null)
                    : Promise.resolve(null),
                ]);
                if (cancelled || initialSequence !== switchSeriesSeqRef.current) return;
                const serverGlossary = seriesSumRes?.success && seriesSumRes.series?.glossary ? seriesSumRes.series.glossary : null;
                if (serverGlossary || fullEp) {
                  setSeriesList((prevList) => {
                    const nextList = (prevList || []).map((s) => {
                      if (s.id !== targetSeries.id) return s;
                      return {
                        ...s,
                        ...(serverGlossary ? { glossary: mergeGlossaryPreservingFields(serverGlossary, s.glossary) } : {}),
                        episodes: (s.episodes || []).map((item) => (
                          item.id === targetEp.id && fullEp ? { ...fullEp, isSummary: false } : item
                        )),
                      };
                    });
                    try { saveSeriesList(nextList); } catch (_) {}
                    return nextList;
                  });
                }
                if (fullEp) {
                  const isPlayingSameEp = Boolean(
                    typeof window !== 'undefined' &&
                    window.__timelineIsPlaying &&
                    String(targetEp.id) === String(activeEpisodeIdRef.current)
                  );
                  applyEpisodeToWorkspace(
                    fullEp,
                    targetSeries.id,
                    isPlayingSameEp ? { preservePlaybackContext: true, preserveTab: true } : {}
                  );
                } else if (!targetEp.isSummary) {
                  const isPlayingSameEp = Boolean(
                    typeof window !== 'undefined' &&
                    window.__timelineIsPlaying &&
                    String(targetEp.id) === String(activeEpisodeIdRef.current)
                  );
                  applyEpisodeToWorkspace(
                    targetEp,
                    targetSeries.id,
                    isPlayingSameEp ? { preservePlaybackContext: true, preserveTab: true } : {}
                  );
                }
              } catch (_) {}
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(fallbackTimer);
        if (!cancelled) {
          setTimeout(markInitialized, 120);
        }
      });

    return () => {
      cancelled = true;
      episodeRequest.current?.abort();
      thumbnailRequest.current?.abort();
      clearTimeout(fallbackTimer);
    };
  }, [applyEpisodeToWorkspace]);

  const activeClipIdRef = useRef(activeClipId);
  activeClipIdRef.current = activeClipId;
  const selectedSegmentIdRef = useRef(selectedSegmentId);
  selectedSegmentIdRef.current = selectedSegmentId;

  // Extract current workspace snapshot for saving
  const getCurrentWorkspaceSnapshot = useCallback(() => {
    return {
      video: selectedVideo ? {
        videoId: selectedVideo.videoId,
        fileName: selectedVideo.originalFilename || selectedVideo.fileName,
        originalFilename: selectedVideo.originalFilename || selectedVideo.fileName,
        displayTitle: selectedVideo.displayTitle || (selectedVideo.fileName ? selectedVideo.fileName.replace(/\.[^/.]+$/, '').trim() : ''),
        storageFilename: selectedVideo.storageFilename,
        videoUrl: selectedVideo.videoUrl,
        videoPath: selectedVideo.videoPath,
        width: selectedVideo.width || videoMetadata?.width,
        height: selectedVideo.height || videoMetadata?.height,
        resolution: selectedVideo.resolution || videoMetadata?.resolution,
        size: selectedVideo.size,
        sizeBytes: selectedVideo.sizeBytes,
      } : null,
      metadata: videoMetadata || (selectedVideo?.width ? {
        width: selectedVideo.width,
        height: selectedVideo.height,
        resolution: selectedVideo.resolution,
        duration: duration || selectedVideo.durationSec,
        durationSec: duration || selectedVideo.durationSec,
      } : null),
      scriptData,
      speakerRegistry,
      audioGenerated,
      audioOutdated,
      fullAudioPath,
      fullAudioUrl,
      duration,
      videoClips,
      videoClipsUpdatedAt,
      activeClipId: activeClipIdRef.current,
      selectedSegmentId: selectedSegmentIdRef.current,
      renderedVideo,
      voiceSettings: stripLogoSettings(voiceSettings),
    };
  }, [
    selectedVideo,
    videoMetadata,
    scriptData,
    speakerRegistry,
    audioGenerated,
    audioOutdated,
    fullAudioPath,
    fullAudioUrl,
    duration,
    videoClips,
    videoClipsUpdatedAt,
    renderedVideo,
    voiceSettings,
  ]);

  useLayoutEffect(() => {
    currentSnapshot.current = getCurrentWorkspaceSnapshot;
    if (!workspaceBaseline.current) workspaceBaseline.current = getCurrentWorkspaceSnapshot;
  });

  // Auto-persist active episode state to localStorage whenever data changes occur (debounced).
  // Excludes ephemeral UI selection pointers (activeClipId, selectedSegmentId) so playback auto-follow
  // across clip/Gap boundaries never triggers full-series JSON serialization or /sync during playback.
  useEffect(() => {
    // Guard against running auto-persist before initial workspace restore is complete
    if (!isInitializedRef.current) return;
    if (isTransitioningRef.current || workspaceBaseline.current === getCurrentWorkspaceSnapshot) return;
    if (!activeSeriesIdState || !activeEpisodeIdState) return;
    const timer = setTimeout(() => {
      if (isTransitioningRef.current) return;
      const snapshot = getCurrentWorkspaceSnapshot();
      saveEpisodeState(activeSeriesIdState, activeEpisodeIdState, snapshot);
      lastSavedSnapshot.current = getCurrentWorkspaceSnapshot;
    }, 400);
    return () => clearTimeout(timer);
  }, [
    activeSeriesIdState,
    activeEpisodeIdState,
    selectedVideo,
    videoMetadata,
    scriptData,
    speakerRegistry,
    audioGenerated,
    audioOutdated,
    fullAudioPath,
    fullAudioUrl,
    duration,
    videoClips,
    videoClipsUpdatedAt,
    renderedVideo,
    voiceSettings,
    getCurrentWorkspaceSnapshot,
  ]);

  // 1. Switch to another episode safely (Auto-save current episode first)
  const handleSwitchEpisode = useCallback(async (targetEpisodeId) => {
    const series = latestSeriesListRef.current.find((s) => s.id === activeSeriesIdState);
    const target = series?.episodes?.find((ep) => ep.id === targetEpisodeId);
    const previous = activeEpisodeIdRef.current;
    if (!target || targetEpisodeId === previous) return;

    episodeRequest.current?.abort();
    const controller = new AbortController();
    episodeRequest.current = controller;
    const seq = ++switchSeriesSeqRef.current;
    const stillCurrent = () => !controller.signal.aborted && seq === switchSeriesSeqRef.current &&
      activeEpisodeIdRef.current === targetEpisodeId && activeSeriesIdRef.current === series.id;
    const snapshotChanged = previous === activeEpisodeIdState && workspaceBaseline.current &&
      workspaceBaseline.current !== getCurrentWorkspaceSnapshot;
    if (snapshotChanged) {
      const snapshot = getCurrentWorkspaceSnapshot();
      const switchedAt = Date.now();
      const updatedPrevSeriesList = latestSeriesListRef.current.map((s) => (
        s.id === series.id
          ? {
              ...s,
              episodes: (s.episodes || []).map((ep) =>
                ep.id === previous
                  ? {
                      ...ep,
                      ...snapshot,
                      ...(Array.isArray(snapshot.scriptData?.segments) ? { isSummary: false } : {}),
                      lastModified: switchedAt,
                    }
                  : ep
              ),
            }
          : s
      ));
      latestSeriesListRef.current = updatedPrevSeriesList;
      setSeriesList(updatedPrevSeriesList);
      if (getCurrentWorkspaceSnapshot !== lastSavedSnapshot.current) {
        saveEpisodeState(series.id, previous, snapshot);
        lastSavedSnapshot.current = getCurrentWorkspaceSnapshot;
      }
    }

    setActiveEpisodeId(targetEpisodeId);
    setActiveEpisodeIdForSeries(series.id, targetEpisodeId);
    activeEpisodeIdRef.current = targetEpisodeId;
    setActiveEpisodeIdState(targetEpisodeId);
    if (activeRequestRef?.current) activeRequestRef.current.activeEpisodeId = targetEpisodeId;
    isTransitioningRef.current = false;
    const latestSeriesObj = latestSeriesListRef.current.find((s) => s.id === activeSeriesIdState) || series;
    const latestTargetObj = latestSeriesObj?.episodes?.find((ep) => ep.id === targetEpisodeId) || target;
    const prepared = readWorkspace(latestSeriesObj, latestTargetObj);
    applyEpisodeToWorkspace(prepared.episode, series.id, { preserveTab: true, prepared });
    const validate = async () => {
      const edited = () => workspaceBaseline.current && workspaceBaseline.current !== currentSnapshot.current &&
        (prepared.complete || Number(latestScriptDataRef.current?.updatedAt || 0) > Number(prepared.episode?.scriptData?.updatedAt || 0) || Number(latestVideoClipsUpdatedAtRef.current || 0) > Number(prepared.episode?.videoClipsUpdatedAt || 0));
      if (!stillCurrent() || edited()) return;
      try {
        const ep = await fetchEpisode(series.id, target.id, controller.signal, prepared.complete ? 'low' : 'high', prepared.episode);
        if (!stillCurrent() || !ep || edited()) return;
        const cached = prepared.episode;
        const cachedScriptAt = Number(cached.scriptData?.updatedAt || 0);
        const serverScriptAt = Number(ep.scriptData?.updatedAt || 0);
        const cachedClipsAt = Number(cached.videoClipsUpdatedAt || 0);
        const serverClipsAt = Number(ep.videoClipsUpdatedAt || 0);
        const cachedSegCount = Array.isArray(cached.scriptData?.segments) ? cached.scriptData.segments.length : 0;
        const serverSegCount = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments.length : 0;
        const serverHasNewerScript = serverScriptAt > cachedScriptAt || (serverScriptAt === cachedScriptAt && serverSegCount > cachedSegCount);
        const serverHasNewerClips = serverClipsAt > cachedClipsAt || (Boolean(ep.videoClips?.length) && (!Array.isArray(cached.videoClips) || cached.videoClips.length === 0));
        if (prepared.complete && !serverHasNewerScript && !serverHasNewerClips && (Number(cached.lastModified || 0) > Number(ep.lastModified || 0) ||
            cachedScriptAt > serverScriptAt || cachedClipsAt > serverClipsAt)) return;
        // Preserve newer local scoped video-edit settings if user switched rapidly before server sync landed
        const localSeriesNow = (latestSeriesListRef.current || []).find((s) => s.id === series.id);
        const localEpNow = (localSeriesNow?.episodes || []).find((e) => e.id === target.id);
        const localVeAt = Math.max(
          Number(localEpNow?.videoEditSettings?.updatedAt || 0),
          Number(localSeriesNow?.videoEditSettings?.updatedAt || 0),
          lastVideoEditMutationAtRef.current
        );
        const serverVeAt = Number(ep?.videoEditSettings?.updatedAt || 0);
        let mergedEpFromServer = ep;
        if (!serverHasNewerScript && cachedSegCount > 0 && cachedScriptAt > serverScriptAt && cachedSegCount >= serverSegCount) {
          mergedEpFromServer = {
            ...mergedEpFromServer,
            scriptData: cached.scriptData,
            audioOutdated: cached.audioOutdated,
            isAudioOutdated: cached.isAudioOutdated,
          };
        }
        if (localVeAt > serverVeAt) {
          const localResolvedVe = resolveEffectiveVideoEditSettings({ episode: localEpNow || cached, series: localSeriesNow || series });
          mergedEpFromServer = {
            ...ep,
            videoEditSettings: localEpNow?.videoEditSettings || { ...localResolvedVe, updatedAt: localVeAt },
            voiceSettings: { ...(ep.voiceSettings || {}), ...localResolvedVe },
            renderedVideo: localEpNow?.renderedVideo !== undefined ? localEpNow.renderedVideo : ep.renderedVideo,
            renderInvalidatedAt: Math.max(Number(ep.renderInvalidatedAt || 0), Number(localEpNow?.renderInvalidatedAt || 0)),
          };
        }
        // Initial series hydration already supplied full data. Only compare fields used by the workspace.
        const fields = ['scriptData', 'video', 'metadata', 'duration', 'videoClips', 'videoClipsUpdatedAt',
          'fullAudioUrl', 'fullAudioPath', 'audioGenerated', 'audioOutdated', 'speakerRegistry',
          'voiceSettings', 'videoEditSettings', 'renderedVideo', 'bgmAudioUrl', 'cleanBgmMode',
          'separationPreset', 'separationArtifacts', 'videoFile', 'sourceVideoPath'];
        if (prepared.complete && fields.every((key) => JSON.stringify(mergedEpFromServer[key]) === JSON.stringify(cached[key]))) {
          if (episodeEtags.has(ep)) episodeEtags.set(cached, episodeEtags.get(ep));
          return;
        }
        const full = readWorkspace(series, target, mergedEpFromServer);
        const isPlayingSameEp = Boolean(
          typeof window !== 'undefined' &&
          window.__timelineIsPlaying &&
          String(mergedEpFromServer.id) === String(activeEpisodeIdRef.current)
        );
        applyEpisodeToWorkspace(mergedEpFromServer, series.id, {
          preserveTab: true,
          prepared: full,
          ...(isPlayingSameEp ? { preservePlaybackContext: true } : {}),
        });
        setSeriesList((list) => list.map((s) => s.id === series.id ? {
          ...s, episodes: s.episodes.map((item) => item === target ? mergedEpFromServer : item),
        } : s));
      } catch (err) {
        if (!controller.signal.aborted) console.warn('[SeriesManager] Episode load failed:', err.message);
      }
    };
    if (!prepared.complete) return validate();
    const timer = setTimeout(validate, 1000);
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }, [activeSeriesIdState, activeEpisodeIdState, getCurrentWorkspaceSnapshot, activeRequestRef, readWorkspace, applyEpisodeToWorkspace]);

  useEffect(() => {
    if (!activeSeries || !activeEpisode) return;
    const controller = new AbortController();
    const idx = activeSeries.episodes.indexOf(activeEpisode);
    const neighbors = [activeSeries.episodes[idx - 1], activeSeries.episodes[idx + 1]].filter(Boolean);
    const timer = setTimeout(async () => {
      for (const ep of neighbors) {
        if (controller.signal.aborted) return;
        let targetEp = ep;
        if (!readWorkspace(activeSeries, ep).complete) {
          try {
            const full = await fetchEpisode(activeSeries.id, ep.id, controller.signal, 'low');
            if (!controller.signal.aborted && full) {
              readWorkspace(activeSeries, ep, full);
              targetEp = full;
            }
          } catch { /* Active load can retry a failed background request. */ }
        }
        if (controller.signal.aborted) return;
        const vidUrl = targetEp.video?.videoUrl || targetEp.videoFile || (targetEp.video?.videoId ? (targetEp.video.videoId.startsWith('/') ? targetEp.video.videoId : `/uploads/${targetEp.video.videoId}`) : null);
        if (vidUrl) {
          void prefetchSourceProxyStatus(activeSeries.id, targetEp.id, vidUrl, controller.signal);
        }
      }
    }, 350);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [activeEpisode, activeSeries, readWorkspace]);

  // 1b. Switch to another series
  const handleSwitchSeries = useCallback(async (targetSeriesId) => {
    if (!targetSeriesId || targetSeriesId === activeSeriesIdState) return;

    // 1. Save current workspace snapshot to current series/episode before switching
    if (activeSeriesIdState && activeEpisodeIdRef.current) {
      const snapshot = getCurrentWorkspaceSnapshot();
      saveEpisodeState(activeSeriesIdState, activeEpisodeIdRef.current, snapshot);
      setActiveEpisodeIdForSeries(activeSeriesIdState, activeEpisodeIdRef.current);
    }

    episodeRequest.current?.abort();
    const switchController = new AbortController();
    episodeRequest.current = switchController;
    switchSeriesSeqRef.current += 1;
    const currentSeq = switchSeriesSeqRef.current;
    isTransitioningRef.current = true;

    const clearWorkspace = () => {
      const callbacks = callbacksRef.current;
      if (callbacks.setSelectedVideo) callbacks.setSelectedVideo(null);
      if (callbacks.setVideoMetadata) callbacks.setVideoMetadata(null);
      if (callbacks.setScriptData) callbacks.setScriptData(null);
      if (callbacks.setSpeakerRegistry) callbacks.setSpeakerRegistry({});
      if (callbacks.setAudioGenerated) callbacks.setAudioGenerated(false);
      if (callbacks.setAudioOutdated) callbacks.setAudioOutdated(false);
      if (callbacks.setFullAudioPath) callbacks.setFullAudioPath(null);
      if (callbacks.setFullAudioUrl) callbacks.setFullAudioUrl(null);
      if (callbacks.setDuration) callbacks.setDuration(0);
      if (callbacks.setCurrentTime) callbacks.setCurrentTime(0);
      if (callbacks.setVideoClips) callbacks.setVideoClips([]);
      if (callbacks.setRenderedVideo) callbacks.setRenderedVideo(null);
      if (callbacks.setVideoThumbnails) callbacks.setVideoThumbnails([]);
      if (callbacks.setMediaAssets) callbacks.setMediaAssets([]);
      if (callbacks.clearHistory) callbacks.clearHistory();
      if (callbacks.setLeftTab) callbacks.setLeftTab('media');
    };

    let targetSeries = (latestSeriesListRef.current || []).find((s) => s.id === targetSeriesId) || null;
    const resolveTargetEpisode = (series) => {
      const episodes = Array.isArray(series?.episodes) ? series.episodes : [];
      const rememberedId = getActiveEpisodeIdForSeries(targetSeriesId);
      return (rememberedId && episodes.find((episode) => String(episode.id) === String(rememberedId))) ||
        episodes[0] ||
        null;
    };
    let targetEp = resolveTargetEpisode(targetSeries);
    const optimisticEpId = targetEp?.id || null;
    let appliedInitialEp = null;

    // Publish the cached workspace before starting network refreshes; server fetches only enrich it.
    setActiveSeriesId(targetSeriesId);
    setActiveSeriesIdState(targetSeriesId);
    activeSeriesIdRef.current = targetSeriesId;
    if (targetEp) {
      setActiveEpisodeId(targetEp.id);
      setActiveEpisodeIdState(targetEp.id);
      activeEpisodeIdRef.current = targetEp.id;
      setActiveEpisodeIdForSeries(targetSeriesId, targetEp.id);
      if (
        targetEp.isSummary &&
        !targetEp.video?.videoUrl &&
        !targetEp.videoFile &&
        !Array.isArray(targetEp.scriptData?.segments)
      ) {
        clearWorkspace();
      } else {
        appliedInitialEp = targetEp;
        applyEpisodeToWorkspace(targetEp, targetSeriesId);
      }
    } else {
      setActiveEpisodeId(null);
      setActiveEpisodeIdState(null);
      activeEpisodeIdRef.current = null;
      clearWorkspace();
    }

    try {
      // 2. P1-FE-4: Run independent series summary, stale list refresh, and predicted full episode
      // fetch in parallel with a shared AbortSignal instead of a 3-step sequential waterfall.
      const shouldRefreshList = Date.now() - lastSeriesListSyncAtRef.current > SERIES_LIST_FRESH_TTL_MS;
      const shouldPrefetchFullEp = Boolean(
        optimisticEpId &&
        !isLocalPlaceholderEpisode(targetEp) &&
        (targetEp?.isSummary || !Array.isArray(targetEp?.scriptData?.segments))
      );

      const [seriesResData, allListResult, prefetchedEp] = await Promise.all([
        fetch(`/api/series/${encodeURIComponent(targetSeriesId)}?summary=1&includeGlossary=1`, { signal: switchController.signal })
          .then((res) => res.json())
          .catch(() => null),
        shouldRefreshList
          ? (async () => {
            try {
              const headers = seriesListEtagRef.current ? { 'If-None-Match': seriesListEtagRef.current } : undefined;
              const allRes = await fetch('/api/series?summary=1', { headers, signal: switchController.signal });
              lastSeriesListSyncAtRef.current = Date.now();
              if (allRes.status === 304) return { notModified: true };
              const nextEtag = allRes.headers?.get?.('ETag') || null;
              if (nextEtag) {
                seriesListEtagRef.current = nextEtag;
                writeCachedSeriesListEtag(nextEtag);
              }
              return await allRes.json();
            } catch (_) {
              return null;
            }
          })()
          : Promise.resolve(null),
        shouldPrefetchFullEp
          ? fetchEpisode(targetSeriesId, optimisticEpId, switchController.signal, 'high', targetEp).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (switchSeriesSeqRef.current !== currentSeq || switchController.signal.aborted) return;

      if (seriesResData?.success && seriesResData.series) {
        targetSeries = seriesResData.series;
        setSeriesList((prev) => {
          const merged = mergeServerSummarySeriesList(prev, [seriesResData.series]);
          const mergedTarget = merged.find((s) => s.id === seriesResData.series.id) || seriesResData.series;
          const exists = (prev || []).some((s) => s.id === seriesResData.series.id);
          const updated = exists
            ? (prev || []).map((s) => (s.id === seriesResData.series.id ? mergedTarget : s))
            : [...(prev || []), mergedTarget];
          try { saveSeriesList(updated); } catch (_) {}
          return updated;
        });
      }

      if (allListResult && !allListResult.notModified && allListResult.success && Array.isArray(allListResult.series)) {
        const healed = sanitizeAndHealSeriesList(allListResult.series);
        const mergedAll = mergeServerSummarySeriesList(latestSeriesListRef.current, healed);
        setSeriesList(mergedAll);
        try { saveSeriesList(mergedAll); } catch (_) {}
        targetSeries = mergedAll.find((s) => s.id === targetSeriesId) || targetSeries;
      }

      if (switchSeriesSeqRef.current !== currentSeq || switchController.signal.aborted) return;
      if (!targetSeries) {
        console.error(`[Series Switch] Cannot load target series: ${targetSeriesId}`);
        return;
      }

      setActiveSeriesId(targetSeriesId);
      setActiveSeriesIdState(targetSeriesId);
      activeSeriesIdRef.current = targetSeriesId;

      // 3. Remember and restore the last selected episode for target series (not just index 0)
      targetEp = resolveTargetEpisode(targetSeries);

      if (targetEp) {
        setActiveEpisodeId(targetEp.id);
        setActiveEpisodeIdState(targetEp.id);
        activeEpisodeIdRef.current = targetEp.id;
        activeSeriesIdRef.current = targetSeries.id;
        setActiveEpisodeIdForSeries(targetSeries.id, targetEp.id);
        let didHydrateFreshEp = false;
        if (prefetchedEp && String(targetEp.id) === String(optimisticEpId)) {
          targetEp = { ...prefetchedEp, isSummary: false };
          didHydrateFreshEp = true;
        } else if (needsFullEpisodeHydration(targetEp)) {
          try {
            const fullEp = await fetchEpisode(targetSeries.id, targetEp.id, switchController.signal, 'high', targetEp);
            if (switchSeriesSeqRef.current !== currentSeq || switchController.signal.aborted) return;
            if (fullEp) {
              targetEp = { ...fullEp, isSummary: false };
              didHydrateFreshEp = true;
            }
          } catch (_) {}
        }
        if (didHydrateFreshEp) {
          setSeriesList((prev) => {
            const next = (prev || []).map((s) => (
              s.id === targetSeries.id
                ? { ...s, episodes: (s.episodes || []).map((e) => (e.id === targetEp.id ? targetEp : e)) }
                : s
            ));
            try { saveSeriesList(next); } catch (_) {}
            return next;
          });
        }
        // Avoid redundant workspace reset if the exact same episode object was already applied optimistically
        if (didHydrateFreshEp || targetEp !== appliedInitialEp) {
          applyEpisodeToWorkspace(targetEp, targetSeries.id);
        }
      } else {
        setActiveEpisodeId(null);
        setActiveEpisodeIdState(null);
        activeEpisodeIdRef.current = null;
        clearWorkspace();
      }
    } finally {
      setTimeout(() => {
        if (switchSeriesSeqRef.current === currentSeq) {
          isTransitioningRef.current = false;
        }
      }, 100);
    }
  }, [activeSeriesIdState, getCurrentWorkspaceSnapshot, applyEpisodeToWorkspace]);

  // 2. Create and switch to a new episode
  const handleCreateEpisode = useCallback((customTitle = null) => {
    const safeTitle = (typeof customTitle === 'string' && customTitle.trim()) ? customTitle.trim() : null;
    // 1. Save current episode
    const snapshot = getCurrentWorkspaceSnapshot();
    saveEpisodeState(activeSeriesIdState, activeEpisodeIdRef.current, snapshot);

    // 2. Add new episode to series
    const newEp = addNewEpisodeToSeries(activeSeriesIdState, safeTitle);
    if (!newEp) return null;

    // 3. Preserve in-memory segments on sibling episodes while adding newEp
    setSeriesList((prevList) => {
      if (!Array.isArray(prevList) || prevList.length === 0) return loadSeriesList();
      return prevList.map((s) =>
        s.id === activeSeriesIdState ? { ...s, episodes: [...(s.episodes || []), newEp] } : s
      );
    });
    setActiveEpisodeId(newEp.id);
    setActiveEpisodeIdState(newEp.id);
    activeEpisodeIdRef.current = newEp.id;

    // 4. Apply clean episode state
    applyEpisodeToWorkspace(newEp);
    return newEp;
  }, [
    activeSeriesIdState,
    getCurrentWorkspaceSnapshot,
    applyEpisodeToWorkspace,
  ]);

  // 3. Delete an episode
  const handleDeleteEpisode = useCallback(async (targetEpisodeId) => {
    isTransitioningRef.current = true;
    const isDeletingActive = String(targetEpisodeId) === String(activeEpisodeIdRef.current);

    const success = deleteEpisodeFromSeries(activeSeriesIdState, targetEpisodeId);
    if (!success) {
      isTransitioningRef.current = false;
      return;
    }

    const updatedList = loadSeriesList();
    setSeriesList(updatedList);

    const activeEpId = getActiveEpisodeId();
    setActiveEpisodeIdState(activeEpId);
    activeEpisodeIdRef.current = activeEpId;

    const s = updatedList.find((item) => item.id === activeSeriesIdState) || updatedList[0];
    const newActiveEp = (s?.episodes || []).find((e) => e.id === activeEpId) || s?.episodes?.[0];

    // If deleting active episode or target has no video, clear workspace media immediately
    if (isDeletingActive || !newActiveEp?.video) {
      if (callbacksRef.current.handleClearVideo) {
        callbacksRef.current.handleClearVideo();
      }
    }

    if (newActiveEp) {
      applyEpisodeToWorkspace(newActiveEp);
    }

    // Sync with backend API (skip for unsaved local placeholder series_<timestamp>)
    const isLocalPlaceholder =
      /^series_\d+$/.test(String(activeSeriesIdState || '')) &&
      !(s?.episodes || []).some((ep) => Boolean(ep?.isSummary || ep?.hasVideo || ep?.video || ep?.videoFile));
    if (!isLocalPlaceholder) {
      try {
        await fetch(`/api/series/${encodeURIComponent(activeSeriesIdState)}/episodes/${encodeURIComponent(targetEpisodeId)}`, {
          method: 'DELETE',
        });
        const res = await fetch(`/api/series/${encodeURIComponent(activeSeriesIdState)}`);
        const data = await res.json();
        if (data?.success && data.series) {
          setSeriesList((prevList) =>
            (prevList || []).map((ser) => (ser.id === data.series.id ? data.series : ser))
          );
        }
      } catch (_) {}
    }

    setTimeout(() => {
      isTransitioningRef.current = false;
    }, 400);
  }, [activeSeriesIdState, applyEpisodeToWorkspace]);

  // 4. Rename an episode
  const handleRenameEpisode = useCallback((targetEpisodeId, newTitle) => {
    if (!targetEpisodeId || !newTitle) return;
    const list = loadSeriesList();
    const sIdx = list.findIndex((s) => s.id === activeSeriesIdState);
    if (sIdx !== -1) {
      const eIdx = (list[sIdx].episodes || []).findIndex((e) => e.id === targetEpisodeId);
      if (eIdx !== -1) {
        list[sIdx].episodes[eIdx].title = newTitle;
        saveSeriesList(list);
      }
    }
    setSeriesList((prevList) =>
      (prevList || []).map((s) =>
        s.id === activeSeriesIdState
          ? {
              ...s,
              episodes: (s.episodes || []).map((e) =>
                e.id === targetEpisodeId ? { ...e, title: newTitle } : e
              ),
            }
          : s
      )
    );
  }, [activeSeriesIdState]);

  // 5. Rename Series (Optimistic UI title update + renames physical folder under backend/uploads/projects/<newName>)
  const handleRenameSeries = useCallback(async (newTitle, targetSeriesId = null) => {
    const clean = typeof newTitle === 'string' ? newTitle.trim() : '';
    if (!clean) return { success: false, error: 'សូមបញ្ចូលឈ្មោះ Folder រឿងថ្មី!' };
    const sId = targetSeriesId || activeSeriesIdState;
    if (!sId) return { success: false, error: 'មិនមាន Series ID' };

    const previousList = latestSeriesListRef.current;
    // Optimistic UI: update title immediately so UI feels 0ms; rollback if server rejects
    setSeriesList((prevList) => {
      const updated = (prevList || []).map((s) =>
        String(s.id) === String(sId) ? { ...s, title: clean } : s
      );
      try { saveSeriesList(updated); } catch (_) {}
      return updated;
    });

    const targetObj = (previousList || []).find((s) => String(s.id) === String(sId));
    const isLocalPlaceholder =
      /^series_\d+$/.test(String(sId)) &&
      !(targetObj?.episodes || []).some((ep) => Boolean(ep?.isSummary || ep?.hasVideo || ep?.video || ep?.videoFile));
    if (isLocalPlaceholder) {
      updateSeriesTitle(sId, clean);
      return { success: true, oldSeriesId: sId, newSeriesId: sId };
    }

    try {
      const result = await renameSeriesApi(sId, clean);
      if (result?.success && result.series) {
        seriesListEtagRef.current = null;
        writeCachedSeriesListEtag(null);
        const renamedSeries = result.series;
        const oldId = result.oldSeriesId || sId;
        const newId = result.newSeriesId || renamedSeries.id || sId;

        setSeriesList((prevList) => {
          const base = Array.isArray(prevList) ? prevList : [];
          const hasOld = base.some((s) => String(s.id) === String(oldId));
          const updated = hasOld
            ? base.map((s) => (String(s.id) === String(oldId) ? renamedSeries : s))
            : [...base, renamedSeries];
          try { saveSeriesList(updated); } catch (_) {}
          return updated;
        });

        if (String(activeSeriesIdState) === String(oldId) || String(activeSeriesIdRef.current) === String(oldId)) {
          setActiveSeriesId(newId);
          setActiveSeriesIdState(newId);
          activeSeriesIdRef.current = newId;
          if (newId !== oldId) {
            const targetEp =
              (renamedSeries.episodes || []).find((e) => String(e.id) === String(activeEpisodeIdRef.current)) ||
              (renamedSeries.episodes || [])[0] ||
              null;
            if (targetEp) {
              applyEpisodeToWorkspace(targetEp, newId);
            }
          }
        }

        return {
          success: true,
          oldSeriesId: oldId,
          newSeriesId: newId,
          renamedFolder: Boolean(result.renamedFolder),
          series: renamedSeries,
        };
      }
      // Rollback optimistic rename on backend rejection
      setSeriesList(previousList);
      try { saveSeriesList(previousList); } catch (_) {}
      return { success: false, error: result?.error || 'មិនអាចប្តូរឈ្មោះ Folder បានទេ' };
    } catch (err) {
      // Only fall back to local title update if series does not exist on backend yet (404)
      if (err?.status === 404) {
        updateSeriesTitle(sId, clean);
        return { success: true, oldSeriesId: sId, newSeriesId: sId };
      }
      setSeriesList(previousList);
      try { saveSeriesList(previousList); } catch (_) {}
      console.warn('[useSeriesManager] Failed to rename series folder:', err?.message || err);
      return { success: false, error: err?.message || 'មិនអាចប្តូរឈ្មោះ Folder បានទេ' };
    }
  }, [activeSeriesIdState, applyEpisodeToWorkspace]);

  // 5b. Delete Series (Optimistic UI removal with automatic rollback on backend error)
  const handleDeleteSeries = useCallback(async (targetSeriesId) => {
    if (!targetSeriesId) return { success: false, error: 'No series ID' };
    const previousList = latestSeriesListRef.current;
    const previousActiveSeriesId = activeSeriesIdState;
    const previousActiveEpisodeId = activeEpisodeIdRef.current;

    // Optimistic UI: remove immediately from UI so click feels 0ms
    const optimisticRemaining = (previousList || []).filter((s) => String(s.id) !== String(targetSeriesId));
    setSeriesList(optimisticRemaining);

    try {
      const result = await deleteSeriesApi(targetSeriesId);
      if (!result?.success) {
        const errMsg = result?.error || 'Backend deletion failed';
        console.error('[useSeriesManager] ❌ Series deletion failed on backend:', errMsg);
        setSeriesList(previousList);
        return { success: false, error: errMsg };
      }
    } catch (err) {
      const errMsg = err?.message || 'Network error during deletion';
      console.error('[useSeriesManager] ❌ Series deletion failed:', errMsg);
      setSeriesList(previousList);
      return { success: false, error: errMsg };
    }
    seriesListEtagRef.current = null;
    writeCachedSeriesListEtag(null);
    // Backend confirmed deletion — now safe to commit removal to localStorage
    const updated = deleteSeriesFromList(targetSeriesId);
    // Clear any pending timeline writes for the deleted series so they cannot resurrect it
    try {
      const pendingRaw = localStorage.getItem('KHMER_AI_PENDING_TIMELINE_WRITES');
      if (pendingRaw) {
        const pending = JSON.parse(pendingRaw);
        let changed = false;
        for (const key of Object.keys(pending)) {
          if (pending[key]?.seriesId === targetSeriesId) {
            delete pending[key];
            changed = true;
          }
        }
        if (changed) {
          localStorage.setItem('KHMER_AI_PENDING_TIMELINE_WRITES', JSON.stringify(pending));
        }
      }
    } catch (_) {}
    setSeriesList(updated);
    if (previousActiveSeriesId === targetSeriesId) {
      const nextSeries = updated[0];
      if (nextSeries) {
        setActiveSeriesId(nextSeries.id);
        setActiveSeriesIdState(nextSeries.id);
        activeSeriesIdRef.current = nextSeries.id;
        const targetEp = nextSeries.episodes?.[0] || null;
        if (targetEp) {
          setActiveEpisodeId(targetEp.id);
          setActiveEpisodeIdState(targetEp.id);
          activeEpisodeIdRef.current = targetEp.id;
          applyEpisodeToWorkspace(targetEp, nextSeries.id);
        }
      } else {
        activeEpisodeIdRef.current = previousActiveEpisodeId;
      }
    }
    return { success: true };
  }, [activeSeriesIdState, applyEpisodeToWorkspace]);

  // 6. Save background results (e.g. if user switched to EP2 while EP1 was generating)
  const handleSaveEpisodeBackground = useCallback((targetEpisodeId, partialData) => {
    if (!targetEpisodeId || !partialData) return;
    const safePartialData = partialData.voiceSettings && typeof partialData.voiceSettings === 'object'
      ? { ...partialData, voiceSettings: stripLogoSettings(partialData.voiceSettings) }
      : partialData;
    const list = loadSeriesList();
    const sIdx = list.findIndex((s) => s.id === activeSeriesIdState);
    if (sIdx !== -1) {
      const eIdx = (list[sIdx].episodes || []).findIndex((e) => e.id === targetEpisodeId);
      if (eIdx !== -1) {
        list[sIdx].episodes[eIdx] = {
          ...list[sIdx].episodes[eIdx],
          ...safePartialData,
          lastModified: Date.now(),
        };
        saveSeriesList(list);
      }
    }
    setSeriesList((prevList) =>
      (prevList || []).map((s) =>
        s.id === activeSeriesIdState
          ? {
              ...s,
              episodes: (s.episodes || []).map((e) =>
                e.id === targetEpisodeId
                  ? { ...e, ...safePartialData, lastModified: Date.now() }
                  : e
              ),
            }
          : s
      )
    );

    // If currently active is this series + episode, also update workspace
    if (activeSeriesIdRef.current === activeSeriesIdState && activeEpisodeIdRef.current === targetEpisodeId) {
      if (partialData.scriptData && setScriptData) setScriptData(sanitizeScriptData(partialData.scriptData));
      if (partialData.speakerRegistry && setSpeakerRegistry) setSpeakerRegistry(partialData.speakerRegistry);
      if (partialData.audioGenerated !== undefined && setAudioGenerated) setAudioGenerated(partialData.audioGenerated);
      if (partialData.fullAudioUrl && setFullAudioUrl &&
          isAudioUrlForEpisodeScope(partialData.fullAudioUrl, activeSeriesIdState, targetEpisodeId)) {
        setFullAudioUrl(partialData.fullAudioUrl);
      }
      if (partialData.fullAudioPath && setFullAudioPath &&
          isAudioUrlForEpisodeScope(partialData.fullAudioPath, activeSeriesIdState, targetEpisodeId)) {
        setFullAudioPath(partialData.fullAudioPath);
      }
    }
  }, [activeSeriesIdState, setScriptData, setSpeakerRegistry, setAudioGenerated, setFullAudioUrl, setFullAudioPath]);

  // 7. Reset all episodes back to a single fresh clean episode (Instant 1-click execution)
  const handleResetAllEpisodes = useCallback(() => {
    const freshSeries = createDefaultSeries('រឿងភាគ');
    saveSeriesList([freshSeries]);
    setSeriesList([freshSeries]);
    setActiveSeriesId(freshSeries.id);
    setActiveEpisodeId(freshSeries.episodes[0].id);
    setActiveSeriesIdState(freshSeries.id);
    setActiveEpisodeIdState(freshSeries.episodes[0].id);
    activeEpisodeIdRef.current = freshSeries.episodes[0].id;
    applyEpisodeToWorkspace(freshSeries.episodes[0]);
  }, [applyEpisodeToWorkspace]);

  // 8a. Server-truth sync: merge lightweight server summaries without discarding active heavy workspace data
  const syncActiveWorkspaceIfNeeded = useCallback((currentActiveEp, prevActiveEp, options = {}) => {
    if (!currentActiveEp) return;
    if (currentActiveEp.isSummary && !Array.isArray(currentActiveEp.scriptData?.segments)) return;

    const forceWorkspaceSync = Boolean(options?.forceWorkspaceSync);
    const nextImportAt = Number(currentActiveEp?.scriptData?.lastImportAt || 0);
    const prevImportAt = Number(prevActiveEp?.scriptData?.lastImportAt || 0);
    const workspaceImportAt = Number(latestScriptDataRef.current?.lastImportAt || 0);
    const hasNewerImport = nextImportAt > 0 && (nextImportAt > prevImportAt || nextImportAt > workspaceImportAt);

    const prevSegLen = Array.isArray(prevActiveEp?.scriptData?.segments) ? prevActiveEp.scriptData.segments.length : 0;
    const prevUpdatedAt = Number(prevActiveEp?.scriptData?.updatedAt || 0);
    const workspaceSegs = Array.isArray(latestScriptDataRef.current?.segments) ? latestScriptDataRef.current.segments : [];
    const workspaceSegLen = workspaceSegs.length;
    const workspaceUpdatedAt = Number(latestScriptDataRef.current?.updatedAt || 0);
    const workspaceAudioCount = workspaceSegs.filter((s) => Boolean(s?.audioUrl || s?.audioFile || s?.audioPath)).length;

    const serverSegs = Array.isArray(currentActiveEp?.scriptData?.segments) ? currentActiveEp.scriptData.segments : [];
    const nextSegLen = serverSegs.length;
    const serverAudioCount = serverSegs.filter((s) => Boolean(s?.audioUrl || s?.audioFile || s?.audioPath)).length;
    const nextUpdatedAt = Number(currentActiveEp?.scriptData?.updatedAt || 0);
    const workspaceMissingServerAudio = serverAudioCount !== workspaceAudioCount && serverAudioCount > 0;
    const serverOlderThanWorkspace =
      !forceWorkspaceSync &&
      !hasNewerImport &&
      !workspaceMissingServerAudio &&
      Boolean(currentActiveEp?.scriptData) &&
      workspaceUpdatedAt > nextUpdatedAt &&
      nextUpdatedAt > 0 &&
      workspaceSegLen > 0;
    const serverRv = sanitizeRenderedVideo(currentActiveEp?.renderedVideo);
    const prevRv = sanitizeRenderedVideo(prevActiveEp?.renderedVideo);
    const serverRvUrl = typeof serverRv === 'string' ? serverRv : (serverRv?.outputVideoUrl || serverRv?.videoUrl || null);
    const prevRvUrl = typeof prevRv === 'string' ? prevRv : (prevRv?.outputVideoUrl || prevRv?.videoUrl || null);
    const videoChanged = Boolean(
      currentActiveEp && (
        (currentActiveEp.video?.videoId || null) !== (prevActiveEp?.video?.videoId || null) ||
        (currentActiveEp.video?.videoUrl || null) !== (prevActiveEp?.video?.videoUrl || null) ||
        (currentActiveEp.videoFile || null) !== (prevActiveEp?.videoFile || null) ||
        (currentActiveEp.sourceVideoPath || null) !== (prevActiveEp?.sourceVideoPath || null) ||
        (currentActiveEp.duration && prevActiveEp?.duration && Math.abs(currentActiveEp.duration - prevActiveEp.duration) > 1)
      )
    );
    const serverClipsAt = Number(currentActiveEp?.videoClipsUpdatedAt || 0);
    const prevClipsAt = Number(prevActiveEp?.videoClipsUpdatedAt || 0);
    const workspaceClipsAt = Number(latestVideoClipsUpdatedAtRef.current || 0);
    const videoClipsChanged = Boolean(
      (serverClipsAt > prevClipsAt && serverClipsAt >= workspaceClipsAt) ||
      (Array.isArray(currentActiveEp?.videoClips) && currentActiveEp.videoClips.length > 0 && (!Array.isArray(prevActiveEp?.videoClips) || prevActiveEp.videoClips.length === 0))
    );
    const audioOrBgmChanged = Boolean(
      currentActiveEp && (
        workspaceMissingServerAudio ||
        videoClipsChanged ||
        Boolean(currentActiveEp.audioGenerated) !== Boolean(prevActiveEp?.audioGenerated) ||
        Boolean(currentActiveEp.audioOutdated) !== Boolean(prevActiveEp?.audioOutdated) ||
        Boolean(currentActiveEp.autoFitted) !== Boolean(prevActiveEp?.autoFitted) ||
        Boolean(currentActiveEp.isDemucsDone) !== Boolean(prevActiveEp?.isDemucsDone) ||
        (currentActiveEp.fullAudioUrl || null) !== (prevActiveEp?.fullAudioUrl || null) ||
        (currentActiveEp.cleanBgmPath || null) !== (prevActiveEp?.cleanBgmPath || null) ||
        (currentActiveEp.separationPreset || null) !== (prevActiveEp?.separationPreset || null) ||
        serverRvUrl !== prevRvUrl ||
        (currentActiveEp.bgmAudioUrl && currentActiveEp.bgmAudioUrl !== prevActiveEp?.bgmAudioUrl)
      )
    );
    if (
      currentActiveEp &&
      (forceWorkspaceSync || hasNewerImport || (
        !serverOlderThanWorkspace &&
        (nextSegLen > 0 || audioOrBgmChanged || videoChanged) &&
        (workspaceSegLen === 0 || nextSegLen !== prevSegLen || nextUpdatedAt > prevUpdatedAt || audioOrBgmChanged || videoChanged)
      ))
    ) {
      const isSameActiveEpisodeInPlace = Boolean(
        prevActiveEp &&
        String(prevActiveEp.id) === String(currentActiveEp.id) &&
        String(currentActiveEp.id) === String(activeEpisodeIdRef.current) &&
        (!videoChanged || Boolean(typeof window !== 'undefined' && window.__timelineIsPlaying))
      );
      if (isSameActiveEpisodeInPlace) {
        applyEpisodeToWorkspace(currentActiveEp, null, {
          preservePlaybackContext: true,
          forceResetBaseline: Boolean(forceWorkspaceSync || hasNewerImport),
          videoClipsChanged,
          renderedVideoChanged: serverRvUrl !== prevRvUrl,
        });
      } else {
        const isPlayingSameEp = Boolean(
          typeof window !== 'undefined' &&
          window.__timelineIsPlaying &&
          String(currentActiveEp.id) === String(activeEpisodeIdRef.current)
        );
        applyEpisodeToWorkspace(
          currentActiveEp,
          null,
          isPlayingSameEp ? { preservePlaybackContext: true, preserveTab: true } : {}
        );
      }
    }
  }, [applyEpisodeToWorkspace]);

  // Patch a single episode in state without refetching the entire 55-episode series JSON
  const patchEpisodeInSeries = useCallback((targetSeriesId, targetEpisodeId, patchOrUpdater, options = {}) => {
    const sId = targetSeriesId || activeSeriesIdRef.current;
    if (!sId || !targetEpisodeId) return null;

    const preserveServerTimestamps = Boolean(options?.preserveServerTimestamps);
    const forceReplaceScript = Boolean(options?.forceReplaceScript);
    if (forceReplaceScript) {
      cancelPendingSeriesSync(sId, [targetEpisodeId]);
      workspaces.current.clear();
    }
    const minScriptUpdatedAt = Math.max(Date.now(), Number(latestScriptDataRef.current?.updatedAt || 0) + 1);
    const buildPatchedEpisode = (ep) => {
      const nextPatch = typeof patchOrUpdater === 'function' ? patchOrUpdater(ep) : patchOrUpdater;
      if (!nextPatch || typeof nextPatch !== 'object') return null;

      const hasFullPatchScriptSegs = Array.isArray(nextPatch.scriptData?.segments);
      const prevSegs = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments : [];
      const incomingSegs = hasFullPatchScriptSegs ? nextPatch.scriptData.segments : [];
      const prevScriptAt = Number(ep.scriptData?.updatedAt || 0);
      const incomingScriptAt = Number(nextPatch.scriptData?.updatedAt || 0);
      const prevAudioCount = prevSegs.filter((s) => Boolean(s?.audioUrl || s?.audioFile || s?.audioPath)).length;
      const incomingAudioCount = incomingSegs.filter((s) => Boolean(s?.audioUrl || s?.audioFile || s?.audioPath)).length;
      const keepNewerLocalScript = Boolean(
        !forceReplaceScript &&
        preserveServerTimestamps &&
        prevSegs.length > 0 &&
        prevScriptAt > incomingScriptAt &&
        incomingAudioCount <= prevAudioCount
      );
      const mergedScriptData = keepNewerLocalScript
        ? ep.scriptData
        : (nextPatch.scriptData !== undefined
            ? (nextPatch.scriptData && typeof nextPatch.scriptData === 'object'
                ? {
                    ...(forceReplaceScript ? {} : (ep.scriptData || {})),
                    ...nextPatch.scriptData,
                    updatedAt: preserveServerTimestamps && !forceReplaceScript
                      ? (Number(nextPatch.scriptData.updatedAt || 0) || Number(ep.scriptData?.updatedAt || 0))
                      : (hasFullPatchScriptSegs
                          ? Math.max(Number(nextPatch.scriptData.updatedAt || 0), minScriptUpdatedAt)
                          : (nextPatch.scriptData.updatedAt || Date.now())),
                  }
                : nextPatch.scriptData)
            : ep.scriptData);

      const merged = {
        ...ep,
        ...nextPatch,
        scriptData: mergedScriptData,
        ...(keepNewerLocalScript ? { audioOutdated: ep.audioOutdated, isAudioOutdated: ep.isAudioOutdated } : {}),
        lastModified: preserveServerTimestamps
          ? Math.max(Number(ep.lastModified || 0), Number(nextPatch.lastModified || 0))
          : Math.max(Number(ep.lastModified || 0), Number(nextPatch.lastModified || 0), Date.now()),
      };

      if (hasFullPatchScriptSegs || Array.isArray(merged.scriptData?.segments)) {
        merged.isSummary = false;
        delete merged.summaryStats;
        const segLen = merged.scriptData.segments.length;
        merged.segmentCount = segLen;
        merged.hasScript = segLen > 0;
        if (merged.scriptData) {
          merged.scriptData.totalSegments = segLen;
          merged.scriptData.hasScript = segLen > 0;
        }
      }
      return merged;
    };

    // Compute patched episode synchronously from latestSeriesListRef so React 18 batched
    // setSeriesList updaters never leave patchedTargetEp === null after async Auto-Fit/TTS steps.
    const currentList = Array.isArray(latestSeriesListRef.current) ? latestSeriesListRef.current : [];
    const currentSeries = currentList.find((s) => s && s.id === sId) || null;
    const prevTargetEp = (currentSeries?.episodes || []).find((ep) => ep && String(ep.id) === String(targetEpisodeId)) || null;
    const patchedTargetEp = prevTargetEp ? buildPatchedEpisode(prevTargetEp) : null;

    let nextListForSave = null;
    setSeriesList((prevList) => {
      const list = Array.isArray(prevList) ? prevList : [];
      const nextList = list.map((s) => {
        if (s.id !== sId) return s;
        let changed = false;
        const nextEpisodes = (s.episodes || []).map((ep) => {
          if (String(ep.id) !== String(targetEpisodeId)) return ep;
          const merged = buildPatchedEpisode(ep);
          if (!merged) return ep;
          changed = true;
          return merged;
        });
        return changed ? { ...s, episodes: nextEpisodes } : s;
      });
      nextListForSave = nextList;
      return nextList;
    });
    if (nextListForSave) {
      try { scheduleSaveSeriesList(nextListForSave); } catch (_) {}
    } else if (patchedTargetEp && currentSeries) {
      const optimisticList = currentList.map((s) =>
        s.id !== sId
          ? s
          : {
              ...s,
              episodes: (s.episodes || []).map((ep) =>
                String(ep.id) === String(targetEpisodeId) ? patchedTargetEp : ep
              ),
            }
      );
      try { scheduleSaveSeriesList(optimisticList); } catch (_) {}
    }

    if (
      patchedTargetEp &&
      options.syncWorkspace !== false &&
      String(sId) === String(activeSeriesIdRef.current) &&
      String(targetEpisodeId) === String(activeEpisodeIdRef.current)
    ) {
      syncActiveWorkspaceIfNeeded(patchedTargetEp, prevTargetEp, { forceWorkspaceSync: forceReplaceScript });
    }

    return patchedTargetEp;
  }, [syncActiveWorkspaceIfNeeded]);

  // Fetch and patch ONLY a single episode from server (no 45MB full-series download)
  const refreshEpisodeFromServer = useCallback(async (targetSeriesId, targetEpisodeId, options = {}) => {
    const sId = targetSeriesId || activeSeriesIdRef.current;
    const epId = targetEpisodeId || activeEpisodeIdRef.current;
    if (!sId || !epId) return null;
    const forceReplace = Boolean(options?.forceReplace || options?.forceReplaceScript);
    try {
      const serverEp = await fetchEpisode(sId, epId, options?.signal, 'high', null);
      if (!serverEp) return null;
      return patchEpisodeInSeries(
        sId,
        epId,
        { ...serverEp, isSummary: false },
        {
          ...options,
          preserveServerTimestamps: !forceReplace,
          forceReplaceScript: forceReplace,
        }
      );
    } catch (err) {
      if (err?.name === 'AbortError' || options?.signal?.aborted) return null;
      console.warn('[useSeriesManager] refreshEpisodeFromServer error:', err?.message || err);
      return null;
    }
  }, [patchEpisodeInSeries]);

  const fetchAllSeriesFromServer = useCallback(async (explicitList = null) => {
    if (Array.isArray(explicitList)) {
      const healed = sanitizeAndHealSeriesList(explicitList);
      const merged = mergeServerSummarySeriesList(latestSeriesListRef.current, healed);
      lastSeriesListSyncAtRef.current = Date.now();
      setSeriesList(merged);
      try { scheduleSaveSeriesList(merged); } catch (_) {}
      return merged;
    }

    const force = Boolean(explicitList && typeof explicitList === 'object' && explicitList.force);
    const hasCached = Array.isArray(latestSeriesListRef.current) && latestSeriesListRef.current.length > 0;
    if (!force && hasCached && Date.now() - lastSeriesListSyncAtRef.current < SERIES_LIST_FRESH_TTL_MS) {
      return latestSeriesListRef.current;
    }
    if (!force && inFlightSeriesListFetchRef.current) {
      return inFlightSeriesListFetchRef.current;
    }

    const fetchPromise = (async () => {
      try {
        if (force) {
          seriesListEtagRef.current = null;
          writeCachedSeriesListEtag(null);
          workspaces.current.clear();
        }
        const url = force ? '/api/series?summary=1&refresh=1' : '/api/series?summary=1';
        const headers = !force && hasCached && seriesListEtagRef.current
          ? { 'If-None-Match': seriesListEtagRef.current }
          : undefined;
        const res = await fetchResilientGet(url, { headers });
        lastSeriesListSyncAtRef.current = Date.now();
        if (res.status === 304) {
          return latestSeriesListRef.current;
        }
        const nextEtag = res.headers?.get?.('ETag') || null;
        if (nextEtag) {
          seriesListEtagRef.current = nextEtag;
          writeCachedSeriesListEtag(nextEtag);
        }
        const data = await res.json();
        if (data?.success && Array.isArray(data.series)) {
          const healed = sanitizeAndHealSeriesList(data.series);
          const merged = mergeServerSummarySeriesList(latestSeriesListRef.current, healed, { forceServerTruth: force });
          setSeriesList(merged);
          try { scheduleSaveSeriesList(merged); } catch (_) {}
          return merged;
        }
      } catch (err) {
        console.warn('[useSeriesManager] fetchAllSeriesFromServer error:', err);
      }
      return null;
    })();

    inFlightSeriesListFetchRef.current = fetchPromise;
    try {
      return await fetchPromise;
    } finally {
      if (inFlightSeriesListFetchRef.current === fetchPromise) {
        inFlightSeriesListFetchRef.current = null;
      }
    }
  }, []);

  // 8. Server-truth sync: lightweight summary refresh + single active episode hydration
  const refreshSeriesFromServer = useCallback(async (arg1 = null, arg2 = null) => {
    const force = Boolean(
      (arg1 && typeof arg1 === 'object' && (arg1.force || arg1.forceDisk)) ||
      (arg2 && typeof arg2 === 'object' && (arg2.force || arg2.forceDisk))
    );
    const seq = switchSeriesSeqRef.current;
    const preFetchSeries = (latestSeriesListRef.current || []).find((s) => s.id === activeSeriesIdState);
    const preFetchActiveEp = (preFetchSeries?.episodes || []).find((e) => e.id === activeEpisodeIdRef.current);

    if (force && activeSeriesIdState) {
      cancelPendingSeriesSync(activeSeriesIdState);
      workspaces.current.clear();
    }

    const refreshedList = await fetchAllSeriesFromServer(force ? { force: true } : null);
    if (seq !== switchSeriesSeqRef.current || activeSeriesIdRef.current !== activeSeriesIdState) return;

    if (!activeSeriesIdState) return;
    try {
      let targetServerSeries = Array.isArray(refreshedList)
        ? refreshedList.find((s) => s && s.id === activeSeriesIdState)
        : null;
      if (!targetServerSeries || !targetServerSeries.glossary?.characters?.length) {
        const res = await fetchResilientGet(`/api/series/${encodeURIComponent(activeSeriesIdState)}?summary=1&includeGlossary=1`);
        const data = await res.json();
        if (data?.success && data.series) {
          const [healedSingle] = sanitizeAndHealSeriesList([data.series]) || [data.series];
          const mergedSingle = mergeServerSummarySeriesList(latestSeriesListRef.current, [healedSingle])[0];
          targetServerSeries = mergedSingle;
          let nextSeriesListForSave = null;
          setSeriesList((prevList) => {
            const next = (prevList || []).map((s) => (s.id === mergedSingle.id ? mergedSingle : s));
            nextSeriesListForSave = next;
            return next;
          });
          if (nextSeriesListForSave) {
            try { scheduleSaveSeriesList(nextSeriesListForSave); } catch (_) {}
          }
        }
      }
      if (targetServerSeries) {
        if (seq !== switchSeriesSeqRef.current || activeSeriesIdRef.current !== activeSeriesIdState) return;
        const activeEpId = activeEpisodeIdRef.current;
        let currentActiveEp = (targetServerSeries.episodes || []).find((e) => e.id === activeEpId);
        if (activeEpId && currentActiveEp && (force || currentActiveEp.isSummary || Number(currentActiveEp.lastModified || 0) > Number(preFetchActiveEp?.lastModified || 0))) {
          const hydrated = await refreshEpisodeFromServer(activeSeriesIdState, activeEpId, { syncWorkspace: false, forceReplace: force });
          if (seq !== switchSeriesSeqRef.current || activeSeriesIdRef.current !== activeSeriesIdState) return;
          if (hydrated) currentActiveEp = hydrated;
        }
        syncActiveWorkspaceIfNeeded(currentActiveEp, preFetchActiveEp, { forceWorkspaceSync: force });
      }

    } catch (_) {}
  }, [activeSeriesIdState, fetchAllSeriesFromServer, refreshEpisodeFromServer, syncActiveWorkspaceIfNeeded]);

  // Get series glossary (characters, terms, and relationships across series)
  const seriesGlossary = activeSeries?.glossary || { characters: [], terms: [], relationships: [] };

  // Apply only the 4 Video Edit Settings (Mirror Flip, Zoom, Color Grade, Mute Original OST)
  // to the explicit target scope ('episode' | 'folder' | 'global') without touching scripts, audio, or timeline.
  const applyVideoEditSettingsToScope = useCallback(async ({
    scope = 'folder',
    settings = null,
    updatedAt = Date.now(),
    syncServer = true,
  } = {}) => {
    const targetSeriesId = activeSeriesIdRef.current;
    const targetEpisodeId = activeEpisodeIdRef.current;
    const normScope = scope === 'episode' || scope === 'global' ? scope : 'folder';
    const ts = Math.max(Date.now(), Number(updatedAt) || 0, lastVideoEditMutationAtRef.current + 1);
    lastVideoEditMutationAtRef.current = ts;

    const existingScopeFallback = normScope === 'global'
      ? (loadGlobalVideoEditSettingsRecord().initialized ? loadGlobalVideoEditSettingsRecord().settings : null)
      : ((latestSeriesListRef.current || []).find((s) => s && String(s.id) === String(targetSeriesId))?.videoEditSettings || null);
    const normalizedEdit = normalizeScopedVideoEditSettings(settings, existingScopeFallback);
    if (normScope === 'global') {
      saveGlobalVideoEditSettings(normalizedEdit, { updatedAt: ts });
    }

    setSeriesList((prevList) => {
      const nextList = applyVideoEditSettingsToSeriesList(prevList, {
        scope: normScope,
        seriesId: targetSeriesId,
        episodeId: targetEpisodeId,
        settings: normalizedEdit,
        updatedAt: ts,
      });
      try { saveSeriesList(nextList); } catch (_) {}
      return nextList;
    });

    if (callbacksRef.current.setVoiceSettings) {
      callbacksRef.current.setVoiceSettings((prev) =>
        stripDerivedVoiceSettingGroups({
          ...(prev || {}),
          ...normalizedEdit,
        })
      );
    }

    if (callbacksRef.current.setRenderedVideo) {
      callbacksRef.current.setRenderedVideo((prevRv) => {
        if (!prevRv) return prevRv;
        return isRenderedYoutubeTransformMismatch(prevRv, normalizedEdit) ? null : prevRv;
      });
    }

    if (!syncServer) {
      return { success: true, scope: normScope, settings: normalizedEdit, updatedAt: ts };
    }

    try {
      const res = await applyScopedVideoEditSettingsApi({
        seriesId: targetSeriesId,
        episodeId: targetEpisodeId,
        scope: normScope,
        settings: normalizedEdit,
        updatedAt: ts,
      });
      return res;
    } catch (err) {
      console.warn('[useSeriesManager] Failed to persist scoped video edit settings:', err?.message || err);
      return { success: false, error: err?.message || 'Persist failed' };
    }
  }, []);

  const updateSeriesOcrRegion = useCallback(async (nextOcrRegion = null) => {
    const targetSeriesId = activeSeriesIdRef.current;
    if (!targetSeriesId) return { success: false, error: 'No active series' };

    const normalized = nextOcrRegion && typeof nextOcrRegion === 'object' && nextOcrRegion.enabled === true
      ? {
          enabled: true,
          ymin: Number(nextOcrRegion.ymin),
          ymax: Number(nextOcrRegion.ymax),
          xmin: Number(nextOcrRegion.xmin),
          xmax: Number(nextOcrRegion.xmax),
          updatedAt: Date.now(),
        }
      : null;

    setSeriesList((prevList) => {
      const nextList = (prevList || []).map((s) => {
        if (!s || s.id !== targetSeriesId) return s;
        if (normalized) {
          return { ...s, ocrRegion: normalized };
        }
        const copy = { ...s };
        delete copy.ocrRegion;
        return copy;
      });
      try { saveSeriesList(nextList); } catch (_) {}
      return nextList;
    });

    try {
      return await saveSeriesOcrRegionApi({ seriesId: targetSeriesId, ocrRegion: normalized });
    } catch (err) {
      console.warn('[useSeriesManager] Failed to persist series ocrRegion:', err?.message || err);
      return { success: false, error: err?.message || 'Persist failed' };
    }
  }, []);

  const updateSeriesGlossaryRelationships = useCallback(async (nextRelationships = []) => {
    const targetSeriesId = activeSeriesIdRef.current;
    if (!targetSeriesId) return { success: false, error: 'No active series' };

    const sanitizedList = Array.isArray(nextRelationships) ? nextRelationships : [];
    let syncedPayload = null;

    setSeriesList((prevList) => {
      const nextList = (prevList || []).map((s) => {
        if (!s || s.id !== targetSeriesId) return s;
        const nextGlossary = {
          characters: [],
          terms: [],
          ...(s.glossary && typeof s.glossary === 'object' ? s.glossary : {}),
          relationships: sanitizedList,
        };
        syncedPayload = {
          id: s.id,
          title: s.title,
          glossary: nextGlossary,
          episodes: [],
        };
        return {
          ...s,
          glossary: nextGlossary,
        };
      });
      try { saveSeriesList(nextList); } catch (_) {}
      return nextList;
    });

    if (!syncedPayload) return { success: false, error: 'Series not found' };

    try {
      const res = await fetch(`/api/series/${encodeURIComponent(targetSeriesId)}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ series: syncedPayload }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        return { success: false, error: errData?.error || `Sync failed (${res.status})` };
      }
      return { success: true };
    } catch (err) {
      console.warn('[useSeriesManager] Failed to persist series glossary relationships:', err?.message || err);
      return { success: false, error: err?.message || 'Persist failed' };
    }
  }, []);

  return {
    seriesList,
    activeSeries,
    activeEpisode,
    seriesId: activeSeriesIdState,
    episodeId: activeEpisodeIdState,
    seriesGlossary,
    refreshSeriesFromServer,
    fetchAllSeriesFromServer,
    patchEpisodeInSeries,
    refreshEpisodeFromServer,
    handleSwitchSeries,
    handleSwitchEpisode,
    handleCreateEpisode,
    handleDeleteEpisode,
    handleResetAllEpisodes,
    handleRenameEpisode,
    handleRenameSeries,
    handleDeleteSeries,
    handleSaveEpisodeBackground,
    getCurrentWorkspaceSnapshot,
    applyVideoEditSettingsToScope,
    updateSeriesOcrRegion,
    updateSeriesGlossaryRelationships,
  };
}
