import { useState, useEffect, useMemo, useRef, useCallback, useSyncExternalStore } from 'react';
import {
  DEFAULT_BATCH_DIRECTION,
  composeEffectivePrompt,
  parseDirectionPrompt,
} from '../../../utils/dramaGenrePresets';
import {
  EMPTY_SERIES_BATCH_BUCKET,
  SERIES_SCOPED_BATCH_DEFAULTS,
  readSavedLocalOption,
  writeSavedLocalOption,
} from './geminiRouteBatchHelpers';
import { saveSeriesTranslationProviderApi } from '../../../services/api/mediaApi';
import { getTranslationProvider, selectTranslationProvider, subscribeToTranslationProvider } from '../../../utils/translationProvider.js';

const PIPELINE_MODES = ['standard', 'fast_ocr', 'ocr_only'];
const SEPARATION_PRESETS = ['turbo', 'ffmpeg_fast', 'fight_sfx'];
const CLEAN_BGM_MODES = ['smart', 'full'];

// Batch execution state (TTS, Demucs, repair, Run-All-3) is owned per folder: episode ids such
// as ep_1/ep_3 exist in several series folders, so every field below lives in the bucket of the
// seriesId that started the work instead of being global to the modal.
export function useSeriesScopedBatchState(seriesKey) {
  const [stateBySeries, setStateBySeries] = useState({});
  const bucket = stateBySeries[seriesKey] || EMPTY_SERIES_BATCH_BUCKET;

  const values = useMemo(() => {
    const next = {};
    for (const field of Object.keys(SERIES_SCOPED_BATCH_DEFAULTS)) {
      next[field] = Object.prototype.hasOwnProperty.call(bucket, field)
        ? bucket[field]
        : SERIES_SCOPED_BATCH_DEFAULTS[field];
    }
    return next;
  }, [bucket]);

  // Setters are bound to the seriesKey of the render that created them: a background loop keeps
  // writing its origin folder bucket even after the user switches the active folder.
  const setters = useMemo(() => {
    const next = {};
    for (const field of Object.keys(SERIES_SCOPED_BATCH_DEFAULTS)) {
      next[`set${field.charAt(0).toUpperCase()}${field.slice(1)}`] = (updater) => {
        setStateBySeries((prev) => {
          const prevBucket = prev[seriesKey] || EMPTY_SERIES_BATCH_BUCKET;
          const prevValue = Object.prototype.hasOwnProperty.call(prevBucket, field)
            ? prevBucket[field]
            : SERIES_SCOPED_BATCH_DEFAULTS[field];
          const nextValue = typeof updater === 'function' ? updater(prevValue) : updater;
          if (Object.is(nextValue, prevValue)) return prev;
          return { ...prev, [seriesKey]: { ...prevBucket, [field]: nextValue } };
        });
      };
    }
    return next;
  }, [seriesKey]);

  return [values, setters];
}

export function useStudioConfirmDialog(isOpen) {
  const [confirmDialog, setConfirmDialog] = useState(null);
  const confirmResolverRef = useRef(null);

  const openStudioDialog = useCallback(
    (config) =>
      new Promise((resolve) => {
        if (confirmResolverRef.current) {
          try {
            confirmResolverRef.current(false);
          } catch (err) {
            console.warn('[StudioDialog] Previous resolver notice:', err?.message || err);
          }
        }
        confirmResolverRef.current = resolve;
        setConfirmDialog({ showCancel: true, ...config });
      }),
    []
  );

  const closeStudioDialog = useCallback((accepted) => {
    const resolve = confirmResolverRef.current;
    confirmResolverRef.current = null;
    setConfirmDialog(null);
    if (typeof resolve === 'function') {
      resolve(Boolean(accepted));
    }
  }, []);

  useEffect(() => {
    if (isOpen) return;
    if (confirmResolverRef.current) {
      try {
        confirmResolverRef.current(false);
      } catch (err) {
        console.warn('[StudioDialog] Close cleanup notice:', err?.message || err);
      }
      confirmResolverRef.current = null;
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (confirmResolverRef.current) {
        try {
          confirmResolverRef.current(false);
        } catch (err) {
          console.warn('[StudioDialog] Unmount cleanup notice:', err?.message || err);
        }
        confirmResolverRef.current = null;
      }
    };
  }, []);

  return {
    confirmDialog: isOpen ? confirmDialog : null,
    openStudioDialog,
    closeStudioDialog,
  };
}

