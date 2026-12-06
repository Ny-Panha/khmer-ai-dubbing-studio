import React from 'react';
import StudioConfirmDialog from '../common/StudioConfirmDialog';
import { useGeminiRouteController } from './gemini-route/useGeminiRouteController';
import BatchModalHeader, { BatchModalFooter } from './gemini-route/BatchModalHeader';
import BatchControlSidebar from './gemini-route/BatchControlSidebar';
import BatchQueueSection from './gemini-route/BatchQueueSection';

export default function GeminiRouteModal(props) {
  const {
    isOpen,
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
    keysHealth,
    quotaNowMs,
    poolTotalKeys,
    handleOpenQuotaConsole,
    quotaProps,
  } = useGeminiRouteController(props);

  if (!isOpen) return null;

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
