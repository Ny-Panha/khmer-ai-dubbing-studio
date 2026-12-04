import { useCallback, useMemo } from 'react';
import { useDubbingRunnerContext } from './DubbingRunnerContext';
import {
  checkEpisodeHasScript,
  checkEpisodeHasAudioReady,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  checkEpisodeHasAutoFitReady,
  checkEpisodeHasCompactReady,
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
} from '../../components/dashboard/geminiRouteHelpers';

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
export function useDubbingFeature(episodes = [], activeSeries = null) {
  const context = useDubbingRunnerContext();
  const safeContext = context || {};
  const warnMissingProvider = (fnName) => () => {
    console.error(`[useDubbingFeature] ${fnName} called without active DubbingRunnerProvider (try Refresh F5).`);
    return Promise.resolve({ success: false, failed: true, error: 'Runner context unavailable — please refresh (F5)' });
  };

  const isEpisodeDone = useCallback((ep) => {
    if (!ep) return false;
    const hasScript = checkEpisodeHasScript(ep);
    const textBroken = getEpisodeBrokenSummary(ep)?.textBrokenCount || 0;
    const hasVoice = checkEpisodeHasAudioReady(ep, null, null);
    const hasDemucs = checkEpisodeHasDemucsReady(ep, null, null);
    return Boolean(hasScript && textBroken === 0 && hasVoice && !ep.audioOutdated && hasDemucs);
  }, []);

  const stats = useMemo(() => {
    const epList = Array.isArray(episodes) ? episodes : (activeSeries?.episodes || []);
    const total = epList.length;
    const scriptedCount = epList.filter((ep) => checkEpisodeHasScript(ep) && (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) === 0).length;
    const ocrReadyCount = epList.filter((ep) => isEpisodeOcrOnlyPending(ep)).length;
    const stage1DoneCount = scriptedCount + ocrReadyCount;
    const voicedCount = epList.filter((ep) => checkEpisodeHasAudioReady(ep, null, null) && !ep.audioOutdated).length;
    const anyVoicedCount = epList.filter((ep) => checkEpisodeHasAnyVoiceAudio(ep)).length;
    const autofitCount = epList.filter((ep) => checkEpisodeHasAnyVoiceAudio(ep) && checkEpisodeHasAutoFitReady(ep)).length;
    const cleanBgmCount = epList.filter((ep) => checkEpisodeHasDemucsReady(ep, null, null)).length;
    const compactCount = epList.filter((ep) => checkEpisodeHasCompactReady(ep)).length;
    const allDoneCount = epList.filter(isEpisodeDone).length;

    return {
      total,
      scriptedCount,
      ocrReadyCount,
      stage1DoneCount,
      compactCount,
      voicedCount,
      anyVoicedCount,
      autofitCount,
      cleanBgmCount,
      allDoneCount,
      translatePercent: total > 0 ? Math.round((scriptedCount / total) * 100) : 0,
      stage1Percent: total > 0 ? Math.round((stage1DoneCount / total) * 100) : 0,
      compactPercent: total > 0 ? Math.min(100, Math.round((compactCount / total) * 100)) : 0,
      voicePercent: total > 0 ? Math.round((voicedCount / total) * 100) : 0,
      autofitPercent: anyVoicedCount > 0 ? Math.round((autofitCount / anyVoicedCount) * 100) : (total > 0 && anyVoicedCount === 0 ? 0 : 100),
      cleanBgmPercent: total > 0 ? Math.round((cleanBgmCount / total) * 100) : 0,
      allDonePercent: total > 0 ? Math.round((allDoneCount / total) * 100) : 0,
    };
  }, [episodes, activeSeries?.episodes, isEpisodeDone]);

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
    ...restContext,
    stats,
    isEpisodeDone,
  };
}

export default useDubbingFeature;
