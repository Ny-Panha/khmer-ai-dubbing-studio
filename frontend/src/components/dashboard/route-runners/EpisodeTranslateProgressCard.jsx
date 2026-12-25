import React, { useState, useEffect, useRef } from 'react';
import { reviewMessage, scriptReview } from '../../../features/dubbing-runner/scriptReview.js';
import { Terminal, ChevronDown, ChevronUp, AlertCircle, CheckCircle2, Clock, Loader2, RotateCcw, Wrench } from 'lucide-react';
import StudioConfirmDialog from '../../common/StudioConfirmDialog';

/**
 * EpisodeTranslateProgressCard:
 * Dynamic 0% - 100% smooth runner, glowing progress bar, 4 visual milestones,
 * and collapsible Live Console Terminal Drawer for Step 1 (Gemini Route Translation & ASR).
 */
export default function EpisodeTranslateProgressCard({
  activeJob,
  assignedKeyNum,
  episodeNumber = null,
  isQueued,
  isFailed = false,
  isCancelled = false,
  onRetry = null,
  onRepair = null,
  onKill = null,
  onRequestConfirm = null,
}) {
  const targetProgress = isQueued
    ? 0
    : Math.min(100, Math.max(0, Number(activeJob?.progress ?? activeJob?.percent ?? 0)));
  const [smoothProgress, setSmoothProgress] = useState(targetProgress || (isQueued ? 0 : 1));
  const [showConsole, setShowConsole] = useState(false);
  const [showKillConfirm, setShowKillConfirm] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [stopError, setStopError] = useState(null);
  const consoleBottomRef = useRef(null);

  useEffect(() => {
    if (smoothProgress === targetProgress) return;
    const step = targetProgress > smoothProgress ? 1 : -1;
    const diff = Math.abs(targetProgress - smoothProgress);
    const delay = Math.max(16, Math.floor(350 / (diff || 1)));

    const timer = setTimeout(() => {
      setSmoothProgress((prev) => {
        const next = prev + step;
        if ((step > 0 && next >= targetProgress) || (step < 0 && next <= targetProgress)) {
          return targetProgress;
        }
        return next;
      });
    }, delay);

    return () => clearTimeout(timer);
  }, [targetProgress, smoothProgress]);

  const logs = Array.isArray(activeJob?.logs) ? activeJob.logs : [];

  useEffect(() => {
    if (consoleBottomRef.current) {
      consoleBottomRef.current.scrollTop = consoleBottomRef.current.scrollHeight;
    }
  }, [logs.length, smoothProgress, showConsole]);

  const effectiveStopping = isStopping || Boolean(activeJob?.isStopping);
  const effectiveCancelled = (isCancelled || activeJob?.status === 'cancelled') && !effectiveStopping;
  const effectiveFailed = isFailed && !effectiveCancelled && !effectiveStopping;

  const isRepairJob = Boolean(
    activeJob?.mode === 'repair_broken' ||
    activeJob?.type === 'repair_broken' ||
    activeJob?.config?.isRepairBroken === true ||
    activeJob?.config?.mode === 'repair_broken'
  );
  const repairStats = activeJob?.repairStats || activeJob?.finalResult?.repairStats || null;
  const resolvedEpNumber =
    episodeNumber ||
    activeJob?.episodeNumber ||
    activeJob?.config?.episodeNumber ||
    repairStats?.episodeNumber ||
    null;
  const epLabelPrefix = resolvedEpNumber ? `EP${resolvedEpNumber}` : (activeJob?.episodeId || '');
  const repairTotalBroken = Number(
    repairStats?.totalBroken ??
    activeJob?.config?.initialTotalBroken ??
    activeJob?.config?.initialTextBroken ??
    activeJob?.totalSegments ??
    0
  );
  const repairRepairedCount = Number(
    repairStats?.repairedCount ??
    activeJob?.finalResult?.fixedCount ??
    activeJob?.finalResult?.textFixed ??
    0
  );
  const repairRemainingBroken = Number(
    repairStats?.remainingBroken ??
    activeJob?.finalResult?.remainingCount ??
    Math.max(0, repairTotalBroken - repairRepairedCount)
  );
  const repairStage = String(activeJob?.currentStage || activeJob?.stage || '').toLowerCase();
  const placement = activeJob?.finalResult?.speechPlacement;
  const stepIndex = /generatemodespecificscript|translateandvalidate|validatesubtitle|persistscript|stage[6-9]/.test(repairStage) ? 3
    : /reconcile|stitching|stage5/.test(repairStage) ? 2
    : /analyzedialogueaudio|chunkasr|stage4/.test(repairStage) ? 1
    : /ocr|extractchinese|chunkprocessing|stage3/.test(repairStage) ? 0
    : smoothProgress >= 72 ? 3 : smoothProgress >= 65 ? 2 : smoothProgress >= 50 ? 1 : 0;
  const isRepairPartial = Boolean(
    isRepairJob && (activeJob?.status === 'partial' || activeJob?.status === 'review_needed')
  );

  const rawMessage = activeJob?.stageMessage || activeJob?.message || '';
  const review = activeJob?.status === 'completed' || (!activeJob?.status && activeJob?.isDone)
    ? scriptReview(activeJob.finalResult, activeJob.reviewSummary) : null;
  const isOcrOnlyJob = !isRepairJob && Boolean(
    activeJob?.ocrOnly ||
    activeJob?.config?.ocrOnly ||
    activeJob?.generationMode === 'ocr_only' ||
    activeJob?.config?.generationMode === 'ocr_only' ||
    /OCR Only|Chinese\s*\.?SRT|Subtitle ចិន/i.test(rawMessage)
  );
  const metaProviderUsed =
    activeJob?.finalResult?.pipelineMeta?.translationProviderUsed ||
    activeJob?.finalResult?.step1Timing?.providerUsed ||
    null;
  const metaFallbackUsed = Boolean(
    activeJob?.finalResult?.pipelineMeta?.fallbackUsed ||
    activeJob?.finalResult?.step1Timing?.fallbackUsed ||
    /Fallback/i.test(rawMessage)
  );
  const requestedJobProvider = String(
    activeJob?.finalResult?.pipelineMeta?.requestedTranslationProvider ||
    activeJob?.config?.translationProvider ||
    activeJob?.translationProvider ||
    ''
  ).toLowerCase();
  const providerDisplayLabel = (() => {
    if (isOcrOnlyJob) return null;
    if (metaProviderUsed === 'muse4ai+gemini_fallback') return 'Muse4AI → Gemini';
    if (metaProviderUsed === 'muse4ai') return 'Muse4AI @translator';
    if (metaProviderUsed === 'openai') return 'OpenAI GPT';
    if (metaProviderUsed === 'gemini' && requestedJobProvider === 'muse4ai') return 'Gemini (Muse4AI fallback)';
    if (requestedJobProvider === 'muse4ai' || /Muse4AI/i.test(rawMessage)) {
      return metaFallbackUsed ? 'Muse4AI → Gemini' : 'Muse4AI @translator';
    }
    if (requestedJobProvider === 'openai') return 'OpenAI GPT';
    if (metaProviderUsed === 'gemini' || requestedJobProvider === 'gemini') return 'Gemini';
    return null;
  })();
  const isNonGeminiProvider = Boolean(providerDisplayLabel && !providerDisplayLabel.startsWith('Gemini'));
  const milestoneProviderName = providerDisplayLabel
    ? (providerDisplayLabel.startsWith('Muse4AI') ? 'Muse4AI' : providerDisplayLabel)
    : 'AI';
  const consoleProviderLabel = isNonGeminiProvider
    ? providerDisplayLabel
    : `Gemini AI Key #${assignedKeyNum}`;
  const queueSlotLabel = isNonGeminiProvider
    ? providerDisplayLabel
    : `Gemini Key #${assignedKeyNum}`;
  const batchMatch = rawMessage.match(/(?:Batch|Chunk)\s+(\d+\s*\/\s*\d+)/i);
  const finalMuseStats = activeJob?.finalResult?.pipelineMeta?.museStats || activeJob?.finalResult?.step1Timing?.museStats || null;
  const chunkCountLabel = batchMatch
    ? `Chunk ${batchMatch[1].replace(/\s+/g, '')}`
    : (finalMuseStats?.chunksSent
      ? `Chunk ${finalMuseStats.chunksSucceeded || 0}/${finalMuseStats.chunksSent}`
      : null);
  const message = effectiveStopping
    ? (isRepairJob ? 'កំពុងបញ្ឈប់ការជួសជុល (Stopping Repair...)...' : 'កំពុងផ្ញើសញ្ញាបញ្ឈប់ និងរំលត់ដំណើរការ (Stopping...)...')
    : (stopError
      ? `⚠️ ${stopError}`
      : (effectiveCancelled
        ? (rawMessage || (isRepairJob ? 'ការជួសជុលត្រូវបានបញ្ឈប់ (Repair cancelled)' : 'ការងារត្រូវបានបញ្ឈប់ (Job cancelled)'))
        : (effectiveFailed
          ? (rawMessage ? rawMessage.replace(/^បរាជ័យ:\s*/, '') : (isRepairJob ? 'ការជួសជុលបរាជ័យ' : 'ការងារបានបរាជ័យ'))
          : (rawMessage || (isRepairJob
            ? (isQueued
              ? `រង់ចាំជួសជុលឃ្លាខូច (${repairTotalBroken} ឃ្លា)...`
              : `កំពុងជួសជុលឃ្លាខូច (${repairRepairedCount}/${repairTotalBroken} ឃ្លា)...`)
            : (isQueued
              ? (isOcrOnlyJob ? 'ក្នុង Queue (រង់ចាំចាប់ Subtitle ចិន .SRT)...' : `ក្នុង Queue (រង់ចាំ Route Key #${assignedKeyNum})...`)
              : (isOcrOnlyJob ? 'កំពុងចាប់ Subtitle ចិន (.SRT Only · OCR + ASR)...' : 'កំពុងដំណើរការ Step 1…')))))));
  const isDone = (smoothProgress >= 100 || activeJob?.status === 'completed') && !effectiveFailed && !effectiveCancelled && !effectiveStopping && !isRepairPartial;

  // Repair-specific 4-stage milestone resolution: Scan -> Repair -> Validate -> Save
  const repairStageOrder = (() => {
    if (!isRepairJob) return 0;
    if (isDone || repairStage === 'completed') return 4;
    if (repairStage === 'repair_save' || smoothProgress >= 90) return 3;
    if (repairStage === 'repair_validate' || smoothProgress >= 80) return 2;
    if (repairStage === 'repair_translate' || repairStage === 'repair_tts' || repairStage === 'repair_sync' || smoothProgress >= 20) return 1;
    return 0;
  })();

  // Theme styling based on state
  const stateColor = effectiveStopping
    ? '#f59e0b'
    : (effectiveCancelled
      ? '#fb923c'
      : (effectiveFailed ? '#ef4444' : (isDone ? '#10b981' : (isQueued ? '#fbbf24' : '#38bdf8'))));
  const stateBorder = effectiveStopping
    ? 'rgba(245, 158, 11, 0.55)'
    : (effectiveCancelled
      ? 'rgba(251, 146, 60, 0.55)'
      : (effectiveFailed
        ? 'rgba(239, 68, 68, 0.55)'
        : (isDone
          ? 'rgba(16, 185, 129, 0.5)'
          : (isQueued ? 'rgba(251, 191, 36, 0.45)' : 'rgba(56, 189, 248, 0.5)'))));

  const handlePerformKill = async () => {
    if (typeof onKill !== 'function') return;
    setIsStopping(true);
    setStopError(null);
    try {
      const res = await onKill(activeJob);
      if (res && res.success === false) {
        setStopError(res.error || 'Failed to stop translate process');
      }
    } catch (err) {
      setStopError(err?.message || 'Failed to stop translate process');
    } finally {
      setIsStopping(false);
    }
  };

  return (
    <div
      data-testid={isRepairJob ? 'repair-progress-card' : 'translate-progress-card'}
      data-job-mode={isRepairJob ? 'repair_broken' : (isOcrOnlyJob ? 'ocr_only' : 'translate')}
      onClick={(e) => e.stopPropagation()}
      style={{
        background: isRepairJob ? 'rgba(245, 158, 11, 0.06)' : 'rgba(56, 189, 248, 0.05)',
        border: `1px solid ${stateBorder}`,
        borderRadius: 6,
        padding: '8px 9px',
        display: 'flex',
        flexDirection: 'column',
        gap: 7,
      }}
    >
      {/* Header: Stage info + Big Tabular Percentage / Retry button */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          {effectiveStopping ? (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(245, 158, 11, 0.2)',
              border: '1px solid rgba(245, 158, 11, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#f59e0b',
              boxShadow: '0 0 10px rgba(245, 158, 11, 0.35)',
              flexShrink: 0,
            }}>
              <Loader2 size={15} className="animate-spin" />
            </div>
          ) : effectiveCancelled ? (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(251, 146, 60, 0.2)',
              border: '1px solid rgba(251, 146, 60, 0.45)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fb923c',
              boxShadow: '0 0 10px rgba(251, 146, 60, 0.35)',
              flexShrink: 0,
            }}>
              <AlertCircle size={15} />
            </div>
          ) : effectiveFailed ? (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(239, 68, 68, 0.2)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#ef4444',
              boxShadow: '0 0 10px rgba(239, 68, 68, 0.4)',
              flexShrink: 0,
            }}>
              <AlertCircle size={15} />
            </div>
          ) : isDone ? (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(16, 185, 129, 0.2)',
              border: '1px solid rgba(16, 185, 129, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#10b981',
              boxShadow: '0 0 10px rgba(16, 185, 129, 0.35)',
              flexShrink: 0,
            }}>
              <CheckCircle2 size={15} />
            </div>
          ) : isQueued ? (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(251, 191, 36, 0.2)',
              border: '1px solid rgba(251, 191, 36, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fbbf24',
              flexShrink: 0,
            }}>
              <Clock size={14} />
            </div>
          ) : (
            <div style={{
              width: 26,
              height: 26,
              borderRadius: '50%',
              background: 'rgba(56, 189, 248, 0.2)',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#38bdf8',
              boxShadow: '0 0 12px rgba(56, 189, 248, 0.35)',
              flexShrink: 0,
            }}>
              <Loader2 size={15} className="animate-spin" />
            </div>
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{
              fontSize: '0.80rem',
              fontWeight: 800,
              color: effectiveStopping ? '#fde68a' : (effectiveCancelled ? '#fed7aa' : (effectiveFailed ? '#fca5a5' : '#f8fafc')),
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              letterSpacing: '-0.01em',
            }}>
              {isRepairJob ? (
                effectiveStopping
                  ? `🛑 Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — កំពុងបញ្ឈប់...`
                  : effectiveCancelled
                    ? `🛑 Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — ត្រូវបានបញ្ឈប់`
                    : effectiveFailed
                      ? `⚠️ Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — បរាជ័យ`
                      : isRepairPartial
                        ? `⚠️ Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — កែបាន ${repairRepairedCount}/${repairTotalBroken}`
                        : isDone
                          ? `✅ Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — រួចរាល់ (${repairRepairedCount}/${repairTotalBroken || repairRepairedCount})`
                          : isQueued
                            ? `⏳ Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — រង់ចាំ Queue`
                            : `🔧 Repair${epLabelPrefix ? ` ${epLabelPrefix}` : ''} — កំពុងជួសជុលឃ្លាខូច`
              ) : (
                effectiveStopping
                  ? (isOcrOnlyJob ? '🛑 1. កំពុងបញ្ឈប់ .SRT (Stopping...)' : '🛑 1. កំពុងបញ្ឈប់ (Stopping...)')
                  : (effectiveCancelled
                    ? (isOcrOnlyJob ? '🛑 1. ចាប់ .SRT ត្រូវបានបញ្ឈប់ (Cancelled)' : '🛑 1. Translate Script ត្រូវបានបញ្ឈប់ (Cancelled)')
                    : (effectiveFailed
                      ? (isOcrOnlyJob ? '⚠️ 1. ចាប់ .SRT បរាជ័យ (OCR Error)' : '⚠️ 1. Translate Script បរាជ័យ (Stage Error)')
                      : (isDone
                        ? (review ? reviewMessage(review) : isOcrOnlyJob ? '🎉 📄 1. ចាប់ Subtitle ចិន (.SRT) រួចរាល់ 100%' : '🎉 📝 1. Translate Script ជោគជ័យ 100%')
                        : (isQueued
                          ? (isOcrOnlyJob ? '⏳ 📄 1. ចាប់ Subtitle ចិន (.SRT Queue)' : `⏳ 📝 1. Translate Script (រង់ចាំ Route Key #${assignedKeyNum})`)
                          : (isOcrOnlyJob ? '📄 1. កំពុងចាប់ Subtitle ចិន (.SRT)...' : '📝 1. កំពុងវិភាគ & បកប្រែ...')))))
              )}
            </div>
            {isRepairJob && (
              <div
                data-testid="repair-counts-strip"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  flexWrap: 'wrap',
                  fontSize: '0.65rem',
                  fontFamily: 'var(--font-mono)',
                  color: '#cbd5e1',
                  marginTop: 1,
                }}
              >
                {resolvedEpNumber && (
                  <span style={{ color: '#fde68a', fontWeight: 700 }}>ភាគទី {resolvedEpNumber}</span>
                )}
                <span>ឃ្លាខូច: <strong style={{ color: '#fca5a5' }}>{repairTotalBroken}</strong></span>
                <span>•</span>
                <span>ជួសជុលរួច: <strong style={{ color: '#34d399' }}>{repairRepairedCount}/{repairTotalBroken}</strong></span>
                <span>•</span>
                <span>នៅសល់: <strong style={{ color: repairRemainingBroken > 0 ? '#fbbf24' : '#34d399' }}>{repairRemainingBroken}</strong></span>
              </div>
            )}
            <div
              style={{
                fontSize: '0.68rem',
                color: effectiveStopping ? '#fde68a' : (effectiveCancelled ? '#fb923c' : (effectiveFailed ? '#f87171' : (isDone ? '#34d399' : (isQueued ? '#fbbf24' : '#94a3b8')))),
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
              title={message}
            >
              {message}
            </div>
            {(providerDisplayLabel || chunkCountLabel) && (
              <div
                data-testid="translate-provider-chunk-strip"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  marginTop: 2,
                  fontSize: '0.64rem',
                  fontFamily: 'var(--font-mono)',
                  color: '#cbd5e1',
                }}
              >
                {providerDisplayLabel && (
                  <span
                    data-testid="translate-provider-badge"
                    style={{
                      padding: '0 5px',
                      borderRadius: 4,
                      background: metaFallbackUsed
                        ? 'rgba(245, 158, 11, 0.16)'
                        : (providerDisplayLabel.startsWith('Muse4AI') ? 'rgba(16, 185, 129, 0.16)' : 'rgba(56, 189, 248, 0.14)'),
                      border: metaFallbackUsed
                        ? '1px solid rgba(245, 158, 11, 0.4)'
                        : (providerDisplayLabel.startsWith('Muse4AI') ? '1px solid rgba(52, 211, 153, 0.4)' : '1px solid rgba(56, 189, 248, 0.35)'),
                      color: metaFallbackUsed
                        ? '#FDE68A'
                        : (providerDisplayLabel.startsWith('Muse4AI') ? '#6EE7B7' : '#7DD3FC'),
                      fontWeight: 700,
                    }}
                  >
                    {providerDisplayLabel}
                  </span>
                )}
                {chunkCountLabel && (
                  <span data-testid="translate-chunk-count" style={{ color: '#94A3B8', fontWeight: 700 }}>
                    {chunkCountLabel}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Counter or Retry/Repair Buttons on Failure/Cancellation / Kill Button */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, marginLeft: 8 }}>
          {(effectiveFailed || effectiveCancelled) ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
              {typeof onRepair === 'function' && !effectiveCancelled && !isOcrOnlyJob && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRepair();
                  }}
                  style={{
                    background: 'linear-gradient(135deg, rgba(251, 146, 60, 0.28) 0%, rgba(234, 88, 12, 0.45) 100%)',
                    border: '1px solid rgba(251, 146, 60, 0.65)',
                    color: '#ffedd5',
                    borderRadius: 6,
                    padding: '4px 9px',
                    fontSize: '0.70rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                    boxShadow: '0 0 10px rgba(251, 146, 60, 0.3)',
                    flexShrink: 0,
                  }}
                  title="ជួសជុលតែឃ្លាដែលខូច (Repair broken segments)"
                >
                  <Wrench size={11} />
                  <span>ជួសជុល</span>
                </button>
              )}
              <button
                type="button"
                disabled={effectiveStopping}
                onClick={(e) => {
                  e.stopPropagation();
                  if (effectiveStopping) return;
                  if (typeof onRetry === 'function') onRetry();
                }}
                style={{
                  background: effectiveCancelled
                    ? 'linear-gradient(135deg, rgba(251, 146, 60, 0.28) 0%, rgba(234, 88, 12, 0.45) 100%)'
                    : 'linear-gradient(135deg, rgba(239, 68, 68, 0.28) 0%, rgba(220, 38, 38, 0.45) 100%)',
                  border: effectiveCancelled
                    ? '1px solid rgba(251, 146, 60, 0.65)'
                    : '1px solid rgba(239, 68, 68, 0.65)',
                  color: '#ffffff',
                  borderRadius: 6,
                  padding: '4px 10px',
                  fontSize: '0.70rem',
                  fontWeight: 800,
                  cursor: effectiveStopping ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  boxShadow: effectiveCancelled
                    ? '0 0 14px rgba(251, 146, 60, 0.35)'
                    : '0 0 14px rgba(239, 68, 68, 0.35)',
                  transition: 'all 0.15s ease',
                  flexShrink: 0,
                  opacity: effectiveStopping ? 0.6 : 1,
                }}
                title={effectiveStopping ? 'កំពុងរង់ចាំ Worker បញ្ឈប់...' : 'Retry ដំណើរការ Translation ឡើងវិញ (ធ្វើឡើងវិញ)'}
              >
                <RotateCcw size={12} />
                <span>ធ្វើឡើងវិញ (Retry)</span>
              </button>
            </div>
          ) : (
            <>
              {!isDone && onKill && (
                <button
                  type="button"
                  disabled={effectiveStopping}
                  onClick={async (e) => {
                    e.stopPropagation();
                    if (effectiveStopping) return;
                    if (typeof onRequestConfirm === 'function') {
                      const confirmed = await onRequestConfirm({
                        variant: 'danger',
                        badge: isRepairJob ? 'STOP REPAIR' : (isOcrOnlyJob ? 'STOP SRT OCR' : 'KILL TRANSLATE'),
                        title: isRepairJob
                          ? 'បញ្ឈប់ការជួសជុលឃ្លាខូចនេះ?'
                          : (isOcrOnlyJob ? 'បញ្ឈប់ការចាប់ .SRT នេះ?' : 'បញ្ឈប់ (Kill) ដំណើរការ Translate នេះ?'),
                        subtitle: epLabelPrefix ? `Episode: ${epLabelPrefix}` : (activeJob?.episodeId ? `Episode: ${activeJob.episodeId}` : ''),
                        message: isRepairJob
                          ? 'តើអ្នកពិតជាចង់បញ្ឈប់ការជួសជុលឃ្លាខូចសម្រាប់ភាគនេះមែនទេ? ឃ្លាដែលបានកែរួចនឹងត្រូវរក្សាទុក។'
                          : (isOcrOnlyJob ? 'តើអ្នកពិតជាចង់បញ្ឈប់ការចាប់ Chinese .SRT នេះមែនទេ?' : 'តើអ្នកពិតជាចង់បញ្ឈប់ (Kill) ដំណើរការ Translate នេះមែនទេ?'),
                        confirmLabel: isRepairJob ? 'បញ្ឈប់ Repair' : 'បញ្ឈប់ (Kill)',
                        cancelLabel: 'បន្តដំណើរការ',
                      });
                      if (confirmed) {
                        await handlePerformKill();
                      }
                      return;
                    }
                    setShowKillConfirm(true);
                  }}
                  data-testid={isRepairJob ? 'btn-stop-repair-job' : 'btn-stop-translate-job'}
                  title={isRepairJob ? 'Stop Repair Job' : 'Kill Translate Process'}
                  style={{
                    background: effectiveStopping ? 'rgba(245, 158, 11, 0.2)' : 'rgba(239, 68, 68, 0.16)',
                    border: effectiveStopping ? '1px solid rgba(245, 158, 11, 0.48)' : '1px solid rgba(239, 68, 68, 0.42)',
                    color: effectiveStopping ? '#fde68a' : '#fca5a5',
                    height: 20,
                    padding: '0 6px',
                    borderRadius: 4,
                    fontSize: '10px',
                    fontWeight: 700,
                    cursor: effectiveStopping ? 'wait' : 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 3,
                    whiteSpace: 'nowrap',
                    opacity: effectiveStopping ? 0.75 : 1,
                  }}
                >
                  {effectiveStopping ? (
                    <>
                      <Loader2 size={10} className="animate-spin" />
                      <span>Stop...</span>
                    </>
                  ) : (
                    <span>Stop</span>
                  )}
                </button>
              )}
              {isDone && (activeJob?.finalResult?.step1Timing || activeJob?.finalResult?.pipelineMeta?.step1Timing) && (() => {
                const t = activeJob?.finalResult?.step1Timing || activeJob?.finalResult?.pipelineMeta?.step1Timing;
                return (
                  <span
                    data-testid="step1-timing-badge"
                    style={{
                      fontSize: '10px',
                      fontWeight: 700,
                      fontFamily: 'var(--font-mono)',
                      padding: '1px 5px',
                      borderRadius: 4,
                      background: t.mode === 'fast' ? 'rgba(234, 179, 8, 0.18)' : 'rgba(168, 85, 247, 0.18)',
                      border: t.mode === 'fast' ? '1px solid rgba(250, 204, 21, 0.45)' : '1px solid rgba(192, 132, 252, 0.45)',
                      color: t.mode === 'fast' ? '#FEF08A' : '#E9D5FF',
                      whiteSpace: 'nowrap',
                      flexShrink: 0,
                    }}
                    title={`OCR ${t.stages?.ocrSec ?? 0}s · ASR ${t.stages?.asrSec ?? 0}s${t.mode === 'fast' ? '' : ` · Acoustic ${t.stages?.acousticSec ?? 0}s · SpkID ${t.stages?.speakerIdSec ?? 0}s`} · Trans ${t.stages?.translateSec ?? 0}s · Calls ${t.geminiCalls ?? 0} · Retries ${t.retryCount ?? 0}`}
                  >
                    {t.modeLabel || (t.mode === 'fast' ? 'Script Fast' : 'Script Full')} · {Number(t.totalSec || 0).toFixed(1)}s
                  </span>
                );
              })()}
              <span style={{
                fontSize: '12px',
                fontWeight: 800,
                fontFamily: 'var(--font-mono)',
                fontVariantNumeric: 'tabular-nums',
                color: stateColor,
                whiteSpace: 'nowrap',
                flexShrink: 0,
              }}>
                {smoothProgress}%
              </span>
            </>
          )}
        </div>
      </div>

      {/* Glowing Progress Bar Track */}
      <div style={{
        width: '100%',
        height: 6,
        background: 'rgba(255, 255, 255, 0.08)',
        borderRadius: 9999,
        overflow: 'hidden',
        position: 'relative',
      }}>
        <div
          style={{
            height: '100%',
            width: `${Math.max(isQueued ? 0 : 3, Math.min(100, smoothProgress))}%`,
            transition: 'width 0.22s ease-out',
            background: isStopping
              ? 'linear-gradient(90deg, #f59e0b, #fbbf24)'
              : (effectiveCancelled
                ? 'linear-gradient(90deg, #ea580c, #fb923c)'
                : (effectiveFailed
                  ? 'linear-gradient(90deg, #f87171, #ef4444)'
                  : (isDone
                    ? 'linear-gradient(90deg, #10b981, #34d399)'
                    : (isQueued
                      ? 'linear-gradient(90deg, #f59e0b, #fbbf24)'
                      : 'linear-gradient(90deg, rgba(59, 130, 246, 0.4), #38bdf8, rgba(6, 182, 212, 0.4))')))),
            borderRadius: 9999,
            boxShadow: isStopping
              ? '0 0 12px rgba(245, 158, 11, 0.6)'
              : (effectiveCancelled
                ? '0 0 12px rgba(251, 146, 60, 0.6)'
                : (effectiveFailed
                  ? '0 0 12px rgba(239, 68, 68, 0.7)'
                  : (isDone
                    ? '0 0 12px rgba(16, 185, 129, 0.7)'
                    : (isQueued ? 'none' : '0 0 12px rgba(56, 189, 248, 0.5)')))),
          }}
        />
      </div>

      {/* 4 Crisp Single-Line Milestones */}
      {isRepairJob ? (
        <div data-testid="repair-milestones" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 3 }}>
          {[
            { key: 'scan', label: 'Scan', stepIdx: 0 },
            { key: 'repair', label: 'Repair', stepIdx: 1 },
            { key: 'validate', label: 'Validate', stepIdx: 2 },
            { key: 'save', label: 'Save', stepIdx: 3 },
          ].map(({ key, label, stepIdx }) => {
            const isStepDone = isDone || repairStageOrder > stepIdx;
            const isStepActive = !isQueued && !isStepDone && repairStageOrder === stepIdx;
            const isStepFailed = effectiveFailed && isStepActive;
            return (
              <div
                key={key}
                data-testid={`repair-stage-${key}`}
                style={{
                  padding: '3px 2px',
                  borderRadius: 4,
                  fontSize: '10px',
                  lineHeight: 1.2,
                  textAlign: 'center',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  background: isStepFailed
                    ? 'rgba(239, 68, 68, 0.2)'
                    : (isStepDone ? 'rgba(16, 185, 129, 0.14)' : (isStepActive ? 'rgba(245, 158, 11, 0.2)' : 'rgba(255, 255, 255, 0.04)')),
                  color: isStepFailed
                    ? '#f87171'
                    : (isStepDone ? '#34d399' : (isStepActive ? '#fde68a' : '#64748b')),
                  fontWeight: (isStepDone || isStepActive) ? 700 : 500,
                  border: isStepFailed
                    ? '1px solid rgba(239, 68, 68, 0.6)'
                    : (isStepActive ? '1px solid rgba(245, 158, 11, 0.5)' : '1px solid transparent'),
                }}
              >
                {isStepFailed ? `! ${label}` : (isStepDone ? `✓ ${label}` : label)}
              </div>
            );
          })}
        </div>
      ) : (
      <div data-testid="translate-milestones" style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 4 }}>
        {['1 OCR subtitle', '2 ASR timing', '3 Place segments', isOcrOnlyJob ? '4 Save SRT' : `4 ${milestoneProviderName} Khmer`].map((label, index) => {
          const done = isDone || index < stepIndex;
          const active = !isDone && index === stepIndex;
          const color = active && isFailed ? '#f87171' : done ? '#34d399' : active ? '#7dd3fc' : '#94a3b8';
          return (
            <div key={label} aria-current={active ? 'step' : undefined}
              style={{ padding: '4px 6px', fontSize: 11, borderRadius: 4, color, background: active ? '#0c3049' : '#ffffff0a' }}>
              {done ? '✓ ' : ''}{label}
            </div>
          );
        })}
        {placement?.reviewCount > 0 && (
          <div style={{ gridColumn: '1 / -1', color: '#facc15', fontSize: 11 }}>
            ASR {placement.matched}/{placement.total} · Review {placement.reviewCount}
            {(placement.unmatchedSpeech || []).map(({startSec, endSec}, i) => (
              <div key={i}>⚠ Speech without OCR · {startSec}s – {endSec}s</div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* Collapsible Live Console Terminal Drawer */}
      <div className="translate-console-drawer" style={{
        background: '#07080C',
        border: '1px solid var(--border-subtle)',
        borderRadius: 6,
        overflow: 'hidden',
      }}>
        {/* Console Header Toggle */}
        <button
          type="button"
          data-testid={isRepairJob ? 'repair-console-toggle' : 'translate-console-toggle'}
          onClick={() => setShowConsole(!showConsole)}
          title={isRepairJob
            ? 'CONSOLE LOGS — REPAIR'
            : (isOcrOnlyJob ? `CONSOLE LOGS (Chinese .SRT · OCR + Key #${assignedKeyNum})` : `CONSOLE LOGS (${consoleProviderLabel})`)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            padding: '4px 8px',
            background: 'rgba(255, 255, 255, 0.02)',
            border: 'none',
            borderBottom: showConsole ? '1px solid rgba(255, 255, 255, 0.06)' : 'none',
            cursor: 'pointer',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
            <Terminal size={10} color={isFailed ? '#ef4444' : (isRepairJob ? '#fbbf24' : (isOcrOnlyJob ? '#34d399' : '#38bdf8'))} style={{ flexShrink: 0 }} />
            <span style={{
              fontSize: '10px',
              fontWeight: 700,
              color: isRepairJob ? '#fde68a' : (isOcrOnlyJob ? '#6ee7b7' : '#94a3b8'),
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              textAlign: 'left',
            }}>
              {isRepairJob
                ? 'CONSOLE LOGS — REPAIR'
                : (isOcrOnlyJob
                  ? 'CONSOLE LOGS (10-Step ចិន .SRT · OCR+ASR)'
                  : `CONSOLE LOGS (${consoleProviderLabel})`)}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, whiteSpace: 'nowrap' }}>
            <span style={{
              width: 5,
              height: 5,
              borderRadius: '50%',
              background: stateColor,
            }} />
            <span style={{ fontSize: '9.5px', color: stateColor, fontWeight: 700 }}>
              {isFailed ? 'FAILED' : (isDone ? 'DONE' : (isQueued ? 'QUEUE' : 'LIVE'))}
            </span>
            {showConsole ? <ChevronUp size={11} color="#64748b" /> : <ChevronDown size={11} color="#64748b" />}
          </div>
        </button>

        {/* Console Body */}
        {showConsole && (
          <div
            ref={consoleBottomRef}
            style={{
              maxHeight: 105,
              overflowY: 'auto',
              padding: '7px 9px',
              fontFamily: "'JetBrains Mono', 'Fira Code', 'Consolas', monospace",
              fontSize: '0.64rem',
              lineHeight: 1.5,
              color: '#cbd5e1',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
            }}
          >
            {logs.length > 0 ? (
              logs.map((log, lIdx) => {
                const timeStr = log.timestamp || (log.time ? new Date(log.time).toLocaleTimeString() : new Date().toLocaleTimeString());
                const prg = typeof log.progress === 'number' ? log.progress : 0;
                const isFail = log.message?.includes('បរាជ័យ') || log.message?.includes('Error') || log.message?.includes('401') || log.message?.includes('failed');
                const logColor = isFail ? '#f87171' : (prg >= 100 ? '#10b981' : (prg >= 50 ? '#38bdf8' : '#94a3b8'));
                return (
                  <div key={lIdx} style={{ color: logColor, wordBreak: 'break-word' }}>
                    <span style={{ color: '#64748b' }}>[{timeStr}]</span> <span style={{ color: '#0ea5e9' }}>[{prg}%]</span> {log.message || log.stage}
                  </div>
                );
              })
            ) : isFailed ? (
              <div style={{ color: '#f87171' }}>
                [{new Date().toLocaleTimeString()}] ❌ {message}
              </div>
            ) : isQueued ? (
              <div style={{ color: '#fbbf24' }}>
                [{new Date().toLocaleTimeString()}] [0%] ⏳ Enqueued: {isRepairJob
                  ? `រង់ចាំជួសជុលឃ្លាខូច (${repairTotalBroken} ឃ្លា)...`
                  : (isOcrOnlyJob
                    ? 'រង់ចាំ Slot ចាប់ Subtitle ចិន (.SRT)...'
                    : `រង់ចាំ Worker Slot ទំនេរ (${queueSlotLabel})...`)}
              </div>
            ) : isRepairJob ? (
              <>
                <div style={{ color: '#fde68a' }}>
                  រកឃើញឃ្លាខូច: {repairTotalBroken}
                </div>
                <div style={{ color: '#38bdf8' }}>
                  ជួសជុលរួច: {repairRepairedCount}/{repairTotalBroken} ឃ្លា (នៅសល់: {repairRemainingBroken})
                </div>
                <div style={{ color: '#34d399' }}>
                  រក្សាឃ្លាល្អដដែល
                </div>
              </>
            ) : isOcrOnlyJob ? (
              <>
                <div style={{ color: '#64748b' }}>
                  [{new Date().toLocaleTimeString()}] [0%] 📄 Start 10-Step Chinese .SRT pipeline (OCR + SenseVoice ASR + Reconcile)...
                </div>
                {smoothProgress >= 10 && (
                  <div style={{ color: '#34d399' }}>
                    [{new Date().toLocaleTimeString()}] [10%] 🔍 Ingest: ផ្ទៀងផ្ទាត់វីដេអូភាគ...
                  </div>
                )}
                {smoothProgress >= 25 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [25%] 📊 Visual OCR: កំពុងចាប់ & ផ្ទៀងអក្សរចិនលើវីដេអូ...
                  </div>
                )}
                {smoothProgress >= 50 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [50%] 🎙️ ASR timing
                  </div>
                )}
                {smoothProgress >= 65 && (
                  <div style={{ color: '#7dd3fc' }}>[65%] Place segments</div>
                )}
                {smoothProgress >= 75 && (
                  <div style={{ color: '#34d399' }}>
                    [{new Date().toLocaleTimeString()}] [75%] 💾 Save .SRT: រក្សាទុកអក្សរចិន verified_chinese.srt (រំលង Translate)...
                  </div>
                )}
                {smoothProgress >= 100 && (
                  <div style={{ color: '#10b981' }}>
                    [{new Date().toLocaleTimeString()}] [100%] 🎉 រួចរាល់ 100% — អាច Download .SRT ឬ Import Khmer .SRT បាន!
                  </div>
                )}
              </>
            ) : (
              <>
                <div style={{ color: '#64748b' }}>
                  [{new Date().toLocaleTimeString()}] [0%] 🚀 Start pipeline: Key #{assignedKeyNum} routed...
                </div>
                {smoothProgress >= 10 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [10%] 🔍 Ingest: ផ្ទៀងផ្ទាត់វីដេអូភាគ & បង្កើត Proxies...
                  </div>
                )}
                {smoothProgress >= 25 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [25%] 📊 Video OCR: ស្កេន Hardcoded Subtitles តាម Video Chunks...
                  </div>
                )}
                {smoothProgress >= 50 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [50%] 🎙️ ASR timing
                  </div>
                )}
                {smoothProgress >= 65 && (
                  <div style={{ color: '#7dd3fc' }}>[65%] Place segments</div>
                )}
                {smoothProgress >= 75 && (
                  <div style={{ color: '#38bdf8' }}>
                    [{new Date().toLocaleTimeString()}] [75%] 📝 {milestoneProviderName} Khmer
                  </div>
                )}
                {smoothProgress >= 100 && (
                  <div style={{ color: '#10b981' }}>
                    [{new Date().toLocaleTimeString()}] [100%] 🎉 完成: រៀបចំ Script សម្រេច 100%
                  </div>
                )}
              </>
            )}
            {!isDone && !isQueued && !isFailed && (
              <div style={{ color: '#38bdf8', opacity: 0.8, animation: 'pulse 1s infinite' }}>
                ▍
              </div>
            )}
          </div>
        )}
      </div>
      <StudioConfirmDialog
        isOpen={showKillConfirm}
        variant="danger"
        badge={isRepairJob ? 'STOP REPAIR' : (isOcrOnlyJob ? 'STOP SRT OCR' : 'KILL TRANSLATE')}
        title={isRepairJob
          ? 'បញ្ឈប់ការជួសជុលឃ្លាខូចនេះ?'
          : (isOcrOnlyJob ? 'បញ្ឈប់ការចាប់ .SRT នេះ?' : 'បញ្ឈប់ (Kill) ដំណើរការ Translate នេះ?')}
        subtitle={epLabelPrefix ? `Episode: ${epLabelPrefix}` : (activeJob?.episodeId ? `Episode: ${activeJob.episodeId}` : '')}
        message={isRepairJob
          ? 'តើអ្នកពិតជាចង់បញ្ឈប់ការជួសជុលឃ្លាខូចសម្រាប់ភាគនេះមែនទេ? ឃ្លាដែលបានកែរួចនឹងត្រូវរក្សាទុក។'
          : (isOcrOnlyJob ? 'តើអ្នកពិតជាចង់បញ្ឈប់ការចាប់ Chinese .SRT នេះមែនទេ?' : 'តើអ្នកពិតជាចង់បញ្ឈប់ (Kill) ដំណើរការ Translate នេះមែនទេ?')}
        confirmLabel={isRepairJob ? '🛑 បញ្ឈប់ Repair' : '🛑 បញ្ឈប់ (Kill)'}
        cancelLabel="បន្តដំណើរការ"
        onConfirm={async () => {
          setShowKillConfirm(false);
          await handlePerformKill();
        }}
        onCancel={() => setShowKillConfirm(false)}
      />
    </div>
  );
}

