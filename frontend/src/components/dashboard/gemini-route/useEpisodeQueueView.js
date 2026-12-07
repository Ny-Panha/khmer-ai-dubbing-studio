import { useState, useMemo, useRef, useCallback } from 'react';
import {
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
  computeSeriesTranslateSummary,
  partitionSelectedEpisodesForTranslate,
  getActiveSeriesTranslateJobs,
} from '../geminiRouteHelpers';
import { useDubbingFeature } from '../../../features/dubbing-runner';
import { useEpisodeSelection } from '../../../features/gemini-route/hooks/useEpisodeSelection';
import {
  selectSelectedTargetEpisodes,
  selectCompletedAudioCount,
  selectCompletedDemucsCount,
  selectUnDemucsEpisodes,
  selectUnAudioEpisodes,
  selectOverallStagePercent,
  selectTargetCounters,
  selectIsBatchExecutionActive,
} from '../../../features/gemini-route/utils/geminiRouteSelectors';
import {
  buildStageFilterTransition,
  buildStageTabSwitchTransition,
  computeSelectionForStageMode,
  computeUnifiedStageSummary,
  filterUnifiedVisibleEpisodes,
} from '../../../features/gemini-route/utils/batchStageSelection';
import {
  buildJobsByEpisodeMap,
  filterActiveSeriesRepairJobs,
  resolveStep4AspectRatio,
} from './geminiRouteBatchHelpers';

function countRepairableTextBroken(episodesList) {
  return episodesList.reduce(
    (sum, ep) => (isEpisodeOcrOnlyPending(ep) ? sum : sum + (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0)),
    0
  );
}

