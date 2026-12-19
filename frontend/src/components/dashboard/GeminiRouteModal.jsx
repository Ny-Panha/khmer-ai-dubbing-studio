import React, { useMemo } from 'react';
import StudioConfirmDialog from '../common/StudioConfirmDialog';
import { useSharedJobQueue } from '../../context/jobQueueStore';
import { getActiveSeriesTranslateJobs } from './geminiRouteHelpers';
import { EMPTY_EPISODES, firstTruthy } from './gemini-route/geminiRouteBatchHelpers';
import {
  useSeriesScopedBatchState,
  useBatchOriginRefs,
} from './gemini-route/useSeriesScopedBatchState';
import { useBatchQueueSync } from './gemini-route/useBatchQueueSync';
import { useGeminiRouteController } from './gemini-route/useGeminiRouteController';
import BatchModalHeader, { BatchModalFooter } from './gemini-route/BatchModalHeader';
import BatchControlSidebar from './gemini-route/BatchControlSidebar';
import BatchQueueSection from './gemini-route/BatchQueueSection';

const EMPTY_JOBS = [];

function GeminiRouteModalBody(props) {
  const {
    onClose,
    onOpenQuotaModal,
    onOpenExportStudio,
    activeSeries,
    activeEpisode,
    onSwitchEpisode,
    onTabChange,
    onRefreshSeries,
    onRefreshEpisode,
    onAspectRatioChange,
    isRendering,
    batchRender,
  } = props;

  const {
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
    demucsPipeline,
    genderScan,
    scanSubtitleOnly,
    keysHealth,
    quotaNowMs,
    poolTotalKeys,
    handleOpenQuotaConsole,
    quotaProps,
  } = useGeminiRouteController(props);

  return (
    <div data-testid="gemini-route-modal" className="studio-route-stage">
      <div
        role="region"
        aria-label="Batch Generate Studio"
        className="studio-route-stage-shell"
        style={{ fontFamily: 'var(--font-sans)' }}
      >
        <BatchModalHeader
          keysHealth={keysHealth}
          quotaNowMs={quotaNowMs}
          onOpenQuotaModal={onOpenQuotaModal}
          handleOpenQuotaConsole={handleOpenQuotaConsole}
          onClose={onClose}
        />

        <div data-testid="modal-scroll-body" className="batch-studio-split-body">
          <BatchControlSidebar
            episodes={episodes}
            activeEpisode={activeEpisode}
            setup={setup}
            queueView={queueView}
            batchFields={batchFields}
            batchSetters={batchSetters}
            translateRepair={translateRepair}
            ttsRunner={ttsRunner}
            demucsPipeline={demucsPipeline}
            quotaProps={quotaProps}
            openStudioDialog={openStudioDialog}
            batchRender={batchRender}
            isRendering={Boolean(isRendering)}
            onAspectRatioChange={onAspectRatioChange}
            onClose={onClose}
            onOpenExportStudio={onOpenExportStudio}
          />

          <BatchQueueSection
            episodes={episodes}
            activeSeries={activeSeries}
            currentSeriesId={currentSeriesId}
            poolTotalKeys={poolTotalKeys}
            setup={setup}
            queueView={queueView}
            batchFields={batchFields}
            batchSetters={batchSetters}
            translateRepair={translateRepair}
            ttsRunner={ttsRunner}
            demucsPipeline={demucsPipeline}
            genderScan={genderScan}
            scanSubtitleOnly={scanSubtitleOnly}
            openStudioDialog={openStudioDialog}
            onSwitchEpisode={onSwitchEpisode}
            onTabChange={onTabChange}
            onRefreshSeries={onRefreshSeries}
            onRefreshEpisode={onRefreshEpisode}
            onClose={onClose}
          />
        </div>

        <BatchModalFooter
          episodesCount={episodes.length}
          overallStagePercent={queueView.overallStagePercent}
          unsavedCompletedJobsCount={queueView.unsavedCompletedJobsCount}
          isBatchExecutionActive={queueView.isBatchExecutionActive}
          onClose={onClose}
        />
      </div>

      <StudioConfirmDialog
        {...(confirmDialog || {})}
        isOpen={Boolean(confirmDialog)}
        onConfirm={() => closeStudioDialog(true)}
        onCancel={() => closeStudioDialog(false)}
      />
    </div>
  );
}

export default function GeminiRouteModal(props) {
  const {
    isOpen,
    onClose,
    activeSeries,
    seriesId,
    onRefreshSeries,
    onRefreshEpisode,
  } = props;

  const episodes = activeSeries && Array.isArray(activeSeries.episodes) ? activeSeries.episodes : EMPTY_EPISODES;
  const currentSeriesId = firstTruthy(activeSeries && activeSeries.id, seriesId);
  const seriesBucketKey = currentSeriesId ? String(currentSeriesId) : '__default__';

  const [batchFields, batchSetters] = useSeriesScopedBatchState(seriesBucketKey);
  const { refs, refreshSeriesIfOriginActive, refreshEpisodeIfOriginActive } = useBatchOriginRefs({
    currentSeriesId,
    onRefreshSeries,
    onRefreshEpisode,
  });

  const sharedQueue = useSharedJobQueue();
  const activeJobs = sharedQueue.jobs || EMPTY_JOBS;
  const isJobsLoading = Boolean(sharedQueue.isLoading);
  const hasActiveTranslateQueue = useMemo(
    () => getActiveSeriesTranslateJobs(activeJobs, currentSeriesId).length > 0,
    [activeJobs, currentSeriesId]
  );

  const { quotaNowMs } = useBatchQueueSync({
    isOpen,
    onClose,
    episodes,
    currentSeriesId,
    activeJobs,
    isJobsLoading,
    hasActiveTranslateQueue,
    batchFields,
    batchSetters,
    refs,
    onRefreshSeries,
    onRefreshEpisode,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
  });

  if (!isOpen) return null;

  return (
    <GeminiRouteModalBody
      {...props}
      batchFields={batchFields}
      batchSetters={batchSetters}
      refs={refs}
      refreshSeriesIfOriginActive={refreshSeriesIfOriginActive}
      refreshEpisodeIfOriginActive={refreshEpisodeIfOriginActive}
      activeJobs={activeJobs}
      quotaNowMs={quotaNowMs}
    />
  );
}
