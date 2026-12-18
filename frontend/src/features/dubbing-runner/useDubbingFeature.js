import { useCallback, useMemo } from 'react';
import { useDubbingRunnerContext } from './DubbingRunnerContext';
import {
  DEFAULT_STEP_CONCURRENCIES,
  VOICE_BATCH_EPISODE_CONCURRENCY,
} from './dubbingExecutionAdapter';
import {
  computeBatchSidebarStats,
  isEpisodeDoneForBatchStage,
} from '../gemini-route/utils/batchStageSelection';

const DEFAULT_RUNNER_STATES = {
  translate: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  compact: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  repair: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  voice: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  clean_bgm: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  autofit: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
  all3: { status: 'idle', currentEpId: null, currentEpIndex: 0, totalEps: 0, progress: 0, message: '' },
};

/**
 * useDubbingFeature:
 * Hook used across all pages (Batch studio, EpisodesTab, DubbingModeTab, VoiceSettings, EP Cards).
 */
export function useDubbingFeature(episodes = [], activeSeries = null, options = null) {
  const separationPreset = options?.separationPreset || null;
  const cleanBgmMode = options?.cleanBgmMode || null;
  const context = useDubbingRunnerContext();
  const safeContext = context || {};
  const warnMissingProvider = (fnName) => () => {
    console.error(`[useDubbingFeature] ${fnName} called without active DubbingRunnerProvider (try Refresh F5).`);
    return Promise.resolve({ success: false, failed: true, error: 'Runner context unavailable — please refresh (F5)' });
  };

  const isEpisodeDone = useCallback((ep) => {
    // Delegates to batchStageSelection single source of truth (checks totalBrokenCount, Step 1/2/4 readiness)
    return isEpisodeDoneForBatchStage(ep, 'all', { separationPreset });
  }, [separationPreset]);

  const stats = useMemo(() => {
    const epList = Array.isArray(episodes) ? episodes : (activeSeries?.episodes || []);
    return computeBatchSidebarStats(epList, { separationPreset, cleanBgmMode });
  }, [episodes, activeSeries?.episodes, separationPreset, cleanBgmMode]);

  const {
    runnerStates = DEFAULT_RUNNER_STATES,
    activeEpisodeIds = new Set(),
    runSingleTranslate = warnMissingProvider('runSingleTranslate'),
    runSingleAutoCompact = warnMissingProvider('runSingleAutoCompact'),
    runSingleTextRepair = warnMissingProvider('runSingleTextRepair'),
    runSingleVoice = warnMissingProvider('runSingleVoice'),
    runSingleCleanBgm = warnMissingProvider('runSingleCleanBgm'),
    runSingleAutoFitSpeed = warnMissingProvider('runSingleAutoFitSpeed'),
    runSingleEpisodeAll3 = warnMissingProvider('runSingleEpisodeAll3'),
    runSequentialStep = warnMissingProvider('runSequentialStep'),
    stopStep = async () => {},
    stepConcurrencies = DEFAULT_STEP_CONCURRENCIES,
    setStepConcurrency = (_stepType, val) => val,
    voiceConcurrency = VOICE_BATCH_EPISODE_CONCURRENCY,
    setVoiceConcurrency = () => VOICE_BATCH_EPISODE_CONCURRENCY,
    ...restContext
  } = safeContext;

  return {
    runnerStates,
    activeEpisodeIds,
    runSingleTranslate,
    runSingleAutoCompact,
    runSingleTextRepair,
    runSingleVoice,
    runSingleCleanBgm,
    runSingleAutoFitSpeed,
    runSingleEpisodeAll3,
    runSequentialStep,
    stopStep,
    stepConcurrencies,
    setStepConcurrency,
    voiceConcurrency,
    setVoiceConcurrency,
    ...restContext,
    stats,
    isEpisodeDone,
  };
}

export default useDubbingFeature;
