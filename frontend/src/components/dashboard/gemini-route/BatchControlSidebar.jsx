import React from 'react';
import BatchScriptSetupPanel from '../BatchScriptSetupPanel';
import { DubbingStepCardsBar } from '../../../features/dubbing-runner';
import { togglePreset, handleGenreChange } from '../../../utils/dramaGenrePresets';
import BatchQuickSelectRow from './BatchQuickSelectRow';
import BatchActionsToolbar from './BatchActionsToolbar';

export default function BatchControlSidebar({
  episodes,
  activeEpisode,
  setup,
  queueView,
  batchFields,
  batchSetters,
  translateRepair,
  ttsRunner,
  demucsPipeline,
  quotaProps,
  openStudioDialog,
  batchRender,
  isRendering,
  onAspectRatioChange,
  onClose,
  onOpenExportStudio,
}) {
  const {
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
    genre,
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
  } = setup;

  const {
    selectedEpIds,
    incompleteEpisodes,
    episodeFilterMode,
    cardStageView,
    isActiveStageSelectionLocked,
    isRepairBusy,
    activeSeriesTranslateJobs,
    resolvedStep4AspectRatio,
    repairBrokenCount,
    handleSelectAndShowAllEpisodes,
    handleSelectAndShowIncompleteEpisodes,
    handleSelectCount,
    handleClearSelection,
    handleToggleSidebarStageView,
  } = queueView;

  return (
    <aside className="batch-studio-controls-col">
      <BatchQuickSelectRow
        episodes={episodes}
        incompleteEpisodes={incompleteEpisodes}
        selectedEpIds={selectedEpIds}
        episodeFilterMode={episodeFilterMode}
        isSelectionLocked={isActiveStageSelectionLocked}
        handleSelectAndShowAllEpisodes={handleSelectAndShowAllEpisodes}
        handleSelectAndShowIncompleteEpisodes={handleSelectAndShowIncompleteEpisodes}
        handleSelectCount={handleSelectCount}
        handleClearSelection={handleClearSelection}
        setBatchInfo={batchSetters.setBatchInfo}
        {...quotaProps}
      />

      <BatchScriptSetupPanel
        dramaGenre={dramaGenre}
        setDramaGenre={setDramaGenre}
        activeEpisode={activeEpisode}
        customDirection={customDirection}
        pipelineMode={pipelineMode}
        setPipelineMode={setPipelineMode}
        translationProvider={translationProvider}
        setTranslationProvider={setTranslationProvider}
        healthAiStatus={healthAiStatus}
        dubbingMode={dubbingMode}
        setDubbingMode={setDubbingMode}
        narratorGender={narratorGender}
        setNarratorGender={setNarratorGender}
        recapStyle={recapStyle}
        setRecapStyle={setRecapStyle}
        isScriptSetupExpanded={isScriptSetupExpanded}
        setIsScriptSetupExpanded={setIsScriptSetupExpanded}
        isDirectionExpanded={isDirectionExpanded}
        setIsDirectionExpanded={setIsDirectionExpanded}
        presetIds={presetIds}
        setPresetIds={setPresetIds}
        togglePreset={togglePreset}
        customText={customText}
        setCustomText={setCustomText}
        handleGenreChange={handleGenreChange}
        subtitleFileInputRef={translateRepair.subtitleFileInputRef}
        fullSrtFileInputRef={translateRepair.fullSrtFileInputRef}
        isImportingSubtitles={translateRepair.isImportingSubtitles}
        importSuccess={translateRepair.importSuccess}
        importErrors={translateRepair.importErrors}
        subtitleImportReport={translateRepair.subtitleImportReport}
        handleImportBatchSubtitleFile={translateRepair.handleImportBatchSubtitleFile}
        handleImportFullSrtSplit={translateRepair.handleImportFullSrtSplit}
      />

      <DubbingStepCardsBar
        episodes={episodes}
        selectedEpIds={selectedEpIds}
        setupOptions={{ pipelineMode, dubbingMode, genre, narratorGender, customDirection, separationPreset, cleanBgmMode, translationProvider }}
        separationPreset={separationPreset}
        onSeparationPresetChange={setSeparationPreset}
        cleanBgmMode={cleanBgmMode}
        onCleanBgmModeChange={setCleanBgmMode}
        activeStageView={cardStageView}
        onSelectStageView={handleToggleSidebarStageView}
        navOnly={true}
        openStudioDialog={openStudioDialog}
        genderCsvFileInputRef={translateRepair.genderCsvFileInputRef}
        isImportingGenderCsv={translateRepair.isImportingGenderCsv}
        genderCsvSummary={translateRepair.genderCsvSummary}
        onImportGenderCsv={translateRepair.handleImportGenderCsv}
      />

      <BatchActionsToolbar
        repairBrokenCount={repairBrokenCount}
        isRepairBusy={isRepairBusy}
        isStartingBatch={batchFields.isStartingBatch}
        activeSeriesTranslateJobs={activeSeriesTranslateJobs}
        selectedEpIds={selectedEpIds}
        isStoppingAllTranslate={demucsPipeline.isStoppingAllTranslate}
        setIsStoppingAllTranslate={demucsPipeline.setIsStoppingAllTranslate}
        openStudioDialog={openStudioDialog}
        handleRepairBrokenSegments={translateRepair.handleRepairBrokenSegments}
        handleKillTranslate={demucsPipeline.handleKillTranslate}
        handleRunAll3Steps={demucsPipeline.handleRunAll3Steps}
        handleReTranslateSelected={translateRepair.handleReTranslateSelected}
        handleStartBatchTranslate={translateRepair.handleStartBatchTranslate}
        handleBatchGenerateTTS={ttsRunner.handleBatchGenerateTTS}
        handleBatchDemucsSeparation={demucsPipeline.handleBatchDemucsSeparation}
        batchRender={batchRender}
        resolvedStep4AspectRatio={resolvedStep4AspectRatio}
        isRendering={isRendering}
        onAspectRatioChange={onAspectRatioChange}
        onClose={onClose}
        onOpenExportStudio={onOpenExportStudio}
      />
    </aside>
  );
}