function resolveScopePromptDefaults(activeEpisode, activeSeries) {
  const raw = activeEpisode?.scriptData?.customPrompt || activeSeries?.customPrompt || DEFAULT_BATCH_DIRECTION;
  const parsed = parseDirectionPrompt(raw);
  const defaultGenre =
    activeEpisode?.scriptData?.genre ||
    activeEpisode?.scriptData?.detectedGenre ||
    activeSeries?.genre ||
    'auto';
  return { presetIds: parsed.presetIds, customText: parsed.customText, dramaGenre: defaultGenre };
}

export function useBatchSetupPreferences(activeEpisodeOrOptions, activeSeriesArg, isOpenArg) {
  const isOptionsObj = Boolean(
    activeEpisodeOrOptions &&
    typeof activeEpisodeOrOptions === 'object' &&
    ('activeSeries' in activeEpisodeOrOptions || 'activeEpisode' in activeEpisodeOrOptions || 'isOpen' in activeEpisodeOrOptions)
  );
  const activeEpisode = isOptionsObj ? activeEpisodeOrOptions.activeEpisode : activeEpisodeOrOptions;
  const activeSeries = isOptionsObj ? activeEpisodeOrOptions.activeSeries : activeSeriesArg;
  const isOpen = isOptionsObj ? activeEpisodeOrOptions.isOpen : isOpenArg;

  const [pipelineMode, setPipelineMode] = useState(() =>
    readSavedLocalOption('dragondub_pipeline_mode', PIPELINE_MODES, 'standard')
  );
  // Keep ffmpeg_fast and fight_sfx manual-only per series session: never silently persist them across series
  const activeSeriesKey = activeSeries?.id || '';
  const [healthAiStatus, setHealthAiStatus] = useState(null);
  const translationProvider = useSyncExternalStore(
    subscribeToTranslationProvider,
    () => getTranslationProvider(activeSeries, activeSeriesKey, healthAiStatus?.translationProvider)
  );
  const setTranslationProvider = useCallback((nextProvider) => {
    const valid = selectTranslationProvider(activeSeriesKey, nextProvider);
    if (valid) {
      saveSeriesTranslationProviderApi({ seriesId: activeSeriesKey, translationProvider: valid })
        .catch((err) => {
          console.warn('[GeminiRoute] Save translationProvider notice:', err?.message || err);
        });
    }
  }, [activeSeriesKey]);
  const [separationPresetOverride, setSeparationPresetOverride] = useState({ seriesKey: activeSeriesKey, preset: 'turbo' });
  const separationPreset = separationPresetOverride.seriesKey === activeSeriesKey
    ? separationPresetOverride.preset
    : 'turbo';
  const setSeparationPreset = useCallback((nextPreset) => {
    const valid = SEPARATION_PRESETS.includes(nextPreset) ? nextPreset : 'turbo';
    setSeparationPresetOverride({ seriesKey: activeSeriesKey, preset: valid });
  }, [activeSeriesKey]);
  const [cleanBgmMode, setCleanBgmMode] = useState(() =>
    readSavedLocalOption('dragondub_clean_bgm_mode', CLEAN_BGM_MODES, 'smart')
  );
  const [dubbingMode, setDubbingMode] = useState('dialogue');
  const [recapStyle, setRecapStyle] = useState('story_recap');
  const [narratorGender, setNarratorGender] = useState('male');
  const [isScriptSetupExpanded, setIsScriptSetupExpanded] = useState(false);
  const [isDirectionExpanded, setIsDirectionExpanded] = useState(false);

  useEffect(() => {
    writeSavedLocalOption('dragondub_pipeline_mode', pipelineMode);
  }, [pipelineMode]);

  useEffect(() => {
    writeSavedLocalOption('dragondub_clean_bgm_mode', cleanBgmMode);
  }, [cleanBgmMode]);

  useEffect(() => {
    if (!isOpen) return undefined;
    let cancelled = false;
    let retryTimer = null;
    let attempts = 0;
    const MAX_RETRIES = 5;

    const loadHealthStatus = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      fetch('/api/health', { cache: 'no-store' })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then((data) => {
          if (!cancelled && data && typeof data === 'object' && data.status === 'ok') {
            attempts = 0;
            setHealthAiStatus(data);
          }
        })
        .catch((err) => {
          if (cancelled) return;
          console.warn('[GeminiRoute] Health check notice:', err?.message || err);
          if (attempts < MAX_RETRIES) {
            attempts += 1;
            const delayMs = Math.min(8000, attempts * 2000);
            retryTimer = setTimeout(loadHealthStatus, delayMs);
          }
        });
    };

    loadHealthStatus();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [isOpen]);

  // Scope prompt & genre edits to activeSeries/activeEpisode so switching resets cleanly without useEffect setState
  const promptScopeKey = `${activeSeries?.id || ''}:${activeEpisode?.id || ''}`;
  const defaults = useMemo(
    () => resolveScopePromptDefaults(activeEpisode, activeSeries),
    [activeEpisode, activeSeries]
  );
  const [scopedOverrides, setScopedOverrides] = useState({ key: promptScopeKey });
  const activeOverrides = scopedOverrides.key === promptScopeKey ? scopedOverrides : {};

  const presetIds = activeOverrides.presetIds ?? defaults.presetIds;
  const customText = activeOverrides.customText ?? defaults.customText;
  const dramaGenre = activeOverrides.dramaGenre ?? defaults.dramaGenre;

  const updateScopedField = useCallback(
    (field, defaultValue, updater) => {
      setScopedOverrides((prev) => {
        const base = prev.key === promptScopeKey ? prev : { key: promptScopeKey };
        const currentVal = base[field] ?? defaultValue;
        const nextVal = typeof updater === 'function' ? updater(currentVal) : updater;
        return { ...base, [field]: nextVal };
      });
    },
    [promptScopeKey]
  );

  const setPresetIds = useCallback(
    (updater) => updateScopedField('presetIds', defaults.presetIds, updater),
    [updateScopedField, defaults.presetIds]
  );
  const setCustomText = useCallback(
    (updater) => updateScopedField('customText', defaults.customText, updater),
    [updateScopedField, defaults.customText]
  );
  const setDramaGenre = useCallback(
    (updater) => updateScopedField('dramaGenre', defaults.dramaGenre, updater),
    [updateScopedField, defaults.dramaGenre]
  );

  const customDirection = useMemo(
    () => composeEffectivePrompt({ presetIds, customText, genre: dramaGenre }),
    [presetIds, customText, dramaGenre]
  );

  return {
    pipelineMode,
    setPipelineMode,
    translationProvider,
    setTranslationProvider,
    separationPreset,
    setSeparationPreset,
    cleanBgmMode,
    setCleanBgmMode,
    dubbingMode,
    setDubbingMode,
    recapStyle,
    setRecapStyle,
    narratorGender,
    setNarratorGender,
    dramaGenre,
    setDramaGenre,
    genre: dramaGenre,
    presetIds,
    setPresetIds,
    customText,
    setCustomText,
    customDirection,
    isScriptSetupExpanded,
    setIsScriptSetupExpanded,
    isDirectionExpanded,
    setIsDirectionExpanded,
    healthAiStatus,
  };
}

