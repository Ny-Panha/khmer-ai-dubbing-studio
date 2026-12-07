import React, { useMemo, useState } from 'react';
import { Zap, Rocket, Loader2, Download, Clock } from 'lucide-react';
import {
  AUTO_SPLIT_PRESETS,
  formatPartEpRange,
  formatDurationShort,
  partitionEpisodesByDuration,
} from '../../utils/autoSplitExportUtils';

function normalizeScopeItem(item) {
  return {
    id: item.ep?.id ?? item.id,
    episodeNumber: item.epNum ?? item.episodeNumber,
    title: item.title,
    durationSec: item.durationSec,
  };
}

function buildPartPreviewText(part) {
  const range = formatPartEpRange(part.startEp, part.endEp);
  const durLabel = part.estimatedDurationSec > 0
    ? `~${formatDurationShort(part.estimatedDurationSec)}`
    : 'កំពុងវាស់...';
  return { range, durLabel };
}

function AutoSplitDurationControls({ targetMinutes, onSelectPreset, onInputChange, onInputBlur, isDisabled }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
      {AUTO_SPLIT_PRESETS.map((preset) => {
        const isActive = Number(targetMinutes) === preset.minutes;
        return (
          <button
            key={preset.id}
            type="button"
            data-testid={`auto-split-preset-${preset.minutes}`}
            aria-pressed={isActive}
            disabled={isDisabled}
            onClick={() => onSelectPreset(preset.minutes)}
            style={{
              flex: '1 1 auto',
              padding: '5px 8px',
              borderRadius: 'var(--radius-xs)',
              border: isActive
                ? '1px solid rgba(56, 189, 248, 0.65)'
                : '1px solid var(--border-subtle)',
              background: isActive ? 'rgba(56, 189, 248, 0.18)' : 'var(--bg-desktop)',
              color: isActive ? '#7DD3FC' : 'var(--text-secondary)',
              fontSize: 'var(--text-2xs)',
              fontWeight: 700,
              fontFamily: 'var(--font-mono)',
              cursor: isDisabled ? 'not-allowed' : 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {preset.label}
          </button>
        );
      })}

      <label
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '3px 7px',
          borderRadius: 'var(--radius-xs)',
          background: 'var(--bg-desktop)',
          border: '1px solid var(--border-subtle)',
          fontSize: 'var(--text-2xs)',
          color: 'var(--text-secondary)',
        }}
        title="កំណត់ចំនួននាទីផ្ទាល់ខ្លួនក្នុង ១ Part"
      >
        <input
          type="number"
          min={1}
          max={600}
          step={5}
          aria-label="Custom minutes per part"
          data-testid="auto-split-custom-minutes"
          disabled={isDisabled}
          value={targetMinutes}
          onChange={onInputChange}
          onBlur={onInputBlur}
          style={{
            width: 44,
            background: 'transparent',
            border: 'none',
            outline: 'none',
            color: 'var(--text-primary)',
            fontSize: 'var(--text-2xs)',
            fontWeight: 700,
            fontFamily: 'var(--font-mono)',
            textAlign: 'right',
          }}
        />
        <span>នាទី</span>
      </label>
    </div>
  );
}

