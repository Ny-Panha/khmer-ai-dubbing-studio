import React, { useState, useEffect, useRef } from 'react';
import { Terminal, ChevronDown, ChevronUp, CheckCircle2, Loader2, AlertCircle, Zap, Square } from 'lucide-react';
import StudioConfirmDialog from '../../common/StudioConfirmDialog';
import { subscribeToStepProgress } from '../../../services/stepProgressStream';

const TERMINAL_STATUSES = new Set(['completed', 'error', 'failed', 'cancelled']);

function mergeAutoFitLiveStats(liveStats, internalLiveStats) {
  const internalTerminal = TERMINAL_STATUSES.has(internalLiveStats?.status);
  const internalAhead = Number(internalLiveStats?.progress || 0) > Number(liveStats?.percent || 0);
  if (internalLiveStats && (internalTerminal || internalAhead)) {
    const internalLogs = internalLiveStats.logs || [];
    const propLogs = liveStats?.logs || [];
    return {
      ...internalLiveStats,
      percent: internalLiveStats.progress,
      logs: internalLogs.length >= propLogs.length ? internalLogs : propLogs,
    };
  }
  return liveStats || internalLiveStats;
}

function resolveCardTheme(isFailed, isDone) {
  if (isFailed) return { color: '#f87171', barColor: '#ef4444', border: 'rgba(239, 68, 68, 0.45)', statusTextColor: '#fca5a5' };
  if (isDone) return { color: '#34d399', barColor: '#10b981', border: 'rgba(16, 185, 129, 0.45)', statusTextColor: 'var(--text-secondary)' };
  return { color: '#FBBF24', barColor: '#F59E0B', border: 'rgba(245, 158, 11, 0.45)', statusTextColor: 'var(--text-secondary)' };
}

function resolveLogMessageColor(message) {
  if (!message) return '#e2e8f0';
  if (message.includes('✅') || message.includes('ជោគជ័យ')) return '#34d399';
  if (message.includes('❌') || message.includes('Failed')) return '#f87171';
  if (message.includes('⚡')) return '#FDE047';
  return '#e2e8f0';
}

function buildAutoFitMilestones(smoothProgress, isDone) {
  return [
    { key: 'scan', label: 'Scan', done: smoothProgress >= 25, active: smoothProgress >= 1 && smoothProgress < 25 },
    { key: 'stretch', label: 'Stretch', done: smoothProgress >= 60, active: smoothProgress >= 25 && smoothProgress < 60 },
    { key: 'align', label: 'Align', done: smoothProgress >= 85, active: smoothProgress >= 60 && smoothProgress < 85 },
    { key: 'sync', label: 'Sync', done: isDone, active: !isDone && smoothProgress >= 85 },
  ];
}

function StatusGlyph({ isFailed, isDone }) {
  if (isFailed) return <AlertCircle size={13} color="#f87171" style={{ flexShrink: 0 }} />;
  if (isDone) return <CheckCircle2 size={13} color="#34d399" style={{ flexShrink: 0 }} />;
  return <Zap size={13} color="#FBBF24" style={{ flexShrink: 0 }} />;
}

function AutoFitCardHeader({ isFailed, isDone, isCurrentRunning, onStopClick, showStop, smoothProgress, stateColor }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
        <StatusGlyph isFailed={isFailed} isDone={isDone} />
        <span style={{
          fontSize: '11.5px',
          fontWeight: 700,
          color: 'var(--text-primary)',
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}>
          3. Auto-Fit Speed
        </span>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
        {isCurrentRunning && showStop && (
          <button
            type="button"
            onClick={onStopClick}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: 3, height: 20, padding: '0 6px', borderRadius: 4,
              background: 'rgba(239, 68, 68, 0.16)', border: '1px solid rgba(239, 68, 68, 0.42)',
              color: '#fca5a5', fontSize: '10px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
            }}
            title="បញ្ឈប់ Auto-Fit Speed"
          >
            <Square size={8} fill="currentColor" />
            <span>Stop</span>
          </button>
        )}

        <span style={{
          fontSize: '12px', fontWeight: 800, fontFamily: 'var(--font-mono)',
          fontVariantNumeric: 'tabular-nums', color: stateColor, whiteSpace: 'nowrap',
        }}>
          {smoothProgress}%
        </span>
      </div>
    </div>
  );
}