export function useEpisodeQueueView({
  episodes,
  activeSeries,
  activeEpisode,
  currentSeriesId,
  isOpen,
  activeJobs,
  batchFields,
  separationPreset,
  currentAspectRatio,
  voiceSettings,
}) {
  const {
    isStartingBatch,
    isGeneratingBatchTTS,
    ttsLiveStats,
    completedTtsEpIds,
    completedDemucsEpIds,
    isSeparatingBatchDemucs,
    demucsLiveStats,
    isRepairingBroken,
    runningPipelineEpIds,
  } = batchFields;

  const {
    runnerStates,
    activeEpisodeIds: runnerActiveEpIds,
    runnerLiveStats,
    stopStep: runnerStopStep,
    runSingleAutoFitSpeed,
    runSingleAutoCompact,
  } = useDubbingFeature(episodes);

  const jobsByEpisodeId = useMemo(
    () => buildJobsByEpisodeMap(activeJobs, currentSeriesId),
    [activeJobs, currentSeriesId]
  );

  const activeSeriesTranslateJobs = useMemo(
    () => getActiveSeriesTranslateJobs(activeJobs, currentSeriesId),
    [activeJobs, currentSeriesId]
  );
  const hasActiveTranslateQueue = activeSeriesTranslateJobs.length > 0;

  const activeSeriesRepairJobs = useMemo(
    () => filterActiveSeriesRepairJobs(activeJobs, currentSeriesId),
    [activeJobs, currentSeriesId]
  );
  const isRepairBusy = isRepairingBroken || activeSeriesRepairJobs.length > 0;

  // Unified batch execution active flag: locks episode selection & prevents race conditions
  const isBatchExecutionActive = Boolean(
    selectIsBatchExecutionActive({
      isStartingBatch,
      hasActiveTranslateQueue,
      isGeneratingBatchTTS,
      isSeparatingBatchDemucs,
      isRepairingBroken,
      runningPipelineEpIds,
      runnerStates,
      runnerActiveEpIds,
    }) || isRepairBusy
  );

  const {
    selectedEpIds,
    setSelectedEpIds,
    allSelectableEpisodes,
    episodesWithVideo,
    incompleteEpisodes,
    isEpisodeFullyDone,
    toggleSelect: rawToggleSelect,
    handleSelectAllEpisodes,
    handleSelectIncompleteEpisodes,
    handleClearSelection,
  } = useEpisodeSelection({
    episodes,
    seriesId: currentSeriesId,
    isOpen,
    isBatchExecutionActive,
    completedTtsEpIds,
    ttsLiveStats,
    completedDemucsEpIds,
    demucsLiveStats,
    separationPreset,
  });

  const toggleSelect = useCallback(
    (id) => {
      if (isBatchExecutionActive) return;
      rawToggleSelect(id);
    },
    [isBatchExecutionActive, rawToggleSelect]
  );

  // Scoped queue filters automatically reset to 'all' when switching series (zero set-state-in-effect)
  const filterScopeKey = String(currentSeriesId || '');
  const [filterState, setFilterState] = useState({
    key: filterScopeKey,
    cardStageView: 'all',
    episodeFilterMode: 'all',
    stageStatusFilter: 'all',
  });
  const activeFilters =
    filterState.key === filterScopeKey
      ? filterState
      : { cardStageView: 'all', episodeFilterMode: 'all', stageStatusFilter: 'all' };

  const { cardStageView, episodeFilterMode, stageStatusFilter } = activeFilters;
  const queueColRef = useRef(null);

  const patchFilters = useCallback(
    (updater) => {
      setFilterState((prev) => {
        const base =
          prev.key === filterScopeKey
            ? prev
            : { key: filterScopeKey, cardStageView: 'all', episodeFilterMode: 'all', stageStatusFilter: 'all' };
        const patch = typeof updater === 'function' ? updater(base) : updater;
        return { ...base, ...patch };
      });
    },
    [filterScopeKey]
  );

  const setEpisodeFilterMode = useCallback((mode) => patchFilters({ episodeFilterMode: mode }), [patchFilters]);
  const setStageStatusFilter = useCallback((status) => patchFilters({ stageStatusFilter: status }), [patchFilters]);

  const scrollQueueToTop = useCallback(() => {
    if (queueColRef.current) queueColRef.current.scrollTop = 0;
  }, []);

  const stageCtx = useMemo(
    () => ({
      completedTtsEpIds,
      ttsLiveStats,
      completedDemucsEpIds,
      demucsLiveStats,
      separationPreset,
      isEpisodeFullyDone,
    }),
    [completedTtsEpIds, ttsLiveStats, completedDemucsEpIds, demucsLiveStats, separationPreset, isEpisodeFullyDone]
  );

  const stageSummary = useMemo(
    () => computeUnifiedStageSummary(episodes, cardStageView, stageCtx),
    [episodes, cardStageView, stageCtx]
  );

  const handleChangeStageStatusFilter = useCallback(
    (nextFilter, { syncSelection = true } = {}) => {
      const transition = buildStageFilterTransition({
        episodes,
        stageKey: cardStageView,
        targetFilter: nextFilter,
        syncSelection: Boolean(syncSelection && !isBatchExecutionActive),
        ctx: stageCtx,
      });
      patchFilters({
        stageStatusFilter: transition.stageStatusFilter,
        episodeFilterMode: transition.episodeFilterMode,
      });
      if (transition.selectedIds) {
        setSelectedEpIds(transition.selectedIds);
      }
      scrollQueueToTop();
    },
    [episodes, cardStageView, isBatchExecutionActive, stageCtx, patchFilters, setSelectedEpIds, scrollQueueToTop]
  );

  const handleToggleSidebarStageView = useCallback(
    (stageKey) => {
      const transition = buildStageTabSwitchTransition({
        episodes,
        currentStageKey: cardStageView,
        targetStageKey: stageKey,
        previousStatusFilter: stageStatusFilter,
        currentSelectedIds: selectedEpIds,
        toggleToAllOnSameStage: true,
        ctx: stageCtx,
      });
      patchFilters({
        cardStageView: transition.cardStageView,
        stageStatusFilter: transition.stageStatusFilter,
        episodeFilterMode: transition.episodeFilterMode,
      });
      if (!isBatchExecutionActive && transition.selectedIds) {
        setSelectedEpIds(transition.selectedIds);
      }
      scrollQueueToTop();
    },
    [episodes, cardStageView, stageStatusFilter, selectedEpIds, stageCtx, patchFilters, isBatchExecutionActive, setSelectedEpIds, scrollQueueToTop]
  );

  const handleExitStageFocus = useCallback(() => {
    const transition = buildStageTabSwitchTransition({
      episodes,
      currentStageKey: cardStageView,
      targetStageKey: 'all',
      previousStatusFilter: stageStatusFilter,
      currentSelectedIds: selectedEpIds,
      toggleToAllOnSameStage: false,
      ctx: stageCtx,
    });
    patchFilters({
      cardStageView: 'all',
      stageStatusFilter: 'all',
      episodeFilterMode: 'all',
    });
    if (!isBatchExecutionActive && transition.selectedIds) {
      setSelectedEpIds(transition.selectedIds);
    }
    scrollQueueToTop();
  }, [episodes, cardStageView, stageStatusFilter, selectedEpIds, stageCtx, patchFilters, isBatchExecutionActive, setSelectedEpIds, scrollQueueToTop]);

  // Select ALL episodes in the active tab (including already-done episodes — for Redo!) without leaving the tab.
  const handleSelectAndShowAllEpisodes = useCallback(() => {
    if (isBatchExecutionActive) return;
    patchFilters({ stageStatusFilter: 'all', episodeFilterMode: 'all' });
    handleSelectAllEpisodes();
    scrollQueueToTop();
  }, [isBatchExecutionActive, patchFilters, handleSelectAllEpisodes, scrollQueueToTop]);

  const handleSelectAndShowIncompleteEpisodes = useCallback(() => {
    if (isBatchExecutionActive) return;
    if (cardStageView && cardStageView !== 'all') {
      patchFilters({ stageStatusFilter: 'todo', episodeFilterMode: 'all' });
      setSelectedEpIds(computeSelectionForStageMode(episodes, cardStageView, 'todo', stageCtx));
    } else {
      patchFilters({ cardStageView: 'all', stageStatusFilter: 'todo', episodeFilterMode: 'incomplete' });
      handleSelectIncompleteEpisodes();
    }
    scrollQueueToTop();
  }, [
    isBatchExecutionActive,
    cardStageView,
    patchFilters,
    setSelectedEpIds,
    episodes,
    stageCtx,
    handleSelectIncompleteEpisodes,
    scrollQueueToTop,
  ]);

  const handleSelectCount = useCallback(
    (count) => {
      if (isBatchExecutionActive) return;
      const todoSet = new Set(stageSummary.todoIds);
      const stagePending = allSelectableEpisodes.filter((ep) => todoSet.has(ep.id));
      const pool = stagePending.length > 0 ? stagePending : allSelectableEpisodes;
      const picked = pool.slice(0, count);
      setSelectedEpIds(new Set(picked.map((ep) => ep.id)));
    },
    [isBatchExecutionActive, stageSummary.todoIds, allSelectableEpisodes, setSelectedEpIds]
  );

  const handleSelectStageAllEpisodes = useCallback(() => {
    if (isBatchExecutionActive || stageSummary.total === 0) return;
    patchFilters({ stageStatusFilter: 'all', episodeFilterMode: 'all' });
    setSelectedEpIds(computeSelectionForStageMode(episodes, cardStageView, 'all', stageCtx));
    scrollQueueToTop();
  }, [isBatchExecutionActive, stageSummary.total, patchFilters, setSelectedEpIds, episodes, cardStageView, stageCtx, scrollQueueToTop]);

  const handleSelectStageDoneEpisodes = useCallback(() => {
    if (isBatchExecutionActive || stageSummary.doneIds.length === 0) return;
    patchFilters({ stageStatusFilter: 'done', episodeFilterMode: 'all' });
    setSelectedEpIds(computeSelectionForStageMode(episodes, cardStageView, 'done', stageCtx));
    scrollQueueToTop();
  }, [isBatchExecutionActive, stageSummary.doneIds.length, patchFilters, setSelectedEpIds, episodes, cardStageView, stageCtx, scrollQueueToTop]);

  const handleSelectStageTodoEpisodes = useCallback(() => {
    if (isBatchExecutionActive || stageSummary.todoIds.length === 0) return;
    patchFilters({
      stageStatusFilter: 'todo',
      episodeFilterMode: cardStageView === 'all' ? 'incomplete' : 'all',
    });
    setSelectedEpIds(computeSelectionForStageMode(episodes, cardStageView, 'todo', stageCtx));
    scrollQueueToTop();
  }, [isBatchExecutionActive, stageSummary.todoIds.length, patchFilters, cardStageView, setSelectedEpIds, episodes, stageCtx, scrollQueueToTop]);

  const visibleEpisodeEntries = useMemo(
    () =>
      filterUnifiedVisibleEpisodes(episodes, {
        stageKey: cardStageView,
        statusFilter: stageStatusFilter,
        episodeFilterMode,
        ctx: stageCtx,
      }),
    [episodes, cardStageView, stageStatusFilter, episodeFilterMode, stageCtx]
  );

  const selectedEpisodesForExport = useMemo(
    () => episodesWithVideo.filter((ep) => selectedEpIds.has(ep.id)),
    [episodesWithVideo, selectedEpIds]
  );
  const resolvedStep4AspectRatio = resolveStep4AspectRatio(
    selectedEpisodesForExport,
    activeEpisode,
    currentAspectRatio,
    voiceSettings
  );

  const translateSummary = useMemo(
    () => computeSeriesTranslateSummary(episodes, jobsByEpisodeId),
    [episodes, jobsByEpisodeId]
  );
  const { healthyScriptedCount, remainingCount, unsavedCompletedJobsCount } = translateSummary;

  const selectedTargetEpisodes = useMemo(
    () => selectSelectedTargetEpisodes(episodes, selectedEpIds),
    [episodes, selectedEpIds]
  );
  const { unscriptedEpisodes: unscriptedSelectedEpisodes } = useMemo(
    () => partitionSelectedEpisodesForTranslate(selectedTargetEpisodes),
    [selectedTargetEpisodes]
  );
  const repairableSelectedTextBrokenCount = useMemo(
    () => countRepairableTextBroken(selectedTargetEpisodes),
    [selectedTargetEpisodes]
  );
  const repairableSeriesTextBrokenCount = useMemo(() => countRepairableTextBroken(episodes), [episodes]);

  const completedAudioCount = useMemo(
    () => selectCompletedAudioCount(episodes, completedTtsEpIds, ttsLiveStats),
    [episodes, completedTtsEpIds, ttsLiveStats]
  );
  const unAudioCount = Math.max(0, episodes.length - completedAudioCount);

  const completedDemucsCount = useMemo(
    () => selectCompletedDemucsCount(episodes, completedDemucsEpIds, demucsLiveStats, separationPreset),
    [episodes, completedDemucsEpIds, demucsLiveStats, separationPreset]
  );
  const unDemucsCount = Math.max(0, episodes.length - completedDemucsCount);

  const overallStagePercent = selectOverallStagePercent(
    healthyScriptedCount,
    completedAudioCount,
    completedDemucsCount,
    episodes.length
  );

  const unDemucsSelectedEpisodes = useMemo(
    () => selectUnDemucsEpisodes(episodes, selectedEpIds, completedDemucsEpIds, demucsLiveStats, separationPreset),
    [episodes, selectedEpIds, completedDemucsEpIds, demucsLiveStats, separationPreset]
  );
  const unAudioSelectedEpisodes = useMemo(
    () => selectUnAudioEpisodes(episodes, selectedEpIds, completedTtsEpIds, ttsLiveStats),
    [episodes, selectedEpIds, completedTtsEpIds, ttsLiveStats]
  );

  const { repairBrokenCount } = selectTargetCounters({
    selectedCount: selectedEpIds.size,
    unscriptedSelectedCount: unscriptedSelectedEpisodes.length,
    remainingTranslateCount: remainingCount,
    unAudioSelectedCount: unAudioSelectedEpisodes.length,
    unAudioSeriesCount: unAudioCount,
    unDemucsSelectedCount: unDemucsSelectedEpisodes.length,
    unDemucsSeriesCount: unDemucsCount,
    selectedTextBrokenCount: repairableSelectedTextBrokenCount,
    seriesTextBrokenCount: repairableSeriesTextBrokenCount,
    incompleteEpisodesCount: incompleteEpisodes.length,
    totalEpisodesCount: episodes.length,
  });

  return {
    activeSeries,
    runnerStates,
    runnerLiveStats,
    runnerStopStep,
    runSingleAutoFitSpeed,
    runSingleAutoCompact,
    jobsByEpisodeId,
    activeSeriesTranslateJobs,
    hasActiveTranslateQueue,
    activeSeriesRepairJobs,
    isRepairBusy,
    isBatchExecutionActive,
    selectedEpIds,
    setSelectedEpIds,
    selectedTargetEpisodes,
    incompleteEpisodes,
    isEpisodeFullyDone,
    toggleSelect,
    handleSelectCount,
    handleClearSelection,
    cardStageView,
    episodeFilterMode,
    setEpisodeFilterMode,
    stageStatusFilter,
    setStageStatusFilter,
    queueColRef,
    scrollQueueToTop,
    handleToggleSidebarStageView,
    handleExitStageFocus,
    handleSelectAndShowAllEpisodes,
    handleSelectAndShowIncompleteEpisodes,
    stageCtx,
    stageSummary,
    handleChangeStageStatusFilter,
    handleSelectStageAllEpisodes,
    handleSelectStageDoneEpisodes,
    handleSelectStageTodoEpisodes,
    visibleEpisodeEntries,
    resolvedStep4AspectRatio,
    overallStagePercent,
    unsavedCompletedJobsCount,
    repairBrokenCount,
  };
}
