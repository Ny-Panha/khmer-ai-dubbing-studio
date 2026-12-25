import React from 'react';
import { scriptReview, reviewMessage } from '../../features/dubbing-runner/scriptReview.js';
import {
  CheckCircle2, Check, Clock, ArrowRight, Loader2, RefreshCw, RotateCcw,
  AlertTriangle, Zap, Circle, Wrench, Volume2, Sparkles, Download, Upload, FileText,
  ChevronDown, ChevronUp, Terminal,
} from 'lucide-react';
import { segmentsToBridgeCues, cuesToSrtString } from '../../utils/chatgptSrtBridge';
import { formatTimecode } from '../../utils/timestampUtils';
import { getTranslationProvider } from '../../utils/translationProvider.js';
import {
  hasEpisodeVideo,
  checkEpisodeHasScript,
  checkEpisodeHasAudioReady,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  checkEpisodeHasAutoFitReady,
  checkEpisodeHasCompactReady,
  getEpisodeSegmentCount,
  getEpisodeMissingAudioCount,
  getEpisodeGenderCounts,
  getEpisodeBrokenSummary,
  getEpisodeScanOnlyInfo,
  isEpisodeOcrOnlyPending,
  isJobCompletedSegmentsMissing,
} from './geminiRouteHelpers';
import EpisodeTranslateProgressCard from './route-runners/EpisodeTranslateProgressCard';
import EpisodeCompactProgressCard from './route-runners/EpisodeCompactProgressCard';
import EpisodeTtsProgressCard from './route-runners/EpisodeTtsProgressCard';
import EpisodeAutoFitProgressCard from './route-runners/EpisodeAutoFitProgressCard';
import EpisodeDemucsProgressCard from './route-runners/EpisodeDemucsProgressCard';

const ROW_ACTION_BTN = {
  height: 26,
  padding: '0 9px',
  borderRadius: 6,
  fontSize: '11px',
  fontWeight: 600,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 4,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  transition: 'var(--transition-fast)',
};

