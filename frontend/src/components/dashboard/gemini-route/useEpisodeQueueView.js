import { useState, useMemo, useRef, useCallback } from 'react';
import {
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
  computeSeriesTranslateSummary,
  partitionSelectedEpisodesForTranslate,
  getActiveSeriesTranslateJobs,
} from '../geminiRouteHelpers';
import { checkEpisodeDoneForStage } from '../BatchStageFocusBar';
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
  buildJobsByEpisodeMap,
  filterActiveSeriesRepairJobs,
  resolveStep4AspectRatio,
  computeStageSummary,
  filterVisibleEpisodeEntries,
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
    episodesWithVideo,
    incompleteEpisodes,
    isEpisodeFullyDone,
    toggleSelect: rawToggleSelect,
    handleSelectCount,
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

  const isEpisodeDoneForStage = useCallback(
    (ep, stageKey) =>
      checkEpisodeDoneForStage(ep, stageKey, {
        completedTtsEpIds,
        ttsLiveStats,
        completedDemucsEpIds,
        demucsLiveStats,
        isEpisodeFullyDone,
      }),
    [completedTtsEpIds, ttsLiveStats, completedDemucsEpIds, demucsLiveStats, isEpisodeFullyDone]
  );

  const handleToggleSidebarStageView = useCallback(
    (stageKey) => {
      patchFilters((prev) => ({
        cardStageView: prev.cardStageView === stageKey ? 'all' : stageKey,
        stageStatusFilter: 'all',
        episodeFilterMode: 'all',
      }));
      scrollQueueToTop();
    },
    [patchFilters, scrollQueueToTop]
  );

  const handleExitStageFocus = useCallback(() => {
    patchFilters({ cardStageView: 'all', stageStatusFilter: 'all' });
    scrollQueueToTop();
  }, [patchFilters, scrollQueueToTop]);

  const handleSelectAndShowAllEpisodes = useCallback(() => {
    patchFilters({ cardStageView: 'all', stageStatusFilter: 'all', episodeFilterMode: 'all' });
    handleSelectAllEpisodes();
    scrollQueueToTop();
  }, [patchFilters, handleSelectAllEpisodes, scrollQueueToTop]);

  const handleSelectAndShowIncompleteEpisodes = useCallback(() => {
    patchFilters({ cardStageView: 'all', stageStatusFilter: 'all', episodeFilterMode: 'incomplete' });
    handleSelectIncompleteEpisodes();
    scrollQueueToTop();
  }, [patchFilters, handleSelectIncompleteEpisodes, scrollQueueToTop]);

  const stageSummary = useMemo(
    () => computeStageSummary(episodes, cardStageView, isEpisodeDoneForStage),
    [episodes, cardStageView, isEpisodeDoneForStage]
  );

  const handleSelectStageTodoEpisodes = useCallback(() => {
    if (isBatchExecutionActive || stageSummary.todoIds.length === 0) return;
    setSelectedEpIds(new Set(stageSummary.todoIds));
    setStageStatusFilter('todo');
    scrollQueueToTop();
  }, [isBatchExecutionActive, stageSummary.todoIds, setSelectedEpIds, setStageStatusFilter, scrollQueueToTop]);

  const visibleEpisodeEntries = useMemo(
    () =>
      filterVisibleEpisodeEntries(episodes, {
        cardStageView,
        stageStatusFilter,
        episodeFilterMode,
        isEpisodeDoneForStage,
        isEpisodeFullyDone,
      }),
    [episodes, cardStageView, stageStatusFilter, episodeFilterMode, isEpisodeDoneForStage, isEpisodeFullyDone]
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
    stageSummary,
    handleSelectStageTodoEpisodes,
    visibleEpisodeEntries,
    resolvedStep4AspectRatio,
    overallStagePercent,
    unsavedCompletedJobsCount,
    repairBrokenCount,
  };
}
