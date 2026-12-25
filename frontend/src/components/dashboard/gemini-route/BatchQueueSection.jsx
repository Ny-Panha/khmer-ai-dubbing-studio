import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, PauseCircle, CheckCircle2, AlertCircle, RotateCcw, RefreshCw, X, Download } from 'lucide-react';
import BatchEpisodeCard from '../BatchEpisodeCard';
import BatchStageFocusBar from '../BatchStageFocusBar';
import BatchConcurrencySelector from './BatchConcurrencySelector';
import { checkEpisodeHasSrtReady, getEpisodeScanOnlyInfo } from '../geminiRouteHelpers';
import {
  DEFAULT_STEP_CONCURRENCIES,
  VOICE_BATCH_EPISODE_CONCURRENCY,
} from '../../../features/dubbing-runner/dubbingExecutionAdapter';
import { downloadAllEpisodesSrtApi } from '../../../services/api/subtitlesApi';
import { KEY_THEMES } from './geminiRouteBatchHelpers';
import { DismissibleNotificationBanner, QueueEmptyState } from './BatchQueueBanners';

const EMPTY_SCAN_LOGS = [];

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
  scanSubtitleOnly = null,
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

  const handleImportEpisodeSrt = useCallback(
    (file, targetEp) => translateRepair.handleImportBatchSubtitleFile(file, 'auto', targetEp),
    [translateRepair.handleImportBatchSubtitleFile]
  );

  const scanCompletedByEpId = scanSubtitleOnly?.completedByEpId || null;
  const scanOnlyInfoByEpId = useMemo(() => {
    const map = new Map();
    for (const ep of episodes) {
      map.set(ep.id, getEpisodeScanOnlyInfo(ep, scanCompletedByEpId?.[ep.id]));
    }
    return map;
  }, [episodes, scanCompletedByEpId]);

  const refreshEpCacheRef = useRef({ fn: onRefreshEpisode, seriesId: currentSeriesId, map: new Map() });
  const getStableEpisodeRefresh = useCallback((epId) => {
    if (!onRefreshEpisode) return onRefreshSeries;
    const cache = refreshEpCacheRef.current;
    if (cache.fn !== onRefreshEpisode || cache.seriesId !== currentSeriesId) {
      cache.fn = onRefreshEpisode;
      cache.seriesId = currentSeriesId;
      cache.map = new Map();
    }
    let handler = cache.map.get(epId);
    if (!handler) {
      handler = () => onRefreshEpisode(currentSeriesId, epId);
      cache.map.set(epId, handler);
    }
    return handler;
  }, [onRefreshEpisode, onRefreshSeries, currentSeriesId]);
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
    stepConcurrencies = DEFAULT_STEP_CONCURRENCIES,
    setStepConcurrency = null,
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

  const effectiveStepConcurrencies = {
    translate: Number(stepConcurrencies?.translate) || DEFAULT_STEP_CONCURRENCIES.translate,
    voice: Number(stepConcurrencies?.voice ?? voiceConcurrency) || VOICE_BATCH_EPISODE_CONCURRENCY,
    autofit: Number(stepConcurrencies?.autofit) || DEFAULT_STEP_CONCURRENCIES.autofit,
    clean_bgm: 1,
  };
  const handleSelectStepConcurrency = (stepType, nextVal) => {
    if (typeof setStepConcurrency === 'function') {
      return setStepConcurrency(stepType, nextVal);
    }
    if (stepType === 'voice' && typeof setVoiceConcurrency === 'function') {
      return setVoiceConcurrency(nextVal);
    }
    return nextVal;
  };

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

  const cleanBgmRunnerState = runnerStates?.clean_bgm || null;
  const isCleanBgmQueueRunning = cleanBgmRunnerState?.status === 'running' || Boolean(batchFields.isSeparatingBatchDemucs);
  const cleanBgmCurrentIdx = Number(cleanBgmRunnerState?.currentEpIndex) || (isCleanBgmQueueRunning ? 1 : 0);
  const cleanBgmTotalCount = Number(cleanBgmRunnerState?.totalEps) || (
    batchFields.activeDemucsEpisodeIds instanceof Set ? batchFields.activeDemucsEpisodeIds.size : 0
  );
  const cleanBgmPct = Math.min(100, Math.max(0, Number(cleanBgmRunnerState?.progress ?? batchFields.demucsProgressPercent ?? 0)));

  const handleBeforeStageRedo = (stepKey, targetIds = []) => {
    const idSet = new Set(Array.isArray(targetIds) ? targetIds : []);
    if (idSet.size > 0) {
      if (stepKey === 'clean_bgm' || stepKey === 'all3') {
        batchSetters.setCompletedDemucsEpIds((prev) => {
          const next = new Set(prev);
          for (const id of idSet) next.delete(id);
          return next;
        });
        batchSetters.setDemucsLiveStats((prev) => {
          const next = { ...prev };
          for (const id of idSet) delete next[id];
          return next;
        });
      }
      if (stepKey === 'voice' || stepKey === 'all3') {
        batchSetters.setCompletedTtsEpIds((prev) => {
          const next = new Set(prev);
          for (const id of idSet) next.delete(id);
          return next;
        });
        batchSetters.setTtsLiveStats((prev) => {
          const next = { ...prev };
          for (const id of idSet) delete next[id];
          return next;
        });
      }
    }
    if (stageStatusFilter === 'done') {
      handleChangeStageStatusFilter('all', { syncSelection: false });
    }
  };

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

  const [isDownloadingAllSrt, setIsDownloadingAllSrt] = useState(false);
  const [srtDownloadReport, setSrtDownloadReport] = useState(null);
  const [srtDownloadError, setSrtDownloadError] = useState(null);

  useEffect(() => {
    setSrtDownloadReport(null);
    setSrtDownloadError(null);
  }, [currentSeriesId]);

  const selectedSrtReadyCount = useMemo(
    () => (Array.isArray(selectedTargetEpisodes)
      ? selectedTargetEpisodes.filter((ep) => checkEpisodeHasSrtReady(ep)).length
      : 0),
    [selectedTargetEpisodes]
  );

  const canDownloadAllSrt = Boolean(
    currentSeriesId && selectedSrtReadyCount > 0 && !isDownloadingAllSrt
  );

  const handleDownloadAllSrt = async () => {
    if (!canDownloadAllSrt) return;
    const episodeIds = selectedTargetEpisodes.map((ep) => ep.id).filter(Boolean);
    if (episodeIds.length === 0) return;

    setIsDownloadingAllSrt(true);
    setSrtDownloadError(null);
    setSrtDownloadReport(null);
    try {
      const result = await downloadAllEpisodesSrtApi({
        seriesId: currentSeriesId,
        episodeIds,
        projectName: activeSeries?.title || activeSeries?.name || '',
      });
      setSrtDownloadReport(result);
    } catch (err) {
      setSrtDownloadError(err?.message || 'មិនអាចទាញយក file .SRT បានទេ');
    } finally {
      setIsDownloadingAllSrt(false);
    }
  };

  const formatSkippedEpLabel = (raw) => {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return `EP${String(raw).padStart(3, '0')}`;
    }
    const str = String(raw ?? '').trim();
    if (/^\d+$/.test(str)) {
      return `EP${str.padStart(3, '0')}`;
    }
    return str || 'Unknown';
  };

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
              title={`កំពុងបង្កើតសំឡេង AI ស្របគ្នា ${voiceActiveCount} ភាគ ក្នុងចំណោម ${voiceTotalCount} ភាគ (Limit: ${effectiveStepConcurrencies.voice})`}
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
              title={`កំពុង Auto-Fit Speed ស្របគ្នា ${autofitActiveCount} ភាគ ក្នុងចំណោម ${autofitTotalCount} ភាគ (Limit: ${effectiveStepConcurrencies.autofit})`}
            >
              <Loader2 size={11} className="animate-spin" color="#FBBF24" />
              <span>Auto-Fit · Running {autofitActiveCount}/{autofitTotalCount}</span>
            </span>
          )}
          {isCleanBgmQueueRunning && cleanBgmTotalCount > 0 && (
            <span
              data-testid="clean-bgm-queue-running-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(16, 185, 129, 0.16)',
                border: '1px solid rgba(52, 211, 153, 0.48)',
                color: '#6EE7B7',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
              }}
              title={cleanBgmRunnerState?.message || `កំពុងបំបែក Clean BGM ភាគទី ${cleanBgmCurrentIdx}/${cleanBgmTotalCount}`}
            >
              <Loader2 size={11} className="animate-spin" color="#34D399" />
              <span>Clean BGM · Running {cleanBgmCurrentIdx}/{cleanBgmTotalCount}{cleanBgmPct > 0 ? ` (${cleanBgmPct}%)` : ''}</span>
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
          {scanSubtitleOnly && (() => {
            const readyCount = Number(scanSubtitleOnly.totalReadyCount ?? scanSubtitleOnly.readySelectedCount ?? 0);
            const isDownloadingAll = Boolean(scanSubtitleOnly.isDownloadingAll ?? scanSubtitleOnly.isDownloadingZip);
            const downloadDisabled = readyCount === 0 || isDownloadingAll;
            const isDownloadingCsv = Boolean(scanSubtitleOnly.isDownloadingCsv);
            const downloadCsvDisabled = readyCount === 0 || isDownloadingCsv;
            return (
              <>
                <button
                  type="button"
                  data-testid="top-btn-download-all-chinese-srt"
                  disabled={downloadDisabled}
                  onClick={() => (scanSubtitleOnly.downloadAllChineseSrt || scanSubtitleOnly.downloadAllScanSrtZip)?.(episodes)}
                  style={{
                    height: 28,
                    padding: '0 11px',
                    borderRadius: 'var(--radius-xs)',
                    background: downloadDisabled
                      ? 'var(--bg-secondary-panel)'
                      : 'linear-gradient(135deg, rgba(16, 185, 129, 0.28) 0%, rgba(5, 150, 105, 0.26) 100%)',
                    border: downloadDisabled
                      ? '1px solid var(--border-subtle)'
                      : '1px solid rgba(52, 211, 153, 0.65)',
                    color: downloadDisabled ? 'var(--text-dim)' : '#6EE7B7',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    cursor: downloadDisabled ? 'not-allowed' : 'pointer',
                    opacity: downloadDisabled ? 0.5 : 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    whiteSpace: 'nowrap',
                    transition: 'var(--transition-fast)',
                  }}
                  title={
                    readyCount === 0
                      ? 'មិនទាន់មានភាគណាមួយក្នុង Series ដែលមាន Subtitle ចិន (.zh.srt) រួចរាល់ទេ'
                      : `ទាញយក File Subtitle ចិនតែមួយ (.zh.srt) រួមបញ្ចូលគ្រប់ ${readyCount} ភាគដែលរួចរាល់ក្នុង Series (ទាំង Script Full/Fast & Scan Only · តែភាសាចិនប៉ុណ្ណោះ គ្មានភាសាខ្មែរ)`
                  }
                >
                  {isDownloadingAll ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                  <span>
                    {isDownloadingAll
                      ? 'កំពុងបង្កើត .zh.srt...'
                      : (readyCount > 0
                        ? `ទាញយក SRT ចិនទាំងអស់ (Download Chinese SRT) (${readyCount})`
                        : 'ទាញយក SRT ចិនទាំងអស់ (Download Chinese SRT)')}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="top-btn-download-all-chinese-csv"
                  disabled={downloadCsvDisabled}
                  onClick={() => scanSubtitleOnly.downloadAllChineseCsv?.(episodes)}
                  style={{
                    height: 28,
                    padding: '0 10px',
                    borderRadius: 'var(--radius-xs)',
                    background: downloadCsvDisabled
                      ? 'var(--bg-secondary-panel)'
                      : 'linear-gradient(135deg, rgba(20, 184, 166, 0.28) 0%, rgba(13, 148, 136, 0.24) 100%)',
                    border: downloadCsvDisabled
                      ? '1px solid var(--border-subtle)'
                      : '1px solid rgba(45, 212, 191, 0.65)',
                    color: downloadCsvDisabled ? 'var(--text-dim)' : '#5EEAD4',
                    fontSize: '11.5px',
                    fontWeight: 700,
                    cursor: downloadCsvDisabled ? 'not-allowed' : 'pointer',
                    opacity: downloadCsvDisabled ? 0.5 : 1,
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    whiteSpace: 'nowrap',
                    transition: 'var(--transition-fast)',
                  }}
                  title="ទាញយក CSV ចិនទាំងអស់ (boy_girl, voice, khmer_text ទទេ សម្រាប់ឱ្យ muse.ai បកប្រែ)"
                >
                  {isDownloadingCsv ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                  <span>
                    {isDownloadingCsv
                      ? 'កំពុងបង្កើត .csv...'
                      : (readyCount > 0
                        ? `CSV ចិន (${readyCount})`
                        : 'CSV ចិន')}
                  </span>
                </button>
              </>
            );
          })()}
          <button
            type="button"
            data-testid="btn-download-all-srt"
            disabled={!canDownloadAllSrt}
            onClick={handleDownloadAllSrt}
            title={
              selectedSrtReadyCount === 0
                ? 'គ្មានភាគដែលបានជ្រើសមាន Khmer SRT រួចរាល់ទេ (0 selected episodes have SRT ready)'
                : `ទាញយក Khmer SRT ទាំងអស់បូកជា file .srt តែមួយ (${selectedSrtReadyCount}/${selectedTargetEpisodes.length} selected ready)`
            }
            style={{
              height: 28,
              padding: '0 10px',
              borderRadius: 'var(--radius-xs)',
              background: canDownloadAllSrt
                ? 'rgba(59, 130, 246, 0.16)'
                : 'var(--bg-secondary-panel)',
              border: canDownloadAllSrt
                ? '1px solid rgba(96, 165, 250, 0.45)'
                : '1px solid var(--border-subtle)',
              color: canDownloadAllSrt ? '#93C5FD' : 'var(--text-dim)',
              fontSize: 'var(--text-2xs)',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              whiteSpace: 'nowrap',
              cursor: canDownloadAllSrt ? 'pointer' : 'not-allowed',
              opacity: isDownloadingAllSrt ? 0.85 : (canDownloadAllSrt ? 1 : 0.55),
              transition: 'var(--transition-fast)',
            }}
          >
            {isDownloadingAllSrt
              ? <Loader2 size={12} className="animate-spin" />
              : <Download size={12} />}
            <span>
              {isDownloadingAllSrt
                ? `កំពុងរៀបចំ SRT... (${selectedSrtReadyCount})`
                : `ទាញយក SRT ទាំងអស់ (Download All SRT) (${selectedSrtReadyCount})`}
            </span>
          </button>
          <BatchConcurrencySelector
            cardStageView={cardStageView}
            stepConcurrencies={effectiveStepConcurrencies}
            onSelectStepConcurrency={handleSelectStepConcurrency}
          />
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
        onBeforeStageRedo={handleBeforeStageRedo}
        openStudioDialog={openStudioDialog}
        genderScan={genderScan}
        scanSubtitleOnly={scanSubtitleOnly}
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

      {(scanSubtitleOnly?.downloadReport || scanSubtitleOnly?.zipReport) && (() => {
        const report = scanSubtitleOnly.downloadReport || scanSubtitleOnly.zipReport;
        return (
          <div
            role="status"
            data-testid="scan-srt-download-report-banner"
            style={{
              marginBottom: 12,
              padding: '9px 14px',
              borderRadius: 'var(--radius-sm)',
              background: 'rgba(16, 185, 129, 0.14)',
              border: '1px solid rgba(52, 211, 153, 0.45)',
              color: '#6EE7B7',
              fontSize: 'var(--text-sm)',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
              <CheckCircle2 size={15} color="#34D399" />
              <span>
                ទាញយក {report.fileName || 'all_episodes_zh.srt'} រួចរាល់៖ រួមបញ្ចូល {report.includedCount} ភាគ, រំលង {report.skippedCount} ភាគ
                {report.totalCues > 0 ? ` · ${report.totalCues} ឃ្លា` : ''}
                {report.skippedCount > 0 && Array.isArray(report.skippedEpisodes) && report.skippedEpisodes.length > 0
                  ? ` (រំលង EP: ${report.skippedEpisodes.map((n) => `EP${String(n).padStart(3, '0')}`).join(', ')})`
                  : ''}
              </span>
            </span>
            <button
              type="button"
              onClick={() => (scanSubtitleOnly.dismissDownloadReport || scanSubtitleOnly.dismissZipReport)?.()}
              style={{ background: 'none', border: 'none', color: '#6EE7B7', cursor: 'pointer', padding: 2 }}
              title="បិទ"
            >
              <X size={14} />
            </button>
          </div>
        );
      })()}

      {(scanSubtitleOnly?.downloadError || scanSubtitleOnly?.zipError) && (() => {
        const errMsg = scanSubtitleOnly.downloadError || scanSubtitleOnly.zipError;
        const isDownloadingAll = Boolean(scanSubtitleOnly.isDownloadingAll ?? scanSubtitleOnly.isDownloadingZip);
        return (
          <div
            role="alert"
            data-testid="scan-srt-download-error-banner"
            style={{
              marginBottom: 12,
              padding: '9px 14px',
              borderRadius: 'var(--radius-sm)',
              background: 'rgba(239, 68, 68, 0.14)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              color: '#FCA5A5',
              fontSize: 'var(--text-sm)',
              fontWeight: 600,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <AlertCircle size={15} />
              <span>{errMsg}</span>
            </span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                data-testid="btn-retry-download-chinese-srt"
                disabled={isDownloadingAll}
                onClick={() => (scanSubtitleOnly.downloadAllChineseSrt || scanSubtitleOnly.downloadAllScanSrtZip)?.(episodes)}
                style={{
                  height: 24,
                  padding: '0 8px',
                  borderRadius: 5,
                  background: 'rgba(239, 68, 68, 0.2)',
                  border: '1px solid rgba(248, 113, 113, 0.5)',
                  color: '#FECACA',
                  fontSize: '11px',
                  fontWeight: 700,
                  cursor: isDownloadingAll ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                <RotateCcw size={11} />
                <span>Retry</span>
              </button>
              <button
                type="button"
                onClick={() => (scanSubtitleOnly.dismissDownloadError || scanSubtitleOnly.dismissZipError)?.()}
                style={{ background: 'none', border: 'none', color: '#FCA5A5', cursor: 'pointer', padding: 2 }}
                title="បិទ"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        );
      })()}

      {srtDownloadReport && (
        <div
          role="status"
          data-testid="download-all-srt-report"
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            borderRadius: 'var(--radius-sm)',
            background: srtDownloadReport.skippedCount > 0 ? 'rgba(245, 158, 11, 0.12)' : 'rgba(16, 185, 129, 0.12)',
            border: srtDownloadReport.skippedCount > 0 ? '1px solid rgba(245, 158, 11, 0.4)' : '1px solid rgba(52, 211, 153, 0.35)',
            color: srtDownloadReport.skippedCount > 0 ? '#FDE68A' : '#6EE7B7',
            fontSize: 'var(--text-2xs)',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span>
            {`✅ ${srtDownloadReport.fileName} — បានរួមបញ្ចូល ${srtDownloadReport.includedCount} ភាគ, រំលង ${srtDownloadReport.skippedCount} ភាគ`}
            {srtDownloadReport.skippedCount > 0 && Array.isArray(srtDownloadReport.skippedEpisodes) && srtDownloadReport.skippedEpisodes.length > 0 && (
              <span style={{ opacity: 0.92 }}>
                {` (${srtDownloadReport.skippedEpisodes.slice(0, 20).map(formatSkippedEpLabel).join(', ')}${srtDownloadReport.skippedEpisodes.length > 20 ? `, +${srtDownloadReport.skippedEpisodes.length - 20} more` : ''})`}
              </span>
            )}
          </span>
          <button
            type="button"
            aria-label="Dismiss SRT download report"
            onClick={() => setSrtDownloadReport(null)}
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 2, flexShrink: 0 }}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {srtDownloadError && (
        <div
          role="alert"
          data-testid="download-all-srt-error"
          style={{
            marginBottom: 12,
            padding: '8px 12px',
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(239, 68, 68, 0.14)',
            border: '1px solid rgba(239, 68, 68, 0.4)',
            color: '#FCA5A5',
            fontSize: 'var(--text-2xs)',
            fontWeight: 600,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <span>{`ទាញយក SRT បរាជ័យ៖ ${srtDownloadError}`}</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="btn-retry-download-all-srt"
              disabled={!canDownloadAllSrt}
              onClick={handleDownloadAllSrt}
              style={{
                height: 24,
                padding: '0 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(239, 68, 68, 0.22)',
                border: '1px solid rgba(248, 113, 113, 0.5)',
                color: '#FECACA',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                cursor: canDownloadAllSrt ? 'pointer' : 'not-allowed',
              }}
            >
              <RefreshCw size={11} />
              <span>Retry</span>
            </button>
            <button
              type="button"
              aria-label="Dismiss SRT download error"
              onClick={() => setSrtDownloadError(null)}
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 2 }}
            >
              <X size={13} />
            </button>
          </span>
        </div>
      )}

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
                onImportEpisodeSrt={handleImportEpisodeSrt}
                onTranslateOcrEpisode={translateRepair.handleTranslateOcrEpisode}
                translatingOcrEpId={translateRepair.translatingOcrEpId}
                isImportingSubtitles={translateRepair.isImportingSubtitles}
                scanOnlyInfo={scanOnlyInfoByEpId.get(ep.id) || null}
                isScanOnlyActive={Boolean(
                  scanSubtitleOnly?.isScanning && (
                    Array.isArray(scanSubtitleOnly?.activeEpIds)
                      ? scanSubtitleOnly.activeEpIds.includes(ep.id)
                      : scanSubtitleOnly?.currentEpId === ep.id
                  )
                )}
                scanOnlyLogs={scanSubtitleOnly?.logsByEpId?.[ep.id] || EMPTY_SCAN_LOGS}
                scanOnlyStage={scanSubtitleOnly?.stageByEpId?.[ep.id] || null}
                scanOnlyError={scanSubtitleOnly?.errorsByEpId?.[ep.id] || null}
                isDownloadingScanSrt={Boolean(scanSubtitleOnly?.downloadingEpId === ep.id)}
                onDownloadScanSrt={scanSubtitleOnly?.downloadEpisodeScanSrt || null}
                onSwitchEpisode={onSwitchEpisode}
                onTabChange={onTabChange}
                onRefreshSeries={onRefreshSeries}
                onRefreshEpisode={getStableEpisodeRefresh(ep.id)}
                onClose={onClose}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