function BatchEpisodeCard({
  ep,
  idx,
  keyThemes: KEY_THEMES,
  activeSeries = null,
  selectedEpIds,
  toggleSelect,
  jobsByEpisodeId,
  poolTotalKeys,
  keyThemeCount,
  cardStageView,
  pipelineMode = 'standard',
  onPipelineModeChange = null,
  separationPreset = null,
  cleanBgmMode = null,
  runnerStates,
  runnerLiveStats,
  runnerStopStep,
  runSingleAutoFitSpeed,
  runSingleAutoCompact,
  ttsLiveStats,
  demucsLiveStats,
  activeTtsEpisodeId,
  activeTtsEpisodeIds,
  activeDemucsEpisodeId,
  activeDemucsEpisodeIds,
  completedTtsEpIds,
  completedDemucsEpIds,
  runningPipelineEpIds,
  isBatchExecutionActive,
  isSelectionLocked = false,
  isEpisodeFullyDone,
  isGeneratingBatchTTS,
  isSeparatingBatchDemucs,
  isRepairBusy,
  isStartingBatch,
  executeBatchTranslateEnqueue,
  handleKillTranslate,
  handleKillTTS,
  handleKillDemucs,
  handleRetryEpisode,
  handleRepairBrokenSegments,
  handleBatchGenerateTTS,
  handleBatchDemucsSeparation,
  openStudioDialog,
  onImportEpisodeSrt = null,
  onTranslateOcrEpisode = null,
  translatingOcrEpId = null,
  isImportingSubtitles = false,
  scanOnlyInfo = null,
  isScanOnlyActive = false,
  scanOnlyLogs = [],
  scanOnlyStage = null,
  scanOnlyError = null,
  isDownloadingScanSrt = false,
  onDownloadScanSrt = null,
  onSwitchEpisode,
  onTabChange,
  onRefreshSeries,
  onRefreshEpisode = null,
  onClose,
}) {
  const activeJob = jobsByEpisodeId.get(ep.id);
  const hasScript = checkEpisodeHasScript(ep);
  const hasVideo = hasEpisodeVideo(ep);
  const isSelected = selectedEpIds.has(ep.id);
  const isRunnerRepairActive = runnerStates?.repair?.status === 'running' && runnerStates?.repair?.currentEpId === ep.id;
  const isRunnerRepairQueued = runnerStates?.repair?.status === 'running' &&
    runnerStates?.repair?.queuedEpIds?.includes(ep.id) && !isRunnerRepairActive;
  const isRunnerTranslateActive = (runnerStates?.translate?.status === 'running' || isRunnerRepairActive || runnerStates?.all3?.status === 'running') &&
    (runnerStates?.translate?.currentEpId === ep.id || isRunnerRepairActive || (runnerStates?.all3?.status === 'running' && runnerStates?.all3?.currentEpId === ep.id));
  const isRunnerTranslateQueued = (runnerStates?.translate?.status === 'running' || runnerStates?.repair?.status === 'running' || runnerStates?.all3?.status === 'running') &&
    ((runnerStates?.translate?.queuedEpIds?.includes(ep.id) || isRunnerRepairQueued || runnerStates?.all3?.queuedEpIds?.includes(ep.id)) && !isRunnerTranslateActive);

  const isActiveRepairJob = Boolean(
    isRunnerRepairActive ||
    isRunnerRepairQueued ||
    activeJob?.mode === 'repair_broken' ||
    activeJob?.config?.isRepairBroken === true
  );

  const isRunning = Boolean((activeJob && activeJob.status === 'running') || isRunnerTranslateActive);
  const isQueued = Boolean((activeJob && activeJob.status === 'queued') || isRunnerTranslateQueued);
  const isFailed = Boolean(
    (activeJob && activeJob.status === 'failed' && (!hasScript || isActiveRepairJob)) ||
    (isActiveRepairJob && runnerLiveStats?.repair?.[ep.id]?.isFailed)
  );
  const isCancelled = Boolean(
    activeJob &&
    activeJob.status === 'cancelled' &&
    (activeJob.isStopping || !hasScript || isActiveRepairJob)
  );
  const isOcrOnlyRunner = !isActiveRepairJob && Boolean(
    activeJob?.ocrOnly ||
    activeJob?.config?.ocrOnly ||
    activeJob?.generationMode === 'ocr_only' ||
    activeJob?.config?.generationMode === 'ocr_only' ||
    runnerLiveStats?.translate?.[ep.id]?.ocrOnly ||
    runnerStates?.translate?.ocrOnly
  );
  const epNum = ep.episodeNumber || idx + 1;
  const repairLiveEntry = runnerLiveStats?.repair?.[ep.id] || null;
  const translateLive = runnerLiveStats?.translate?.[ep.id];
  // The job list can still contain the previous terminal result when a new run starts.
  const freshTranslate = isRunnerTranslateActive && translateLive?.isDone === false &&
    ['completed', 'review_needed'].includes(activeJob?.status);
  const effectiveActiveJob = isActiveRepairJob
    ? {
        ...(repairLiveEntry || {}),
        ...(activeJob && (activeJob.mode === 'repair_broken' || activeJob.config?.isRepairBroken) ? activeJob : {}),
        mode: 'repair_broken',
        episodeId: ep.id,
        episodeNumber: epNum,
        repairStats:
          activeJob?.repairStats ||
          repairLiveEntry?.repairStats ||
          activeJob?.finalResult?.repairStats ||
          null,
        logs:
          (Array.isArray(activeJob?.logs) && activeJob.logs.length > 0)
            ? activeJob.logs
            : (Array.isArray(repairLiveEntry?.logs) ? repairLiveEntry.logs : []),
      }
    : ((freshTranslate ? translateLive : activeJob) || translateLive || (isRunnerTranslateActive ? {
        jobId: `runner-${ep.id}`,
        episodeId: ep.id,
        status: 'running',
        ocrOnly: isOcrOnlyRunner,
        generationMode: isOcrOnlyRunner ? 'ocr_only' : pipelineMode,
        progress: runnerStates?.translate?.progress || 10,
        stageMessage: runnerStates?.translate?.message || (isOcrOnlyRunner ? '📄 កំពុងចាប់ Subtitle ចិន (.SRT)...' : 'កំពុងវិភាគ & បកប្រែ Script...'),
        message: runnerStates?.translate?.message || (isOcrOnlyRunner ? '📄 កំពុងចាប់ Subtitle ចិន (.SRT)...' : 'កំពុងវិភាគ & បកប្រែ Script...'),
        logs: runnerLiveStats?.translate?.[ep.id]?.logs || [{
          time: new Date().toLocaleTimeString(),
          progress: runnerStates?.translate?.progress || 10,
          message: runnerStates?.translate?.message || (isOcrOnlyRunner ? '📄 កំពុងចាប់ Subtitle ចិន (.SRT)...' : 'កំពុងវិភាគ & បកប្រែ Script...'),
        }],
      } : null));
  const segmentsMissingAfterJob = Boolean(!isRunning && !isQueued && !isFailed && isJobCompletedSegmentsMissing(ep, activeJob));
  const assignedKeyNum = (idx % poolTotalKeys) + 1;
  const keyTheme = KEY_THEMES[((assignedKeyNum - 1) % keyThemeCount) + 1] || KEY_THEMES[1];
  const segmentCount = getEpisodeSegmentCount(ep);
  const { maleCueCount, femaleCueCount } = getEpisodeGenderCounts(ep);
  const step1Timing =
    ep.scriptData?.step1Timing ||
    ep.scriptData?.pipelineMeta?.step1Timing ||
    activeJob?.finalResult?.step1Timing ||
    activeJob?.finalResult?.pipelineMeta?.step1Timing ||
    null;
  const epBrokenScan = getEpisodeBrokenSummary(ep);
  const resolvedScanOnlyInfo = scanOnlyInfo || getEpisodeScanOnlyInfo(ep);
  const showScanProgressAndLogs = Boolean(
    isScanOnlyActive || (scanOnlyError && !resolvedScanOnlyInfo?.ready)
  );
  const safeScanOnlyLogs = Array.isArray(scanOnlyLogs) ? scanOnlyLogs : [];
  const [scanLogsOpen, setScanLogsOpen] = React.useState(true);
  const scanLogsContainerRef = React.useRef(null);

  React.useEffect(() => {
    if (isScanOnlyActive || (scanOnlyError && !resolvedScanOnlyInfo?.ready)) {
      setScanLogsOpen(true);
    }
  }, [isScanOnlyActive, scanOnlyError, resolvedScanOnlyInfo?.ready]);

  React.useEffect(() => {
    if (scanLogsOpen && isScanOnlyActive && scanLogsContainerRef.current) {
      scanLogsContainerRef.current.scrollTop = scanLogsContainerRef.current.scrollHeight;
    }
  }, [safeScanOnlyLogs.length, scanLogsOpen, isScanOnlyActive]);

  const scanPctNum = Number(scanOnlyStage?.percent);
  const hasScanPct = Number.isFinite(scanPctNum);
  const clampedScanPct = hasScanPct ? Math.max(4, Math.min(100, Math.round(scanPctNum))) : 0;

  const formatScanLogTime = (ts) => {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
      return '';
    }
  };
  const isFullyDone = isEpisodeFullyDone(ep);
  const isAudioReady = checkEpisodeHasAudioReady(ep, completedTtsEpIds, ttsLiveStats);
  const initialMirrorStatus = ep.summaryStats?.mirrorStatus || ep.mirrorStatus || null;
  const [liveMirrorStatus, setLiveMirrorStatus] = React.useState(null);
  const effectiveMirrorStatus = liveMirrorStatus || initialMirrorStatus;
  const mirrorSeriesId = activeSeries?.id || activeJob?.seriesId || ep?.seriesId || null;

  React.useEffect(() => {
    if (!isAudioReady || !mirrorSeriesId || !ep?.id) return undefined;
    if (effectiveMirrorStatus?.ready && effectiveMirrorStatus.total > 0) return undefined;
    let cancelled = false;
    let timer = null;
    const pollMirror = async () => {
      try {
        const res = await fetch(
          `/api/tts/mirror-status?seriesId=${encodeURIComponent(mirrorSeriesId)}&episodeId=${encodeURIComponent(ep.id)}`
        );
        const data = await res.json().catch(() => null);
        if (!cancelled && res.ok && data?.success && typeof data.total === 'number') {
          setLiveMirrorStatus({
            mirrored: data.mirrored,
            total: data.total,
            pending: data.pending || 0,
            ready: Boolean(data.ready),
          });
          if (!data.ready && data.total > 0) {
            timer = setTimeout(pollMirror, 3000);
          }
        }
      } catch (_) {}
    };
    pollMirror();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isAudioReady, mirrorSeriesId, ep?.id, effectiveMirrorStatus?.ready, effectiveMirrorStatus?.total]);
  const hasAnyVoiceForAutoFit = Boolean(isAudioReady || checkEpisodeHasAnyVoiceAudio(ep));
  const effectiveCleanBgmMode = separationPreset === 'fight_sfx' ? 'full' : (cleanBgmMode || null);
  const isDemucsReady = checkEpisodeHasDemucsReady(ep, completedDemucsEpIds, demucsLiveStats, separationPreset, effectiveCleanBgmMode);
  const isAutoFitted = Boolean(hasAnyVoiceForAutoFit && checkEpisodeHasAutoFitReady(ep));
  const isAudioOutdated = Boolean(ep.audioOutdated && !isAudioReady);
  const isCompactDone = Boolean(checkEpisodeHasCompactReady(ep));
  const missingAudioCount = getEpisodeMissingAudioCount(ep, {
    isAudioReady,
    epBrokenScan,
    segmentCount,
  });

  const completedStepsCount =
    (hasScript && epBrokenScan.textBrokenCount === 0 ? 1 : 0) +
    (isAudioReady ? 1 : 0) +
    (isAutoFitted ? 1 : 0) +
    (isDemucsReady ? 1 : 0);

  const isCompactStageMode = cardStageView !== 'all';
  const scriptStatus = activeJob?.status ?? ep.scriptData?.status ?? ep.status;
  const needsReview = scriptStatus === 'review_needed' && hasScript && !isRunning && !isQueued &&
    !isFailed && !isCancelled && !epBrokenScan.textBrokenCount && !isEpisodeOcrOnlyPending(ep);
  const isFocusedStageDone =
    cardStageView === 'translate'
      ? Boolean(hasScript && !needsReview && epBrokenScan.textBrokenCount === 0)
      : cardStageView === 'compact'
        ? isCompactDone
        : cardStageView === 'tts'
          ? Boolean(isAudioReady && !isAudioOutdated)
          : cardStageView === 'autofit'
            ? isAutoFitted
            : cardStageView === 'demucs'
              ? isDemucsReady
              : isFullyDone;

  const borderColor = isRunning
    ? 'var(--primary-accent)'
    : isFailed
      ? 'rgba(239, 68, 68, 0.55)'
      : segmentsMissingAfterJob
        ? 'rgba(245, 158, 11, 0.5)'
        : isSelected
          ? 'var(--primary-accent)'
          : isCompactStageMode
            ? (isFocusedStageDone ? 'rgba(16, 185, 129, 0.45)' : 'var(--border-subtle)')
            : isFullyDone
              ? 'rgba(16, 185, 129, 0.32)'
              : 'var(--border-subtle)';

  const cleanTitle = (ep.title || `ភាគទី ${epNum}`)
    .trim()
    .replace(/^ភាគទី\s*(\d+)\s*:\s*(?=ភាគទី\s*\1\b)/i, '');
  const isOcrOnlyPending = isEpisodeOcrOnlyPending(ep);
  const review = React.useMemo(() => scriptReview(ep.scriptData, ep.summaryStats?.reviewSummary),
    [ep.scriptData, ep.summaryStats]);
  const showReview = needsReview || (review && hasScript && !isOcrOnlyPending && !epBrokenScan.textBrokenCount &&
    !isRunning && !isQueued && !isFailed && !isCancelled &&
    !['review_needed', 'failed', 'partial', 'cancelled'].includes(scriptStatus));
  const reviewTitle = needsReview ? activeJob?.stageMessage || 'Script review needed' : review && reviewMessage(review);
  const reviewLabel = needsReview ? 'Review needed' : review && `Completed with Review (${review.count})`;
  const reviewDetail = needsReview ? 'Review needed' : review && `Review · ${review.count} ឃ្លា`;
  const focusedReview = needsReview ? cardStageView === 'translate' : showReview && isFocusedStageDone && ['translate', 'tts'].includes(cardStageView);
  const isOcrOnlyModeSelected = pipelineMode === 'ocr_only';
  const isGptApiTranslated = Boolean(
    !isOcrOnlyPending &&
    hasScript &&
    epBrokenScan.textBrokenCount === 0 &&
    (ep.scriptData?.translationSource === 'openai_gpt' || ep.scriptData?.source === 'openai_gpt' || ep.scriptData?.translationProvider === 'openai')
  );
  const isChatGptTranslated = Boolean(
    !isOcrOnlyPending &&
    hasScript &&
    epBrokenScan.textBrokenCount === 0 &&
    (ep.scriptData?.translationSource === 'chatgpt_srt_bridge' || ep.scriptData?.source === 'chatgpt_srt_bridge')
  );
  const isImportedKhmer = Boolean(
    !isOcrOnlyPending &&
    hasScript &&
    epBrokenScan.textBrokenCount === 0 &&
    ep.scriptData?.source?.startsWith('imported_')
  );
  const scriptProviderUsed = String(
    ep.scriptData?.pipelineMeta?.translationProviderUsed ||
    ep.scriptData?.step1Timing?.providerUsed ||
    ep.scriptData?.translationProvider ||
    activeJob?.finalResult?.pipelineMeta?.translationProviderUsed ||
    activeJob?.config?.translationProvider ||
    ''
  ).trim().toLowerCase();
  const seriesSelectedProvider = getTranslationProvider(activeSeries, activeSeries?.id || ep?.seriesId);
  const isMuse4AiTranslated = Boolean(
    !isOcrOnlyPending &&
    hasScript &&
    epBrokenScan.textBrokenCount === 0 &&
    !isGptApiTranslated &&
    !isChatGptTranslated &&
    !isImportedKhmer &&
    (scriptProviderUsed.startsWith('muse4ai') ||
      ep.scriptData?.translationSource === 'muse4ai' ||
      (!scriptProviderUsed && seriesSelectedProvider === 'muse4ai'))
  );
  const isFastOcr = !isOcrOnlyPending && (ep.scriptData?.generationMode === 'fast_ocr' || ep.scriptData?.source?.startsWith('imported_'));

  const importInputRef = React.useRef(null);

  const handleDownloadEpisodeSrt = (e) => {
    e.stopPropagation();
    const segs = ep?.scriptData?.segments || [];
    if (!segs.length) return;
    const cues = segmentsToBridgeCues(segs);
    const hasChinese = cues.some((c) => /[\u4e00-\u9fff]/.test(String(c.sourceText || c.text || '')));
    const srtText = cuesToSrtString(cues, (c) => (c.sourceText || c.text || c.existingKhmer || ''));
    const blob = new Blob(['\uFEFF' + srtText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `EP${epNum}_${hasChinese ? 'chinese' : 'khmer'}.srt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const isRunnerCompact = runnerStates?.compact?.status === 'running';
  const isCurrentCompactRunnerEp = isRunnerCompact && runnerStates?.compact?.currentEpId === ep.id;
  const compactQueue = isRunnerCompact && Array.isArray(runnerStates?.compact?.queuedEpIds)
    ? runnerStates.compact.queuedEpIds
    : [];
  const compactCurIdx = compactQueue.indexOf(runnerStates?.compact?.currentEpId);
  const compactWaitingIds = isRunnerCompact
    ? (compactCurIdx >= 0
      ? compactQueue.slice(compactCurIdx + 1)
      : compactQueue.filter((id) => id !== runnerStates?.compact?.currentEpId))
    : [];
  const compactQueueIdx = !isCurrentCompactRunnerEp ? compactWaitingIds.indexOf(ep.id) : -1;
  const isCompactQueued = compactQueueIdx >= 0;

  const showStage1 = cardStageView === 'all' || cardStageView === 'translate';
  const showStageCompact = cardStageView === 'compact' || isCurrentCompactRunnerEp || isCompactQueued || (cardStageView === 'all' && isCompactDone);
  const showStage2 = cardStageView === 'all' || cardStageView === 'tts';
  const showStage3 = cardStageView === 'all' || cardStageView === 'autofit';
  const showStage4 = cardStageView === 'all' || cardStageView === 'demucs';

  const isFocusedStageRunning = Boolean(
    (cardStageView === 'translate' && isRunning) ||
    (cardStageView === 'compact' && isCurrentCompactRunnerEp) ||
    (cardStageView === 'tts' && (
      (isGeneratingBatchTTS && activeTtsEpisodeId === ep.id) ||
      (runnerStates?.voice?.status === 'running' && (runnerStates?.voice?.activeEpIds?.includes(ep.id) || runnerStates?.voice?.currentEpId === ep.id)) ||
      (runnerStates?.all3?.status === 'running' && runnerStates?.all3?.currentEpId === ep.id)
    )) ||
    (cardStageView === 'autofit' && (
      runnerStates?.autofit?.status === 'running' && (runnerStates?.autofit?.activeEpIds?.includes(ep.id) || runnerStates?.autofit?.currentEpId === ep.id)
    )) ||
    (cardStageView === 'demucs' && (
      (isSeparatingBatchDemucs && activeDemucsEpisodeId === ep.id) ||
      (runnerStates?.clean_bgm?.status === 'running' && runnerStates?.clean_bgm?.currentEpId === ep.id) ||
      (runnerStates?.all3?.status === 'running' && runnerStates?.all3?.currentEpId === ep.id)
    ))
  );
  const isFocusedStageQueued = !isFocusedStageRunning && Boolean(
    (cardStageView === 'translate' && isQueued) ||
    (cardStageView === 'compact' && isCompactQueued) ||
    (cardStageView === 'tts' && (
      (isGeneratingBatchTTS && activeTtsEpisodeIds?.has(ep.id)) ||
      (runnerStates?.voice?.status === 'running' && runnerStates?.voice?.queuedEpIds?.includes(ep.id)) ||
      (runnerStates?.all3?.status === 'running' && runnerStates?.all3?.queuedEpIds?.includes(ep.id))
    )) ||
    (cardStageView === 'autofit' && (
      runnerStates?.autofit?.status === 'running' && runnerStates?.autofit?.queuedEpIds?.includes(ep.id)
    )) ||
    (cardStageView === 'demucs' && (
      (isSeparatingBatchDemucs && activeDemucsEpisodeIds?.has(ep.id)) ||
      (runnerStates?.clean_bgm?.status === 'running' && runnerStates?.clean_bgm?.queuedEpIds?.includes(ep.id)) ||
      (runnerStates?.all3?.status === 'running' && runnerStates?.all3?.queuedEpIds?.includes(ep.id))
    ))
  );

  return (
    <div
      key={ep.id}
      data-testid={`ep-card-${ep.id}`}
      data-compact-stage={isCompactStageMode ? cardStageView : undefined}
      onClick={() => hasVideo && !isSelectionLocked && toggleSelect(ep.id)}
      style={{
        borderRadius: 'var(--radius-md)',
        border: `1px solid ${borderColor}`,
        background: isSelected
          ? 'var(--bg-active-card)'
          : (isCompactStageMode && isFocusedStageDone)
            ? 'linear-gradient(180deg, rgba(16, 185, 129, 0.06) 0%, var(--bg-primary-panel) 100%)'
            : 'var(--bg-primary-panel)',
        padding: isCompactStageMode ? '9px 10px' : '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: isCompactStageMode ? 7 : 10,
        cursor: isSelectionLocked ? 'default' : (hasVideo ? 'pointer' : 'not-allowed'),
        opacity: hasVideo ? 1 : 0.6,
        transition: 'border-color 0.15s ease, background-color 0.15s ease',
      }}
    >
      {/* ── Header Row 1: Checkbox + EP Badge + Readable Title + Duration/Key or Compact Status Pill ── */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
            <input
              type="checkbox"
              checked={isSelected}
              disabled={!hasVideo || isSelectionLocked}
              onChange={() => !isSelectionLocked && toggleSelect(ep.id)}
              onClick={(e) => e.stopPropagation()}
              style={{
                width: 15,
                height: 15,
                margin: 0,
                cursor: (!hasVideo || isSelectionLocked) ? 'not-allowed' : 'pointer',
                accentColor: '#38BDF8',
                flexShrink: 0,
              }}
            />
            <span style={{
              fontSize: '11px',
              fontWeight: 700,
              fontFamily: 'var(--font-mono)',
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: isRunning
                ? 'var(--primary-accent)'
                : (isCompactStageMode ? isFocusedStageDone : isFullyDone)
                  ? 'rgba(16, 185, 129, 0.16)'
                  : 'var(--bg-elevated-panel)',
              color: isRunning ? '#0A0C10' : (isCompactStageMode ? isFocusedStageDone : isFullyDone) ? '#34D399' : 'var(--text-primary)',
              border: `1px solid ${isRunning ? 'var(--primary-accent)' : (isCompactStageMode ? isFocusedStageDone : isFullyDone) ? 'rgba(16, 185, 129, 0.35)' : 'var(--border-subtle)'}`,
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}>
              EP{epNum}
            </span>
            <h2
              style={{
                margin: 0,
                fontSize: isCompactStageMode ? '12.5px' : '13px',
                fontWeight: 600,
                color: 'var(--text-primary)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                minWidth: 0,
              }}
              title={cleanTitle}
            >
              {cleanTitle}
            </h2>
          </div>

          {focusedReview ? (
            <span data-testid={`ep-stage-status-${ep.id}`} title={reviewTitle}
              style={{ color: '#FBBF24', fontSize: 11, fontWeight: 700 }}>
              ⚠ {reviewLabel}
            </span>
          ) : isCompactStageMode ? (
            <span
              data-testid={`ep-stage-status-${ep.id}`}
              style={{
                fontSize: '10.5px',
                fontWeight: 700,
                padding: '2px 7px',
                borderRadius: 999,
                background: isFocusedStageRunning
                  ? 'rgba(56, 189, 248, 0.18)'
                  : isFocusedStageQueued
                    ? 'rgba(245, 158, 11, 0.16)'
                    : isFocusedStageDone
                      ? (cardStageView === 'translate' && isChatGptTranslated ? 'rgba(6, 182, 212, 0.16)' : 'rgba(16, 185, 129, 0.16)')
                      : (cardStageView === 'translate' && isOcrOnlyPending
                        ? 'rgba(16, 185, 129, 0.14)'
                        : 'rgba(148, 163, 184, 0.12)'),
                border: `1px solid ${isFocusedStageRunning
                  ? 'rgba(56, 189, 248, 0.55)'
                  : isFocusedStageQueued
                    ? 'rgba(245, 158, 11, 0.45)'
                    : isFocusedStageDone
                      ? (cardStageView === 'translate' && isChatGptTranslated ? 'rgba(34, 211, 238, 0.45)' : 'rgba(16, 185, 129, 0.42)')
                      : (cardStageView === 'translate' && isOcrOnlyPending
                        ? 'rgba(52, 211, 153, 0.45)'
                        : 'rgba(148, 163, 184, 0.25)')}`,
                color: isFocusedStageRunning
                  ? '#7DD3FC'
                  : isFocusedStageQueued
                    ? '#FDE68A'
                    : isFocusedStageDone
                      ? (cardStageView === 'translate' && isChatGptTranslated ? '#22D3EE' : '#34D399')
                      : (cardStageView === 'translate' && isOcrOnlyPending ? '#6EE7B7' : '#94A3B8'),
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}
            >
              {isFocusedStageRunning
                ? <Loader2 size={10} className="animate-spin" />
                : isFocusedStageQueued
                  ? <Clock size={10} />
                  : isFocusedStageDone
                    ? <Check size={10} strokeWidth={3} />
                    : (cardStageView === 'translate' && isOcrOnlyPending ? <FileText size={9} /> : <Circle size={9} />)}
              <span>
                {isFocusedStageRunning
                  ? 'កំពុងរត់'
                  : isFocusedStageQueued
                    ? 'រង់ចាំ'
                    : isFocusedStageDone
                      ? (cardStageView === 'translate'
                        ? (isMuse4AiTranslated ? 'Muse4AI' : (isGptApiTranslated ? 'GPT' : ((isChatGptTranslated || isImportedKhmer) ? 'Import SRT' : 'Gemini')))
                        : 'ធ្វើរួច')
                      : (cardStageView === 'translate' && isOcrOnlyPending ? 'SRT ចិន' : 'មិនទាន់')}
              </span>
            </span>
          ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {ep.duration > 0 && (
              <span style={{
                fontSize: '11px',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                color: 'var(--text-dim)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 3,
                whiteSpace: 'nowrap',
              }}>
                <Clock size={11} />
                {formatTimecode(ep.duration)}
              </span>
            )}
            <span style={{
              fontSize: '10.5px',
              fontFamily: 'var(--font-mono)',
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 'var(--radius-xs)',
              background: 'var(--bg-secondary-panel)',
              color: keyTheme.color,
              border: '1px solid var(--border-subtle)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              whiteSpace: 'nowrap',
            }}>
              <span style={{ width: 5, height: 5, borderRadius: '50%', background: keyTheme.dot }} />
              K{assignedKeyNum}
            </span>
          </div>
          )}
        </div>

        {/* ── Header Row 2: Single-Line Clean Meta Strip (Hidden in Compact Single-Stage View) ── */}
        {!isCompactStageMode && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', paddingLeft: 22 }}>
          {isFullyDone && (
            <span style={{
              fontSize: '10.5px',
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 4,
              background: 'rgba(16, 185, 129, 0.14)',
              color: '#34D399',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 3,
              whiteSpace: 'nowrap',
            }}>
              <Check size={10} strokeWidth={3} />
              <span>រួចរាល់</span>
            </span>
          )}
          {hasScript && isOcrOnlyPending ? (
            <span
              data-testid={`ep-ocr-only-badge-${ep.id}`}
              style={{
                fontSize: '10.5px',
                fontWeight: 700,
                padding: '1px 6px',
                borderRadius: 4,
                background: 'rgba(16, 185, 129, 0.16)',
                color: '#6EE7B7',
                whiteSpace: 'nowrap',
              }}
              title="បានចាប់ Chinese .SRT រួចរាល់ — Download .SRT ឬ Import Khmer .SRT"
            >
              SRT ចិន ({segmentCount})
            </span>
          ) : hasScript && epBrokenScan.textBrokenCount > 0 ? (
            <span
              data-testid={`ep-broken-badge-${ep.id}`}
              style={{
                fontSize: '10.5px',
                fontWeight: 600,
                padding: '1px 6px',
                borderRadius: 4,
                background: 'rgba(239, 68, 68, 0.16)',
                color: '#FCA5A5',
                whiteSpace: 'nowrap',
              }}
              title={`អត្ថបទខូច: ${epBrokenScan.textBrokenCount} ឃ្លា`}
            >
              ខូច {epBrokenScan.textBrokenCount} ឃ្លា
            </span>
          ) : null}
          {showReview && (
            <span title={reviewTitle} style={{ color: '#FBBF24', fontSize: 11 }}>
              ⚠ {reviewLabel}
            </span>
          )}
          {isFastOcr && (
            <span style={{
              fontSize: '10.5px',
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 4,
              background: 'rgba(245, 158, 11, 0.12)',
              color: '#FBBF24',
              whiteSpace: 'nowrap',
            }}>
              Fast OCR
            </span>
          )}
          {(ep.renderedVideo?.videoUrl || ep.renderedVideo?.outputVideoUrl) && (
            <span style={{
              fontSize: '10.5px',
              fontWeight: 600,
              padding: '1px 6px',
              borderRadius: 4,
              background: 'rgba(56, 189, 248, 0.12)',
              color: 'var(--primary-accent)',
              whiteSpace: 'nowrap',
            }}>
              MP4
            </span>
          )}
          {hasScript && segmentCount > 0 && (
            <span
              data-testid={`ep-audio-gender-counts-${ep.id}`}
              style={{
                fontSize: '11px',
                fontFamily: 'var(--font-mono)',
                color: 'var(--text-dim)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                whiteSpace: 'nowrap',
              }}
            >
              <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>{segmentCount} ឃ្លា</span>
              <span>·</span>
              <span data-testid={`ep-male-count-${ep.id}`} style={{ color: '#7DD3FC' }}>ប្រុស {maleCueCount}</span>
              <span>·</span>
              <span data-testid={`ep-female-count-${ep.id}`} style={{ color: '#F472B6' }}>ស្រី {femaleCueCount}</span>
            </span>
          )}
        </div>
        )}
      </div>

      {/* ── Scan Subtitle Only (.zh.srt) Compact Status / Download / Error Strip ── */}
      {(isScanOnlyActive || resolvedScanOnlyInfo?.ready || scanOnlyError) && (
        <div
          data-testid={`ep-scan-only-strip-${ep.id}`}
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
            padding: '6px 8px',
            borderRadius: 'var(--radius-xs)',
            background: scanOnlyError
              ? 'rgba(239, 68, 68, 0.10)'
              : isScanOnlyActive
                ? 'rgba(20, 184, 166, 0.14)'
                : 'rgba(20, 184, 166, 0.08)',
            border: `1px solid ${scanOnlyError
              ? 'rgba(239, 68, 68, 0.35)'
              : 'rgba(45, 212, 191, 0.35)'}`,
            minWidth: 0,
            overflow: 'hidden',
          }}
        >
          {(isScanOnlyActive || resolvedScanOnlyInfo?.ready) && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 }}>
              {isScanOnlyActive ? (
                <span
                  data-testid={`ep-scan-only-scanning-${ep.id}`}
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    color: '#5EEAD4',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <Loader2 size={11} className="animate-spin" color="#2DD4BF" style={{ flexShrink: 0 }} />
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {scanOnlyStage?.stage
                      ? `កំពុងស្កេន · ${scanOnlyStage.stage}`
                      : 'កំពុងស្កេន Subtitle ចិន...'}
                  </span>
                </span>
              ) : (
                <span
                  data-testid={`ep-scan-only-badge-${ep.id}`}
                  style={{
                    fontSize: '10.5px',
                    fontWeight: 700,
                    fontFamily: 'var(--font-mono)',
                    color: '#5EEAD4',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                  title={resolvedScanOnlyInfo.fileName || 'Scan Only Chinese SRT'}
                >
                  <FileText size={10} color="#2DD4BF" />
                  <span>ZH SRT · {resolvedScanOnlyInfo.cueCount} ឃ្លា</span>
                </span>
              )}

              {isScanOnlyActive && hasScanPct ? (
                <span
                  data-testid={`ep-scan-only-percent-${ep.id}`}
                  style={{
                    fontSize: '10px',
                    fontWeight: 700,
                    fontFamily: 'var(--font-mono)',
                    fontVariantNumeric: 'tabular-nums',
                    color: '#99F6E4',
                    flexShrink: 0,
                  }}
                >
                  {clampedScanPct}%
                </span>
              ) : !isScanOnlyActive && resolvedScanOnlyInfo?.ready && typeof onDownloadScanSrt === 'function' ? (
                <button
                  type="button"
                  data-testid={`btn-ep-download-scan-srt-${ep.id}`}
                  disabled={isDownloadingScanSrt}
                  onClick={(e) => {
                    e.stopPropagation();
                    onDownloadScanSrt(ep);
                  }}
                  title={`ទាញយក ${resolvedScanOnlyInfo.fileName || `EP${String(epNum).padStart(3, '0')}.zh.srt`}`}
                  style={{
                    height: 22,
                    padding: '0 7px',
                    borderRadius: 5,
                    background: 'rgba(20, 184, 166, 0.2)',
                    border: '1px solid rgba(45, 212, 191, 0.5)',
                    color: '#99F6E4',
                    fontSize: '10.5px',
                    fontWeight: 700,
                    cursor: isDownloadingScanSrt ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  {isDownloadingScanSrt ? <Loader2 size={10} className="animate-spin" /> : <Download size={10} />}
                  <span>.zh.srt</span>
                </button>
              ) : null}
            </div>
          )}

          {showScanProgressAndLogs && (
            <div
              data-testid={`ep-scan-only-progress-track-${ep.id}`}
              style={{
                width: '100%',
                height: 4,
                borderRadius: 999,
                background: 'rgba(15, 23, 42, 0.72)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  height: '100%',
                  width: scanOnlyError && !isScanOnlyActive
                    ? '100%'
                    : `${hasScanPct ? clampedScanPct : 35}%`,
                  borderRadius: 999,
                  background: scanOnlyError && !isScanOnlyActive
                    ? 'rgba(239, 68, 68, 0.75)'
                    : 'linear-gradient(90deg, #0D9488 0%, #2DD4BF 100%)',
                  transition: 'width 0.35s ease',
                  opacity: isScanOnlyActive && !hasScanPct ? 0.75 : 1,
                }}
              />
            </div>
          )}

          {scanOnlyError && (
            <div
              data-testid={`ep-scan-only-error-${ep.id}`}
              title={scanOnlyError}
              style={{
                fontSize: '10.5px',
                fontWeight: 600,
                color: '#FCA5A5',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 5,
                minWidth: 0,
              }}
            >
              <AlertTriangle size={11} color="#F87171" style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>{scanOnlyError}</span>
            </div>
          )}

          {showScanProgressAndLogs && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
              <button
                type="button"
                data-testid={`btn-ep-scan-only-logs-toggle-${ep.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setScanLogsOpen((prev) => !prev);
                }}
                style={{
                  width: '100%',
                  padding: '2px 6px',
                  borderRadius: 4,
                  background: scanOnlyError && !isScanOnlyActive
                    ? 'rgba(127, 29, 29, 0.35)'
                    : 'rgba(15, 23, 42, 0.65)',
                  border: `1px solid ${scanOnlyError && !isScanOnlyActive
                    ? 'rgba(248, 113, 113, 0.28)'
                    : 'rgba(45, 212, 191, 0.25)'}`,
                  color: scanOnlyError && !isScanOnlyActive ? '#FECACA' : '#99F6E4',
                  fontSize: '9.5px',
                  fontWeight: 700,
                  fontFamily: 'var(--font-mono)',
                  letterSpacing: '0.04em',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <Terminal size={10} />
                  <span>LIVE CONSOLE LOGS</span>
                  {safeScanOnlyLogs.length > 0 && (
                    <span style={{ opacity: 0.72 }}>({safeScanOnlyLogs.length})</span>
                  )}
                </span>
                {scanLogsOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>

              {scanLogsOpen && (
                <div
                  ref={scanLogsContainerRef}
                  data-testid={`ep-scan-only-logs-${ep.id}`}
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    maxHeight: 112,
                    overflowY: 'auto',
                    padding: '5px 7px',
                    borderRadius: 4,
                    background: 'rgba(2, 6, 23, 0.78)',
                    border: `1px solid ${scanOnlyError && !isScanOnlyActive
                      ? 'rgba(248, 113, 113, 0.22)'
                      : 'rgba(45, 212, 191, 0.2)'}`,
                    fontFamily: 'var(--font-mono)',
                    fontSize: '10px',
                    lineHeight: 1.45,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                    minWidth: 0,
                  }}
                >
                  {safeScanOnlyLogs.length === 0 ? (
                    <div style={{ color: '#64748B', fontStyle: 'italic' }}>
                      {isScanOnlyActive ? 'Waiting for console output...' : 'No console logs recorded.'}
                    </div>
                  ) : (
                    safeScanOnlyLogs.map((entry, logIdx) => {
                      const level = entry?.level || 'info';
                      const msgColor = level === 'err'
                        ? '#FCA5A5'
                        : level === 'ok'
                          ? '#5EEAD4'
                          : '#CBD5E1';
                      const tsLabel = formatScanLogTime(entry?.time);
                      return (
                        <div
                          key={`${entry?.time || logIdx}-${logIdx}`}
                          style={{
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 5,
                            minWidth: 0,
                            wordBreak: 'break-word',
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {tsLabel && (
                            <span style={{ color: '#64748B', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                              [{tsLabel}]
                            </span>
                          )}
                          <span style={{ color: msgColor, minWidth: 0 }}>
                            {String(entry?.message ?? '')}
                          </span>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* ── Unified 4-Step Pipeline List (Single Bordered Container + Hairline Dividers) ── */}
      <div style={{
        background: 'var(--bg-secondary-panel)',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        overflow: 'hidden',
        display: 'flex',
        flexDirection: 'column',
      }}>
        {/* ── STAGE 1: 📝 1. Translate Script ── */}
        {showStage1 && (
          <div style={{ borderBottom: (showStageCompact || showStage2 || showStage3 || showStage4) ? '1px solid var(--border-subtle)' : 'none' }}>
            {(isRunning || isFailed || isCancelled) ? (
              <div style={{ padding: 6 }}>
                <EpisodeTranslateProgressCard
                  key={effectiveActiveJob?.jobId || ep.id}
                  activeJob={effectiveActiveJob}
                  assignedKeyNum={assignedKeyNum}
                  episodeNumber={epNum}
                  isQueued={false}
                  isFailed={isFailed}
                  isCancelled={isCancelled}
                  onRetry={() => (isActiveRepairJob ? handleRepairBrokenSegments([ep], { textOnly: true }) : handleRetryEpisode(ep))}
                  onRepair={() => handleRepairBrokenSegments([ep], { textOnly: true })}
                  onKill={async () => {
                    if (isRunnerTranslateActive) {
                      runnerStopStep(isRunnerRepairActive ? 'repair' : 'translate', { episodeId: ep.id });
                    }
                    return await handleKillTranslate(effectiveActiveJob || activeJob || ep);
                  }}
                  onRequestConfirm={openStudioDialog}
                />
              </div>
            ) : isQueued ? (
              <div style={{
                padding: '8px 10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}>
                <span style={{ fontSize: '12px', color: isActiveRepairJob ? '#FDE68A' : (isOcrOnlyRunner ? '#6EE7B7' : 'var(--text-secondary)'), display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <Clock size={12} color={isActiveRepairJob ? '#FBBF24' : (isOcrOnlyRunner ? '#34D399' : 'var(--primary-accent)')} />
                  <span>
                    {isActiveRepairJob
                      ? 'ជួសជុលឃ្លាខូច — រង់ចាំ Queue'
                      : (isOcrOnlyRunner ? '1. ចាប់ Subtitle ចិន (.SRT) — រង់ចាំ Queue' : '1. បកប្រែ Script — រង់ចាំ Queue')}
                  </span>
                </span>
                <span style={{ fontSize: '10.5px', color: isActiveRepairJob ? '#FBBF24' : (isOcrOnlyRunner ? '#34D399' : 'var(--text-dim)') }}>
                  {isActiveRepairJob ? 'Repair' : (isOcrOnlyRunner ? '1-by-1 SRT' : 'ម្ដង ១ ភាគ')}
                </span>
              </div>
            ) : segmentsMissingAfterJob ? (
              <div style={{
                padding: '8px 10px',
                background: 'rgba(245, 158, 11, 0.08)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}>
                <span style={{ fontSize: '12px', fontWeight: 600, color: '#FCD34D', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <AlertTriangle size={13} color="#FBBF24" />
                  <span>Segments មិនទាន់ Save (ចុច Refresh)</span>
                </span>
                {(typeof onRefreshEpisode === 'function' || typeof onRefreshSeries === 'function') && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (typeof onRefreshEpisode === 'function') onRefreshEpisode();
                      else onRefreshSeries();
                    }}
                    style={{
                      ...ROW_ACTION_BTN,
                      background: 'rgba(245, 158, 11, 0.16)',
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      color: '#FCD34D',
                      cursor: 'pointer',
                    }}
                  >
                    <RefreshCw size={11} />
                    <span>Refresh</span>
                  </button>
                )}
              </div>
            ) : (
              <div style={{
                padding: '8px 10px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: '110px', flex: '1 1 110px' }}>
                  {showReview ? (
                    <AlertTriangle size={14} color="#FBBF24" />
                  ) : hasScript && epBrokenScan.textBrokenCount === 0 ? (
                    <CheckCircle2 size={14} color="#34D399" style={{ flexShrink: 0 }} />
                  ) : isOcrOnlyPending ? (
                    <FileText size={14} color="#34D399" style={{ flexShrink: 0 }} />
                  ) : hasScript && epBrokenScan.textBrokenCount > 0 ? (
                    <AlertTriangle size={14} color="#F87171" style={{ flexShrink: 0 }} />
                  ) : (
                    <Circle size={13} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                  )}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3, whiteSpace: 'nowrap' }}>
                      {isOcrOnlyPending || (!hasScript && isOcrOnlyModeSelected) ? '1. Subtitle ចិន (.SRT)' : '1. បកប្រែ Script'}
                    </div>
                    <div style={{ fontSize: '11px', color: isOcrOnlyPending ? '#6EE7B7' : (epBrokenScan.textBrokenCount > 0 ? '#FCA5A5' : (isChatGptTranslated ? '#22D3EE' : 'var(--text-dim)')), whiteSpace: 'nowrap' }}>
                      {showReview ? <span title={reviewTitle}>{reviewDetail}</span> : hasScript
                        ? (isOcrOnlyPending
                          ? `SRT ចិន (${segmentCount} ឃ្លា) • រង់ចាំប្រែ`
                          : (epBrokenScan.textBrokenCount > 0
                            ? `ខូច ${epBrokenScan.textBrokenCount} ឃ្លា`
                            : (isMuse4AiTranslated
                              ? (step1Timing?.totalSec
                                ? `Muse4AI • ${step1Timing.modeLabel || (step1Timing.mode === 'fast' ? 'Script Fast' : 'Script Full')} • ${Number(step1Timing.totalSec).toFixed(1)}s`
                                : 'Muse4AI បកប្រែរួច 100%')
                              : (isGptApiTranslated
                                ? 'OpenAI GPT បកប្រែរួច 100%'
                                : ((isChatGptTranslated || isImportedKhmer)
                                  ? 'Import SRT រួច 100%'
                                  : (step1Timing?.totalSec
                                    ? `${step1Timing.modeLabel || (step1Timing.mode === 'fast' ? 'Script Fast' : 'Script Full')} • ${Number(step1Timing.totalSec).toFixed(1)}s`
                                    : 'Gemini បកប្រែរួច 100%'))))))
                        : (hasVideo
                          ? (isOcrOnlyModeSelected
                            ? 'មិនទាន់មាន .SRT'
                            : (pipelineMode === 'fast_ocr'
                              ? 'Script Fast (OCR + ASR timing) • មិនទាន់មាន Script'
                              : 'Script Full (OCR+ASR+Spk+Acoustic)'))
                          : 'មិនទាន់មានវីដេអូ')}
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, marginLeft: 'auto' }}>
                  {!hasScript ? (
                    isOcrOnlyModeSelected ? (
                      <button
                        type="button"
                        disabled={!hasVideo || isStartingBatch}
                        onClick={(e) => {
                          e.stopPropagation();
                          executeBatchTranslateEnqueue([ep], { force: false, pipelineModeOverride: 'ocr_only' });
                        }}
                        style={{
                          ...ROW_ACTION_BTN,
                          background: hasVideo ? 'rgba(16, 185, 129, 0.22)' : 'var(--bg-elevated-panel)',
                          border: hasVideo ? '1px solid rgba(52, 211, 153, 0.55)' : 'none',
                          color: hasVideo ? '#6EE7B7' : 'var(--text-dim)',
                          cursor: (!hasVideo || isStartingBatch) ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <span>ចាប់ .SRT</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          data-testid="ep-btn-script-full"
                          data-last-used={pipelineMode === 'standard' ? 'true' : 'false'}
                          disabled={!hasVideo || isStartingBatch}
                          onClick={(e) => {
                            e.stopPropagation();
                            onPipelineModeChange?.('standard');
                            executeBatchTranslateEnqueue([ep], { force: false, pipelineModeOverride: 'standard' });
                          }}
                          title="Script Full: 1) OCR Subtitle 2) ASR 3) Speaker ID 4) Acoustic → បកប្រែខ្មែរ"
                          style={{
                            ...ROW_ACTION_BTN,
                            background: !hasVideo
                              ? 'var(--bg-elevated-panel)'
                              : (pipelineMode === 'standard' ? 'rgba(168, 85, 247, 0.28)' : 'rgba(168, 85, 247, 0.10)'),
                            border: !hasVideo
                              ? '1px solid var(--border-subtle)'
                              : (pipelineMode === 'standard' ? '1.5px solid rgba(192, 132, 252, 0.85)' : '1px solid rgba(168, 85, 247, 0.35)'),
                            color: !hasVideo ? 'var(--text-dim)' : (pipelineMode === 'standard' ? '#F3E8FF' : '#C4B5FD'),
                            cursor: (!hasVideo || isStartingBatch) ? 'not-allowed' : 'pointer',
                          }}
                        >
                          <span>Script Full</span>
                        </button>
                        <button
                          type="button"
                          data-testid="ep-btn-script-fast"
                          data-last-used={pipelineMode === 'fast_ocr' ? 'true' : 'false'}
                          disabled={!hasVideo || isStartingBatch}
                          onClick={(e) => {
                            e.stopPropagation();
                            onPipelineModeChange?.('fast_ocr');
                            executeBatchTranslateEnqueue([ep], { force: false, pipelineModeOverride: 'fast_ocr' });
                          }}
                          title="Script Fast: OCR Subtitle + ASR timing + Voice pitch → បកប្រែខ្មែរ"
                          style={{
                            ...ROW_ACTION_BTN,
                            background: !hasVideo
                              ? 'var(--bg-elevated-panel)'
                              : (pipelineMode === 'fast_ocr' ? 'rgba(234, 179, 8, 0.26)' : 'rgba(234, 179, 8, 0.09)'),
                            border: !hasVideo
                              ? '1px solid var(--border-subtle)'
                              : (pipelineMode === 'fast_ocr' ? '1.5px solid rgba(250, 204, 21, 0.85)' : '1px solid rgba(234, 179, 8, 0.35)'),
                            color: !hasVideo ? 'var(--text-dim)' : (pipelineMode === 'fast_ocr' ? '#FEF9C3' : '#FDE047'),
                            cursor: (!hasVideo || isStartingBatch) ? 'not-allowed' : 'pointer',
                          }}
                        >
                          <span>Script Fast</span>
                        </button>
                      </>
                    )
                  ) : (
                    <>
                      {!isOcrOnlyPending && epBrokenScan.textBrokenCount > 0 && (
                        <button
                          type="button"
                          disabled={isRepairBusy || isStartingBatch}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRepairBrokenSegments([ep], { textOnly: true });
                          }}
                          title="ជួសជុលតែឃ្លាដែលខូច"
                          style={{
                            ...ROW_ACTION_BTN,
                            background: 'rgba(239, 68, 68, 0.14)',
                            border: '1px solid rgba(239, 68, 68, 0.4)',
                            color: '#FCA5A5',
                            cursor: isRepairBusy ? 'not-allowed' : 'pointer',
                          }}
                        >
                          <Wrench size={11} />
                          <span>ជួសជុល ({epBrokenScan.textBrokenCount})</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isStartingBatch}
                        onClick={async (e) => {
                          e.stopPropagation();
                          const confirmed = await openStudioDialog({
                            variant: 'warning',
                            badge: 'RE-TRANSLATE SCRIPT',
                            title: `បញ្ជាក់ការបកប្រែ Script ឡើងវិញ (ភាគ ${epNum})`,
                            message: `តើអ្នកពិតជាចង់បកប្រែ Script ភាគ ${epNum} ឡើងវិញមែនទេ? Script ចាស់ (រួមទាំងឃ្លាដែលបានកែដោយដៃ) និងសំឡេងដែលបានបង្កើតនឹងត្រូវសរសេរជាន់ឡើងវិញ ដើម្បីវិភាគវីដេអូ និងបកប្រែថ្មីពីដើម។`,
                            confirmLabel: 'យល់ព្រមបកប្រែឡើងវិញ',
                            cancelLabel: 'បោះបង់',
                          });
                          if (confirmed) {
                            executeBatchTranslateEnqueue([ep], { force: true });
                          }
                        }}
                        title="បកប្រែ Script ឡើងវិញ"
                        style={{
                          ...ROW_ACTION_BTN,
                          background: 'var(--bg-elevated-panel)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                          cursor: isStartingBatch ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <RotateCcw size={10} />
                        <span>{isOcrOnlyModeSelected ? 'ចាប់ .SRT វិញ' : 'បកប្រែវិញ'}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ── STAGE COMPACT: ✨ 1.5 ខ្លីចំអត្ថន័យ (Auto Compact) ── */}
        {showStageCompact && (() => {
          const effectiveCompactLiveStats = runnerLiveStats?.compact?.[ep.id] || (isCurrentCompactRunnerEp ? {
            percent: runnerStates?.compact?.progress || 10,
            stageMessage: runnerStates?.compact?.message || 'កំពុងបម្លែង Script ខ្លីចំអត្ថន័យ...',
            logs: [{
              time: new Date().toLocaleTimeString(),
              progress: runnerStates?.compact?.progress || 10,
              message: runnerStates?.compact?.message || 'កំពុងបម្លែង Script ខ្លីចំអត្ថន័យ...',
            }],
          } : null);

          const handleStopCompact = async () => {
            if (isCurrentCompactRunnerEp && typeof runnerStopStep === 'function') {
              await runnerStopStep('compact', { episodeId: ep.id });
            }
          };

          return (
            <div style={{ borderBottom: (showStage2 || showStage3 || showStage4) ? '1px solid var(--border-subtle)' : 'none' }}>
              {isCurrentCompactRunnerEp ? (
                <div style={{ padding: 6 }}>
                  <EpisodeCompactProgressCard
                    liveStats={effectiveCompactLiveStats}
                    ep={ep}
                    isCurrentRunning={true}
                    onKill={handleStopCompact}
                    onRequestConfirm={openStudioDialog}
                  />
                </div>
              ) : isCompactQueued ? (
                <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={12} color="#C084FC" />
                    <span>✨ ខ្លីចំអត្ថន័យ — រង់ចាំ Queue</span>
                  </span>
                  <span style={{ fontSize: '10.5px', color: 'var(--text-dim)' }}>ម្ដង ១ ភាគ</span>
                </div>
              ) : (
                <div style={{
                  padding: '8px 10px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    {isCompactDone ? (
                      <CheckCircle2 size={14} color="#34D399" style={{ flexShrink: 0 }} />
                    ) : (
                      <Circle size={13} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3 }}>
                        ✨ ខ្លីចំអត្ថន័យ
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {isCompactDone
                          ? 'បម្លែងខ្លីចំអត្ថន័យរួចរាល់ 100%'
                          : (hasScript ? 'បង្រួមពាក្យវែងឱ្យខ្លីចំអត្ថន័យ' : 'រង់ចាំ Script ជាមុនសិន')}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    <button
                      type="button"
                      disabled={!hasScript || isRunnerCompact}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (runSingleAutoCompact) {
                          runSingleAutoCompact(ep, { force: isCompactDone });
                        }
                      }}
                      style={{
                        ...ROW_ACTION_BTN,
                        background: isCompactDone
                          ? 'var(--bg-elevated-panel)'
                          : 'linear-gradient(135deg, rgba(147, 51, 234, 0.22) 0%, rgba(124, 58, 237, 0.22) 100%)',
                        border: isCompactDone
                          ? '1px solid var(--border-subtle)'
                          : '1px solid rgba(168, 85, 247, 0.55)',
                        color: isCompactDone ? 'var(--text-secondary)' : '#E9D5FF',
                        opacity: (!hasScript || isRunnerCompact) ? 0.45 : 1,
                        cursor: (!hasScript || isRunnerCompact) ? 'not-allowed' : 'pointer',
                      }}
                      title={isCompactDone ? 'បម្លែង Script ខ្លីចំអត្ថន័យឡើងវិញ' : 'បម្លែង Script ខ្លីចំអត្ថន័យ'}
                    >
                      {isCompactDone ? <RotateCcw size={10} /> : <Sparkles size={10} color="#C084FC" />}
                      <span>{isCompactDone ? 'បម្លែងវិញ' : 'បម្លែង'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── STAGE 2: 🎙️ 2. AI Translate Voice ── */}
        {showStage2 && (() => {
          const isRunnerVoice = runnerStates?.voice?.status === 'running';
          const isRunnerAll3 = runnerStates?.all3?.status === 'running';
          const isCurrentVoiceRunnerEp = (isRunnerVoice && (
            runnerStates?.voice?.activeEpIds?.includes(ep.id) ||
            runnerStates?.voice?.currentEpId === ep.id
          )) || (isRunnerAll3 && runnerStates?.all3?.currentEpId === ep.id);
          const isCompletedVoiceRunnerEp = (isRunnerVoice && runnerStates?.voice?.completedEpIds?.includes(ep.id)) ||
            (isRunnerAll3 && runnerStates?.all3?.completedEpIds?.includes(ep.id));
          const isQueuedVoiceRunnerEp = !isCompletedVoiceRunnerEp && (
            (isRunnerVoice && runnerStates?.voice?.queuedEpIds?.includes(ep.id) && !isCurrentVoiceRunnerEp) ||
            (isRunnerAll3 && runnerStates?.all3?.queuedEpIds?.includes(ep.id) && !isCurrentVoiceRunnerEp)
          );

          const isCurrentRunning = (isGeneratingBatchTTS && activeTtsEpisodeId === ep.id) || isCurrentVoiceRunnerEp;
          const isTtsQueued = ((isGeneratingBatchTTS && activeTtsEpisodeIds.has(ep.id) && activeTtsEpisodeId !== ep.id) || isQueuedVoiceRunnerEp) && !isCompletedVoiceRunnerEp;

          const effectiveLiveStats = (isCurrentVoiceRunnerEp
            ? (runnerLiveStats?.tts?.[ep.id] || ttsLiveStats[ep.id])
            : (ttsLiveStats[ep.id] || runnerLiveStats?.tts?.[ep.id])) || (isCurrentRunning ? {
            percent: runnerStates?.voice?.progress || 15,
            message: runnerStates?.voice?.message || 'កំពុងបង្កើតសំឡេងខ្មែរ AI...',
            logs: [{
              time: new Date().toLocaleTimeString(),
              progress: runnerStates?.voice?.progress || 15,
              message: runnerStates?.voice?.message || 'កំពុងបង្កើតសំឡេងខ្មែរ AI...',
            }],
          } : null);

          const handleStopOrKillTTS = async (targetEp) => {
            if (isCurrentVoiceRunnerEp) {
              await runnerStopStep(isRunnerAll3 ? 'all3' : 'voice', { episodeId: ep.id });
            }
            await handleKillTTS(targetEp);
          };

          const runtimeReviewCues = Array.isArray(ep.autoFitRuntime?.reviewCues) ? ep.autoFitRuntime.reviewCues : [];
          const summarySlotIds = Array.isArray(ep.summaryStats?.sr) ? ep.summaryStats.sr : [];
          const segSlotIds = Array.isArray(ep.scriptData?.segments)
            ? ep.scriptData.segments
              .filter((s) => s && !s.muted && !s.isMuted && (s.slotPlacementBlocked || s.autoFitStatus === 'too_long' || s.autoFitStatus === 'review'))
              .map((s) => s.id)
              .filter((id) => id !== undefined && id !== null)
            : [];
          const slotReviewCueIds = runtimeReviewCues.length > 0
            ? runtimeReviewCues.map((c) => c?.id).filter((id) => id !== undefined && id !== null)
            : (segSlotIds.length > 0 ? segSlotIds : summarySlotIds);
          const slotReviewCount = Math.max(
            slotReviewCueIds.length,
            Number(ep.autoFitRuntime?.tooLongCount || 0),
            Number(ep.summaryStats?.src || 0)
          );
          const slotReviewCueText = slotReviewCueIds.length > 0
            ? slotReviewCueIds.slice(0, 4).map((id) => `#${id}`).join(', ') + (slotReviewCueIds.length > 4 ? `, +${slotReviewCueIds.length - 4}` : '')
            : '';

          return (
            <div style={{ borderBottom: (showStage3 || showStage4) ? '1px solid var(--border-subtle)' : 'none' }}>
              {isCurrentRunning ? (
                <div style={{ padding: 6 }}>
                  <EpisodeTtsProgressCard
                    liveStats={effectiveLiveStats}
                    ep={ep}
                    seriesId={activeSeries?.id || activeJob?.seriesId || ep?.seriesId}
                    onKill={handleStopOrKillTTS}
                    onRequestConfirm={openStudioDialog}
                  />
                </div>
              ) : isTtsQueued ? (
                <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={12} color="var(--primary-accent)" />
                    <span>2. សំឡេងខ្មែរ AI — រង់ចាំ Queue</span>
                  </span>
                  <span style={{ fontSize: '10.5px', color: 'var(--text-dim)' }}>ម្ដង ១ ភាគ</span>
                </div>
              ) : (
                <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    {isAudioReady && !isAudioOutdated ? (
                      <CheckCircle2 size={14} color="#34D399" style={{ flexShrink: 0 }} />
                    ) : (isAudioOutdated || slotReviewCount > 0) ? (
                      <AlertTriangle size={14} color="#FBBF24" style={{ flexShrink: 0 }} />
                    ) : (
                      <Circle size={13} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3 }}>
                          2. សំឡេងខ្មែរ AI
                        </span>
                        {isAudioReady && effectiveMirrorStatus && effectiveMirrorStatus.total > 0 && (
                          <span
                            data-testid="episode-mirror-status-badge"
                            title={
                              effectiveMirrorStatus.ready
                                ? `VoiceBank Mirror រួច 100% (${effectiveMirrorStatus.mirrored}/${effectiveMirrorStatus.total}) — ដូរសំឡេង 0ms ភ្លាមៗ!`
                                : `កំពុង Mirror សំឡេងផ្ទុយទៅ VoiceBank (${effectiveMirrorStatus.mirrored}/${effectiveMirrorStatus.total}) — ចប់ ${effectiveMirrorStatus.total}/${effectiveMirrorStatus.total} នឹងដូរសំឡេង 0ms`
                            }
                            style={{
                              fontSize: '9.5px',
                              fontWeight: 700,
                              fontFamily: 'var(--font-mono)',
                              padding: '1px 5px',
                              borderRadius: 4,
                              background: effectiveMirrorStatus.ready ? 'rgba(16, 185, 129, 0.16)' : 'rgba(56, 189, 248, 0.16)',
                              border: effectiveMirrorStatus.ready ? '1px solid rgba(52, 211, 153, 0.45)' : '1px solid rgba(56, 189, 248, 0.45)',
                              color: effectiveMirrorStatus.ready ? '#6EE7B7' : '#7DD3FC',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {effectiveMirrorStatus.ready
                              ? `⚡ Mirror ${effectiveMirrorStatus.mirrored}/${effectiveMirrorStatus.total}`
                              : `🔄 Mirror ${effectiveMirrorStatus.mirrored}/${effectiveMirrorStatus.total}`}
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: '11px', color: (isAudioOutdated || slotReviewCount > 0 || (!isAudioReady && hasScript && missingAudioCount === 0)) ? '#FBBF24' : 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {isAudioReady
                          ? (isAudioOutdated ? 'សំឡេងចាស់ — គួរបង្កើតវិញ' : showReview ? reviewDetail : `រួចរាល់ (${segmentCount || '100%'} ឃ្លា)`)
                          : (hasScript
                            ? (missingAudioCount > 0
                              ? `នៅខ្វះ ${missingAudioCount} ឃ្លា`
                              : (epBrokenScan.textBrokenCount > 0
                                ? `ខូចអត្ថបទ ${epBrokenScan.textBrokenCount} ឃ្លា — ជួសជុលជំហាន ១ សិន`
                                : (slotReviewCount > 0
                                  ? `លើស slot ${slotReviewCount} ឃ្លា${slotReviewCueText ? ` (${slotReviewCueText})` : ''} — ត្រូវការពិនិត្យ`
                                  : 'ត្រូវសម្អាតសំឡេងមិនមែនពាក្យ')))
                            : 'រង់ចាំ Script ជាមុនសិន')}
                      </div>
                    </div>
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                    {!isAudioReady ? (
                      <button
                        type="button"
                        disabled={!hasScript || isGeneratingBatchTTS}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleBatchGenerateTTS([ep]);
                        }}
                        style={{
                          ...ROW_ACTION_BTN,
                          background: hasScript ? 'var(--primary-accent)' : 'var(--bg-elevated-panel)',
                          border: 'none',
                          color: hasScript ? '#0A0C10' : 'var(--text-dim)',
                          cursor: (!hasScript || isGeneratingBatchTTS) ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <span>បង្កើតសំឡេង</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isGeneratingBatchTTS}
                        onClick={async (e) => {
                          e.stopPropagation();
                          const confirmed = await openStudioDialog({
                            variant: 'warning',
                            badge: 'RE-GENERATE VOICE',
                            title: `បញ្ជាក់ការបង្កើតសំឡេងឡើងវិញ (ភាគ ${epNum})`,
                            message: `តើអ្នកពិតជាចង់បង្កើតសំឡេងភាគ ${epNum} ឡើងវិញមែនទេ? សំឡេងចាស់នឹងត្រូវលុបចេញ ដើម្បីបង្កើតសំឡេងថ្មី ដោយរក្សាទុក Script ដដែល។`,
                            confirmLabel: 'យល់ព្រមបង្កើតសំឡេងឡើងវិញ',
                            cancelLabel: 'បោះបង់',
                          });
                          if (confirmed) {
                            handleBatchGenerateTTS([ep], { force: true });
                          }
                        }}
                        title="បង្កើតសំឡេងឡើងវិញ"
                        style={{
                          ...ROW_ACTION_BTN,
                          background: 'var(--bg-elevated-panel)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                          cursor: isGeneratingBatchTTS ? 'not-allowed' : 'pointer',
                        }}
                      >
                        <RotateCcw size={10} />
                        <span>បង្កើតវិញ</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── STAGE 3: ⚡ 3. Auto-Fit Speed (WSOLA + Atempo Fit Subtitles) ── */}
        {showStage3 && (() => {
          const isRunnerAutoFit = runnerStates?.autofit?.status === 'running';
          const isCurrentAutoFitRunnerEp = isRunnerAutoFit && (
            runnerStates?.autofit?.activeEpIds?.includes(ep.id) ||
            runnerStates?.autofit?.currentEpId === ep.id
          );
          const isAutoFitQueued = isRunnerAutoFit && runnerStates?.autofit?.queuedEpIds?.includes(ep.id) && !isCurrentAutoFitRunnerEp;

          const effectiveLiveStats = runnerLiveStats?.autofit?.[ep.id] || (isCurrentAutoFitRunnerEp ? {
            percent: runnerStates?.autofit?.progress || 10,
            message: runnerStates?.autofit?.message || 'កំពុង Auto-Fit Speed...',
            logs: [{
              time: new Date().toLocaleTimeString(),
              progress: runnerStates?.autofit?.progress || 10,
              message: runnerStates?.autofit?.message || 'កំពុង Auto-Fit Speed...',
            }],
          } : null);

          const handleStopAutoFit = async () => {
            if (isCurrentAutoFitRunnerEp) {
              await runnerStopStep('autofit', { episodeId: ep.id });
            }
          };

          const storedSegs = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments : [];
          let measuredFitCount = 0;
          let fittedSegCount = 0;
          for (const seg of storedSegs) {
            const sStart = Number(seg?.startSec);
            const sEnd = Number(seg?.endSec);
            const slotDur = (Number.isFinite(sStart) && Number.isFinite(sEnd) && sEnd > sStart)
              ? (sEnd - sStart)
              : Number(seg?.slotDuration || seg?.availableSlotDuration || seg?.duration || 0);
            const audioDur = Number(
              seg?.audioDurationSec
              ?? seg?.finalAudioDuration
              ?? seg?.audioDuration
              ?? ((Number.isFinite(Number(seg?.audioStartSec)) && Number.isFinite(Number(seg?.audioEndSec)))
                ? (Number(seg.audioEndSec) - Number(seg.audioStartSec))
                : 0)
            );
            if (slotDur > 0 && audioDur > 0) {
              measuredFitCount++;
              const fitsSlotOrRipple = (audioDur - slotDur) < 0.10 || (isAutoFitted && !seg?.audioOverrun && (seg?.trackRow ?? 0) === 0);
              if (fitsSlotOrRipple && !seg?.audioTrimmed) {
                fittedSegCount++;
              }
            }
          }
          const storedFitPctText = measuredFitCount > 0
            ? `${((fittedSegCount / measuredFitCount) * 100).toFixed(1)}%`
            : null;

          return (
            <div style={{ borderBottom: showStage4 ? '1px solid var(--border-subtle)' : 'none' }}>
              {isCurrentAutoFitRunnerEp ? (
                <div style={{ padding: 6 }}>
                  <EpisodeAutoFitProgressCard
                    liveStats={effectiveLiveStats}
                    ep={ep}
                    seriesId={activeSeries?.id || ep?.seriesId}
                    isCurrentRunning={true}
                    onKill={handleStopAutoFit}
                    onRequestConfirm={openStudioDialog}
                  />
                </div>
              ) : isAutoFitQueued ? (
                <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Clock size={12} color="#FBBF24" />
                    <span>3. Auto-Fit Speed — រង់ចាំ Queue</span>
                  </span>
                  <span style={{ fontSize: '10.5px', color: 'var(--text-dim)' }}>ម្ដង ១ ភាគ</span>
                </div>
              ) : (
                <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                    {isAutoFitted ? (
                      <CheckCircle2 size={14} color="#34D399" style={{ flexShrink: 0 }} />
                    ) : (
                      <Circle size={13} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3 }}>
                        3. Auto-Fit Speed
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {isAutoFitted
                          ? (storedFitPctText ? `Fit ស្មើ VOICE 1 (${storedFitPctText})` : 'តម្រៀប VOICE 1 រួចរាល់')
                          : (hasAnyVoiceForAutoFit ? 'ពន្លឿនឃ្លាលើស + តម្រៀប VOICE 1 (ដល់ 1.25x)' : 'រង់ចាំសំឡេង AI ជាមុនសិន')}
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={!hasAnyVoiceForAutoFit || isRunnerAutoFit}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (runSingleAutoFitSpeed) {
                        runSingleAutoFitSpeed(ep, { force: isAutoFitted });
                      }
                    }}
                    style={{
                      ...ROW_ACTION_BTN,
                      background: isAutoFitted ? 'var(--bg-elevated-panel)' : 'rgba(245, 158, 11, 0.14)',
                      border: isAutoFitted ? '1px solid var(--border-subtle)' : '1px solid rgba(245, 158, 11, 0.4)',
                      color: isAutoFitted ? 'var(--text-secondary)' : '#FBBF24',
                      opacity: (!hasAnyVoiceForAutoFit || isRunnerAutoFit) ? 0.45 : 1,
                      cursor: (!hasAnyVoiceForAutoFit || isRunnerAutoFit) ? 'not-allowed' : 'pointer',
                    }}
                    title={isAutoFitted ? 'ពន្លឿន Auto-Fit Speed ឡើងវិញ' : 'ពន្លឿន Auto-Fit Speed'}
                  >
                    {isAutoFitted ? <RotateCcw size={10} /> : <Zap size={10} />}
                    <span>{isAutoFitted ? 'ធ្វើវិញ' : 'Auto-Fit'}</span>
                  </button>
                </div>
              )}
            </div>
          );
        })()}

        {/* ── STAGE 4: 🔇 4. AI បិទសំឡេងចិន (រក្សាភ្លេង BGM ដើម) ── */}
        {showStage4 && (() => {
          const isRunnerCleanBgm = runnerStates?.clean_bgm?.status === 'running';
          const isRunnerAll3 = runnerStates?.all3?.status === 'running';
          const isCurrentDemucsRunnerEp = (isRunnerCleanBgm && runnerStates?.clean_bgm?.currentEpId === ep.id) ||
            (isRunnerAll3 && runnerStates?.all3?.currentEpId === ep.id);

          const isCurrentRunning = (isSeparatingBatchDemucs && activeDemucsEpisodeId === ep.id) || isCurrentDemucsRunnerEp;

          const localWaitingIds = isSeparatingBatchDemucs
            ? Array.from(activeDemucsEpisodeIds).filter((id) => id !== activeDemucsEpisodeId)
            : [];
          const cleanBgmQueue = isRunnerCleanBgm && Array.isArray(runnerStates?.clean_bgm?.queuedEpIds)
            ? runnerStates.clean_bgm.queuedEpIds
            : [];
          const cleanBgmCurIdx = cleanBgmQueue.indexOf(runnerStates?.clean_bgm?.currentEpId);
          const runnerCleanBgmWaitingIds = isRunnerCleanBgm
            ? (cleanBgmCurIdx >= 0
              ? cleanBgmQueue.slice(cleanBgmCurIdx + 1)
              : cleanBgmQueue.filter((id) => id !== runnerStates?.clean_bgm?.currentEpId))
            : [];
          const all3Queue = isRunnerAll3 && Array.isArray(runnerStates?.all3?.queuedEpIds)
            ? runnerStates.all3.queuedEpIds
            : [];
          const all3CurIdx = all3Queue.indexOf(runnerStates?.all3?.currentEpId);
          const runnerAll3WaitingIds = isRunnerAll3
            ? (all3CurIdx >= 0
              ? all3Queue.slice(all3CurIdx + 1)
              : all3Queue.filter((id) => id !== runnerStates?.all3?.currentEpId))
            : [];

          const activeDemucsWaitingIds = localWaitingIds.length > 0
            ? localWaitingIds
            : (runnerCleanBgmWaitingIds.length > 0 ? runnerCleanBgmWaitingIds : runnerAll3WaitingIds);
          const demucsQueueIdx = !isCurrentRunning ? activeDemucsWaitingIds.indexOf(ep.id) : -1;
          const isDemucsQueued = demucsQueueIdx >= 0;
          const demucsQueuePos = demucsQueueIdx + 1;
          const demucsQueueTotal = activeDemucsWaitingIds.length;

          const effectiveLiveStats = (isCurrentDemucsRunnerEp
            ? (runnerLiveStats?.demucs?.[ep.id] || demucsLiveStats[ep.id])
            : (demucsLiveStats[ep.id] || runnerLiveStats?.demucs?.[ep.id])) || (isCurrentRunning ? {
            percent: runnerStates?.clean_bgm?.progress || 5,
            message: runnerStates?.clean_bgm?.message || 'កំពុងបំបែកភ្លេង Demucs...',
            logs: [{
              time: new Date().toLocaleTimeString(),
              progress: runnerStates?.clean_bgm?.progress || 5,
              message: runnerStates?.clean_bgm?.message || `Demucs Progress: ${runnerStates?.clean_bgm?.progress || 5}%`,
            }],
            model: 'htdemucs',
          } : null);

          const handleStopOrKillDemucs = async (targetEp) => {
            if (isCurrentDemucsRunnerEp) {
              await runnerStopStep(isRunnerAll3 ? 'all3' : 'clean_bgm', { episodeId: ep.id });
            }
            await handleKillDemucs(targetEp);
          };

          if (isCurrentRunning) {
            return (
              <div style={{ padding: 6 }}>
                <EpisodeDemucsProgressCard
                  liveStats={effectiveLiveStats}
                  ep={ep}
                  seriesId={activeSeries?.id || ep?.seriesId}
                  separationPreset={separationPreset}
                  isCurrentRunning={true}
                  onKill={handleStopOrKillDemucs}
                  onRequestConfirm={openStudioDialog}
                />
              </div>
            );
          }

          if (isDemucsQueued) {
            return (
              <div
                data-testid={`demucs-queued-row-${ep.id}`}
                style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
              >
                <span style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: '12px',
                  fontWeight: 600,
                  color: 'var(--text-secondary)',
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}>
                  <Clock size={12} color="var(--primary-accent)" style={{ flexShrink: 0 }} />
                  <span>4. បំបែកភ្លេង BGM</span>
                </span>
                <span
                  data-testid={`demucs-queue-pos-${ep.id}`}
                  style={{ fontSize: '11px', fontWeight: 600, fontFamily: 'var(--font-mono)', color: 'var(--primary-accent)', whiteSpace: 'nowrap', flexShrink: 0 }}
                >
                  Queue {demucsQueuePos}/{demucsQueueTotal}
                </span>
              </div>
            );
          }

          return (
            <div style={{ padding: '8px 10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
                {isDemucsReady ? (
                  <CheckCircle2 size={14} color="#34D399" style={{ flexShrink: 0 }} />
                ) : (
                  <Circle size={13} color="var(--text-dim)" style={{ flexShrink: 0 }} />
                )}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.3 }}>
                    4. បំបែកភ្លេង BGM
                  </div>
                  <div style={{ fontSize: '11px', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {isDemucsReady
                      ? 'បិទសំឡេងចិន · រក្សាភ្លេង BGM ដើម'
                      : (hasVideo ? 'មិនទាន់បំបែក (នៅមានសំឡេងចិន)' : 'មិនទាន់មានវីដេអូ')}
                  </div>
                </div>
              </div>

              {!isDemucsReady ? (
                <button
                  type="button"
                  disabled={!hasVideo || isSeparatingBatchDemucs}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleBatchDemucsSeparation([ep]);
                  }}
                  style={{
                    ...ROW_ACTION_BTN,
                    background: hasVideo ? 'rgba(16, 185, 129, 0.16)' : 'var(--bg-elevated-panel)',
                    border: hasVideo ? '1px solid rgba(16, 185, 129, 0.4)' : '1px solid var(--border-subtle)',
                    color: hasVideo ? '#34D399' : 'var(--text-dim)',
                    cursor: (!hasVideo || isSeparatingBatchDemucs) ? 'not-allowed' : 'pointer',
                  }}
                >
                  <Volume2 size={11} />
                  <span>បំបែក BGM</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={isSeparatingBatchDemucs || isRunnerCleanBgm}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleBatchDemucsSeparation([ep], { force: true });
                  }}
                  title="បំបែកភ្លេង BGM ឡើងវិញ"
                  style={{
                    ...ROW_ACTION_BTN,
                    background: 'var(--bg-elevated-panel)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                    cursor: (isSeparatingBatchDemucs || isRunnerCleanBgm) ? 'not-allowed' : 'pointer',
                  }}
                >
                  <RotateCcw size={10} />
                  <span>ធ្វើវិញ</span>
                </button>
              )}
            </div>
          );
        })()}
      </div>

      {/* ── Clean Compact Card Footer (Zero Dead Gap / Matching Border Radius) ── */}
      {!isRunning && !isQueued && (
        <div style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          paddingTop: 2,
        }}>
          <div style={{ fontSize: '11.5px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {(isGeneratingBatchTTS && activeTtsEpisodeId === ep.id) ? (
              <span style={{ color: 'var(--primary-accent)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Loader2 size={11} className="animate-spin" />
                <span>កំពុងបង្កើតសំឡេង ({ttsLiveStats[ep.id]?.current || 0}/{ttsLiveStats[ep.id]?.total || segmentCount || '...'})</span>
              </span>
            ) : (isGeneratingBatchTTS && activeTtsEpisodeIds.has(ep.id)) ? (
              <span style={{ color: '#FBBF24', fontWeight: 600 }}>⏳ រង់ចាំក្នុង Queue</span>
            ) : (isSeparatingBatchDemucs && activeDemucsEpisodeId === ep.id) ? (
              <span style={{ color: 'var(--primary-accent)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Loader2 size={11} className="animate-spin" />
                <span>កំពុងបំបែក BGM ({demucsLiveStats[ep.id]?.percent || 0}%)</span>
              </span>
            ) : (isSeparatingBatchDemucs && activeDemucsEpisodeIds.has(ep.id)) ? (
              <span style={{ color: 'var(--text-dim)', fontWeight: 600 }}>រង់ចាំ BGM Queue</span>
            ) : (runningPipelineEpIds && runningPipelineEpIds.has(ep.id)) ? (
              <span style={{ color: 'var(--primary-accent)', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                <Loader2 size={11} className="animate-spin" />
                <span>កំពុងដំណើរការ Auto-Pipeline...</span>
              </span>
            ) : segmentsMissingAfterJob ? (
              <span style={{ color: '#FBBF24', fontWeight: 600 }}>Segments មិនទាន់ Save</span>
            ) : isFailed ? (
              <span style={{ color: '#FCA5A5', fontWeight: 600 }}>បរាជ័យ — សូម Retry</span>
            ) : isCompactStageMode ? (
              <span style={{
                color: !hasScript
                  ? (isOcrOnlyModeSelected ? '#34D399' : (pipelineMode === 'fast_ocr' ? '#FBBF24' : '#C084FC'))
                  : 'var(--text-dim)',
                fontFamily: 'var(--font-mono)',
                fontSize: '10.5px',
              }}>
                {hasScript && segmentCount > 0
                  ? `${segmentCount} ឃ្លា`
                  : (isOcrOnlyModeSelected
                    ? `SRT · K${assignedKeyNum}`
                    : (pipelineMode === 'fast_ocr'
                      ? `Fast · K${assignedKeyNum}`
                      : `10-Step · K${assignedKeyNum}`))}
              </span>
            ) : (
              <span style={{
                color: completedStepsCount === 4 ? '#34D399' : 'var(--text-dim)',
                fontFamily: 'var(--font-mono)',
                fontWeight: 600,
              }}>
                {completedStepsCount}/4 ជំហានរួចរាល់
              </span>
            )}
          </div>

          {(hasScript || (hasVideo && typeof onImportEpisodeSrt === 'function')) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
              {hasScript && isOcrOnlyPending && typeof onTranslateOcrEpisode === 'function' && (
                <button
                  type="button"
                  data-testid={`btn-ep-auto-translate-${ep.id}`}
                  disabled={Boolean(translatingOcrEpId) || isBatchExecutionActive}
                  onClick={(e) => {
                    e.stopPropagation();
                    onTranslateOcrEpisode(ep);
                  }}
                  title="បកប្រែ Subtitle ចិន (.SRT) ទៅជាខ្មែរដោយស្វ័យប្រវត្តិ (OpenAI GPT / Gemini)"
                  style={{
                    height: isCompactStageMode ? 24 : 28,
                    padding: '0 7px',
                    borderRadius: 6,
                    background: 'rgba(16, 185, 129, 0.2)',
                    border: '1px solid rgba(52, 211, 153, 0.5)',
                    color: '#6EE7B7',
                    fontSize: '10.5px',
                    fontWeight: 700,
                    cursor: (translatingOcrEpId || isBatchExecutionActive) ? 'not-allowed' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {translatingOcrEpId === ep.id ? <Loader2 size={10} className="animate-spin" /> : <Sparkles size={10} />}
                  <span>{translatingOcrEpId === ep.id ? 'កំពុងប្រែ...' : 'បកប្រែ Auto'}</span>
                </button>
              )}
              {hasScript && (
                <button
                  type="button"
                  data-testid={`btn-ep-download-srt-${ep.id}`}
                  onClick={handleDownloadEpisodeSrt}
                  title="ទាញយក File .SRT ចិន របស់ភាគនេះ"
                  style={{
                    height: isCompactStageMode ? 24 : 28,
                    padding: '0 6px',
                    borderRadius: 6,
                    background: 'var(--bg-elevated-panel)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                    fontSize: '10.5px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    whiteSpace: 'nowrap',
                  }}
                >
                  <Download size={10} />
                  <span>SRT</span>
                </button>
              )}

              {typeof onImportEpisodeSrt === 'function' && (hasScript || hasVideo) && (
                <>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept=".srt,.json"
                    style={{ display: 'none' }}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) onImportEpisodeSrt(file, ep);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    data-testid={`btn-ep-import-srt-${ep.id}`}
                    disabled={isImportingSubtitles || isBatchExecutionActive}
                    onClick={(e) => {
                      e.stopPropagation();
                      importInputRef.current?.click();
                    }}
                    title="Import File .SRT / .JSON (ខ្មែរ ឬ ចិន) ផ្ទាល់ចូលភាគនេះ"
                    style={{
                      height: isCompactStageMode ? 24 : 28,
                      padding: '0 6px',
                      borderRadius: 6,
                      background: isOcrOnlyPending ? 'rgba(16, 185, 129, 0.16)' : 'var(--bg-elevated-panel)',
                      border: `1px solid ${isOcrOnlyPending ? 'rgba(52, 211, 153, 0.48)' : 'var(--border-subtle)'}`,
                      color: isOcrOnlyPending ? '#6EE7B7' : 'var(--text-secondary)',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      cursor: (isImportingSubtitles || isBatchExecutionActive) ? 'not-allowed' : 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 3,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    <Upload size={10} />
                    <span>Import</span>
                  </button>
                </>
              )}

              {hasScript && onSwitchEpisode && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSwitchEpisode(ep.id);
                    if (onTabChange) onTabChange('subtitles');
                    onClose();
                  }}
                  style={{
                    height: isCompactStageMode ? 24 : 28,
                    padding: isCompactStageMode ? '0 8px' : '0 10px',
                    borderRadius: 6,
                    background: 'rgba(56, 189, 248, 0.12)',
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    color: 'var(--primary-accent)',
                    fontSize: isCompactStageMode ? '11px' : '11.5px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                >
                  <span>{isCompactStageMode ? 'Studio' : 'បើកក្នុង Studio'}</span>
                  <ArrowRight size={11} />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default React.memo(BatchEpisodeCard);
