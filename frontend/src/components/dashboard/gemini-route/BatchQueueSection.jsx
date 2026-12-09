import React from 'react';
import { Loader2 } from 'lucide-react';
import BatchEpisodeCard from '../BatchEpisodeCard';
import BatchStageFocusBar from '../BatchStageFocusBar';
import { KEY_THEMES } from './geminiRouteBatchHelpers';
import { DismissibleNotificationBanner, QueueEmptyState } from './BatchQueueBanners';

export default function BatchQueueSection({
  episodes,
  activeSeries,
  currentSeriesId,
  poolTotalKeys,
  setup,
  queueView,
  batchFields,
  batchSetters,
  translateRepair,
  ttsRunner,
  demucsPipeline,
  openStudioDialog,
  onSwitchEpisode,
  onTabChange,
  onRefreshSeries,
  onRefreshEpisode,
  onClose,
}) {
  const keyThemeCount = Object.keys(KEY_THEMES).length;
  const {
    pipelineMode,
    dubbingMode,
    genre,
    narratorGender,
    customDirection,
    separationPreset,
    setSeparationPreset,
    translationProvider,
  } = setup;
  const {
    selectedEpIds,
    selectedTargetEpisodes,
    episodeFilterMode,
    cardStageView,
    stageStatusFilter,
    stageCtx,
    stageSummary,
    visibleEpisodeEntries,
    overallStagePercent,
    activeSeriesRepairJobs,
    isBatchExecutionActive,
    isActiveStageSelectionLocked,
    isRepairBusy,
    isEpisodeFullyDone,
    jobsByEpisodeId,
    runnerStates,
    runnerLiveStats,
    runnerStopStep,
    runSingleAutoFitSpeed,
    runSingleAutoCompact,
    queueColRef,
    toggleSelect,
    handleToggleSidebarStageView,
    handleExitStageFocus,
    handleChangeStageStatusFilter,
    handleSelectStageAllEpisodes,
    handleSelectStageDoneEpisodes,
    handleSelectStageTodoEpisodes,
    handleClearSelection,
    handleSelectAndShowAllEpisodes,
  } = queueView;

  const runningRepairCount = activeSeriesRepairJobs.filter((j) => j.status === 'running').length;
  const queuedRepairCount = activeSeriesRepairJobs.filter((j) => j.status === 'queued').length;

  return (
    <section className="batch-studio-queue-col" ref={queueColRef}>
      {/* Compact Queue Header */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          marginBottom: 12,
          paddingBottom: 10,
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'var(--text-md)', fontWeight: 700, color: 'var(--text-primary)' }}>
            បញ្ជីភាគសម្រាប់ផលិត (Episode Queue)
          </span>
          <span
            style={{
              padding: '2px 8px',
              borderRadius: 'var(--radius-xs)',
              background: 'var(--bg-secondary-panel)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--primary-accent)',
              fontFamily: 'var(--font-mono)',
              fontSize: 'var(--text-2xs)',
              fontWeight: 700,
            }}
          >
            {selectedTargetEpisodes.length}/{episodes.length} selected
          </span>
          {episodeFilterMode === 'incomplete' && (
            <>
              <span
                data-testid="incomplete-filter-active-badge"
                style={{
                  padding: '2px 8px',
                  borderRadius: 'var(--radius-xs)',
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.4)',
                  color: '#FBBF24',
                  fontSize: 'var(--text-2xs)',
                  fontWeight: 700,
                }}
              >
                បង្ហាញតែមិនទាន់ចប់ (1, 2, 4): {visibleEpisodeEntries.length} ភាគ
              </span>
              <button
                type="button"
                data-testid="btn-show-all-episodes"
                onClick={() => handleChangeStageStatusFilter('all')}
                style={{
                  padding: '2px 8px',
                  borderRadius: 'var(--radius-xs)',
                  background: 'var(--bg-elevated-panel)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                  fontSize: 'var(--text-2xs)',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                បង្ហាញទាំងអស់ ({episodes.length})
              </button>
            </>
          )}
        </div>
        <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
          {overallStagePercent}% Ready
        </span>
      </div>

      <BatchStageFocusBar
        episodes={episodes}
        selectedEpIds={selectedEpIds}
        setupOptions={{ pipelineMode, dubbingMode, genre, narratorGender, customDirection, separationPreset, translationProvider }}
        separationPreset={separationPreset}
        onSeparationPresetChange={setSeparationPreset}
        cardStageView={cardStageView}
        stageStatusFilter={stageStatusFilter}
        onChangeStageStatusFilter={handleChangeStageStatusFilter}
        stageSummary={stageSummary}
        stageCtx={stageCtx}
        isBatchExecutionActive={isBatchExecutionActive}
        isActiveStageSelectionLocked={isActiveStageSelectionLocked}
        onSelectStageAllEpisodes={handleSelectStageAllEpisodes}
        onSelectStageDoneEpisodes={handleSelectStageDoneEpisodes}
        onSelectStageTodoEpisodes={handleSelectStageTodoEpisodes}
        onClearStageSelection={handleClearSelection}
        onSelectStageView={handleToggleSidebarStageView}
        onExitStageFocus={handleExitStageFocus}
        openStudioDialog={openStudioDialog}
        isBatchRescanningGender={demucsPipeline.isBatchRescanningGender}
        onBatchRescanGender={demucsPipeline.handleBatchRescanGender1By1}
        onStopBatchRescanGender={demucsPipeline.handleStopBatchRescanGender}
      />

      {activeSeriesRepairJobs.length > 0 && (
        <div
          role="status"
          data-testid="batch-repair-running-banner"
          style={{
            marginBottom: 12,
            padding: '9px 14px',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.45)',
            color: '#FDE68A',
            fontSize: 'var(--text-sm)',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Loader2 size={15} className="animate-spin" color="#FBBF24" />
            <span>
              ⚡ Backend កំពុងដំណើរការជួសជុល Script &amp; សំឡេង AI ({runningRepairCount} កំពុងរត់, {queuedRepairCount} ក្នុង Queue)...
            </span>
          </span>
        </div>
      )}

      <DismissibleNotificationBanner variant="info" message={batchFields.batchInfo} onDismiss={() => batchSetters.setBatchInfo(null)} />
      <DismissibleNotificationBanner variant="success" message={batchFields.batchSuccess} onDismiss={() => batchSetters.setBatchSuccess(null)} />
      <DismissibleNotificationBanner variant="error" message={batchFields.batchError} onDismiss={() => batchSetters.setBatchError(null)} />

      <div>
        {episodes.length === 0 || visibleEpisodeEntries.length === 0 ? (
          <QueueEmptyState
            episodes={episodes}
            cardStageView={cardStageView}
            stageStatusFilter={stageStatusFilter}
            stageSummary={stageSummary}
            setStageStatusFilter={handleChangeStageStatusFilter}
            handleSelectAndShowAllEpisodes={handleSelectAndShowAllEpisodes}
          />
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns:
                cardStageView !== 'all'
                  ? 'repeat(auto-fill, minmax(min(100%, 260px), 1fr))'
                  : 'repeat(auto-fill, minmax(min(100%, 330px), 1fr))',
              alignItems: 'start',
              gap: cardStageView !== 'all' ? 9 : 12,
            }}
          >
            {visibleEpisodeEntries.map(({ ep, origIdx }) => (
              <BatchEpisodeCard
                key={ep.id}
                ep={ep}
                idx={origIdx}
                keyThemes={KEY_THEMES}
                activeSeries={activeSeries}
                selectedEpIds={selectedEpIds}
                toggleSelect={toggleSelect}
                jobsByEpisodeId={jobsByEpisodeId}
                poolTotalKeys={poolTotalKeys}
                keyThemeCount={keyThemeCount}
                cardStageView={cardStageView}
                pipelineMode={pipelineMode}
                separationPreset={separationPreset}
                runnerStates={runnerStates}
                runnerLiveStats={runnerLiveStats}
                runnerStopStep={runnerStopStep}
                runSingleAutoFitSpeed={runSingleAutoFitSpeed}
                runSingleAutoCompact={runSingleAutoCompact}
                ttsLiveStats={batchFields.ttsLiveStats}
                demucsLiveStats={batchFields.demucsLiveStats}
                activeTtsEpisodeId={batchFields.activeTtsEpisodeId}
                activeTtsEpisodeIds={batchFields.activeTtsEpisodeIds}
                activeDemucsEpisodeId={batchFields.activeDemucsEpisodeId}
                activeDemucsEpisodeIds={batchFields.activeDemucsEpisodeIds}
                completedTtsEpIds={batchFields.completedTtsEpIds}
                completedDemucsEpIds={batchFields.completedDemucsEpIds}
                runningPipelineEpIds={batchFields.runningPipelineEpIds}
                rescanningEpisodeIds={batchFields.rescanningEpisodeIds}
                isBatchExecutionActive={isBatchExecutionActive}
                isSelectionLocked={isActiveStageSelectionLocked}
                isEpisodeFullyDone={isEpisodeFullyDone}
                isGeneratingBatchTTS={batchFields.isGeneratingBatchTTS}
                isSeparatingBatchDemucs={batchFields.isSeparatingBatchDemucs}
                isRepairBusy={isRepairBusy}
                isStartingBatch={batchFields.isStartingBatch}
                executeBatchTranslateEnqueue={translateRepair.executeBatchTranslateEnqueue}
                handleKillTranslate={demucsPipeline.handleKillTranslate}
                handleKillTTS={ttsRunner.handleKillTTS}
                handleKillDemucs={demucsPipeline.handleKillDemucs}
                handleRetryEpisode={translateRepair.handleRetryEpisode}
                handleRepairBrokenSegments={translateRepair.handleRepairBrokenSegments}
                handleRescanEpisodeGender={demucsPipeline.handleRescanEpisodeGender}
                handleBatchGenerateTTS={ttsRunner.handleBatchGenerateTTS}
                handleBatchDemucsSeparation={demucsPipeline.handleBatchDemucsSeparation}
                openStudioDialog={openStudioDialog}
                onImportEpisodeSrt={(file, targetEp) => translateRepair.handleImportBatchSubtitleFile(file, 'auto', targetEp)}
                onTranslateOcrEpisode={translateRepair.handleTranslateOcrEpisode}
                translatingOcrEpId={translateRepair.translatingOcrEpId}
                isImportingSubtitles={translateRepair.isImportingSubtitles}
                onSwitchEpisode={onSwitchEpisode}
                onTabChange={onTabChange}
                onRefreshSeries={onRefreshSeries}
                onRefreshEpisode={onRefreshEpisode ? () => onRefreshEpisode(currentSeriesId, ep.id) : onRefreshSeries}
                onClose={onClose}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
