import { useCallback } from 'react';
import { useGeminiQuotaMonitor } from '../../../hooks/useGeminiQuotaMonitor';
import { useSharedJobQueue } from '../../../context/jobQueueStore';
import { EMPTY_EPISODES, firstTruthy } from './geminiRouteBatchHelpers';
import {
  useSeriesScopedBatchState,
  useStudioConfirmDialog,
  useBatchSetupPreferences,
  useBatchOriginRefs,
} from './useSeriesScopedBatchState';
import { useEpisodeQueueView } from './useEpisodeQueueView';
import { useBatchQueueSync } from './useBatchQueueSync';
import { useBatchTranslateAndRepair } from './useBatchTranslateAndRepair';
import { useBatchTtsRunner } from './useBatchTtsRunner';
import { useBatchDemucsRunner } from './useBatchDemucsRunner';
import { useBatchPipelineActions } from './useBatchPipelineActions';

const EMPTY_VOICE_SETTINGS = {};
const EMPTY_JOBS = [];

function resolvePoolTotalKeys(keysHealth) {
  const fromSummary = keysHealth && keysHealth.quotaSummary && keysHealth.quotaSummary.totalKeys;
  const raw = firstTruthy(fromSummary, keysHealth && keysHealth.totalKeys, 4);
  return Math.max(1, Number(raw) || 4);
}

export function useGeminiRouteController(props) {
  const {
    isOpen,
    onClose,
    onOpenQuotaModal,
    activeSeries,
    activeEpisode,
    seriesId,
    episodeId,
    onRefreshSeries,
    onPatchEpisode,
    onRefreshEpisode,
    apiKey,
    voiceSettings,
    currentAspectRatio,
  } = props;

  const episodes = activeSeries && Array.isArray(activeSeries.episodes) ? activeSeries.episodes : EMPTY_EPISODES;
  const currentSeriesId = firstTruthy(activeSeries && activeSeries.id, seriesId);
  const seriesBucketKey = currentSeriesId ? String(currentSeriesId) : '__default__';

  const [batchFields, batchSetters] = useSeriesScopedBatchState(seriesBucketKey);
  const { confirmDialog, openStudioDialog, closeStudioDialog } = useStudioConfirmDialog(isOpen);
  const setup = useBatchSetupPreferences({ isOpen, activeSeries, activeEpisode });
  const { refs, refreshSeriesIfOriginActive, refreshEpisodeIfOriginActive } = useBatchOriginRefs({
    currentSeriesId,
    onRefreshSeries,
    onRefreshEpisode,
  });

  const sharedQueue = useSharedJobQueue();
  const activeJobs = sharedQueue.jobs || EMPTY_JOBS;
  const isJobsLoading = Boolean(sharedQueue.isLoading);
  const { keysHealth, isUpdatingQuotaSettings, handleSelectPreferredModel } = useGeminiQuotaMonitor({
    enabled: Boolean(isOpen),
    initialProbe: 'stats',
    pollIntervalMs: 8000,
  });

  const handleOpenQuotaConsole = useCallback(() => {
    if (!onOpenQuotaModal) return;
    if (!batchFields.isGeneratingBatchTTS && !batchFields.isSeparatingBatchDemucs && onClose) {
      onClose();
    }
    onOpenQuotaModal();
  }, [onOpenQuotaModal, onClose, batchFields.isGeneratingBatchTTS, batchFields.isSeparatingBatchDemucs]);

  const queueView = useEpisodeQueueView({
    episodes,
    activeSeries,
    activeEpisode,
    currentSeriesId,
    isOpen,
    activeJobs,
    batchFields,
    separationPreset: setup.separationPreset,
    currentAspectRatio,
    voiceSettings: voiceSettings || EMPTY_VOICE_SETTINGS,
  });

  const { quotaNowMs } = useBatchQueueSync({
    isOpen,
    onClose,
    episodes,
    currentSeriesId,
    activeJobs,
    isJobsLoading,
    hasActiveTranslateQueue: queueView.hasActiveTranslateQueue,
    batchFields,
    batchSetters,
    refs,
    onRefreshSeries,
    onRefreshEpisode,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
  });

  const translateRepair = useBatchTranslateAndRepair({
    episodes,
    activeSeries,
    activeEpisode,
    currentSeriesId,
    episodeId,
    apiKey,
    setup,
    queueView,
    batchFields,
    batchSetters,
    openStudioDialog,
    onPatchEpisode,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
  });

  const ttsRunner = useBatchTtsRunner({
    episodes,
    activeSeries,
    currentSeriesId,
    selectedEpIds: queueView.selectedEpIds,
    setSelectedEpIds: queueView.setSelectedEpIds,
    batchFields,
    batchSetters,
    refs,
    refreshSeriesIfOriginActive,
  });

  const demucsRunner = useBatchDemucsRunner({
    episodes,
    currentSeriesId,
    separationPreset: setup.separationPreset,
    cleanBgmMode: setup.cleanBgmMode,
    queueView,
    batchFields,
    batchSetters,
    refs,
    openStudioDialog,
    refreshSeriesIfOriginActive,
  });

  const pipelineActions = useBatchPipelineActions({
    episodes,
    currentSeriesId,
    queueView,
    batchSetters,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
    executeBatchTranslateEnqueue: translateRepair.executeBatchTranslateEnqueue,
    handleRepairBrokenSegments: translateRepair.handleRepairBrokenSegments,
    handleBatchGenerateTTS: ttsRunner.handleBatchGenerateTTS,
    handleBatchDemucsSeparation: demucsRunner.handleBatchDemucsSeparation,
  });

  return {
    episodes,
    currentSeriesId,
    batchFields,
    batchSetters,
    confirmDialog,
    openStudioDialog,
    closeStudioDialog,
    setup,
    queueView,
    translateRepair,
    ttsRunner,
    demucsPipeline: { ...demucsRunner, ...pipelineActions },
    keysHealth,
    quotaNowMs,
    poolTotalKeys: resolvePoolTotalKeys(keysHealth),
    handleOpenQuotaConsole,
    quotaProps: {
      keysHealth,
      quotaNowMs,
      isUpdatingQuotaSettings,
      handleSelectPreferredModel,
      onOpenQuotaModal,
      handleOpenQuotaConsole,
    },
  };
}