export function useBatchOriginRefs({ currentSeriesId, onRefreshSeries, onRefreshEpisode }) {
  const isGeneratingBatchTtsRef = useRef(false);
  const isSeparatingBatchDemucsRef = useRef(false);
  const ttsLiveStatsRef = useRef({});
  const demucsLiveStatsRef = useRef({});
  const activeSeriesIdRef = useRef(currentSeriesId);
  const demucsCancelledBySeriesRef = useRef(new Map());
  const activeTimersRef = useRef(new Map());
  const demucsWaitControllersRef = useRef(new Map());

  const refs = useMemo(
    () => ({
      isGeneratingBatchTtsRef,
      isSeparatingBatchDemucsRef,
      ttsLiveStatsRef,
      demucsLiveStatsRef,
      activeSeriesIdRef,
      demucsCancelledBySeriesRef,
      activeTimersRef,
      demucsWaitControllersRef,
    }),
    []
  );

  const refreshSeriesIfOriginActive = useCallback(
    async (originSeriesId, options = null) => {
      if (typeof onRefreshSeries !== 'function') return;
      if (String(originSeriesId || '') !== String(activeSeriesIdRef.current || '')) return;
      try {
        await (options ? onRefreshSeries(options) : onRefreshSeries());
      } catch (err) {
        console.warn('[GeminiRoute] Series refresh notice:', err?.message || err);
      }
    },
    [onRefreshSeries]
  );

  const refreshEpisodeIfOriginActive = useCallback(
    async (originSeriesId, targetEpId, options = null) => {
      if (String(originSeriesId || '') !== String(activeSeriesIdRef.current || '')) return;
      if (typeof onRefreshEpisode === 'function' && targetEpId) {
        try {
          await (options ? onRefreshEpisode(originSeriesId, targetEpId, options) : onRefreshEpisode(originSeriesId, targetEpId));
          return;
        } catch (err) {
          console.warn('[GeminiRoute] Episode refresh notice:', err?.message || err);
        }
      }
      if (typeof onRefreshSeries === 'function') {
        try {
          await (options ? onRefreshSeries(options) : onRefreshSeries());
        } catch (err) {
          console.warn('[GeminiRoute] Fallback series refresh notice:', err?.message || err);
        }
      }
    },
    [onRefreshEpisode, onRefreshSeries]
  );

  return { refs, refreshSeriesIfOriginActive, refreshEpisodeIfOriginActive };
}
