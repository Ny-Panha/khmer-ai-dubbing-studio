import React, { useEffect, useState } from 'react';
import { Loader2, PauseCircle } from 'lucide-react';
import BatchEpisodeCard from '../BatchEpisodeCard';
import BatchStageFocusBar from '../BatchStageFocusBar';
import {
  VOICE_CONCURRENCY_OPTIONS,
  VOICE_BATCH_EPISODE_CONCURRENCY,
} from '../../../features/dubbing-runner/dubbingExecutionAdapter';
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
  genderScan,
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
    setPipelineMode,
    dubbingMode,
    genre,
    narratorGender,
    customDirection,
    separationPreset,
    setSeparationPreset,
    cleanBgmMode,
    setCleanBgmMode,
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
    voiceConcurrency = VOICE_BATCH_EPISODE_CONCURRENCY,
    setVoiceConcurrency = null,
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

  const voiceRunnerState = runnerStates?.voice || null;
  const isVoiceQueueRunning = voiceRunnerState?.status === 'running';
  const voiceActiveCount = Array.isArray(voiceRunnerState?.activeEpIds)
    ? voiceRunnerState.activeEpIds.length
    : (voiceRunnerState?.currentEpId ? 1 : 0);
  const voiceTotalCount = Number(voiceRunnerState?.totalEps) || (
    voiceActiveCount + (Array.isArray(voiceRunnerState?.queuedEpIds) ? voiceRunnerState.queuedEpIds.length : 0)
  );
  const voiceRateLimitPausedUntil = Number(voiceRunnerState?.rateLimitPausedUntil || 0);

  const autofitRunnerState = runnerStates?.autofit || null;
  const isAutofitQueueRunning = autofitRunnerState?.status === 'running';
  const autofitActiveCount = Array.isArray(autofitRunnerState?.activeEpIds)
    ? autofitRunnerState.activeEpIds.length
    : (autofitRunnerState?.currentEpId ? 1 : 0);
  const autofitTotalCount = Number(autofitRunnerState?.totalEps) || (
    autofitActiveCount + (Array.isArray(autofitRunnerState?.queuedEpIds) ? autofitRunnerState.queuedEpIds.length : 0)
  );

  const [pauseNowMs, setPauseNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!voiceRateLimitPausedUntil || voiceRateLimitPausedUntil <= Date.now()) return undefined;
    setPauseNowMs(Date.now());
    const id = setInterval(() => {
      const now = Date.now();
      setPauseNowMs(now);
      if (now >= voiceRateLimitPausedUntil) clearInterval(id);
    }, 1000);
    return () => clearInterval(id);
  }, [voiceRateLimitPausedUntil]);

  const rateLimitPauseRemainingSec = voiceRateLimitPausedUntil > pauseNowMs
    ? Math.max(1, Math.ceil((voiceRateLimitPausedUntil - pauseNowMs) / 1000))
    : 0;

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
          {isVoiceQueueRunning && voiceTotalCount > 0 && (
            <span
              data-testid="voice-queue-running-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(244, 114, 182, 0.16)',
                border: '1px solid rgba(244, 114, 182, 0.45)',
                color: '#F9A8D4',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
              }}
              title={`កំពុងបង្កើតសំឡេង AI ស្របគ្នា ${voiceActiveCount} ភាគ ក្នុងចំណោម ${voiceTotalCount} ភាគ (Limit: ${voiceConcurrency})`}
            >
              <Loader2 size={11} className="animate-spin" color="#F472B6" />
              <span>Voice · Running {voiceActiveCount}/{voiceTotalCount}</span>
            </span>
          )}
          {isAutofitQueueRunning && autofitTotalCount > 0 && (
            <span
              data-testid="autofit-queue-running-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(245, 158, 11, 0.16)',
                border: '1px solid rgba(245, 158, 11, 0.48)',
                color: '#FDE68A',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
              }}
              title={`កំពុង Auto-Fit Speed ស្របគ្នា ${autofitActiveCount} ភាគ ក្នុងចំណោម ${autofitTotalCount} ភាគ (Limit: ${voiceConcurrency})`}
            >
              <Loader2 size={11} className="animate-spin" color="#FBBF24" />
              <span>Auto-Fit · Running {autofitActiveCount}/{autofitTotalCount}</span>
            </span>
          )}
          {isVoiceQueueRunning && rateLimitPauseRemainingSec > 0 && (
            <span
              data-testid="voice-queue-rate-limit-pause-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '2px 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(245, 158, 11, 0.16)',
                border: '1px solid rgba(245, 158, 11, 0.48)',
                color: '#FCD34D',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
              }}
              title="Edge TTS 429/503 — ផ្អាកការចាប់ផ្តើមភាគថ្មី 30 វិនាទី ហើយព្យាយាមបង្កើតឃ្លាដែលបរាជ័យឡើងវិញដោយស្វ័យប្រវត្តិ"
            >
              <PauseCircle size={11} color="#FBBF24" />
              <span>429/503 Pause {rateLimitPauseRemainingSec}s</span>
            </span>
          )}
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div
            data-testid="voice-concurrency-selector"
            role="group"
            aria-label="Episode queue concurrency (Voice & Auto-Fit)"
            title="ចំនួនភាគដំណើរការស្របគ្នា (2. សំឡេង AI & 3. Auto-Fit Speed) — ប្តូរភ្លាមបានពេលកំពុងរត់"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              padding: '2px 6px',
              borderRadius: 'var(--radius-xs)',
              background: 'var(--bg-secondary-panel)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <span style={{ fontSize: 'var(--text-sm)', lineHeight: 1.5, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              ស្របគ្នា:
            </span>
            {VOICE_CONCURRENCY_OPTIONS.map((countOption) => {
              const isSelected = Number(voiceConcurrency) === countOption;
              return (
                <button
                  key={countOption}
                  type="button"
                  data-testid={`voice-concurrency-btn-${countOption}`}
                  aria-pressed={isSelected}
                  onClick={() => setVoiceConcurrency?.(countOption)}
                  style={{
                    minWidth: 28,
                    height: 26,
                    padding: '0 7px',
                    borderRadius: 'var(--radius-xs)',
                    fontSize: '12px',
                    fontFamily: 'var(--font-mono)',
                    fontVariantNumeric: 'tabular-nums',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: isSelected ? 'var(--bg-active-card)' : 'transparent',
                    border: isSelected ? '1px solid var(--primary-accent)' : '1px solid transparent',
                    color: isSelected ? 'var(--primary-accent)' : 'var(--text-secondary)',
                    transition: 'var(--transition-fast)',
                  }}
                  title={`ដំណើរការ 2. សំឡេង AI & 3. Auto-Fit Speed ស្របគ្នា ${countOption} ភាគម្ដង`}
                >
                  {countOption}
                </button>
              );
            })}
          </div>
          <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
            {overallStagePercent}% Ready
          </span>
        </div>
      </div>

      <BatchStageFocusBar
        episodes={episodes}
        selectedEpIds={selectedEpIds}
        setupOptions={{ pipelineMode, dubbingMode, genre, narratorGender, customDirection, separationPreset, cleanBgmMode, translationProvider }}
        onPipelineModeChange={setPipelineMode}
        separationPreset={separationPreset}
        onSeparationPresetChange={setSeparationPreset}
        cleanBgmMode={cleanBgmMode}
        onCleanBgmModeChange={setCleanBgmMode}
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
        genderScan={genderScan}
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
                onPipelineModeChange={setPipelineMode}
                separationPreset={separationPreset}
                cleanBgmMode={cleanBgmMode}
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
