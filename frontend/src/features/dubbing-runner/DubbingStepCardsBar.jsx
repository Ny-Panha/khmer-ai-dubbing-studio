import React from 'react';
import { createPortal } from 'react-dom';
import { Loader2, CheckCircle2, FileText, FileSpreadsheet, Upload, Mic, VolumeX, Play, Square, RotateCcw, Wrench, Zap, Sparkles, Check, X, Layers } from 'lucide-react';
import { useDubbingFeature } from './useDubbingFeature';
import {
  checkEpisodeHasScript,
  hasVerifiedVoicePlacement,
  checkEpisodeHasAnyVoiceAudio,
  checkEpisodeHasDemucsReady,
  checkEpisodeHasAutoFitReady,
  checkEpisodeHasCompactReady,
  getEpisodeBrokenSummary,
  getEpisodeTranslateBucket,
  isEpisodeOcrOnlyPending,
} from '../../components/dashboard/geminiRouteHelpers';
import { summarizeUnmatchedReasons } from '../../utils/subtitleImportReplace';

const STEP_BTN_BASE = {
  minHeight: 28,
  padding: '3px 9px',
  borderRadius: 'var(--radius-xs)',
  fontSize: 'var(--text-sm)',
  fontWeight: 600,
  cursor: 'pointer',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  whiteSpace: 'nowrap',
  lineHeight: 1.4,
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

export default function DubbingStepCardsBar({
  episodes = [],
  selectedEpIds = null,
  setupOptions = {},
  separationPreset = null,
  onSeparationPresetChange = null,
  cleanBgmMode = null,
  onCleanBgmModeChange = null,
  activeStageView = 'all',
  onSelectStageView = null,
  navOnly = false,
  openStudioDialog = null,
  genderCsvFileInputRef = null,
  isImportingGenderCsv = false,
  genderCsvSummary = null,
  onImportGenderCsv = null,
}) {
  const localGenderCsvInputRef = React.useRef(null);
  const resolvedGenderCsvInputRef = genderCsvFileInputRef || localGenderCsvInputRef;

  const genderCsvAppliedCount = React.useMemo(() => {
    if (!Array.isArray(episodes) || episodes.length === 0) return 0;
    return episodes.filter((ep) => Boolean(
      ep?.summaryStats?.gc === 1 ||
      ep?.scriptData?.genderCsvAppliedAt ||
      (Array.isArray(ep?.scriptData?.segments) && ep.scriptData.segments.some((s) => s?.voiceAssignmentSource === 'csv_gender_import'))
    )).length;
  }, [episodes]);

  const genderCueTotals = React.useMemo(() => {
    if (genderCsvSummary && (genderCsvSummary.femaleCount > 0 || genderCsvSummary.maleCount > 0)) {
      return {
        female: Number(genderCsvSummary.femaleCount) || 0,
        male: Number(genderCsvSummary.maleCount) || 0,
        low: Number(genderCsvSummary.lowConfidenceCount) || 0,
      };
    }
    let female = 0;
    let male = 0;
    for (const ep of episodes || []) {
      female += Number(ep?.summaryStats?.fc || 0);
      male += Number(ep?.summaryStats?.mc || 0);
    }
    return { female, male, low: 0 };
  }, [episodes, genderCsvSummary]);
  const [localSepPreset, setLocalSepPreset] = React.useState('turbo');
  const [localCleanBgmMode, setLocalCleanBgmMode] = React.useState('smart');

  const activeSepPreset = separationPreset || setupOptions?.separationPreset || localSepPreset;
  const activeCleanBgmMode = activeSepPreset === 'fight_sfx'
    ? 'full'
    : (cleanBgmMode || setupOptions?.cleanBgmMode || localCleanBgmMode);

  const feature = useDubbingFeature(episodes, null, { separationPreset: activeSepPreset, cleanBgmMode: activeCleanBgmMode }) || {};
  const {
    runnerStates = {},
    runSequentialStep = () => {},
    stopStep = () => {},
    stats = {},
  } = feature;

  const handleSelectSepPreset = React.useCallback((nextId) => {
    setLocalSepPreset(nextId);
    if (typeof onSeparationPresetChange === 'function') {
      onSeparationPresetChange(nextId);
    }
  }, [onSeparationPresetChange]);

  const handleSelectCleanBgmMode = React.useCallback((nextMode) => {
    setLocalCleanBgmMode(nextMode);
    if (typeof onCleanBgmModeChange === 'function') {
      onCleanBgmModeChange(nextMode);
    }
  }, [onCleanBgmModeChange]);

  const effectiveSetupOptions = React.useMemo(
    () => ({ ...setupOptions, separationPreset: activeSepPreset, cleanBgmMode: activeCleanBgmMode }),
    [setupOptions, activeSepPreset, activeCleanBgmMode]
  );

  const selectedList = React.useMemo(() => {
    if (!selectedEpIds || selectedEpIds.size === 0) return episodes;
    return episodes.filter((ep) => selectedEpIds.has(ep.id));
  }, [episodes, selectedEpIds]);

  const targetEpisodes = selectedList.length > 0 ? selectedList : episodes;

  const brokenTextCount = React.useMemo(() => {
    let count = 0;
    for (const ep of targetEpisodes) {
      if (isEpisodeOcrOnlyPending(ep)) continue;
      const scan = getEpisodeBrokenSummary ? getEpisodeBrokenSummary(ep) : null;
      count += (scan?.textBrokenCount || 0);
    }
    return count;
  }, [targetEpisodes]);

  const tState = runnerStates?.translate || {};
  const cpState = runnerStates?.compact || {};
  const vState = runnerStates?.voice || {};
  const afState = runnerStates?.autofit || {};
  const cState = runnerStates?.clean_bgm || {};
  const allState = runnerStates?.all3 || {};

  const isAllRunning = allState.status === 'running';
  const isTranslateRunning = tState.status === 'running';
  const isRepairRunning = runnerStates?.repair?.status === 'running';
  const isCompactRunning = cpState.status === 'running';
  const isVoiceRunning = vState.status === 'running';
  const isAutoFitRunning = afState.status === 'running';
  const isCleanBgmRunning = cState.status === 'running';

  const [showCompactConfirm, setShowCompactConfirm] = React.useState(false);

  const totalSegmentsCount = React.useMemo(() => {
    let sum = 0;
    for (const ep of targetEpisodes) {
      sum += (ep.scriptData?.segments?.length || 0);
    }
    return sum;
  }, [targetEpisodes]);

  const isAllActiveView = !activeStageView || activeStageView === 'all';
  const isTranslateActiveView = activeStageView === 'translate';
  const isCompactActiveView = activeStageView === 'compact';
  const isTtsActiveView = activeStageView === 'tts';
  const isAutofitActiveView = activeStageView === 'autofit';
  const isDemucsActiveView = activeStageView === 'demucs';
  const hasOcrReadyEpisodes = (stats.ocrReadyCount ?? 0) > 0;
  const displayStep1Count = hasOcrReadyEpisodes
    ? (stats.stage1DoneCount ?? stats.scriptedCount ?? 0)
    : (stats.scriptedCount ?? 0);
  const displayStep1Percent = hasOcrReadyEpisodes
    ? (stats.stage1Percent ?? stats.translatePercent ?? 0)
    : (stats.translatePercent ?? 0);
  const canSelectStage = typeof onSelectStageView === 'function';
  const handleCardStageSelect = (stageKey) => {
    if (canSelectStage) onSelectStageView(stageKey);
  };

  return (
    <div
      data-testid="batch-step-status-rows"
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 265px), 1fr))',
        gap: 10,
        width: '100%',
      }}
    >
      {/* ── CARD 0: ធ្វើទាំងអស់ (All Steps Overview Tab) ── */}
      {canSelectStage && (
        <div
          data-testid="step-row-all"
          data-active-stage={isAllActiveView ? 'true' : 'false'}
          onClick={() => handleCardStageSelect('all')}
          title="ចុចដើម្បីមើល និងគ្រប់គ្រងគ្រប់ជំហាន (ធ្វើទាំងអស់)"
          style={{
            position: 'relative',
            padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
            borderRadius: 'var(--radius-sm)',
            background: isAllActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
            border: (isAllRunning || isAllActiveView) ? '1px solid #818CF8' : '1px solid var(--border-subtle)',
            boxShadow: isAllActiveView ? 'inset 3px 0 0 #818CF8' : 'none',
            display: 'flex',
            flexDirection: 'column',
            gap: navOnly ? 6 : 8,
            overflow: 'hidden',
            cursor: 'pointer',
            transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              {isAllRunning ? (
                <Loader2 size={14} className="animate-spin" color="#818CF8" />
              ) : (stats.allDonePercent ?? 0) === 100 && (stats.total ?? 0) > 0 ? (
                <CheckCircle2 size={14} color="#34D399" />
              ) : (
                <Layers size={14} color="#818CF8" />
              )}
              <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                ធ្វើទាំងអស់:
              </span>
              <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                {stats.allDoneCount ?? 0}/{stats.total ?? 0}
              </span>
              {isAllActiveView && (
                <span style={{
                  fontSize: '9.5px',
                  fontWeight: 700,
                  padding: '1px 5px',
                  borderRadius: 4,
                  background: 'rgba(129, 140, 248, 0.2)',
                  color: '#C7D2FE',
                  whiteSpace: 'nowrap',
                }}>
                  កំពុងមើល
                </span>
              )}
            </div>

            <span
              data-testid="step-all-status-badge"
              style={{
                fontSize: 'var(--text-2xs)',
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                fontWeight: 700,
                padding: '2px 7px',
                borderRadius: 'var(--radius-xs)',
                background: allState.status === 'failed'
                  ? 'rgba(239, 68, 68, 0.18)'
                  : (stats.allDonePercent ?? 0) === 100 && (stats.total ?? 0) > 0
                    ? 'rgba(16, 185, 129, 0.16)'
                    : 'rgba(129, 140, 248, 0.16)',
                color: allState.status === 'failed'
                  ? '#FCA5A5'
                  : (stats.allDonePercent ?? 0) === 100 && (stats.total ?? 0) > 0
                    ? '#6EE7B7'
                    : '#C7D2FE',
                flexShrink: 0,
              }}
            >
              {allState.status === 'failed' ? 'បរាជ័យ' : isAllRunning ? `EP${allState.currentEpIndex}/${allState.totalEps}` : `${stats.allDonePercent ?? 0}%`}
            </span>
          </div>

          <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
            <div
              style={{
                height: '100%',
                width: `${Math.max(isAllRunning ? 8 : 0, stats.allDonePercent ?? 0)}%`,
                background: (stats.allDonePercent ?? 0) === 100 ? '#10B981' : '#818CF8',
                transition: 'width 0.3s ease',
              }}
            />
          </div>
        </div>
      )}

      {/* ── CARD 1: 1. Script ខ្មែរ ── */}
      <div
        data-testid="step-row-translate"
        data-active-stage={isTranslateActiveView ? 'true' : 'false'}
        onClick={() => handleCardStageSelect('translate')}
        title={canSelectStage ? 'ចុចដើម្បីមើលតែជំហាន 1. Script ខ្មែរ នៅបញ្ជីខាងស្តាំ (ចុចម្តងទៀតដើម្បីមើលទាំងអស់)' : undefined}
        style={{
          position: 'relative',
          padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isTranslateActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
          border: (isTranslateRunning || isTranslateActiveView) ? '1px solid #38BDF8' : '1px solid var(--border-subtle)',
          boxShadow: isTranslateActiveView ? 'inset 3px 0 0 #38BDF8' : 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: navOnly ? 6 : 8,
          overflow: 'hidden',
          cursor: canSelectStage ? 'pointer' : 'default',
          transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {isTranslateRunning ? (
              <Loader2 size={14} className="animate-spin" color="#38BDF8" />
            ) : stats.translatePercent === 100 ? (
              <CheckCircle2 size={14} color="#34D399" />
            ) : displayStep1Percent === 100 ? (
              <FileText size={14} color="#34D399" />
            ) : (
              <FileText size={14} color="#38BDF8" />
            )}
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
              1. Script ខ្មែរ:
            </span>
            <span
              style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}
              title={hasOcrReadyEpisodes ? `សរុប ${displayStep1Count}/${stats.total} ភាគ (Script ខ្មែរ ${stats.scriptedCount ?? 0} • SRT ចិន ${stats.ocrReadyCount ?? 0} • មិនទាន់ធ្វើ ${Math.max(0, (stats.total ?? 0) - displayStep1Count)})` : undefined}
            >
              {displayStep1Count}/{stats.total}
            </span>
            {hasOcrReadyEpisodes && (
              <span
                data-testid="step1-ocr-ready-badge"
                style={{
                  fontSize: '9.5px',
                  fontWeight: 700,
                  padding: '1px 5px',
                  borderRadius: 4,
                  background: 'rgba(16, 185, 129, 0.16)',
                  color: '#6EE7B7',
                  whiteSpace: 'nowrap',
                }}
                title={`ក្នុងចំណោម ${displayStep1Count} ភាគ៖ មាន Subtitle ចិន (.SRT) ${stats.ocrReadyCount} ភាគ (រង់ចាំប្រែ) និង Script ខ្មែរ ${stats.scriptedCount ?? 0} ភាគ`}
              >
                SRT {stats.ocrReadyCount}
              </span>
            )}
            {navOnly && brokenTextCount > 0 && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(245, 158, 11, 0.2)',
                color: '#FDE68A',
                whiteSpace: 'nowrap',
              }}>
                ខូច {brokenTextCount}
              </span>
            )}
            {isTranslateActiveView && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(56, 189, 248, 0.2)',
                color: '#7DD3FC',
                whiteSpace: 'nowrap',
              }}>
                កំពុងមើល
              </span>
            )}
          </div>

          <span
            data-testid="step2-status-badge"
            style={{
              fontSize: 'var(--text-2xs)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: tState.status === 'failed' ? 'rgba(239, 68, 68, 0.18)' : displayStep1Percent === 100 ? 'rgba(16, 185, 129, 0.16)' : 'rgba(56, 189, 248, 0.14)',
              color: tState.status === 'failed' ? '#FCA5A5' : displayStep1Percent === 100 ? '#6EE7B7' : '#7DD3FC',
              flexShrink: 0,
            }}
          >
            {tState.status === 'failed' ? 'បរាជ័យ' : isTranslateRunning ? `EP${tState.currentEpIndex}/${tState.totalEps}` : `${displayStep1Percent}%`}
          </span>
        </div>

        {(!navOnly || isTranslateRunning || isRepairRunning) && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
        >
          {(isTranslateRunning || isRepairRunning) ? (
            <button
              type="button"
              onClick={() => stopStep(isRepairRunning ? 'repair' : 'translate')}
              style={{
                ...STEP_BTN_BASE,
                background: 'rgba(239, 68, 68, 0.18)',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                color: '#FCA5A5',
              }}
              title={isRepairRunning ? 'បញ្ឈប់ការជួសជុលឃ្លាខូច (Stop Repair)' : 'បញ្ឈប់ការ Translate 1-by-1'}
            >
              <Square size={10} fill="currentColor" />
              <span>{isRepairRunning ? 'Stop Repair' : 'Stop'}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={async () => {
                  const unscripted = targetEpisodes.filter((ep) => !checkEpisodeHasScript(ep));
                  if (unscripted.length === 0) {
                    if (typeof openStudioDialog === 'function') {
                      await openStudioDialog({
                        showCancel: false,
                        variant: 'info',
                        badge: 'SCRIPT READY',
                        title: 'គ្រប់ភាគទាំងអស់មាន Script រួចរាល់ 100% ហើយ',
                        message: `គ្រប់ភាគទាំងអស់ (${targetEpisodes.length} ភាគ) មាន Script រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បកប្រែថ្មីពីដើមឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ" (Re-Translate)។`,
                        confirmLabel: 'យល់ព្រម',
                      });
                    }
                    return;
                  }
                  runSequentialStep('translate', targetEpisodes, setupOptions);
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'rgba(56, 189, 248, 0.14)',
                  border: '1px solid rgba(56, 189, 248, 0.38)',
                  color: '#7DD3FC',
                }}
                title={targetEpisodes.every((ep) => checkEpisodeHasScript(ep)) ? 'គ្រប់ភាគទាំងអស់មាន Script រួចរាល់ 100% ហើយ (បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ")' : 'រត់ Translate ភាគដែលមិនទាន់មាន Script (1-by-1)'}
              >
                <Play size={10} fill="currentColor" />
                <span>Run 1-by-1</span>
              </button>
              <button
                type="button"
                data-testid="btn-bar-retranslate"
                onClick={async () => {
                  const todo = targetEpisodes.filter((ep) => getEpisodeTranslateBucket(ep) === 'todo');
                  const done = targetEpisodes.filter((ep) => getEpisodeTranslateBucket(ep) !== 'todo');
                  const breakdown = done.length > 0 && todo.length > 0
                    ? ` (${done.length} ភាគបានធ្វើ + ${todo.length} ភាគមិនទាន់ធ្វើ)`
                    : '';

                  const confirmed = typeof openStudioDialog === 'function'
                    ? await openStudioDialog({
                        variant: 'warning',
                        badge: 'RE-TRANSLATE',
                        title: 'បកប្រែ Script ឡើងវិញ?',
                        message: `តើអ្នកពិតជាចង់បកប្រែ Script ឡើងវិញលើទាំង ${targetEpisodes.length} ភាគនេះ${breakdown}មែនទេ? Script ចាស់ (រួមទាំងឃ្លាដែលបានកែដោយដៃ) និងសំឡេងដែលបានបង្កើតនឹងត្រូវសរសេរជាន់ឡើងវិញ ដើម្បីបកប្រែថ្មីពីដើម។`,
                        confirmLabel: `ធ្វើឡើងវិញទាំង ${targetEpisodes.length} ភាគ`,
                        cancelLabel: 'បោះបង់',
                      })
                    : true;
                  if (confirmed) {
                    runSequentialStep('translate', targetEpisodes, {
                      ...setupOptions,
                      force: true,
                      confirmed: true,
                      overwriteEditedClips: true,
                    });
                  }
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'var(--bg-elevated-panel)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
                title="បកប្រែឡើងវិញ (Re-Translate ភាគដែលរើស)"
              >
                <RotateCcw size={10} />
                <span>ធ្វើឡើងវិញ</span>
              </button>
              <button
                type="button"
                data-testid="btn-bar-repair-text"
                onClick={() => runSequentialStep('repair', targetEpisodes, setupOptions)}
                style={{
                  ...STEP_BTN_BASE,
                  background: brokenTextCount > 0 ? 'rgba(245, 158, 11, 0.2)' : 'var(--bg-elevated-panel)',
                  border: brokenTextCount > 0 ? '1px solid rgba(245, 158, 11, 0.55)' : '1px solid var(--border-subtle)',
                  color: brokenTextCount > 0 ? '#FDE68A' : 'var(--text-secondary)',
                }}
                title="ជួសជុលតែឃ្លាដែលខូច ឬ Translation Error (Repair)"
              >
                <Wrench size={10} />
                <span>{brokenTextCount > 0 ? `ជួសជុល (${brokenTextCount})` : 'ជួសជុល'}</span>
              </button>
            </>
          )}
        </div>
        )}

        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
          <div
            style={{
              height: '100%',
              width: `${Math.max(isTranslateRunning ? 8 : 0, displayStep1Percent)}%`,
              background: displayStep1Percent === 100 ? '#10B981' : '#38BDF8',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {/* ── CARD 1.25: Upload Gender/Voice .CSV (Right below 1. Script ខ្មែរ) ── */}
      {typeof onImportGenderCsv === 'function' && (
        <div
          data-testid="step-row-gender-csv"
          onClick={() => {
            if (!isImportingGenderCsv) {
              resolvedGenderCsvInputRef.current?.click();
            }
          }}
          title="Upload File .CSV ភេទ/សំឡេង (cue, start, end, gender, voice, confidence, khmer_text) — Optional: addressee, relationship, pronoun (ឧ. អូន/បង, ចៅ/លោកតា) • CSV ចាស់នៅប្រើបានធម្មតា"
          style={{
            position: 'relative',
            padding: navOnly ? '8px 11px 10px' : '9px 12px 11px',
            borderRadius: 'var(--radius-sm)',
            background: genderCsvAppliedCount > 0 ? 'rgba(6, 182, 212, 0.08)' : 'var(--bg-secondary-panel)',
            border: isImportingGenderCsv
              ? '1px solid #22D3EE'
              : genderCsvAppliedCount > 0 && genderCsvAppliedCount >= stats.total && stats.total > 0
                ? '1px solid rgba(16, 185, 129, 0.45)'
                : '1px dashed rgba(34, 211, 238, 0.45)',
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
            overflow: 'hidden',
            cursor: isImportingGenderCsv ? 'wait' : 'pointer',
            transition: 'border-color 0.15s ease, background-color 0.15s ease',
          }}
        >
          <input
            ref={resolvedGenderCsvInputRef}
            data-testid="input-sidebar-gender-csv"
            type="file"
            accept=".csv,text/csv"
            style={{ display: 'none' }}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onImportGenderCsv(file);
              e.target.value = '';
            }}
          />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              {isImportingGenderCsv ? (
                <Loader2 size={14} className="animate-spin" color="#22D3EE" />
              ) : genderCsvAppliedCount > 0 && genderCsvAppliedCount >= stats.total && stats.total > 0 ? (
                <CheckCircle2 size={14} color="#34D399" />
              ) : (
                <FileSpreadsheet size={14} color="#22D3EE" />
              )}
              <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                CSV ភេទ/សំឡេង:
              </span>
              <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                {genderCsvAppliedCount}/{stats.total}
              </span>
            </div>

            <button
              type="button"
              data-testid="btn-sidebar-upload-gender-csv"
              disabled={isImportingGenderCsv}
              onClick={(e) => {
                e.stopPropagation();
                resolvedGenderCsvInputRef.current?.click();
              }}
              style={{
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
                padding: '2px 8px',
                borderRadius: 'var(--radius-xs)',
                background: 'rgba(34, 211, 238, 0.16)',
                border: '1px solid rgba(34, 211, 238, 0.42)',
                color: '#67E8F9',
                cursor: isImportingGenderCsv ? 'wait' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                flexShrink: 0,
                whiteSpace: 'nowrap',
              }}
            >
              <Upload size={10} />
              <span>{isImportingGenderCsv ? 'កំពុងបញ្ចូល...' : 'Upload .CSV'}</span>
            </button>
          </div>

          {genderCsvAppliedCount > 0 && (genderCueTotals.female > 0 || genderCueTotals.male > 0) ? (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, fontSize: '10.5px', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
              <span style={{ color: '#F9A8D4' }}>👩 {genderCueTotals.female}</span>
              <span style={{ color: '#93C5FD' }}>👨 {genderCueTotals.male}</span>
              {Number(genderCsvSummary?.replacedClips || 0) > 0 && (
                <span data-testid="gender-csv-replaced-count" style={{ color: '#34D399' }}>
                  ✏️ {genderCsvSummary.replacedClips}
                </span>
              )}
              {genderCueTotals.low > 0 && (
                <span style={{ color: '#FCD34D' }}>⚠️ Low {genderCueTotals.low}</span>
              )}
            </div>
          ) : (
            <div
              data-testid="gender-csv-optional-columns-hint"
              style={{ fontSize: '10px', color: 'var(--text-dim)', lineHeight: 1.3, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
              title="Optional columns: addressee, relationship, pronoun (ឧ. អូន/បង, ចៅ/លោកតា) — CSV ចាស់នៅប្រើបានធម្មតា"
            >
              Optional: addressee, relationship, pronoun (អូន/បង, ចៅ/លោកតា)
            </div>
          )}

          {genderCsvSummary && Number(genderCsvSummary.unmatchedEpisodesCount || 0) > 0 && (
            <div
              data-testid="gender-csv-unmatched-report"
              onClick={(e) => e.stopPropagation()}
              style={{
                marginTop: 2,
                padding: '4px 6px',
                borderRadius: 5,
                background: 'rgba(245, 158, 11, 0.12)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                color: '#FDE68A',
                fontSize: '10px',
                lineHeight: 1.35,
              }}
            >
              <div style={{ fontWeight: 700 }}>
                ⚠️ មិនត្រូវគ្នា {genderCsvSummary.unmatchedEpisodesCount}/{genderCsvSummary.totalEpisodes || stats.total} ភាគ:
              </div>
              {summarizeUnmatchedReasons(genderCsvSummary.unmatchedEpisodes || []).slice(0, 3).map((grp, idx) => (
                <div key={idx} style={{ color: '#FEF3C7', wordBreak: 'break-word' }}>
                  • {grp.count} ភាគ ({grp.sampleLabels.join(', ')}{grp.count > grp.sampleLabels.length ? ', ...' : ''}): {grp.reason}
                </div>
              ))}
            </div>
          )}

          <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
            <div
              style={{
                height: '100%',
                width: `${stats.total > 0 ? Math.round((genderCsvAppliedCount / stats.total) * 100) : 0}%`,
                background: genderCsvAppliedCount >= stats.total && stats.total > 0 ? '#10B981' : '#22D3EE',
                transition: 'width 0.3s ease',
              }}
            />
          </div>
        </div>
      )}

      {/* ── CARD 1.5: ✨ ខ្លីចំអត្ថន័យ (Auto Compact) ── */}
      <div
        data-testid="step-row-compact"
        data-active-stage={isCompactActiveView ? 'true' : 'false'}
        onClick={() => handleCardStageSelect('compact')}
        title={canSelectStage ? 'ចុចដើម្បីមើលតែជំហាន ខ្លីចំអត្ថន័យ នៅបញ្ជីខាងស្តាំ (ចុចម្តងទៀតដើម្បីមើលទាំងអស់)' : undefined}
        style={{
          position: 'relative',
          padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isCompactActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
          border: (isCompactRunning || isCompactActiveView) ? '1px solid #C084FC' : '1px solid var(--border-subtle)',
          boxShadow: isCompactActiveView ? 'inset 3px 0 0 #C084FC' : 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: navOnly ? 6 : 8,
          overflow: 'hidden',
          cursor: canSelectStage ? 'pointer' : 'default',
          transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {isCompactRunning ? (
              <Loader2 size={14} className="animate-spin" color="#C084FC" />
            ) : (stats.compactPercent ?? 0) === 100 ? (
              <CheckCircle2 size={14} color="#34D399" />
            ) : (
              <Sparkles size={14} color="#C084FC" />
            )}
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
              ✨ ខ្លីចំអត្ថន័យ:
            </span>
            <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {stats.compactCount ?? 0}/{stats.total}
            </span>
            {isCompactActiveView && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(168, 85, 247, 0.2)',
                color: '#D8B4FE',
                whiteSpace: 'nowrap',
              }}>
                កំពុងមើល
              </span>
            )}
          </div>

          <span
            data-testid="step-compact-status-badge"
            style={{
              fontSize: 'var(--text-2xs)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: cpState.status === 'failed'
                ? 'rgba(239, 68, 68, 0.18)'
                : (stats.compactPercent ?? 0) === 100
                  ? 'rgba(16, 185, 129, 0.16)'
                  : 'rgba(168, 85, 247, 0.14)',
              color: cpState.status === 'failed'
                ? '#FCA5A5'
                : (stats.compactPercent ?? 0) === 100
                  ? '#6EE7B7'
                  : '#D8B4FE',
              flexShrink: 0,
            }}
          >
            {cpState.status === 'failed' ? 'បរាជ័យ' : isCompactRunning ? `EP${cpState.currentEpIndex}/${cpState.totalEps}` : `${stats.compactPercent ?? 0}%`}
          </span>
        </div>

        {(!navOnly || isCompactRunning) && (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
          >
            {isCompactRunning ? (
              <button
                type="button"
                onClick={() => stopStep('compact')}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'rgba(239, 68, 68, 0.18)',
                  border: '1px solid rgba(239, 68, 68, 0.45)',
                  color: '#FCA5A5',
                }}
                title="បញ្ឈប់ការ Auto Compact"
              >
                <Square size={10} fill="currentColor" />
                <span>Stop</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  data-testid="btn-open-compact-modal"
                  onClick={() => setShowCompactConfirm(true)}
                  style={{
                    ...STEP_BTN_BASE,
                    background: 'linear-gradient(135deg, rgba(147, 51, 234, 0.22) 0%, rgba(124, 58, 237, 0.22) 100%)',
                    border: '1px solid rgba(168, 85, 247, 0.55)',
                    color: '#E9D5FF',
                  }}
                  title="បម្លែងគ្រប់ Script ជា «ខ្លីចំអត្ថន័យ» (Auto Compact)"
                >
                  <Play size={10} fill="currentColor" />
                  <span>Run 1-by-1</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowCompactConfirm(true)}
                  style={{
                    ...STEP_BTN_BASE,
                    background: 'var(--bg-elevated-panel)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                  title="បើកផ្ទាំងផ្ទៀងផ្ទាត់ Auto Compact"
                >
                  <Sparkles size={10} />
                  <span>ផ្ទាំងបម្លែង</span>
                </button>
              </>
            )}
          </div>
        )}

        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
          <div
            style={{
              height: '100%',
              width: `${Math.max(isCompactRunning ? 8 : 0, stats.compactPercent ?? 0)}%`,
              background: (stats.compactPercent ?? 0) === 100 ? '#10B981' : '#A855F7',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {/* ── CARD 2: 2. សំឡេងខ្មែរ AI ── */}
      <div
        data-testid="step-row-tts"
        data-active-stage={isTtsActiveView ? 'true' : 'false'}
        onClick={() => handleCardStageSelect('tts')}
        title={canSelectStage ? 'ចុចដើម្បីមើលតែជំហាន 2. សំឡេង AI នៅបញ្ជីខាងស្តាំ (ចុចម្តងទៀតដើម្បីមើលទាំងអស់)' : undefined}
        style={{
          position: 'relative',
          padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isTtsActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
          border: (isVoiceRunning || isTtsActiveView) ? '1px solid #F472B6' : '1px solid var(--border-subtle)',
          boxShadow: isTtsActiveView ? 'inset 3px 0 0 #F472B6' : 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: navOnly ? 6 : 8,
          overflow: 'hidden',
          cursor: canSelectStage ? 'pointer' : 'default',
          transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {isVoiceRunning ? (
              <Loader2 size={14} className="animate-spin" color="#F472B6" />
            ) : stats.voicePercent === 100 ? (
              <CheckCircle2 size={14} color="#34D399" />
            ) : (
              <Mic size={14} color="#F472B6" />
            )}
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
              2. សំឡេង AI:
            </span>
            <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {stats.voicedCount}/{stats.total}
            </span>
            {isTtsActiveView && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(244, 114, 182, 0.2)',
                color: '#F9A8D4',
                whiteSpace: 'nowrap',
              }}>
                កំពុងមើល
              </span>
            )}
          </div>

          <span
            data-testid="step3-status-badge"
            style={{
              fontSize: 'var(--text-2xs)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: vState.status === 'failed' ? 'rgba(239, 68, 68, 0.18)' : stats.voicePercent === 100 ? 'rgba(16, 185, 129, 0.16)' : 'rgba(244, 114, 182, 0.16)',
              color: vState.status === 'failed' ? '#FCA5A5' : stats.voicePercent === 100 ? '#6EE7B7' : '#F9A8D4',
              flexShrink: 0,
            }}
          >
            {vState.status === 'failed' ? 'បរាជ័យ' : isVoiceRunning ? `EP${vState.currentEpIndex}/${vState.totalEps}` : `${stats.voicePercent}%`}
          </span>
        </div>

        {(!navOnly || isVoiceRunning) && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
        >
          {isVoiceRunning ? (
            <button
              type="button"
              onClick={() => stopStep('voice')}
              style={{
                ...STEP_BTN_BASE,
                background: 'rgba(239, 68, 68, 0.18)',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                color: '#FCA5A5',
              }}
              title="បញ្ឈប់ការបង្កើតសំឡេង 1-by-1"
            >
              <Square size={10} fill="currentColor" />
              <span>Stop</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={async () => {
                  const unvoiced = targetEpisodes.filter((ep) => checkEpisodeHasScript(ep) && !hasVerifiedVoicePlacement(ep));
                  if (unvoiced.length === 0) {
                    if (typeof openStudioDialog === 'function') {
                      await openStudioDialog({
                        showCancel: false,
                        variant: 'info',
                        badge: 'AI VOICE READY',
                        title: 'គ្រប់ភាគទាំងអស់មានសំឡេង AI រួចរាល់ 100% ហើយ',
                        message: `គ្រប់ភាគទាំងអស់ (${targetEpisodes.length} ភាគ) មានសំឡេង AI រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បង្កើតសំឡេងឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ" (Re-Voice)។`,
                        confirmLabel: 'យល់ព្រម',
                      });
                    }
                    return;
                  }
                  runSequentialStep('voice', targetEpisodes, effectiveSetupOptions);
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'rgba(244, 114, 182, 0.14)',
                  border: '1px solid rgba(244, 114, 182, 0.38)',
                  color: '#F9A8D4',
                }}
                title="រត់បង្កើតសំឡេង AI ម្ដង ១ ភាគ (1-by-1)"
              >
                <Play size={10} fill="currentColor" />
                <span>Run 1-by-1</span>
              </button>
              <button
                type="button"
                data-testid="btn-bar-revoice"
                onClick={async () => {
                  const confirmed = typeof openStudioDialog === 'function'
                    ? await openStudioDialog({
                        variant: 'warning',
                        badge: 'RE-VOICE',
                        title: 'បង្កើតសំឡេង AI ឡើងវិញ?',
                        message: 'តើអ្នកពិតជាចង់បង្កើតសំឡេង AI ឡើងវិញមែនទេ? សំឡេងចាស់នឹងត្រូវលុបចេញ ដើម្បីបង្កើតសំឡេងថ្មី ដោយរក្សាទុក Script ដដែល។',
                        confirmLabel: 'បង្កើតឡើងវិញ',
                        cancelLabel: 'បោះបង់',
                      })
                    : true;
                  if (confirmed) {
                    runSequentialStep('voice', targetEpisodes, { ...effectiveSetupOptions, force: true });
                  }
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'var(--bg-elevated-panel)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
                title="បង្កើតសំឡេង AI ឡើងវិញ (Re-Voice ភាគដែលរើស)"
              >
                <RotateCcw size={10} />
                <span>ធ្វើឡើងវិញ</span>
              </button>
            </>
          )}
        </div>
        )}

        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
          <div
            style={{
              height: '100%',
              width: `${Math.max(isVoiceRunning ? 8 : 0, stats.voicePercent)}%`,
              background: stats.voicePercent === 100 ? '#10B981' : '#F472B6',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {/* ── CARD 3: 3. Auto-Fit Speed ── */}
      <div
        data-testid="step-row-autofit"
        data-active-stage={isAutofitActiveView ? 'true' : 'false'}
        onClick={() => handleCardStageSelect('autofit')}
        title={canSelectStage ? 'ចុចដើម្បីមើលតែជំហាន 3. Auto-Fit នៅបញ្ជីខាងស្តាំ (ចុចម្តងទៀតដើម្បីមើលទាំងអស់)' : undefined}
        style={{
          position: 'relative',
          padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isAutofitActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
          border: (isAutoFitRunning || isAutofitActiveView) ? '1px solid #FBBF24' : '1px solid var(--border-subtle)',
          boxShadow: isAutofitActiveView ? 'inset 3px 0 0 #FBBF24' : 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: navOnly ? 6 : 8,
          overflow: 'hidden',
          cursor: canSelectStage ? 'pointer' : 'default',
          transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {isAutoFitRunning ? (
              <Loader2 size={14} className="animate-spin" color="#FBBF24" />
            ) : stats.autofitPercent === 100 ? (
              <CheckCircle2 size={14} color="#34D399" />
            ) : (
              <Zap size={14} color="#FBBF24" />
            )}
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
              3. Auto-Fit:
            </span>
            <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {stats.autofitCount}/{stats.anyVoicedCount || stats.voicedCount || stats.total}
            </span>
            {isAutofitActiveView && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(245, 158, 11, 0.2)',
                color: '#FDE68A',
                whiteSpace: 'nowrap',
              }}>
                កំពុងមើល
              </span>
            )}
          </div>

          <span
            data-testid="step-autofit-status-badge"
            style={{
              fontSize: 'var(--text-2xs)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: stats.autofitPercent === 100 ? 'rgba(16, 185, 129, 0.16)' : 'rgba(245, 158, 11, 0.16)',
              color: stats.autofitPercent === 100 ? '#6EE7B7' : '#FDE68A',
              flexShrink: 0,
            }}
          >
            {isAutoFitRunning ? `EP${afState.currentEpIndex}/${afState.totalEps}` : `${stats.autofitPercent}%`}
          </span>
        </div>

        {(!navOnly || isAutoFitRunning) && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
        >
          {isAutoFitRunning ? (
            <button
              type="button"
              onClick={() => stopStep('autofit')}
              style={{
                ...STEP_BTN_BASE,
                background: 'rgba(239, 68, 68, 0.18)',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                color: '#FCA5A5',
              }}
              title="បញ្ឈប់ការ Auto-Fit Speed 1-by-1"
            >
              <Square size={10} fill="currentColor" />
              <span>Stop</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                data-testid="btn-bar-run-autofit"
                onClick={async () => {
                  const voicedTargets = targetEpisodes.filter((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep));
                  const unfitted = voicedTargets.filter((ep) => !checkEpisodeHasAutoFitReady(ep));
                  if (unfitted.length === 0) {
                    if (typeof openStudioDialog === 'function') {
                      await openStudioDialog({
                        showCancel: false,
                        variant: 'info',
                        badge: voicedTargets.length === 0 ? 'NO VOICE AUDIO' : 'AUTO-FIT READY',
                        title: voicedTargets.length === 0
                          ? 'មិនទាន់មានភាគដែលមានសំឡេង AI សម្រាប់ Auto-Fit ទេ'
                          : 'គ្រប់ភាគទាំងអស់បាន Auto-Fit Speed រួចរាល់ 100% ហើយ',
                        message: voicedTargets.length === 0
                          ? 'សូមបង្កើតសំឡេង AI (Step 2) ជាមុនសិន។'
                          : `គ្រប់ភាគទាំងអស់ (${voicedTargets.length} ភាគ) បាន Auto-Fit Speed រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់ Auto-Fit ឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ"។`,
                        confirmLabel: 'យល់ព្រម',
                      });
                    }
                    return;
                  }
                  runSequentialStep('autofit', unfitted, setupOptions);
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'rgba(245, 158, 11, 0.14)',
                  border: '1px solid rgba(245, 158, 11, 0.38)',
                  color: '#FDE68A',
                }}
                title="រត់ Auto-Fit Speed ម្ដង ១ ភាគ (1-by-1) គ្រប់ភាគដែលរើស"
              >
                <Play size={10} fill="currentColor" />
                <span>Run 1-by-1</span>
              </button>
              <button
                type="button"
                data-testid="btn-bar-reautofit"
                onClick={() => runSequentialStep('autofit', targetEpisodes.filter((ep) => checkEpisodeHasScript(ep) && checkEpisodeHasAnyVoiceAudio(ep)), { ...setupOptions, force: true })}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'var(--bg-elevated-panel)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
                title="ពន្លឿន Auto-Fit Speed ឡើងវិញគ្រប់ភាគ (Re-Fit)"
              >
                <RotateCcw size={10} />
                <span>ធ្វើឡើងវិញ</span>
              </button>
            </>
          )}
        </div>
        )}

        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
          <div
            style={{
              height: '100%',
              width: `${Math.max(isAutoFitRunning ? 8 : 0, stats.autofitPercent)}%`,
              background: stats.autofitPercent === 100 ? '#10B981' : '#F59E0B',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {/* ── CARD 4: 4. Clean BGM ── */}
      <div
        data-testid="step-row-demucs"
        data-active-stage={isDemucsActiveView ? 'true' : 'false'}
        onClick={() => handleCardStageSelect('demucs')}
        title={canSelectStage ? 'ចុចដើម្បីមើលតែជំហាន 4. Clean BGM នៅបញ្ជីខាងស្តាំ (ចុចម្តងទៀតដើម្បីមើលទាំងអស់)' : undefined}
        style={{
          position: 'relative',
          padding: navOnly ? '9px 11px 11px' : '10px 12px 12px',
          borderRadius: 'var(--radius-sm)',
          background: isDemucsActiveView ? 'var(--bg-active-card)' : 'var(--bg-secondary-panel)',
          border: (isCleanBgmRunning || isDemucsActiveView) ? '1px solid #34D399' : '1px solid var(--border-subtle)',
          boxShadow: isDemucsActiveView ? 'inset 3px 0 0 #34D399' : 'none',
          display: 'flex',
          flexDirection: 'column',
          gap: navOnly ? 6 : 8,
          overflow: 'hidden',
          cursor: canSelectStage ? 'pointer' : 'default',
          transition: 'border-color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {isCleanBgmRunning ? (
              <Loader2 size={14} className="animate-spin" color="#34D399" />
            ) : stats.cleanBgmPercent === 100 ? (
              <CheckCircle2 size={14} color="#34D399" />
            ) : (
              <VolumeX size={14} color="#34D399" />
            )}
            <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
              4. Clean BGM:
            </span>
            <span style={{ fontSize: 'var(--text-2xs)', fontFamily: 'var(--font-mono)', fontVariantNumeric: 'tabular-nums', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
              {stats.cleanBgmCount}/{stats.total}
            </span>
            {isDemucsActiveView && (
              <span style={{
                fontSize: '9.5px',
                fontWeight: 700,
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(16, 185, 129, 0.2)',
                color: '#6EE7B7',
                whiteSpace: 'nowrap',
              }}>
                កំពុងមើល
              </span>
            )}
          </div>

          <span
            data-testid="step4-status-badge"
            style={{
              fontSize: 'var(--text-2xs)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontWeight: 700,
              padding: '2px 7px',
              borderRadius: 'var(--radius-xs)',
              background: cState.status === 'failed'
                ? 'rgba(239, 68, 68, 0.18)'
                : cState.status === 'queued'
                  ? 'rgba(245, 158, 11, 0.18)'
                  : 'rgba(16, 185, 129, 0.16)',
              color: cState.status === 'failed'
                ? '#FCA5A5'
                : cState.status === 'queued'
                  ? '#FDE68A'
                  : '#6EE7B7',
              flexShrink: 0,
            }}
          >
            {cState.status === 'failed'
              ? 'បរាជ័យ'
              : cState.status === 'queued'
                ? 'ក្នុងជួរ'
                : isCleanBgmRunning
                  ? `EP${cState.currentEpIndex}/${cState.totalEps}`
                  : `${stats.cleanBgmPercent}%`}
          </span>
        </div>

        {/* Clean BGM Speed Mode Pill */}
        {!navOnly && (
        <div
          role="group"
          aria-label="Clean BGM Speed Mode"
          data-testid="clean-bgm-preset-bar"
          onClick={(e) => e.stopPropagation()}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flexWrap: 'wrap',
          }}
        >
          {SEPARATION_PRESET_OPTIONS.map((opt) => {
            const isSelected = activeSepPreset === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`btn-preset-${opt.id}`}
                aria-pressed={isSelected}
                disabled={isCleanBgmRunning}
                onClick={() => handleSelectSepPreset(opt.id)}
                title={opt.title}
                style={{
                  padding: '2px 7px',
                  borderRadius: 999,
                  fontSize: 'var(--text-2xs)',
                  fontWeight: isSelected ? 700 : 600,
                  lineHeight: 1.35,
                  cursor: isCleanBgmRunning ? 'not-allowed' : 'pointer',
                  opacity: isCleanBgmRunning && !isSelected ? 0.5 : 1,
                  background: isSelected ? opt.activeBg : 'var(--bg-elevated-panel)',
                  border: `1px solid ${isSelected ? opt.activeBorder : 'var(--border-subtle)'}`,
                  color: isSelected ? opt.activeColor : 'var(--text-secondary)',
                  whiteSpace: 'nowrap',
                  transition: 'all 0.15s ease',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        )}

        {/* Clean BGM Smart vs Full Mode Toggle */}
        {!navOnly && activeSepPreset !== 'fight_sfx' && (
        <div
          role="group"
          aria-label="Clean BGM Selective Mode"
          data-testid="clean-bgm-mode-bar"
          onClick={(e) => e.stopPropagation()}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            flexWrap: 'wrap',
          }}
        >
          {[
            {
              id: 'smart',
              label: '🎯 កាត់តែសំឡេងនិយាយចិន (Smart)',
              title: 'រក្សា Original 100% ក្រៅម៉ោង CSV (ភ្លេងច្រៀង, SFX កង្កែប/កំប្លែង, សើច) — កាត់តែក្នុងម៉ោងនិយាយចិន (Crossfade 40ms)',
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
          ].map((opt) => {
            const isSelected = activeCleanBgmMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                data-testid={`btn-card-clean-bgm-mode-${opt.id}`}
                aria-pressed={isSelected}
                disabled={isCleanBgmRunning}
                onClick={() => handleSelectCleanBgmMode(opt.id)}
                title={opt.title}
                style={{
                  padding: '2px 7px',
                  borderRadius: 999,
                  fontSize: 'var(--text-2xs)',
                  fontWeight: isSelected ? 700 : 600,
                  lineHeight: 1.35,
                  cursor: isCleanBgmRunning ? 'not-allowed' : 'pointer',
                  opacity: isCleanBgmRunning && !isSelected ? 0.5 : 1,
                  background: isSelected ? opt.activeBg : 'var(--bg-elevated-panel)',
                  border: `1px solid ${isSelected ? opt.activeBorder : 'var(--border-subtle)'}`,
                  color: isSelected ? opt.activeColor : 'var(--text-secondary)',
                  whiteSpace: 'nowrap',
                  transition: 'all 0.15s ease',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        )}

        {!navOnly && activeSepPreset !== 'fight_sfx' && activeCleanBgmMode === 'full' && (
          <div
            role="status"
            data-testid="clean-bgm-full-warning"
            onClick={(e) => e.stopPropagation()}
            style={{
              fontSize: '10.5px',
              fontWeight: 600,
              color: '#FDE68A',
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.38)',
              borderRadius: 6,
              padding: '4px 8px',
              lineHeight: 1.35,
            }}
          >
            ⚠️ Full mode លុបសំឡេងសើច/យំ/SFX ដើមចេញ — ចង់រក្សាសំឡេងសើចដើម សូមប្រើ Smart mode (default)
          </div>
        )}

        {!navOnly && activeSepPreset !== 'fight_sfx' && activeCleanBgmMode === 'smart' && targetEpisodes.some((ep) => {
          const art = ep?.separationArtifacts?.[activeSepPreset];
          return Boolean(
            art?.isLegacyStem ||
            art?.legacyStemWarning ||
            feature?.runnerLiveStats?.demucs?.[ep.id]?.legacyStemWarning
          );
        }) && (
          <div
            data-testid="card-clean-bgm-legacy-warning"
            style={{
              fontSize: '10.5px',
              fontWeight: 600,
              color: '#FDE68A',
              background: 'rgba(245, 158, 11, 0.14)',
              border: '1px solid rgba(245, 158, 11, 0.38)',
              borderRadius: 6,
              padding: '4px 8px',
              lineHeight: 1.35,
            }}
          >
            ⚠️ Cache ចាស់គ្មាន no_vocals_full.wav (no_vocals.wav អាចជា subtitle-hybrid) — ចុច Run 1-by-1 ឬ ធ្វើឡើងវិញ ដើម្បីរត់ Demucs ១ ដង
          </div>
        )}

        {(!navOnly || isCleanBgmRunning) && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}
        >
          {isCleanBgmRunning ? (
            <button
              type="button"
              onClick={() => stopStep('clean_bgm')}
              style={{
                ...STEP_BTN_BASE,
                background: 'rgba(239, 68, 68, 0.18)',
                border: '1px solid rgba(239, 68, 68, 0.45)',
                color: '#FCA5A5',
              }}
              title="បញ្ឈប់ការបំបែកសំឡេង 1-by-1"
            >
              <Square size={10} fill="currentColor" />
              <span>Stop</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={async () => {
                  const unseparated = targetEpisodes.filter((ep) => !checkEpisodeHasDemucsReady(ep, null, null, activeSepPreset, activeCleanBgmMode));
                  if (unseparated.length === 0) {
                    if (typeof openStudioDialog === 'function') {
                      await openStudioDialog({
                        showCancel: false,
                        variant: 'info',
                        badge: 'CLEAN BGM READY',
                        title: 'គ្រប់ភាគទាំងអស់មាន Clean BGM រួចរាល់ 100% ហើយ',
                        message: `គ្រប់ភាគទាំងអស់ (${targetEpisodes.length} ភាគ) បានបំបែកសំឡេង Clean BGM រួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។ ប្រសិនបើអ្នកចង់បំបែកឡើងវិញ សូមចុចប៊ូតុង "ធ្វើឡើងវិញ"។`,
                        confirmLabel: 'យល់ព្រម',
                      });
                    }
                    return;
                  }
                  runSequentialStep('clean_bgm', targetEpisodes, effectiveSetupOptions);
                }}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'rgba(16, 185, 129, 0.14)',
                  border: '1px solid rgba(16, 185, 129, 0.38)',
                  color: '#6EE7B7',
                }}
                title="រត់បំបែកសំឡេង Clean BGM ម្ដង ១ ភាគ (1-by-1)"
              >
                <Play size={10} fill="currentColor" />
                <span>Run 1-by-1</span>
              </button>
              <button
                type="button"
                data-testid="btn-bar-reclean-bgm"
                onClick={() => runSequentialStep('clean_bgm', targetEpisodes, { ...effectiveSetupOptions, force: true })}
                style={{
                  ...STEP_BTN_BASE,
                  background: 'var(--bg-elevated-panel)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
                title="បំបែកសំឡេង Clean BGM ឡើងវិញ (Re-Clean ភាគដែលរើស)"
              >
                <RotateCcw size={10} />
                <span>ធ្វើឡើងវិញ</span>
              </button>
            </>
          )}
        </div>
        )}

        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: 2, background: 'var(--border-subtle)' }}>
          <div
            style={{
              height: '100%',
              width: `${Math.max(isCleanBgmRunning ? 8 : 0, stats.cleanBgmPercent)}%`,
              background: '#10B981',
              transition: 'width 0.3s ease',
            }}
          />
        </div>
      </div>

      {/* ── AUTO COMPACT CONFIRMATION MODAL (Image 1 Style) ── */}
      {showCompactConfirm && typeof document !== 'undefined' && createPortal(
        <div
          data-testid="modal-dubbing-compact-confirm"
          style={{
            position: 'fixed',
            inset: 0,
            width: '100vw',
            height: '100vh',
            background: 'rgba(0, 0, 0, 0.75)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 9999999,
            padding: 16,
            pointerEvents: 'auto',
          }}
          onClick={(e) => {
            e.stopPropagation();
            setShowCompactConfirm(false);
          }}
        >
          <div
            style={{
              width: '100%',
              maxWidth: 480,
              background: '#0e1320',
              border: '1px solid rgba(168, 85, 247, 0.45)',
              borderRadius: 14,
              padding: '20px 22px',
              display: 'flex',
              flexDirection: 'column',
              gap: 14,
              boxShadow: '0 24px 50px rgba(0, 0, 0, 0.8), 0 0 25px rgba(168, 85, 247, 0.2)',
              color: '#f1f5f9',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', borderBottom: '1px solid rgba(255, 255, 255, 0.08)', paddingBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.92rem', fontWeight: 800, color: '#f3e8ff' }}>
                <Sparkles size={18} color="#c084fc" />
                <span>បម្លែងគ្រប់ Script ជា «ខ្លីចំអត្ថន័យ» (Auto Compact)</span>
              </div>
              <button
                type="button"
                onClick={() => setShowCompactConfirm(false)}
                style={{ background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', padding: 2 }}
              >
                <X size={16} />
              </button>
            </div>

            {/* Modal Body */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: '0.80rem', color: '#cbd5e1', lineHeight: 1.55 }}>
              <div style={{ background: 'rgba(168, 85, 247, 0.1)', border: '1px solid rgba(168, 85, 247, 0.25)', borderRadius: 8, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontWeight: 700, color: '#e9d5ff', fontSize: '0.84rem' }}>
                  តើអ្នកចង់បម្លែងគ្រប់ Script ទាំង {targetEpisodes.length} ភាគ {totalSegmentsCount > 0 ? `(${totalSegmentsCount} ឃ្លា)` : ''}?
                </div>
                <div style={{ color: '#d8b4fe', fontSize: '0.76rem' }}>
                  AI នឹងពិនិត្យបរិបទពេញភាគ ហើយកែតែឃ្លាដែលស្តាប់មិនធម្មជាតិ ឬវែងហួសពេលនិយាយ។
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 7, paddingLeft: 4 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Check size={14} color="#34d399" style={{ flexShrink: 0 }} />
                  <span><strong>កែតែឃ្លាដែលត្រូវការ៖</strong> រក្សាឃ្លាខ្មែរដែលនិយាយធម្មជាតិឱ្យនៅដដែល</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Check size={14} color="#34d399" style={{ flexShrink: 0 }} />
                  <span><strong>រក្សា TTS Ready៖</strong> បង្កើតសំឡេងឡើងវិញតែឃ្លាដែលបានកែពិតប្រាកដ</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Check size={14} color="#34d399" style={{ flexShrink: 0 }} />
                  <span><strong>Auto-Save៖</strong> រក្សាទុកទិន្នន័យដោយស្វ័យប្រវត្តក្នុង project</span>
                </div>
              </div>
            </div>

            {/* Modal Actions */}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 4, paddingTop: 10, borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
              <button
                type="button"
                onClick={() => setShowCompactConfirm(false)}
                style={{
                  padding: '8px 16px',
                  borderRadius: 6,
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  background: 'transparent',
                  color: '#94a3b8',
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                បោះបង់ (Cancel)
              </button>
              <button
                type="button"
                data-testid="btn-confirm-compact-now-batch"
                onClick={() => {
                  setShowCompactConfirm(false);
                  const uncompacted = targetEpisodes.filter((ep) => checkEpisodeHasScript(ep) && !checkEpisodeHasCompactReady(ep));
                  if (uncompacted.length === 0) {
                    if (typeof openStudioDialog === 'function') {
                      openStudioDialog({
                        showCancel: false,
                        variant: 'info',
                        badge: 'COMPACT READY',
                        title: 'គ្រប់ភាគទាំងអស់បានបម្លែង Script ខ្លីរួចរាល់ 100% ហើយ',
                        message: `គ្រប់ភាគទាំងអស់ (${targetEpisodes.length} ភាគ) បានបម្លែង Script ខ្លីរួចរាល់អស់ហើយ មិនបាច់រត់ឡើងវិញទេ។`,
                        confirmLabel: 'យល់ព្រម',
                      });
                    }
                    return;
                  }
                  runSequentialStep('compact', targetEpisodes, setupOptions);
                }}
                style={{
                  padding: '8px 18px',
                  borderRadius: 6,
                  border: '1px solid rgba(168, 85, 247, 0.7)',
                  background: 'linear-gradient(135deg, #9333ea 0%, #7c3aed 100%)',
                  color: '#ffffff',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  boxShadow: '0 2px 10px rgba(147, 51, 234, 0.4)',
                }}
              >
                <Sparkles size={14} />
                <span>បម្លែងទាំងអស់ឥឡូវនេះ (Start Auto Compact)</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