function AutoSplitPreviewList({ plannedParts, isProbingDurations }) {
  return (
    <div
      data-testid="auto-split-preview-list"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        maxHeight: 164,
        overflowY: 'auto',
        padding: '8px 9px',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-desktop)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {isProbingDurations && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 'var(--text-2xs)', color: '#7DD3FC' }}>
          <Loader2 size={11} className="animate-spin" />
          <span>កំពុងវាស់រយៈពេលភាគ (ffprobe)...</span>
        </div>
      )}

      {plannedParts.length === 0 ? (
        <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-secondary)', textAlign: 'center', padding: '4px 0' }}>
          មិនទាន់មានភាគដែលមាន Voice សម្រាប់បូក Auto ទេ។
        </div>
      ) : (
        plannedParts.map((part) => {
          const { range, durLabel } = buildPartPreviewText(part);
          return (
            <div
              key={part.partIndex}
              data-testid={`auto-split-preview-part-${part.partIndex}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 6,
                padding: '4px 7px',
                borderRadius: 'var(--radius-xs)',
                background: 'var(--bg-secondary-panel)',
                border: '1px solid var(--border-subtle)',
                fontSize: 'var(--text-2xs)',
              }}
            >
              <span style={{ fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap' }}>
                Part {part.partIndex}: <span style={{ color: '#7DD3FC', fontFamily: 'var(--font-mono)' }}>{range}</span>
              </span>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  color: '#6EE7B7',
                  fontFamily: 'var(--font-mono)',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                }}
              >
                <Clock size={10} />
                <span>({durLabel})</span>
              </span>
            </div>
          );
        })
      )}
    </div>
  );
}

function ScopeBadge({ isUsingSelectedScope, scopeEpisodeCount }) {
  return (
    <span
      data-testid="auto-split-scope-badge"
      style={{
        fontSize: 'var(--text-2xs)',
        fontWeight: 600,
        padding: '1px 7px',
        borderRadius: 'var(--radius-xs)',
        background: isUsingSelectedScope ? 'rgba(56, 189, 248, 0.14)' : 'rgba(16, 185, 129, 0.14)',
        border: isUsingSelectedScope
          ? '1px solid rgba(56, 189, 248, 0.35)'
          : '1px solid rgba(52, 211, 153, 0.35)',
        color: isUsingSelectedScope ? '#7DD3FC' : '#6EE7B7',
      }}
    >
      {isUsingSelectedScope
        ? `ជ្រើស ${scopeEpisodeCount} ភាគ`
        : `មាន Voice ${scopeEpisodeCount} ភាគ`}
    </span>
  );
}

function AutoSplitStartButton({ canStart, isAutoSplitRunning, runningPartLabel, partCount, onClick }) {
  return (
    <button
      type="button"
      data-testid="export-studio-auto-split-btn"
      disabled={!canStart}
      onClick={onClick}
      className="btn-primary"
      style={{
        width: '100%',
        minHeight: 42,
        padding: '10px 12px',
        fontSize: 'var(--text-body)',
        fontWeight: 700,
        background: canStart ? 'linear-gradient(135deg, #0284C7 0%, #059669 100%)' : undefined,
        borderColor: canStart ? 'rgba(52, 211, 153, 0.55)' : undefined,
        opacity: canStart ? 1 : 0.5,
        cursor: canStart ? 'pointer' : 'not-allowed',
      }}
    >
      {isAutoSplitRunning ? (
        <>
          <Loader2 size={16} className="animate-spin" />
          <span>កំពុង Render {runningPartLabel || `Part 1/${partCount}`}...</span>
        </>
      ) : (
        <>
          <Rocket size={15} />
          <span>🚀 Export Auto ទាំងអស់ ({partCount} Parts)</span>
        </>
      )}
    </button>
  );
}

export default function AutoSplitExportPanel({
  scopeItems = [],
  isUsingSelectedScope = false,
  isProbingDurations = false,
  autoDownload = true,
  onToggleAutoDownload,
  isDisabled = false,
  isAutoSplitRunning = false,
  runningPartLabel = null,
  onStartAutoSplit,
}) {
  const [targetMinutes, setTargetMinutes] = useState(115);

  const parsedMinutes = Number(targetMinutes);
  const effectiveMinutes = Number.isFinite(parsedMinutes) && parsedMinutes >= 1 ? parsedMinutes : 115;
  const maxDurationSec = Math.round(effectiveMinutes * 60);

  const safeItems = useMemo(() => (Array.isArray(scopeItems) ? scopeItems : []), [scopeItems]);
  const plannedParts = useMemo(
    () => partitionEpisodesByDuration(safeItems.map(normalizeScopeItem), maxDurationSec),
    [safeItems, maxDurationSec]
  );

  const partCount = plannedParts.length;
  const canStart = !isDisabled && partCount > 0 && safeItems.length > 0;

  const handleCustomInput = (e) => {
    const raw = e.target.value;
    if (raw === '') {
      setTargetMinutes('');
      return;
    }
    const parsed = Math.floor(Number(raw));
    if (Number.isFinite(parsed)) {
      setTargetMinutes(Math.max(1, Math.min(600, parsed)));
    }
  };

  const handleCustomBlur = () => {
    if (!Number.isFinite(parsedMinutes) || parsedMinutes < 1) {
      setTargetMinutes(115);
    }
  };

  const handleStartClick = () => {
    if (!canStart) return;
    onStartAutoSplit?.({
      episodeIds: safeItems.map((item) => item.ep?.id ?? item.id).filter(Boolean),
      maxDurationSec,
      autoDownload: Boolean(autoDownload),
    });
  };

  return (
    <section
      data-testid="export-studio-auto-split-panel"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        background: 'var(--bg-secondary-panel)',
        border: '1px solid rgba(56, 189, 248, 0.32)',
        borderRadius: 'var(--radius-md)',
        padding: '13px 14px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            fontSize: 'var(--text-sm)',
            fontWeight: 700,
            color: 'var(--text-primary)',
          }}
        >
          <Zap size={14} color="#38BDF8" />
          <span>⚡ បូក Auto តាមម៉ោង (Auto-Split)</span>
        </span>
        <ScopeBadge isUsingSelectedScope={isUsingSelectedScope} scopeEpisodeCount={safeItems.length} />
      </div>

      <AutoSplitDurationControls
        targetMinutes={targetMinutes}
        onSelectPreset={setTargetMinutes}
        onInputChange={handleCustomInput}
        onInputBlur={handleCustomBlur}
        isDisabled={isDisabled}
      />

      <AutoSplitPreviewList plannedParts={plannedParts} isProbingDurations={isProbingDurations} />

      <label
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 7,
          fontSize: 'var(--text-sm)',
          color: 'var(--text-primary)',
          cursor: 'pointer',
          userSelect: 'none',
        }}
      >
        <input
          type="checkbox"
          data-testid="auto-split-auto-download-checkbox"
          checked={Boolean(autoDownload)}
          onChange={(e) => onToggleAutoDownload?.(e.target.checked)}
          style={{ margin: 0, accentColor: '#10B981', cursor: 'pointer' }}
        />
        <Download size={13} color="#34D399" />
        <span style={{ fontWeight: 600 }}>Auto-Download ពេលចប់</span>
      </label>

      <AutoSplitStartButton
        canStart={canStart}
        isAutoSplitRunning={isAutoSplitRunning}
        runningPartLabel={runningPartLabel}
        partCount={partCount}
        onClick={handleStartClick}
      />
    </section>
  );
}