function AutoFitMilestonesRow({ milestones }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 3 }}>
      {milestones.map((m) => {
        const bg = m.done ? 'rgba(16, 185, 129, 0.14)' : (m.active ? 'rgba(245, 158, 11, 0.18)' : 'rgba(255, 255, 255, 0.04)');
        const color = m.done ? '#34d399' : (m.active ? '#FBBF24' : '#64748b');
        return (
          <div
            key={m.key}
            style={{
              padding: '3px 2px',
              borderRadius: 4,
              fontSize: '10px',
              lineHeight: 1.2,
              textAlign: 'center',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              background: bg,
              color,
              fontWeight: (m.done || m.active) ? 700 : 500,
              border: m.active ? '1px solid rgba(245, 158, 11, 0.45)' : '1px solid transparent',
            }}
          >
            {m.done ? `✓ ${m.label}` : m.label}
          </div>
        );
      })}
    </div>
  );
}

function AutoFitConsoleDrawer({ logs, showConsole, onToggleConsole, consoleBottomRef, terminalColor }) {
  return (
    <div className="autofit-console-drawer" style={{
      background: '#07080C',
      border: '1px solid var(--border-subtle)',
      borderRadius: 6,
      overflow: 'hidden',
    }}>
      <button
        type="button"
        onClick={onToggleConsole}
        title="CONSOLE LOGS (Auto-Fit Speech Speed Engine)"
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
          <Terminal size={10} color={terminalColor} style={{ flexShrink: 0 }} />
          <span style={{
            fontSize: '10px',
            fontWeight: 700,
            color: '#94a3b8',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            textAlign: 'left',
          }}>
            CONSOLE LOGS (Auto-Fit Speech Speed Engine)
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, whiteSpace: 'nowrap' }}>
          <span style={{ fontSize: '10px', fontFamily: 'var(--font-mono)', color: '#64748b' }}>
            {logs.length}
          </span>
          {showConsole ? <ChevronUp size={11} color="#64748b" /> : <ChevronDown size={11} color="#64748b" />}
        </div>
      </button>

      {showConsole && (
        <div
          ref={consoleBottomRef}
          style={{
            padding: '7px 9px',
            maxHeight: 140,
            minHeight: 50,
            overflowY: 'auto',
            fontFamily: "'JetBrains Mono', 'Fira Code', 'Consolas', monospace",
            fontSize: '0.64rem',
            lineHeight: 1.5,
            color: '#cbd5e1',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
          }}
        >
          {logs.length === 0 ? (
            <div style={{ color: '#64748b', fontStyle: 'italic', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Loader2 size={10} className="animate-spin" color="#FBBF24" />
              <span>រង់ចាំ Console Logs ពី FFmpeg Service...</span>
            </div>
          ) : (
            logs.map((log, idx) => {
              const logText = log.message || log.text || (typeof log === 'string' ? log : '');
              return (
                <div key={idx} style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                  <span style={{ color: '#FBBF24', opacity: 0.65, flexShrink: 0, fontSize: '0.58rem' }}>
                    [{log.time || log.timestamp || 'LOG'}]
                  </span>
                  <span style={{ color: resolveLogMessageColor(log.message), wordBreak: 'break-word' }}>
                    {logText}
                  </span>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

function hasProgressUpdate(data) {
  const pct = Math.min(100, Math.max(0, Number(data?.progress || 0)));
  return pct > 0 || (Array.isArray(data?.logs) && data.logs.length > 0) || data?.status === 'completed' || data?.status === 'error';
}

function useAutoFitProgressStream(isCurrentRunning, ep, seriesId, runStartedAt = 0, parentExplicitlyRunning = false) {
  const [internalLiveStats, setInternalLiveStats] = useState(null);

  useEffect(() => {
    setInternalLiveStats(null);
    if (!isCurrentRunning || !ep?.id) return;
    const sId = seriesId || ep?.seriesId || 'drama_project';
    const epId = ep.id;
    const minUpdatedAt = runStartedAt > 0 ? runStartedAt : Date.now();

    const poll = async () => {
      try {
        const res = await fetch(`/api/audio/autofit-progress?seriesId=${encodeURIComponent(sId)}&episodeId=${encodeURIComponent(epId)}`);
        if (!res.ok) return null;
        const data = await res.json();
        return data?.success ? data : null;
      } catch (_err) {
        return null;
      }
    };

    return subscribeToStepProgress({
      step: 'autofit',
      seriesId: sId,
      episodeId: epId,
      minUpdatedAt,
      poll,
      onProgress: (data) => {
        if (!hasProgressUpdate(data)) return;
        if (parentExplicitlyRunning && data?.status === 'completed') {
          const eventUpdatedAt = Number(data?.updatedAt || 0);
          if (eventUpdatedAt > 0 && eventUpdatedAt < minUpdatedAt) return;
        }
        setInternalLiveStats(data);
      },
    });
  }, [isCurrentRunning, ep, seriesId, runStartedAt, parentExplicitlyRunning]);

  return internalLiveStats;
}

function useSmoothProgress(targetPercent) {
  const [smoothProgress, setSmoothProgress] = useState(targetPercent || 5);

  useEffect(() => {
    if (smoothProgress === targetPercent) return;
    const step = targetPercent > smoothProgress ? 1 : -1;
    const diff = Math.abs(targetPercent - smoothProgress);
    const delay = Math.max(16, Math.floor(250 / (diff || 1)));
    const timer = setTimeout(() => {
      setSmoothProgress((prev) => {
        const next = prev + step;
        return ((step > 0 && next >= targetPercent) || (step < 0 && next <= targetPercent)) ? targetPercent : next;
      });
    }, delay);
    return () => clearTimeout(timer);
  }, [targetPercent, smoothProgress]);

  return smoothProgress;
}

function resolveTargetPercent(live, isCurrentRunning, isDone, isFailed) {
  if (!isCurrentRunning && !isDone && !isFailed) return 0;
  const raw = live.percent ?? live.progress ?? 10;
  return Math.min(100, Math.max(0, raw));
}

function deriveCardState(currentLive, isCurrentRunning) {
  const live = currentLive || {};
  const isDone = Boolean(live.isDone || live.status === 'completed' || (live.percent ?? 0) >= 100);
  const isFailed = Boolean(live.isFailed || live.status === 'error');
  const targetPercent = resolveTargetPercent(live, isCurrentRunning, isDone, isFailed);
  const logs = Array.isArray(live.logs) ? live.logs : [];
  const defaultMsg = isDone ? 'ពន្លឿនឃ្លា Fit ស្មើ Subtitle 100%' : 'កំពុងវិភាគ និងពន្លឿនសំឡេង...';
  return { isDone, isFailed, targetPercent, logs, statusMessage: live.message || defaultMsg };
}

/**
 * EpisodeAutoFitProgressCard:
 * Dynamic 0% - 100% smooth runner, glowing golden-amber progress bar, 4 visual milestones,
 * and collapsible Live Console Terminal Drawer for Step 3 (Auto-Fit Speech Speed).
 */
export default function EpisodeAutoFitProgressCard({
  liveStats,
  ep,
  seriesId = null,
  onKill = null,
  onRequestConfirm = null,
  isCurrentRunning = true,
}) {
  const internalLiveStats = useAutoFitProgressStream(
    isCurrentRunning,
    ep,
    seriesId,
    Number(liveStats?.runStartedAt) || 0,
    Boolean(isCurrentRunning && liveStats?.isDone === false)
  );
  const currentLive = mergeAutoFitLiveStats(liveStats, internalLiveStats);
  const { isDone, isFailed, targetPercent, logs, statusMessage } = deriveCardState(currentLive, isCurrentRunning);
  const smoothProgress = useSmoothProgress(targetPercent);
  const [showConsole, setShowConsole] = useState(false);
  const [showKillConfirm, setShowKillConfirm] = useState(false);
  const consoleBottomRef = useRef(null);

  useEffect(() => {
    if (consoleBottomRef.current) {
      consoleBottomRef.current.scrollTop = consoleBottomRef.current.scrollHeight;
    }
  }, [logs.length, smoothProgress, showConsole]);

  const theme = resolveCardTheme(isFailed, isDone && !currentLive?.reviewNeeded);
  const milestones = buildAutoFitMilestones(smoothProgress, isDone);
  const episodeLabel = ep?.episodeNumber || ep?.id;

  const handleStopClick = () => {
    if (typeof onRequestConfirm === 'function') {
      onRequestConfirm({
        title: `បញ្ឈប់ Auto-Fit Speed ភាគ ${episodeLabel}?`,
        message: 'តើអ្នកចង់បញ្ឈប់ការ Auto-Fit Speed លើភាគនេះដែរឬទេ?',
        confirmLabel: 'បញ្ឈប់ (Stop)',
        cancelLabel: 'បន្តដំណើរការ',
        isDestructive: true,
        onConfirm: () => onKill(ep),
      });
      return;
    }
    setShowKillConfirm(true);
  };

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      style={{
        background: 'rgba(245, 158, 11, 0.06)',
        border: `1px solid ${theme.border}`,
        borderRadius: 6,
        padding: '8px 9px',
        display: 'flex',
        flexDirection: 'column',
        gap: 7,
      }}
    >
      <AutoFitCardHeader
        isFailed={isFailed}
        isDone={isDone && !currentLive?.reviewNeeded}
        isCurrentRunning={isCurrentRunning}
        showStop={Boolean(onKill)}
        onStopClick={handleStopClick}
        smoothProgress={smoothProgress}
        stateColor={theme.color}
      />

      <div
        title={currentLive?.message || ''}
        style={{
          fontSize: '10.5px',
          color: theme.statusTextColor,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          lineHeight: 1.3,
        }}
      >
        {statusMessage}
      </div>

      <div style={{
        width: '100%',
        height: 4,
        background: 'rgba(255, 255, 255, 0.08)',
        borderRadius: 9999,
        overflow: 'hidden',
      }}>
        <div
          style={{
            height: '100%',
            width: `${Math.max(4, Math.min(100, smoothProgress))}%`,
            transition: 'width 0.22s ease-out',
            background: theme.barColor,
            borderRadius: 9999,
          }}
        />
      </div>

      <AutoFitMilestonesRow milestones={milestones} />

      <AutoFitConsoleDrawer
        logs={logs}
        showConsole={showConsole}
        onToggleConsole={() => setShowConsole((prev) => !prev)}
        consoleBottomRef={consoleBottomRef}
        terminalColor={theme.color}
      />

      {showKillConfirm && (
        <StudioConfirmDialog
          isOpen={showKillConfirm}
          title={`បញ្ឈប់ Auto-Fit Speed ភាគ ${episodeLabel}?`}
          message="តើអ្នកពិតជាចង់បញ្ឈប់ការដំណើរការ Auto-Fit Speed លើភាគនេះមែនទេ?"
          confirmLabel="បញ្ឈប់ (Stop)"
          cancelLabel="បន្តដំណើរការ"
          isDestructive={true}
          onConfirm={() => {
            setShowKillConfirm(false);
            if (onKill) onKill(ep);
          }}
          onCancel={() => setShowKillConfirm(false)}
        />
      )}
    </div>
  );
}
