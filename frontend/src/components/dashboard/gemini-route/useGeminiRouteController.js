import { useCallback } from 'react';
import { useGeminiQuotaMonitor } from '../../../hooks/useGeminiQuotaMonitor';
import { EMPTY_EPISODES, firstTruthy } from './geminiRouteBatchHelpers';
import {
  useStudioConfirmDialog,
  useBatchSetupPreferences,
} from './useSeriesScopedBatchState';
import { useEpisodeQueueView } from './useEpisodeQueueView';
import { useBatchTranslateAndRepair } from './useBatchTranslateAndRepair';
import { useBatchTtsRunner } from './useBatchTtsRunner';
import { useBatchDemucsRunner } from './useBatchDemucsRunner';
import { useBatchPipelineActions } from './useBatchPipelineActions';
import { useBatchGenderScan } from './useBatchGenderScan';
import { useBatchScanSubtitleOnly } from '../../../features/gemini-route/hooks/useBatchScanSubtitleOnly';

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
    onPatchEpisode,
    apiKey,
    voiceSettings,
    currentAspectRatio,
    batchFields,
    batchSetters,
    refs,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
    activeJobs = EMPTY_JOBS,
    quotaNowMs,
  } = props;

  const episodes = activeSeries && Array.isArray(activeSeries.episodes) ? activeSeries.episodes : EMPTY_EPISODES;
  const currentSeriesId = firstTruthy(activeSeries && activeSeries.id, seriesId);

  const { confirmDialog, openStudioDialog, closeStudioDialog } = useStudioConfirmDialog(isOpen);
  const setup = useBatchSetupPreferences({ isOpen, activeSeries, activeEpisode });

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
    cleanBgmMode: setup.cleanBgmMode,
    currentAspectRatio,
    voiceSettings: voiceSettings || EMPTY_VOICE_SETTINGS,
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
    onPatchEpisode,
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
    onPatchEpisode,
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

  const poolTotalKeys = resolvePoolTotalKeys(keysHealth);

  const genderScan = useBatchGenderScan({
    episodes,
    activeSeries,
    currentSeriesId,
    selectedTargetEpisodes: queueView.selectedTargetEpisodes,
    batchSetters,
    onPatchEpisode,
    refreshSeriesIfOriginActive,
  });

  const scanSubtitleOnly = useBatchScanSubtitleOnly({
    episodes,
    activeSeries,
    currentSeriesId,
    selectedTargetEpisodes: queueView.selectedTargetEpisodes,
    pipelineMode: setup.pipelineMode === 'standard' ? 'standard' : 'fast_ocr',
    concurrency: queueView.stepConcurrencies?.translate ?? 2,
    onRefreshEpisode: refreshEpisodeIfOriginActive,
    onRefreshSeries: refreshSeriesIfOriginActive,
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
    genderScan,
    scanSubtitleOnly,
    keysHealth,
    quotaNowMs,
    poolTotalKeys,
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
