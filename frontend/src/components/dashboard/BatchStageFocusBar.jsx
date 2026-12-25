import React from 'react';
import {
  X, Play, Plus, Square, RotateCcw, Wrench, FileText, Mic, Zap, VolumeX, Sparkles, Layers, CheckSquare, Square as EmptySquare, Loader2,
} from 'lucide-react';
import { useDubbingFeature } from '../../features/dubbing-runner/useDubbingFeature';
import {
  checkEpisodeHasScript,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasCompactReady,
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
} from './geminiRouteHelpers';
import {
  normalizeBatchStageKey,
  isEpisodeDoneForBatchStage,
  resolveStageActionTargets,
  buildStageRedoConfirmDialog,
  partitionTranslateFallbackTargets,
  runPendingScriptGroups,
} from '../../features/gemini-route/utils/batchStageSelection';

export const STAGE_FOCUS_META = {
  all: {
    label: 'ធ្វើទាំងអស់',
    shortLabel: 'ធ្វើទាំងអស់',
    accent: '#818CF8',
    tint: 'rgba(129, 140, 248, 0.16)',
    border: 'rgba(129, 140, 248, 0.45)',
    Icon: Layers,
  },
  translate: {
    label: '1. Script ខ្មែរ',
    shortLabel: '1. Script',
    accent: '#38BDF8',
    tint: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.42)',
    Icon: FileText,
  },
  compact: {
    label: '✨ ខ្លីចំអត្ថន័យ',
    shortLabel: 'Auto Compact',
    accent: '#C084FC',
    tint: 'rgba(168, 85, 247, 0.14)',
    border: 'rgba(168, 85, 247, 0.42)',
    Icon: Sparkles,
  },
  tts: {
    label: '2. សំឡេង AI',
    shortLabel: '2. សំឡេង AI',
    accent: '#F472B6',
    tint: 'rgba(244, 114, 182, 0.14)',
    border: 'rgba(244, 114, 182, 0.42)',
    Icon: Mic,
  },
  autofit: {
    label: '3. Auto-Fit Speed',
    shortLabel: '3. Auto-Fit',
    accent: '#FBBF24',
    tint: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.42)',
    Icon: Zap,
  },
  demucs: {
    label: '4. Clean BGM',
    shortLabel: '4. Clean BGM',
    accent: '#34D399',
    tint: 'rgba(16, 185, 129, 0.14)',
    border: 'rgba(16, 185, 129, 0.42)',
    Icon: VolumeX,
  },
};

const SEPARATION_PRESET_OPTIONS = [
  {
    id: 'turbo',
    label: 'Demucs Turbo',
    title: 'Demucs Turbo Multi-Core (លឿនជាងមុន 3x–4x លើ CPU, ភ្លេង BGM ច្បាស់ល្អ)',
    activeBg: 'rgba(16, 185, 129, 0.22)',
    activeBorder: 'rgba(16, 185, 129, 0.55)',
    activeColor: '#6EE7B7',
  },
  {
    id: 'ffmpeg_fast',
    label: 'FFmpeg Fast',
    title: 'FFmpeg Instant Clean BGM (~5–10s, កាត់សំឡេងនិយាយកណ្តាល + រក្សាភ្លេង/បាស លឿនបំផុត)',
    activeBg: 'rgba(245, 158, 11, 0.22)',
    activeBorder: 'rgba(245, 158, 11, 0.55)',
    activeColor: '#FCD34D',
  },
  {
    id: 'fight_sfx',
    label: 'Fight SFX',
    title: 'ទុកតែសំឡេងវាយគ្នា/បុក/ផ្ទុះ (Demucs 4-Stem Drums+Bass) កាត់ភ្លេងចិនដើមចេញ ការពារ Copyright',
    activeBg: 'rgba(244, 63, 94, 0.22)',
    activeBorder: 'rgba(244, 63, 94, 0.55)',
    activeColor: '#FDA4AF',
  },
];

export function checkEpisodeDoneForStage(
  ep,
  stageKey,
  ctx = {}
) {
  if (stageKey === 'compact') {
    return Boolean(checkEpisodeHasCompactReady(ep));
  }
  return isEpisodeDoneForBatchStage(ep, stageKey, ctx);
}

const TAB_BASE_STYLE = {
  height: 26,
  padding: '0 10px',
  borderRadius: 'var(--radius-xs)',
  fontSize: '11.5px',
  fontWeight: 700,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  whiteSpace: 'nowrap',
  transition: 'var(--transition-fast)',
};

const ACTION_BTN_STYLE = {
  height: 26,
  padding: '0 10px',
  borderRadius: 'var(--radius-xs)',
  fontSize: '11.5px',
  fontWeight: 700,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  whiteSpace: 'nowrap',
  transition: 'var(--transition-fast)',
};

const STOP_BTN_STYLE = {
  ...ACTION_BTN_STYLE,
  background: 'rgba(239, 68, 68, 0.18)',
  border: '1px solid rgba(239, 68, 68, 0.45)',
  color: '#FCA5A5',
};

function buildRedoButtonStyle(disabled) {
  return {
    ...ACTION_BTN_STYLE,
    background: disabled ? 'var(--bg-secondary-panel)' : 'var(--bg-elevated-panel)',
    border: disabled ? '1px solid var(--border-subtle)' : '1px solid rgba(248, 250, 252, 0.24)',
    color: disabled ? 'var(--text-dim)' : 'var(--text-primary)',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.5 : 1,
  };
}

function buildQuickSelectBtnStyle({ disabled, bg, border, color }) {
  return {
    ...TAB_BASE_STYLE,
    background: disabled ? 'var(--bg-secondary-panel)' : bg,
    border: `1px solid ${disabled ? 'var(--border-subtle)' : border}`,
    color: disabled ? 'var(--text-dim)' : color,
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.48 : 1,
  };
}

export default function BatchStageFocusBar({
  episodes = [],
  selectedEpIds = null,
  setupOptions = {},
  onPipelineModeChange = null,
  separationPreset = 'turbo',
  onSeparationPresetChange = null,
  cleanBgmMode = 'smart',
  onCleanBgmModeChange = null,
  cardStageView = 'all',
  stageStatusFilter = 'all',
  onChangeStageStatusFilter,
  stageSummary = { total: 0, done: 0, todo: 0 },
  stageCtx = null,
  isBatchExecutionActive = false,
  isActiveStageSelectionLocked = false,
  onSelectStageAllEpisodes,
  onSelectStageDoneEpisodes,
  onSelectStageTodoEpisodes,
  onClearStageSelection,
  onSelectStageView,
  onExitStageFocus,
  onBeforeStageRedo = null,
  openStudioDialog = null,
  genderScan = null,
  scanSubtitleOnly = null,
}) {
  const activeDemucsPreset = separationPreset || 'turbo';
  const activeCleanBgmMode = activeDemucsPreset === 'fight_sfx'
    ? 'full'
    : (cleanBgmMode || setupOptions?.cleanBgmMode || 'smart');
  const normalizedStage = normalizeBatchStageKey(cardStageView);
  const feature = useDubbingFeature(episodes, null, { separationPreset: activeDemucsPreset, cleanBgmMode: activeCleanBgmMode }) || {};
  const {
    runnerStates = {},
    runSequentialStep = () => {},
    stopStep = () => {},
    stats = {},
  } = feature;

  const effectiveStageCtx = React.useMemo(
    () => ({
      ...(stageCtx || {}),
      separationPreset: activeDemucsPreset,
      cleanBgmMode: activeCleanBgmMode,
    }),
    [stageCtx, activeDemucsPreset, activeCleanBgmMode]
  );

  const effectiveSetupOptions = React.useMemo(
    () => ({ ...setupOptions, separationPreset: activeDemucsPreset, cleanBgmMode: activeCleanBgmMode }),
    [setupOptions, activeDemucsPreset, activeCleanBgmMode]
  );

  // Unified target planner across ALL 5 tabs ('all', 'translate', 'tts', 'autofit', 'demucs') + 'compact'
  const actionTargets = React.useMemo(
    () =>
      resolveStageActionTargets({
        episodes,
        stageKey: normalizedStage,
        selectedEpIds: selectedEpIds || new Set(),
        ctx: effectiveStageCtx,
      }),
    [episodes, normalizedStage, selectedEpIds, effectiveStageCtx]
  );

  // Selected eligible episodes for Redo (NEVER skips already-done episodes, NEVER silently falls back when 0 selected)
  const effectiveTargetEpisodes = actionTargets.redoTargets;
  const redoCount = effectiveTargetEpisodes.length;
  const selectionLocked = isActiveStageSelectionLocked;
  const redoDisabled = !actionTargets.canRedo || selectionLocked;

  const brokenTextCount = React.useMemo(() => {
    const scope = actionTargets.hasSelection ? actionTargets.selectedEpisodes : episodes;
    return scope.reduce((sum, ep) => {
      if (isEpisodeOcrOnlyPending(ep)) return sum;
      return sum + (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0);
    }, 0);
  }, [actionTargets.hasSelection, actionTargets.selectedEpisodes, episodes]);

  const meta = STAGE_FOCUS_META[normalizedStage] || STAGE_FOCUS_META.all;
  const runnerStepKey = actionTargets.runnerStep;
  const activeStepRunnerState = runnerStates?.[runnerStepKey] || {};
  const isAllRunning = runnerStates?.all3?.status === 'running';
  const isTranslateRunning = runnerStates?.translate?.status === 'running';
  const isRepairRunning = runnerStates?.repair?.status === 'running';
  const isCompactRunning = runnerStates?.compact?.status === 'running';
  const isVoiceRunning = runnerStates?.voice?.status === 'running';
  const isAutoFitRunning = runnerStates?.autofit?.status === 'running';
  const isCleanBgmRunning = runnerStates?.clean_bgm?.status === 'running';
  const isScanningGender = Boolean(genderScan?.isScanningGender);
  const genderScanProgress = genderScan?.genderScanProgress || null;
  const scriptedScopeCount = React.useMemo(() => {
    const scope = actionTargets.hasSelection ? actionTargets.selectedEpisodes : episodes;
    return scope.filter((ep) => checkEpisodeHasScript(ep)).length;
  }, [actionTargets.hasSelection, actionTargets.selectedEpisodes, episodes]);
  const showGenderScanControl = Boolean(
    genderScan && (isScanningGender || normalizedStage === 'tts' || normalizedStage === 'translate' || normalizedStage === 'all')
  );

  const isScanOnlyRunning = Boolean(scanSubtitleOnly?.isScanning);
  const scanOnlySelectedCount = Number(scanSubtitleOnly?.selectedCount ?? actionTargets.selectedCount ?? 0);
  const scanOnlyPendingCount = scanSubtitleOnly?.pendingCount != null
    ? Math.max(0, Number(scanSubtitleOnly.pendingCount))
    : scanOnlySelectedCount;
  const scanOnlySkippedCount = Number(scanSubtitleOnly?.skippedCount ?? 0);
  const scanOnlyActiveIds = Array.isArray(scanSubtitleOnly?.activeEpIds)
    ? scanSubtitleOnly.activeEpIds
    : [];
  const scanOnlyCurrentEpLabel = (() => {
    if (scanOnlyActiveIds.length > 0) {
      const epById = new Map(episodes.map((ep) => [ep.id, ep]));
      const labels = scanOnlyActiveIds.map((id) => {
        const ep = epById.get(id);
        if (ep?.episodeNumber != null) {
          return `EP${String(ep.episodeNumber).padStart(3, '0')}`;
        }
        return String(id);
      });
      if (labels.length <= 2) return labels.join(', ');
      return `${labels[0]}, ${labels[1]} (+${labels.length - 2})`;
    }
    return scanSubtitleOnly?.currentEpNumber
      ? `EP${String(scanSubtitleOnly.currentEpNumber).padStart(3, '0')}`
      : '';
  })();

  const isOcrOnlyModeSelected = effectiveSetupOptions.pipelineMode === 'ocr_only';

  const renderScanSubtitleOnlyControls = () => {
    if (!scanSubtitleOnly) return null;
    const scanDisabled = scanOnlyPendingCount === 0 || isScanOnlyRunning;
    return isScanOnlyRunning ? (
      <div
        data-testid="batch-scan-subtitle-only-progress"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
      >
        <span
          style={{
            ...ACTION_BTN_STYLE,
            cursor: 'default',
            background: 'rgba(20, 184, 166, 0.18)',
            border: '1px solid rgba(45, 212, 191, 0.5)',
            color: '#99F6E4',
            fontFamily: 'var(--font-mono)',
            fontVariantNumeric: 'tabular-nums',
          }}
          title="កំពុងស្កេន Subtitle ចិនតែប៉ុណ្ណោះ (មិនប្រើ Translate API ទេ)"
        >
          <Loader2 size={11} className="animate-spin" color="#2DD4BF" />
          <span>
            Scan Only: {scanSubtitleOnly.doneCount || 0}/{scanSubtitleOnly.totalCount || 0}
            {scanOnlyCurrentEpLabel ? ` · ${scanOnlyCurrentEpLabel}` : ''}
          </span>
        </span>
        <button
          type="button"
          data-testid="top-btn-stop-scan-subtitle-only"
          onClick={() => scanSubtitleOnly.stopScan?.()}
          style={STOP_BTN_STYLE}
          title="បញ្ឈប់ការស្កេន Subtitle (ភាគដែលស្កេនរួចត្រូវរក្សាទុកដដែល)"
        >
          <Square size={10} fill="currentColor" />
          <span>បញ្ឈប់ (Stop)</span>
        </button>
      </div>
    ) : (
      <button
        type="button"
        data-testid="top-btn-scan-subtitle-only"
        data-last-used={isOcrOnlyModeSelected ? 'true' : 'false'}
        disabled={scanDisabled}
        onClick={() => scanSubtitleOnly.startScan?.()}
        style={{
          ...ACTION_BTN_STYLE,
          background: scanDisabled
            ? 'var(--bg-secondary-panel)'
            : isOcrOnlyModeSelected
              ? 'rgba(20, 184, 166, 0.30)'
              : 'rgba(20, 184, 166, 0.18)',
          border: scanDisabled
            ? '1px solid var(--border-subtle)'
            : isOcrOnlyModeSelected
              ? '1.5px solid rgba(45, 212, 191, 0.9)'
              : '1px solid rgba(45, 212, 191, 0.55)',
          color: scanDisabled ? 'var(--text-dim)' : (isOcrOnlyModeSelected ? '#CCFBF1' : '#99F6E4'),
          boxShadow: !scanDisabled && isOcrOnlyModeSelected ? '0 0 0 1px rgba(45, 212, 191, 0.28)' : 'none',
          cursor: scanDisabled ? 'not-allowed' : 'pointer',
          opacity: scanDisabled ? 0.5 : 1,
        }}
        title={
          scanOnlySelectedCount === 0
            ? 'សូមជ្រើសរើសភាគយ៉ាងតិច ១ ជាមុនសិន ដើម្បីស្កេន Subtitle តែប៉ុណ្ណោះ'
            : scanOnlyPendingCount === 0
              ? `ភាគទាំង ${scanOnlySelectedCount} ដែលបានជ្រើសមាន Subtitle ចិន (.zh.srt) រួចរាល់អស់ហើយ — មិនចាំបាច់ស្កេនឡើងវិញទេ`
              : scanOnlySkippedCount > 0
                ? `ស្កេនយក Subtitle ចិន (.zh.srt) លើ ${scanOnlyPendingCount} ភាគដែលមិនទាន់មាន (រំលង ${scanOnlySkippedCount} ភាគដែលមាន .zh.srt រួចហើយ / 0 Gemini Translation API)`
                : `ស្កេនយក Subtitle ចិន (.zh.srt) តែប៉ុណ្ណោះលើ ${scanOnlyPendingCount} ភាគដែលបានជ្រើស (មិនបកប្រែខ្មែរ / 0 Gemini Translation API / មិនប៉ះ Script ខ្មែរដែលមានស្រាប់)`
        }
      >
        <FileText size={10} color={scanDisabled ? 'var(--text-dim)' : '#2DD4BF'} />
        <span>
          {scanOnlyPendingCount > 0
            ? `ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only) (${scanOnlyPendingCount})`
            : 'ស្កេន Subtitle តែប៉ុណ្ណោះ (Scan Only)'}
        </span>
      </button>
    );
  };

  const triggerSequentialWithDialogFallback = async (stepKey, targetEps, opts) => {
    const res = await runSequentialStep(stepKey, targetEps, opts).catch((err) => ({
      success: false,
      failed: true,
      error: err?.message || 'Cannot start 1-by-1 runner',
    }));
    if (res?.failed && res?.error && typeof openStudioDialog === 'function') {
      await openStudioDialog({
        showCancel: false,
        variant: 'danger',
        badge: 'RUN 1-BY-1 ERROR',
        title: 'មិនអាចដំណើរការ Run 1-by-1 បានទេ',
        message: String(res.error),
        confirmLabel: 'យល់ព្រម',
      });
    }
    return res;
  };

  const confirmStageRedo = async () => {
    if (redoDisabled || effectiveTargetEpisodes.length === 0) return false;
    if (typeof openStudioDialog !== 'function') return true;
    const dialogCfg = buildStageRedoConfirmDialog(actionTargets, {
      pipelineMode: setupOptions?.pipelineMode || 'standard',
      separationPreset: activeDemucsPreset,
    });
    if (!dialogCfg) return false;
    return Boolean(await openStudioDialog(dialogCfg));
  };

  const redoDisabledTitle = selectionLocked
    ? 'ជំហាននេះកំពុងដំណើរការ — សូមរង់ចាំឱ្យចប់សិន'
    : (actionTargets.selectedCount === 0
      ? 'សូមជ្រើសរើសភាគ (ទាំងអស់ ឬ បានធ្វើ) ជាមុនសិន ដើម្បីចុច ធ្វើឡើងវិញ'
      : (normalizedStage === 'autofit'
        ? 'ភាគដែលបានជ្រើសមិនទាន់មានសំឡេង AI សម្រាប់ Auto-Fit ទេ'
        : 'ភាគដែលបានជ្រើសមិនទាន់មាន Script សម្រាប់ដំណើរការជំហាននេះទេ'));

  const redoLabel = redoCount > 0 ? `ធ្វើឡើងវិញ (${redoCount})` : 'ធ្វើឡើងវិញ';
  const selectedCount = actionTargets.selectedCount;
  const totalCount = Number(stageSummary.total ?? episodes.length) || 0;
  const doneCount = Number(stageSummary.done ?? 0) || 0;
  const todoCount = Number(stageSummary.todo ?? 0) || 0;
  const runPendingCount = normalizedStage === 'translate'
    ? (actionTargets.runUnscriptedTargets.length + actionTargets.runBrokenTextTargets.length)
    : actionTargets.runPendingTargets.length;
  const runPendingLabel = runPendingCount > 0 ? `Run 1-by-1 (${runPendingCount})` : 'Run 1-by-1';
  const runPendingCountTitle =
    `${runPendingCount} selected / ${todoCount} pending episodes (${actionTargets.seriesPendingTargets.length} eligible to run)`;

  const overviewSteps = [
    {
      key: 'translate',
      countText: `${(stats.ocrReadyCount ?? 0) > 0 ? (stats.stage1DoneCount ?? stats.scriptedCount ?? 0) : (stats.scriptedCount ?? 0)}/${stats.total ?? episodes.length}`,
      extraBadge: (stats.ocrReadyCount ?? 0) > 0 ? `SRT ${stats.ocrReadyCount}` : null,
    },
    { key: 'compact', countText: `${stats.compactCount ?? 0}/${stats.scriptedCount || stats.total || episodes.length}` },
    { key: 'tts', countText: `${stats.voicedCount ?? 0}/${stats.total ?? episodes.length}` },
    { key: 'autofit', countText: `${stats.autofitCount ?? 0}/${stats.anyVoicedCount || stats.voicedCount || stats.total || episodes.length}` },
    { key: 'demucs', countText: `${stats.cleanBgmCount ?? 0}/${stats.total ?? episodes.length}` },
  ];

  const handleRunAllPending = async () => {
    const pendingInScope = actionTargets.runPendingTargets;
    if (pendingInScope.length === 0) {
      const unfinishedSeries = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedSeries.length > 0;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : 'ALL STEPS READY',
          title: hasUnfinished
            ? `${selectedCount} ភាគដែលបានជ្រើសបានបញ្ចប់គ្រប់ជំហានរួចរាល់`
            : 'គ្រប់ភាគទាំងអស់បានបញ្ចប់គ្រប់ជំហានរួចរាល់ 100% ហើយ',
          message: hasUnfinished
            ? `សរុប ${totalCount} ភាគ៖ ${doneCount} ភាគបានធ្វើរួច និង ${todoCount} ភាគមិនទាន់ធ្វើ។ តើចង់រត់លើ ${unfinishedSeries.length} ភាគដែលមិនទាន់ធ្វើទេ?`
            : `គ្រប់ភាគទាំងអស់ (${totalCount} ភាគ) បានបញ្ចប់រួចរាល់ 100% ហើយ។ ប្រសិនបើអ្នកចង់ដំណើរការឡើងវិញ សូមជ្រើស ទាំងអស់ ឬ បានធ្វើ រួចចុច "ធ្វើឡើងវិញ"។`,
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedSeries.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          triggerSequentialWithDialogFallback('all3', unfinishedSeries, effectiveSetupOptions);
        }
      }
      return;
    }
    triggerSequentialWithDialogFallback('all3', pendingInScope, effectiveSetupOptions);
  };

  const handleRedoAll = async () => {
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('all3', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('all3', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        forceRegen: true,
        confirmed: true,
        overwriteEditedClips: true,
        requireExplicitTargets: true,
      });
    }
  };

  const handleRunTranslatePending = async (modeOverride = null) => {
    const resolvedMode = modeOverride || effectiveSetupOptions.pipelineMode || 'standard';
    if (modeOverride && typeof onPipelineModeChange === 'function') {
      onPipelineModeChange(modeOverride);
    }
    const runOpts = {
      ...effectiveSetupOptions,
      pipelineMode: resolvedMode,
      generationMode: resolvedMode,
      ocrOnly: resolvedMode === 'ocr_only',
    };
    const unscripted = actionTargets.runUnscriptedTargets;
    const broken = actionTargets.runBrokenTextTargets;
    const scopeEps = actionTargets.hasSelection ? actionTargets.selectedEpisodes : episodes;
    const ocrReadyInTarget = scopeEps.filter((ep) => isEpisodeOcrOnlyPending(ep));

    if (unscripted.length === 0 && broken.length === 0) {
      const unfinishedSeries = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedSeries.length > 0 && actionTargets.hasSelection;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : (ocrReadyInTarget.length > 0 ? 'SRT READY' : 'SCRIPT READY'),
          title: hasUnfinished
            ? `${selectedCount} ភាគដែលបានជ្រើសមាន Script រួចរាល់`
            : (ocrReadyInTarget.length > 0
              ? 'គ្រប់ភាគដែលបានជ្រើសមាន Subtitle ចិន (.SRT) រួចរាល់ហើយ'
              : 'គ្រប់ភាគដែលបានជ្រើសមាន Script រួចរាល់ 100% ហើយ'),
          message: hasUnfinished
            ? `នៅសល់ ${unfinishedSeries.length} ភាគមិនទាន់ធ្វើ។ តើចង់រត់លើភាគមិនទាន់ធ្វើទាំង ${unfinishedSeries.length} ភាគទេ?`
            : (ocrReadyInTarget.length > 0
              ? `ភាគដែលបានជ្រើស (${scopeEps.length} ភាគ) មាន .SRT / Script រួចរាល់អស់ហើយ (${ocrReadyInTarget.length} ភាគមាន SRT ចិនរួចរាល់)។ ចុច Download .SRT / Import .SRT លើភាគនីមួយៗ ឬចុច "ធ្វើឡើងវិញ" បើចង់ចាប់ .SRT ថ្មី។`
              : `ភាគដែលបានជ្រើស (${scopeEps.length} ភាគ) មាន Script រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បកប្រែថ្មីពីដើមឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ" (Re-Translate)។`),
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedSeries.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          const { unscripted: fallbackUnscripted, brokenText } = partitionTranslateFallbackTargets(unfinishedSeries);
          await runPendingScriptGroups(fallbackUnscripted, brokenText, runOpts, triggerSequentialWithDialogFallback);
        }
      }
      return;
    }

    await runPendingScriptGroups(unscripted, broken, runOpts, triggerSequentialWithDialogFallback);
  };

  const handleRedoTranslate = async () => {
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('translate', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('translate', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        confirmed: true,
        overwriteEditedClips: true,
        requireExplicitTargets: true,
      });
    }
  };

  const handleFillMissingTranslate = async () => {
    if (redoDisabled || effectiveTargetEpisodes.length === 0) return;
    if (typeof openStudioDialog === 'function') {
      const confirmed = await openStudioDialog({
        variant: 'info',
        badge: 'FILL MISSING + AUTO-DEDUP',
        title: `បំពេញកន្លែងបាត់លើ ${redoCount} ភាគ?`,
        message: `នឹងស្កេនរកឃ្លាដែលបាត់លើទាំង ${redoCount} ភាគដែលបានជ្រើស — រក្សា Script ចាស់ + សំឡេង TTS ចាស់ទុកដដែល (មិនសរសេរជាន់) បន្ថែមតែឃ្លាដែលបាត់ និងលុបឃ្លាស្ទួនស្វ័យប្រវត្តិ (ពាក្យដូចគ្នា ឬន័យដូចគ្នា)។`,
        confirmLabel: `បំពេញកន្លែងបាត់ (${redoCount} ភាគ)`,
        cancelLabel: 'បោះបង់',
      });
      if (!confirmed) return;
    }
    triggerSequentialWithDialogFallback('translate', effectiveTargetEpisodes, {
      ...effectiveSetupOptions,
      fillMissing: true,
      autoDeduplicate: true,
      force: false,
      requireExplicitTargets: true,
    });
  };

  const handleRunTtsPending = async () => {
    const todoInTarget = actionTargets.runPendingTargets;
    if (todoInTarget.length === 0) {
      const unfinishedEpisodes = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedEpisodes.length > 0;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : 'AI VOICE READY',
          title: hasUnfinished
            ? (actionTargets.hasSelection
              ? `${selectedCount} ភាគដែលបានជ្រើសមានសំឡេងរួចរាល់`
              : 'មិនទាន់បានជ្រើសរើសភាគសម្រាប់បង្កើតសំឡេង AI')
            : 'គ្រប់ភាគទាំងអស់មានសំឡេង AI រួចរាល់ 100% ហើយ',
          message: hasUnfinished
            ? `សរុប ${totalCount} ភាគ៖ ${doneCount} ភាគមានសំឡេង AI រួចរាល់ និង ${todoCount} ភាគនៅសល់មិនទាន់ធ្វើ។ តើចង់រត់លើភាគដែលនៅសល់ទាំង ${unfinishedEpisodes.length} ភាគទេ?`
            : `សរុប ${totalCount} ភាគ៖ ${doneCount} ភាគមានសំឡេង AI រួចរាល់ និង ${todoCount} ភាគនៅសល់មិនទាន់ធ្វើ។ មិនចាំបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បង្កើតសំឡេងឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ" (Re-Voice)។`,
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedEpisodes.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          triggerSequentialWithDialogFallback('voice', unfinishedEpisodes, effectiveSetupOptions);
        }
      }
      return;
    }
    triggerSequentialWithDialogFallback('voice', todoInTarget, effectiveSetupOptions);
  };

  const handleRedoTts = async () => {
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('voice', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('voice', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        forceRegen: true,
        requireExplicitTargets: true,
      });
    }
  };

  const handleRunAutoFitPending = async () => {
    const scopeEps = actionTargets.hasSelection ? actionTargets.selectedEpisodes : episodes;
    const voicedTargets = scopeEps.filter((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep));
    const todoInTarget = actionTargets.runPendingTargets;
    if (voicedTargets.length === 0) {
      if (typeof openStudioDialog === 'function') {
        await openStudioDialog({
          showCancel: false,
          variant: 'info',
          badge: 'NO VOICE AUDIO',
          title: 'មិនទាន់មានភាគដែលមានសំឡេង AI សម្រាប់ Auto-Fit ទេ',
          message: 'សូមបង្កើតសំឡេង AI (Step 2) ជាមុនសិន មុនពេលរត់ Auto-Fit Speed។',
          confirmLabel: 'យល់ព្រម',
        });
      }
      return;
    }
    if (todoInTarget.length === 0) {
      const unfinishedEpisodes = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedEpisodes.length > 0 && actionTargets.hasSelection;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : 'AUTO-FIT READY',
          title: hasUnfinished
            ? `${selectedCount} ភាគដែលបានជ្រើសបាន Auto-Fit រួចរាល់`
            : 'គ្រប់ភាគទាំងអស់បាន Auto-Fit Speed រួចរាល់ 100% ហើយ',
          message: hasUnfinished
            ? `នៅសល់ ${unfinishedEpisodes.length} ភាគមិនទាន់ Auto-Fit។ តើចង់រត់លើភាគមិនទាន់ធ្វើទាំង ${unfinishedEpisodes.length} ភាគទេ?`
            : `គ្រប់ភាគដែលមានសំឡេង (${voicedTargets.length} ភាគ) បាន Auto-Fit Speed រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់ Auto-Fit ឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ"។`,
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedEpisodes.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          triggerSequentialWithDialogFallback('autofit', unfinishedEpisodes, effectiveSetupOptions);
        }
      }
      return;
    }
    triggerSequentialWithDialogFallback('autofit', todoInTarget, effectiveSetupOptions);
  };

  const handleRedoAutoFit = async () => {
    if (effectiveTargetEpisodes.length === 0) {
      if (typeof openStudioDialog === 'function') {
        await openStudioDialog({
          showCancel: false,
          variant: 'info',
          badge: 'NO VOICE AUDIO',
          title: 'មិនទាន់មានភាគដែលមានសំឡេង AI សម្រាប់ Auto-Fit ទេ',
          message: 'សូមជ្រើសរើសភាគដែលមានសំឡេង AI (Step 2) ជាមុនសិន។',
          confirmLabel: 'យល់ព្រម',
        });
      }
      return;
    }
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('autofit', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('autofit', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        requireExplicitTargets: true,
      });
    }
  };

  const handleRunDemucsPending = async () => {
    const todoInTarget = actionTargets.runPendingTargets;
    if (todoInTarget.length === 0) {
      const unfinishedEpisodes = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedEpisodes.length > 0 && actionTargets.hasSelection;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : 'CLEAN BGM READY',
          title: hasUnfinished
            ? `${selectedCount} ភាគដែលបានជ្រើសមាន Clean BGM រួចរាល់`
            : `គ្រប់ភាគទាំងអស់មាន Clean BGM (${activeDemucsPreset === 'fight_sfx' ? 'Fight SFX' : (activeDemucsPreset === 'ffmpeg_fast' ? 'FFmpeg Fast' : 'Turbo')}) រួចរាល់ 100% ហើយ`,
          message: hasUnfinished
            ? `នៅសល់ ${unfinishedEpisodes.length} ភាគមិនទាន់បំបែក Clean BGM (${activeDemucsPreset})។ តើចង់រត់លើភាគមិនទាន់ធ្វើទាំង ${unfinishedEpisodes.length} ភាគទេ?`
            : `គ្រប់ភាគទាំងអស់ (${totalCount} ភាគ) បានបំបែកសំឡេង (${activeDemucsPreset}) រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បំបែកឡើងវិញ សូមជ្រើស ទាំងអស់ ឬ បានធ្វើ រួចចុចប៊ូតុង "ធ្វើឡើងវិញ"។`,
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedEpisodes.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          triggerSequentialWithDialogFallback('clean_bgm', unfinishedEpisodes, effectiveSetupOptions);
        }
      }
      return;
    }
    triggerSequentialWithDialogFallback('clean_bgm', todoInTarget, effectiveSetupOptions);
  };

  const handleRedoDemucs = async () => {
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('clean_bgm', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('clean_bgm', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        requireExplicitTargets: true,
      });
    }
  };

  const handleRunCompactPending = async () => {
    const todoInTarget = actionTargets.runPendingTargets;
    if (todoInTarget.length === 0) {
      const unfinishedEpisodes = actionTargets.seriesPendingTargets;
      if (typeof openStudioDialog === 'function') {
        const hasUnfinished = unfinishedEpisodes.length > 0;
        const confirmed = await openStudioDialog({
          showCancel: hasUnfinished,
          variant: hasUnfinished ? 'warning' : 'info',
          badge: hasUnfinished ? 'EPISODES REMAIN' : 'COMPACT READY',
          title: hasUnfinished
            ? (actionTargets.hasSelection
              ? `${selectedCount} ភាគដែលបានជ្រើសបានបម្លែង Script ខ្លីរួចរាល់`
              : 'មិនទាន់បានជ្រើសរើសភាគសម្រាប់បម្លែង Script ខ្លី')
            : 'គ្រប់ភាគទាំងអស់បានបម្លែង Script ខ្លីរួចរាល់ 100% ហើយ',
          message: hasUnfinished
            ? `នៅសល់ ${unfinishedEpisodes.length} ភាគមិនទាន់បម្លែង Script ខ្លី។ តើចង់រត់លើភាគមិនទាន់ធ្វើទាំង ${unfinishedEpisodes.length} ភាគទេ?`
            : `គ្រប់ភាគទាំងអស់ (${totalCount} ភាគ) បានបម្លែង Script ខ្លីរួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បម្លែងឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ"។`,
          confirmLabel: hasUnfinished ? `រត់ភាគមិនទាន់ធ្វើ (${unfinishedEpisodes.length})` : 'យល់ព្រម',
          cancelLabel: 'បោះបង់',
        });
        if (confirmed && hasUnfinished) {
          triggerSequentialWithDialogFallback('compact', unfinishedEpisodes, effectiveSetupOptions);
        }
      }
      return;
    }
    triggerSequentialWithDialogFallback('compact', todoInTarget, effectiveSetupOptions);
  };

  const handleRedoCompact = async () => {
    if (await confirmStageRedo()) {
      onBeforeStageRedo?.('compact', effectiveTargetEpisodes.map((ep) => ep.id));
      triggerSequentialWithDialogFallback('compact', effectiveTargetEpisodes, {
        ...effectiveSetupOptions,
        force: true,
        requireExplicitTargets: true,
      });
    }
  };

  const renderActiveStageRunningBadge = (stepKey, accentColor) => {
    const state = runnerStates?.[stepKey] || {};
    const total = Number(state.totalEps) || 0;
    const activeCount = Array.isArray(state.activeEpIds) ? state.activeEpIds.length : 0;
    const completedCount = Array.isArray(state.completedEpIds) ? state.completedEpIds.length : 0;
    const curIdx = Number(state.currentEpIndex) || (activeCount > 0 ? Math.min(total || 1, completedCount + 1) : 1);
    const pct = Math.min(100, Math.max(0, Number(state.progress) || 0));
    const countLabel = total > 0 ? `${curIdx}/${total}` : (activeCount > 0 ? `${activeCount}` : '...');
    return (
      <span
        data-testid="top-stage-running-progress"
        style={{
          ...ACTION_BTN_STYLE,
          cursor: 'default',
          background: 'rgba(15, 23, 42, 0.72)',
          border: `1px solid ${accentColor}`,
          color: accentColor,
          fontFamily: 'var(--font-mono)',
          fontVariantNumeric: 'tabular-nums',
        }}
        title={state.message || 'កំពុងដំណើរការ...'}
      >
        <Loader2 size={11} className="animate-spin" color={accentColor} />
        <span>
          កំពុងរត់ {countLabel}{pct > 0 ? ` · ${pct}%` : ''}
        </span>
      </span>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
      {/* Overview Mode ('all'): Quick jump strip to Steps 1..4 above the unified toolbar */}
      {normalizedStage === 'all' && (
        <div
          data-testid="stage-overview-nav-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 6,
            padding: '7px 10px',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--bg-primary-panel)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11.5px', fontWeight: 600, color: 'var(--text-dim)', whiteSpace: 'nowrap', marginRight: 2 }}>
              ជំហាន (ចុចដើម្បីមើល &amp; Run):
            </span>
            {overviewSteps.map(({ key, countText, extraBadge }) => {
              const m = STAGE_FOCUS_META[key];
              const StepIcon = m.Icon;
              return (
                <button
                  key={key}
                  type="button"
                  data-testid={`top-stage-tab-${key}`}
                  onClick={() => onSelectStageView?.(key)}
                  style={{
                    ...TAB_BASE_STYLE,
                    background: 'var(--bg-secondary-panel)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                  title={`បើកផ្ទាំង ${m.label}`}
                >
                  <StepIcon size={12} color={m.accent} />
                  <span>{m.shortLabel}</span>
                  <span style={{ fontFamily: 'var(--font-mono)', fontSize: '10.5px', color: 'var(--text-secondary)' }}>
                    {countText}
                  </span>
                  {extraBadge && (
                    <span style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: '10px',
                      fontWeight: 700,
                      padding: '1px 5px',
                      borderRadius: 4,
                      background: 'rgba(16, 185, 129, 0.16)',
                      color: '#6EE7B7',
                    }}>
                      {extraBadge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Unified Stage Filter + Selection + Run / Redo Toolbar (identical across ALL 5 tabs) */}
      <div
        data-testid="stage-focus-toolbar"
        data-active-stage-key={normalizedStage}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          padding: '8px 12px',
          borderRadius: 'var(--radius-sm)',
          background: 'var(--bg-primary-panel)',
          border: `1px solid ${meta.border}`,
          boxShadow: `inset 3px 0 0 ${meta.accent}`,
        }}
      >
        {/* Left: Stage Title + 3-Way Filter [ទាំងអស់ | បានធ្វើ | មិនទាន់ធ្វើ] + Run/Redo Actions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12.5px', fontWeight: 700, color: meta.accent, whiteSpace: 'nowrap' }}>
            {meta.label}
          </span>

          {/* Uniform 3-Way Filter Tabs (click filters AND syncs selection immediately) */}
          <div
            role="tablist"
            aria-label="Filter stage completion"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={stageStatusFilter === 'all'}
              data-testid="stage-filter-all"
              onClick={() => onChangeStageStatusFilter?.('all')}
              title="បង្ហាញ និងគ្រីសជ្រើសគ្រប់ភាគទាំងអស់ (រួមទាំងភាគបានធ្វើ — សម្រាប់ធ្វើឡើងវិញ)"
              style={{
                ...TAB_BASE_STYLE,
                background: stageStatusFilter === 'all' ? meta.tint : 'var(--bg-secondary-panel)',
                border: `1px solid ${stageStatusFilter === 'all' ? meta.border : 'var(--border-subtle)'}`,
                color: stageStatusFilter === 'all' ? meta.accent : 'var(--text-secondary)',
              }}
            >
              <span>ទាំងអស់ ({totalCount})</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={stageStatusFilter === 'done'}
              data-testid="stage-filter-done"
              onClick={() => onChangeStageStatusFilter?.('done')}
              title="បង្ហាញ និងគ្រីសជ្រើសតែភាគដែលបានធ្វើរួច (សម្រាប់ធ្វើឡើងវិញ)"
              style={{
                ...TAB_BASE_STYLE,
                background: stageStatusFilter === 'done' ? 'rgba(16, 185, 129, 0.16)' : 'var(--bg-secondary-panel)',
                border: `1px solid ${stageStatusFilter === 'done' ? 'rgba(16, 185, 129, 0.5)' : 'var(--border-subtle)'}`,
                color: stageStatusFilter === 'done' ? '#34D399' : 'var(--text-secondary)',
              }}
            >
              <span>បានធ្វើ ({doneCount})</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={stageStatusFilter === 'todo'}
              data-testid="stage-filter-todo"
              onClick={() => onChangeStageStatusFilter?.('todo')}
              title="បង្ហាញ និងគ្រីសជ្រើសតែភាគមិនទាន់ធ្វើ (មិនប៉ះភាគដែលធ្វើរួច)"
              style={{
                ...TAB_BASE_STYLE,
                background: stageStatusFilter === 'todo' ? 'rgba(245, 158, 11, 0.16)' : 'var(--bg-secondary-panel)',
                border: `1px solid ${stageStatusFilter === 'todo' ? 'rgba(245, 158, 11, 0.5)' : 'var(--border-subtle)'}`,
                color: stageStatusFilter === 'todo' ? '#FBBF24' : 'var(--text-secondary)',
              }}
            >
              <span>មិនទាន់ធ្វើ ({todoCount})</span>
            </button>

            {normalizedStage === 'translate' && ((stageSummary.ocrReady || 0) > 0 || setupOptions?.pipelineMode === 'ocr_only' || stageStatusFilter === 'ocr_ready') && (
              <button
                type="button"
                role="tab"
                aria-selected={stageStatusFilter === 'ocr_ready'}
                data-testid="stage-filter-ocr-ready"
                onClick={() => onChangeStageStatusFilter?.('ocr_ready')}
                style={{
                  ...TAB_BASE_STYLE,
                  background: stageStatusFilter === 'ocr_ready' ? 'rgba(16, 185, 129, 0.16)' : 'var(--bg-secondary-panel)',
                  border: `1px solid ${stageStatusFilter === 'ocr_ready' ? 'rgba(52, 211, 153, 0.55)' : 'var(--border-subtle)'}`,
                  color: stageStatusFilter === 'ocr_ready' ? '#6EE7B7' : 'var(--text-secondary)',
                }}
                title="ភាគដែលបានចាប់ Subtitle ចិន (.SRT) រួចរាល់ — អាច Download .SRT ឬ Import Khmer .SRT"
              >
                <span>SRT ចិន ({stageSummary.ocrReady || 0})</span>
              </button>
            )}
          </div>

          <span style={{ width: 1, height: 18, background: 'var(--border-subtle)', flexShrink: 0 }} />

          {/* Active Step Action Buttons (Run 1-by-1 Pending vs Redo Selected) */}
          <div
            data-testid="top-stage-actions"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}
          >
            {normalizedStage === 'all' && (
              isAllRunning ? (
                <>
                  {renderActiveStageRunningBadge('all3', '#C7D2FE')}
                  <button
                    type="button"
                    data-testid="top-btn-stop-all"
                    onClick={() => stopStep('all3')}
                    style={STOP_BTN_STYLE}
                  >
                    <Square size={10} fill="currentColor" />
                    <span>Stop</span>
                  </button>
                  {renderScanSubtitleOnlyControls()}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="top-btn-run-all"
                    onClick={handleRunAllPending}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: 'rgba(129, 140, 248, 0.18)',
                      border: '1px solid rgba(129, 140, 248, 0.45)',
                      color: '#C7D2FE',
                    }}
                    title={`${todoCount === 0 ? 'គ្រប់ភាគទាំងអស់បានបញ្ចប់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់គ្រប់ជំហានលើភាគមិនទាន់ធ្វើ (1-by-1)'} — ${runPendingCountTitle}`}
                  >
                    <Play size={10} fill="currentColor" />
                    <span>{runPendingLabel}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-reall"
                    disabled={redoDisabled}
                    onClick={handleRedoAll}
                    style={buildRedoButtonStyle(redoDisabled)}
                    title={redoDisabled ? redoDisabledTitle : `ធ្វើឡើងវិញទាំងអស់ (Force) លើ ${redoCount} ភាគដែលបានជ្រើស`}
                  >
                    <RotateCcw size={10} />
                    <span>{redoLabel}</span>
                  </button>
                  {renderScanSubtitleOnlyControls()}
                </>
              )
            )}

            {normalizedStage === 'translate' && (
              (isTranslateRunning || isRepairRunning) ? (
                <>
                  {renderActiveStageRunningBadge(isRepairRunning ? 'repair' : 'translate', isRepairRunning ? '#FDE68A' : '#7DD3FC')}
                  <button
                    type="button"
                    data-testid={isRepairRunning ? 'top-btn-stop-repair' : 'top-btn-stop-translate'}
                    onClick={() => stopStep(isRepairRunning ? 'repair' : 'translate')}
                    style={STOP_BTN_STYLE}
                  >
                    <Square size={10} fill="currentColor" />
                    <span>{isRepairRunning ? 'Stop Repair' : 'Stop'}</span>
                  </button>
                  {renderScanSubtitleOnlyControls()}
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="top-btn-script-full"
                    data-last-used={effectiveSetupOptions.pipelineMode === 'standard' ? 'true' : 'false'}
                    onClick={() => handleRunTranslatePending('standard')}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: effectiveSetupOptions.pipelineMode === 'standard' ? 'rgba(168, 85, 247, 0.28)' : 'rgba(168, 85, 247, 0.10)',
                      border: effectiveSetupOptions.pipelineMode === 'standard' ? '1.5px solid rgba(192, 132, 252, 0.85)' : '1px solid rgba(168, 85, 247, 0.35)',
                      color: effectiveSetupOptions.pipelineMode === 'standard' ? '#F3E8FF' : '#C4B5FD',
                      boxShadow: effectiveSetupOptions.pipelineMode === 'standard' ? '0 0 0 1px rgba(192, 132, 252, 0.25)' : 'none',
                      opacity: isOcrOnlyModeSelected ? 0.72 : 1,
                    }}
                    title={`Script Full: 1) OCR Subtitle 2) ASR 3) Speaker ID 4) Acoustic → បកប្រែខ្មែរ — ${runPendingCountTitle}${isOcrOnlyModeSelected ? ' (Override .SRT Only — នឹងបកប្រែខ្មែរ)' : ''}`}
                  >
                    <Layers size={10} />
                    <span>{runPendingCount > 0 ? `Script Full (${runPendingCount})` : 'Script Full'}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-script-fast"
                    data-last-used={effectiveSetupOptions.pipelineMode === 'fast_ocr' ? 'true' : 'false'}
                    onClick={() => handleRunTranslatePending('fast_ocr')}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: effectiveSetupOptions.pipelineMode === 'fast_ocr' ? 'rgba(234, 179, 8, 0.26)' : 'rgba(234, 179, 8, 0.09)',
                      border: effectiveSetupOptions.pipelineMode === 'fast_ocr' ? '1.5px solid rgba(250, 204, 21, 0.85)' : '1px solid rgba(234, 179, 8, 0.35)',
                      color: effectiveSetupOptions.pipelineMode === 'fast_ocr' ? '#FEF9C3' : '#FDE047',
                      boxShadow: effectiveSetupOptions.pipelineMode === 'fast_ocr' ? '0 0 0 1px rgba(250, 204, 21, 0.25)' : 'none',
                      opacity: isOcrOnlyModeSelected ? 0.72 : 1,
                    }}
                    title={`Script Fast: OCR Subtitle + ASR timing + Voice pitch → បកប្រែខ្មែរ — ${runPendingCountTitle}${isOcrOnlyModeSelected ? ' (Override .SRT Only — នឹងបកប្រែខ្មែរ)' : ''}`}
                  >
                    <Zap size={10} />
                    <span>{runPendingCount > 0 ? `Script Fast (${runPendingCount})` : 'Script Fast'}</span>
                  </button>
                  {renderScanSubtitleOnlyControls()}
                  <button
                    type="button"
                    data-testid="top-btn-fill-missing-script"
                    disabled={redoDisabled}
                    onClick={handleFillMissingTranslate}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: redoDisabled ? 'var(--bg-secondary-panel)' : 'rgba(16, 185, 129, 0.16)',
                      border: redoDisabled ? '1px solid var(--border-subtle)' : '1px solid rgba(16, 185, 129, 0.48)',
                      color: redoDisabled ? 'var(--text-dim)' : '#6EE7B7',
                      cursor: redoDisabled ? 'not-allowed' : 'pointer',
                      opacity: redoDisabled ? 0.5 : 1,
                    }}
                    title={
                      redoDisabled
                        ? (isBatchExecutionActive
                          ? 'កំពុងដំណើរការ Batch — សូមរង់ចាំឱ្យចប់សិន'
                          : 'សូមជ្រើសរើសភាគ (ទាំងអស់ ឬ បានធ្វើ) ជាមុនសិន ដើម្បីចុច បំពេញកន្លែងបាត់')
                        : `បំពេញកន្លែងបាត់ + រក្សា Script ចាស់ + លុបឃ្លាស្ទួនស្វ័យប្រវត្តិ លើ ${redoCount} ភាគដែលបានជ្រើស (មិនសរសេរជាន់ Script ចាស់)`
                    }
                  >
                    <Plus size={11} />
                    <span>{redoCount > 0 ? `បំពេញកន្លែងបាត់ (${redoCount})` : 'បំពេញកន្លែងបាត់'}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-retranslate"
                    disabled={redoDisabled}
                    onClick={handleRedoTranslate}
                    style={buildRedoButtonStyle(redoDisabled)}
                    title={redoDisabled ? redoDisabledTitle : `បកប្រែ Script ឡើងវិញ (Force) លើ ${redoCount} ភាគដែលបានជ្រើស`}
                  >
                    <RotateCcw size={10} />
                    <span>{redoLabel}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-repair-text"
                    onClick={async () => {
                      const brokenTextEps = actionTargets.runBrokenTextTargets;
                      if (brokenTextEps.length === 0) {
                        if (typeof openStudioDialog === 'function') {
                          await openStudioDialog({
                            showCancel: false,
                            variant: 'info',
                            badge: 'REPAIR',
                            title: 'គ្មានឃ្លាអក្សរខូចទេ',
                            message: 'គ្រប់ភាគដែលបានជ្រើសមានអត្ថបទខ្មែរត្រឹមត្រូវ 100% ហើយ។',
                            confirmLabel: 'យល់ព្រម',
                          });
                        }
                        return;
                      }
                      triggerSequentialWithDialogFallback('repair', brokenTextEps, effectiveSetupOptions);
                    }}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: brokenTextCount > 0 ? 'rgba(245, 158, 11, 0.2)' : 'var(--bg-elevated-panel)',
                      border: brokenTextCount > 0 ? '1px solid rgba(245, 158, 11, 0.55)' : '1px solid var(--border-subtle)',
                      color: brokenTextCount > 0 ? '#FDE68A' : 'var(--text-secondary)',
                    }}
                  >
                    <Wrench size={10} />
                    <span>{brokenTextCount > 0 ? `ជួសជុល (${brokenTextCount})` : 'ជួសជុល'}</span>
                  </button>
                </>
              )
            )}

            {normalizedStage === 'compact' && (
              isCompactRunning ? (
                <>
                  {renderActiveStageRunningBadge('compact', '#E9D5FF')}
                  <button
                    type="button"
                    data-testid="top-btn-stop-compact"
                    onClick={() => stopStep('compact')}
                    style={STOP_BTN_STYLE}
                  >
                    <Square size={10} fill="currentColor" />
                    <span>Stop</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="top-btn-auto-compact"
                    onClick={handleRunCompactPending}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: 'linear-gradient(135deg, rgba(147, 51, 234, 0.25) 0%, rgba(124, 58, 237, 0.25) 100%)',
                      border: '1px solid rgba(168, 85, 247, 0.55)',
                      color: '#E9D5FF',
                    }}
                    title={`${todoCount === 0 ? 'គ្រប់ភាគទាំងអស់បានបម្លែង Script ខ្លីរួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់បម្លែង Script ខ្លីចំអត្ថន័យ 1-by-1'} — ${runPendingCountTitle}`}
                  >
                    <Play size={10} fill="currentColor" />
                    <span>{runPendingLabel}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-recompact"
                    disabled={redoDisabled}
                    onClick={handleRedoCompact}
                    style={buildRedoButtonStyle(redoDisabled)}
                    title={redoDisabled ? redoDisabledTitle : `បម្លែង Script ឡើងវិញលើ ${redoCount} ភាគដែលបានជ្រើស`}
                  >
                    <RotateCcw size={10} />
                    <span>{redoLabel}</span>
                  </button>
                </>
              )
            )}

            {normalizedStage === 'tts' && (
              isVoiceRunning ? (
                <>
                  {renderActiveStageRunningBadge('voice', '#F9A8D4')}
                  <button
                    type="button"
                    data-testid="top-btn-stop-tts"
                    onClick={() => stopStep('voice')}
                    style={STOP_BTN_STYLE}
                  >
                    <Square size={10} fill="currentColor" />
                    <span>Stop</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="top-btn-run-tts"
                    onClick={handleRunTtsPending}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: 'rgba(244, 114, 182, 0.16)',
                      border: '1px solid rgba(244, 114, 182, 0.42)',
                      color: '#F9A8D4',
                    }}
                    title={`${todoCount === 0 ? 'គ្រប់ភាគទាំងអស់មានសំឡេង AI រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់បង្កើតសំឡេង AI ភាគដែលមិនទាន់មាន (1-by-1)'} — ${runPendingCountTitle}`}
                  >
                    <Play size={10} fill="currentColor" />
                    <span>{runPendingLabel}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-revoice"
                    disabled={redoDisabled}
                    onClick={handleRedoTts}
                    style={buildRedoButtonStyle(redoDisabled)}
                    title={redoDisabled ? redoDisabledTitle : `បង្កើតសំឡេង AI ឡើងវិញ (Force) លើ ${redoCount} ភាគដែលបានជ្រើស`}
                  >
                    <RotateCcw size={10} />
                    <span>{redoLabel}</span>
                  </button>
                </>
              )
            )}

            {normalizedStage === 'autofit' && (
              isAutoFitRunning ? (
                <>
                  {renderActiveStageRunningBadge('autofit', '#FDE68A')}
                  <button
                    type="button"
                    data-testid="top-btn-stop-autofit"
                    onClick={() => stopStep('autofit')}
                    style={STOP_BTN_STYLE}
                  >
                    <Square size={10} fill="currentColor" />
                    <span>Stop</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    data-testid="top-btn-run-autofit"
                    onClick={handleRunAutoFitPending}
                    style={{
                      ...ACTION_BTN_STYLE,
                      background: 'rgba(245, 158, 11, 0.16)',
                      border: '1px solid rgba(245, 158, 11, 0.42)',
                      color: '#FDE68A',
                    }}
                    title={`${todoCount === 0 ? 'គ្រប់ភាគទាំងអស់បាន Auto-Fit Speed រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់ Auto-Fit Speed ភាគដែលមិនទាន់បាន Fit (1-by-1)'} — ${runPendingCountTitle}`}
                  >
                    <Play size={10} fill="currentColor" />
                    <span>{runPendingLabel}</span>
                  </button>
                  <button
                    type="button"
                    data-testid="top-btn-reautofit"
                    disabled={redoDisabled}
                    onClick={handleRedoAutoFit}
                    style={buildRedoButtonStyle(redoDisabled)}
                    title={redoDisabled ? redoDisabledTitle : `Auto-Fit Speed ឡើងវិញលើ ${redoCount} ភាគដែលបានជ្រើស`}
                  >
                    <RotateCcw size={10} />
                    <span>{redoLabel}</span>
                  </button>
                </>
              )
            )}

            {normalizedStage === 'demucs' && (
              <>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  {SEPARATION_PRESET_OPTIONS.map((opt) => {
                    const isSelected = activeDemucsPreset === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isCleanBgmRunning}
                        onClick={() => {
                          onSeparationPresetChange?.(opt.id);
                        }}
                        title={opt.title}
                        style={{
                          height: 24,
                          padding: '0 8px',
                          borderRadius: 999,
                          fontSize: '10.5px',
                          fontWeight: isSelected ? 700 : 600,
                          cursor: isCleanBgmRunning ? 'not-allowed' : 'pointer',
                          opacity: isCleanBgmRunning && !isSelected ? 0.5 : 1,
                          background: isSelected ? opt.activeBg : 'var(--bg-elevated-panel)',
                          border: `1px solid ${isSelected ? opt.activeBorder : 'var(--border-subtle)'}`,
                          color: isSelected ? opt.activeColor : 'var(--text-secondary)',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {activeDemucsPreset !== 'fight_sfx' && (
                  <div
                    role="group"
                    aria-label="Clean BGM Selective Mode"
                    data-testid="clean-bgm-mode-toggle"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                  >
                    {[
                      {
                        id: 'smart',
                        label: '🎯 កាត់តែសំឡេងនិយាយចិន (Smart)',
                        title: 'រក្សា Original Audio 100% ក្រៅម៉ោង CSV (ភ្លេងច្រៀង, SFX កង្កែប/កំប្លែង, សើច, វាយគ្នា) — កាត់តែក្នុងចន្លោះម៉ោងនិយាយចិន ដោយ Crossfade 40ms (~1–2s ពី cache)',
                        activeBg: 'rgba(56, 189, 248, 0.22)',
                        activeBorder: 'rgba(56, 189, 248, 0.55)',
                        activeColor: '#7DD3FC',
                      },
                      {
                        id: 'full',
                        label: '🔇 កាត់ទាំងអស់ (Full)',
                        title: 'លុបសំឡេងដើមទាំងអស់ រួមទាំងសំឡេងសើច យំ ដកដង្ហើម និង SFX (Demucs Full)',
                        activeBg: 'rgba(148, 163, 184, 0.22)',
                        activeBorder: 'rgba(148, 163, 184, 0.55)',
                        activeColor: '#E2E8F0',
                      },
                    ].map((modeOpt) => {
                      const isModeSelected = activeCleanBgmMode === modeOpt.id;
                      return (
                        <button
                          key={modeOpt.id}
                          type="button"
                          data-testid={`btn-clean-bgm-mode-${modeOpt.id}`}
                          aria-pressed={isModeSelected}
                          disabled={isCleanBgmRunning}
                          onClick={() => onCleanBgmModeChange?.(modeOpt.id)}
                          title={modeOpt.title}
                          style={{
                            height: 24,
                            padding: '0 8px',
                            borderRadius: 999,
                            fontSize: '10.5px',
                            fontWeight: isModeSelected ? 700 : 600,
                            cursor: isCleanBgmRunning ? 'not-allowed' : 'pointer',
                            opacity: isCleanBgmRunning && !isModeSelected ? 0.5 : 1,
                            background: isModeSelected ? modeOpt.activeBg : 'var(--bg-elevated-panel)',
                            border: `1px solid ${isModeSelected ? modeOpt.activeBorder : 'var(--border-subtle)'}`,
                            color: isModeSelected ? modeOpt.activeColor : 'var(--text-secondary)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {modeOpt.label}
                        </button>
                      );
                    })}
                  </div>
                )}
                {activeDemucsPreset !== 'fight_sfx' && activeCleanBgmMode === 'full' && (
                  <div
                    role="status"
                    data-testid="clean-bgm-full-warning"
                    style={{
                      flexBasis: '100%',
                      fontSize: '10.5px',
                      fontWeight: 600,
                      color: '#FDE68A',
                      background: 'rgba(245, 158, 11, 0.16)',
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      borderRadius: 6,
                      padding: '3px 8px',
                      lineHeight: 1.35,
                    }}
                  >
                    ⚠️ Full mode លុបសំឡេងសើច/យំ/SFX ដើមចេញ — ចង់រក្សាសំឡេងសើចដើម សូមប្រើ Smart mode (default)
                  </div>
                )}
                {activeDemucsPreset !== 'fight_sfx' && activeCleanBgmMode === 'smart' && episodes.some((ep) => {
                  const art = ep?.separationArtifacts?.[activeDemucsPreset];
                  return Boolean(
                    art?.isLegacyStem ||
                    art?.legacyStemWarning ||
                    stageCtx?.demucsLiveStats?.[ep.id]?.legacyStemWarning ||
                    feature?.runnerLiveStats?.demucs?.[ep.id]?.legacyStemWarning
                  );
                }) && (
                  <span
                    data-testid="clean-bgm-legacy-stem-warning"
                    title="Cache ចាស់គ្មាន no_vocals_full.wav (no_vocals.wav អាចជា subtitle-hybrid) — ចុច Run 1-by-1 ឬ ធ្វើឡើងវិញ ដើម្បីរត់ Demucs ១ ដង"
                    style={{
                      fontSize: '10.5px',
                      fontWeight: 600,
                      color: '#FDE68A',
                      background: 'rgba(245, 158, 11, 0.16)',
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      borderRadius: 6,
                      padding: '2px 7px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    ⚠️ Cache ចាស់ (គ្មាន no_vocals_full.wav) — ត្រូវរត់ Demucs ១ ដង
                  </span>
                )}
                {isCleanBgmRunning ? (
                  <>
                    {renderActiveStageRunningBadge('clean_bgm', '#6EE7B7')}
                    <button
                      type="button"
                      data-testid="top-btn-stop-demucs"
                      onClick={() => stopStep('clean_bgm')}
                      style={STOP_BTN_STYLE}
                    >
                      <Square size={10} fill="currentColor" />
                      <span>Stop</span>
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      data-testid="top-btn-run-demucs"
                      onClick={handleRunDemucsPending}
                      style={{
                        ...ACTION_BTN_STYLE,
                        background: 'rgba(16, 185, 129, 0.16)',
                        border: '1px solid rgba(16, 185, 129, 0.42)',
                        color: '#6EE7B7',
                      }}
                      title={`${todoCount === 0 ? 'គ្រប់ភាគទាំងអស់មាន Clean BGM រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់បំបែក Clean BGM ភាគដែលមិនទាន់មាន (1-by-1)'} — ${runPendingCountTitle}`}
                    >
                      <Play size={10} fill="currentColor" />
                      <span>{runPendingLabel}</span>
                    </button>
                    <button
                      type="button"
                      data-testid="top-btn-reclean-bgm"
                      disabled={redoDisabled}
                      onClick={handleRedoDemucs}
                      style={buildRedoButtonStyle(redoDisabled)}
                      title={redoDisabled ? redoDisabledTitle : `បំបែក Clean BGM ឡើងវិញ (Force) លើ ${redoCount} ភាគដែលបានជ្រើស`}
                    >
                      <RotateCcw size={10} />
                      <span>{redoLabel}</span>
                    </button>
                  </>
                )}
              </>
            )}

            {isScanOnlyRunning && normalizedStage !== 'all' && normalizedStage !== 'translate' && (
              renderScanSubtitleOnlyControls()
            )}

            {showGenderScanControl && (
              isScanningGender ? (
                <div
                  data-testid="batch-gender-scan-progress"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                >
                  <span
                    style={{
                      ...ACTION_BTN_STYLE,
                      cursor: 'default',
                      background: 'rgba(56, 189, 248, 0.16)',
                      border: '1px solid rgba(56, 189, 248, 0.48)',
                      color: '#BAE6FD',
                      fontFamily: 'var(--font-mono)',
                      fontVariantNumeric: 'tabular-nums',
                    }}
                    title="កំពុងស្កេនសំឡេងប្រុស/ស្រីតាមភាគ (Auto vocals.wav + Hybrid)"
                  >
                    <Loader2 size={11} className="animate-spin" color="#38BDF8" />
                    <span>
                      Scan boy/girl: EP {genderScanProgress?.completed || 0}/{genderScanProgress?.total || 0} · ដូរ {genderScanProgress?.totalChanged || 0} ឃ្លា
                      {genderScanProgress?.lastAudioSource === 'vocals_stem' ? ' (🎙️ vocals)' : ''}
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid="top-btn-stop-gender-scan"
                    onClick={() => genderScan?.handleStopBatchGenderScan?.()}
                    style={STOP_BTN_STYLE}
                    title="ឈប់ Scan boy/girl"
                  >
                    <Square size={10} fill="currentColor" />
                    <span>Stop</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-testid="top-btn-scan-gender"
                  disabled={isBatchExecutionActive || scriptedScopeCount === 0}
                  onClick={() => genderScan?.handleStartBatchGenderScan?.()}
                  style={{
                    ...ACTION_BTN_STYLE,
                    background: isBatchExecutionActive || scriptedScopeCount === 0
                      ? 'var(--bg-secondary-panel)'
                      : 'linear-gradient(135deg, rgba(56, 189, 248, 0.22) 0%, rgba(14, 165, 233, 0.20) 100%)',
                    border: isBatchExecutionActive || scriptedScopeCount === 0
                      ? '1px solid var(--border-subtle)'
                      : '1px solid rgba(56, 189, 248, 0.55)',
                    color: isBatchExecutionActive || scriptedScopeCount === 0
                      ? 'var(--text-dim)'
                      : '#E0F2FE',
                    cursor: isBatchExecutionActive || scriptedScopeCount === 0 ? 'not-allowed' : 'pointer',
                    opacity: isBatchExecutionActive || scriptedScopeCount === 0 ? 0.5 : 1,
                  }}
                  title={
                    scriptedScopeCount === 0
                      ? 'មិនទាន់មានភាគដែលមាន Script ខ្មែរសម្រាប់ Scan boy/girl ទេ'
                      : `🎙️ Scan boy/girl ស្វ័យប្រវត្តិ (${scriptedScopeCount} ភាគ · ប្រើ vocals.wav បើមាន) — ឃ្លាដែលដូរភេទនឹង Mark ជា Outdated ដើម្បីចុច Step 2 សំឡេង AI ធ្វើតែឃ្លាដែលដូរ`
                  }
                >
                  <Mic size={11} color="#38BDF8" />
                  <span>
                    {scriptedScopeCount > 0 ? `🎙️ Scan boy/girl (${scriptedScopeCount})` : '🎙️ Scan boy/girl'}
                  </span>
                </button>
              )
            )}
          </div>
        </div>

        {/* Right: Uniform 1-Click Selection Controls across ALL 5 tabs */}
        <div
          data-testid="stage-selection-controls"
          style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}
        >
          <button
            type="button"
            data-testid="btn-select-stage-all"
            disabled={selectionLocked || totalCount === 0}
            onClick={onSelectStageAllEpisodes}
            style={buildQuickSelectBtnStyle({
              disabled: selectionLocked || totalCount === 0,
              bg: 'rgba(56, 189, 248, 0.14)',
              border: 'rgba(56, 189, 248, 0.42)',
              color: '#7DD3FC',
            })}
            title="គ្រីសជ្រើសគ្រប់ភាគទាំងអស់ក្នុង Tab នេះ (រួមទាំងភាគបានធ្វើ — សម្រាប់ធ្វើឡើងវិញ)"
          >
            <CheckSquare size={11} />
            <span>ជ្រើសទាំងអស់ (សម្រាប់ធ្វើឡើងវិញ)</span>
          </button>

          <button
            type="button"
            data-testid="btn-select-stage-done"
            disabled={selectionLocked || doneCount === 0}
            onClick={onSelectStageDoneEpisodes}
            style={buildQuickSelectBtnStyle({
              disabled: selectionLocked || doneCount === 0,
              bg: 'rgba(16, 185, 129, 0.14)',
              border: 'rgba(16, 185, 129, 0.42)',
              color: '#6EE7B7',
            })}
            title="គ្រីសជ្រើសភាគដែលបានធ្វើរួចទាំងអស់ ដើម្បីចុច ធ្វើឡើងវិញ"
          >
            <span>ជ្រើសបានធ្វើ ({doneCount})</span>
          </button>

          <button
            type="button"
            data-testid="btn-select-stage-todo"
            disabled={selectionLocked || todoCount === 0}
            onClick={onSelectStageTodoEpisodes}
            style={buildQuickSelectBtnStyle({
              disabled: selectionLocked || todoCount === 0,
              bg: 'rgba(245, 158, 11, 0.14)',
              border: 'rgba(245, 158, 11, 0.4)',
              color: '#FDE68A',
            })}
            title="គ្រីសជ្រើសតែភាគមិនទាន់ធ្វើ (មិនប៉ះភាគដែលធ្វើរួច)"
          >
            <span>ជ្រើសមិនទាន់ធ្វើ ({todoCount})</span>
          </button>

          <button
            type="button"
            data-testid="btn-clear-stage-selection"
            disabled={selectionLocked || selectedCount === 0}
            onClick={onClearStageSelection}
            style={buildQuickSelectBtnStyle({
              disabled: selectionLocked || selectedCount === 0,
              bg: 'var(--bg-elevated-panel)',
              border: 'var(--border-subtle)',
              color: 'var(--text-secondary)',
            })}
            title="ដកការគ្រីសជ្រើសរើសទាំងអស់"
          >
            <EmptySquare size={11} />
            <span>ដកការជ្រើស</span>
          </button>

          {normalizedStage !== 'all' && (
            <button
              type="button"
              data-testid="btn-exit-stage-focus"
              onClick={onExitStageFocus}
              style={{
                ...TAB_BASE_STYLE,
                background: 'var(--bg-elevated-panel)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <span>មើលទាំង 4 ជំហាន</span>
              <X size={12} />
            </button>
          )}
        </div>

        {activeStepRunnerState?.status === 'failed' && activeStepRunnerState?.message && (
          <div
            role="alert"
            data-testid="stage-focus-runner-error"
            style={{
              flexBasis: '100%',
              marginTop: 4,
              padding: '6px 10px',
              borderRadius: 'var(--radius-xs)',
              background: 'rgba(239, 68, 68, 0.14)',
              border: '1px solid rgba(239, 68, 68, 0.42)',
              color: '#FCA5A5',
              fontSize: '11.5px',
              fontWeight: 600,
            }}
          >
            ⚠️ Run 1-by-1 បានឈប់៖ {activeStepRunnerState.message}
          </div>
        )}
      </div>
    </div>
  );
}
