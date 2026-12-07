import React from 'react';
import { Check, Loader2, Clock, AlertCircle, Download, Square, Film } from 'lucide-react';
import { formatDurationShort } from '../../utils/autoSplitExportUtils';

function getPartStatusVisual(part) {
  if (part.status === 'completed') {
    return {
      bg: 'rgba(16, 185, 129, 0.12)',
      border: '1px solid rgba(52, 211, 153, 0.4)',
      color: '#34D399',
      text: 'រួចរាល់ ✓',
      icon: 'completed',
    };
  }
  if (part.status === 'running') {
    return {
      bg: 'rgba(56, 189, 248, 0.14)',
      border: '1px solid rgba(56, 189, 248, 0.45)',
      color: '#38BDF8',
      text: `កំពុង Render ${part.progress || 0}%`,
      icon: 'running',
    };
  }
  if (part.status === 'failed') {
    return {
      bg: 'rgba(239, 68, 68, 0.12)',
      border: '1px solid rgba(248, 113, 113, 0.4)',
      color: '#FCA5A5',
      text: 'បរាជ័យ',
      icon: 'failed',
    };
  }
  if (part.status === 'cancelled') {
    return {
      bg: 'rgba(245, 158, 11, 0.1)',
      border: '1px solid rgba(251, 191, 36, 0.35)',
      color: '#FDE68A',
      text: 'បានបញ្ឈប់',
      icon: 'cancelled',
    };
  }
  return {
    bg: 'var(--bg-secondary-panel)',
    border: '1px solid var(--border-subtle)',
    color: 'var(--text-secondary)',
    text: 'រង់ចាំ (Queued)',
    icon: 'queued',
  };
}

function PartStatusIcon({ kind }) {
  if (kind === 'completed') return <Check size={12} />;
  if (kind === 'running') return <Loader2 size={12} className="animate-spin" />;
  if (kind === 'failed') return <AlertCircle size={12} />;
  if (kind === 'cancelled') return <Square size={10} />;
  return <Clock size={12} />;
}

function getPartDownloadHref(part) {
  return part?.result?.downloadUrl || part?.result?.videoUrl || null;
}

function getPartEpisodeCount(part) {
  return part?.episodeCount || part?.episodeIds?.length || 0;
}

function AutoSplitPartProgressRow({ part }) {
  const visual = getPartStatusVisual(part);
  const dlUrl = getPartDownloadHref(part);
  const durText = part.estimatedDurationSec > 0 ? `~${formatDurationShort(part.estimatedDurationSec)}` : null;
  const epCount = getPartEpisodeCount(part);

  return (
    <div
      data-testid={`auto-split-part-row-${part.partIndex}`}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        padding: '8px 10px',
        borderRadius: 'var(--radius-sm)',
        background: visual.bg,
        border: visual.border,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <span style={{ fontSize: 'var(--text-sm)', fontWeight: 700, color: 'var(--text-primary)' }}>
            {part.label}
          </span>
          {durText && (
            <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
              ({durText} · {epCount} ភាគ)
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <span
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 'var(--text-2xs)',
              fontWeight: 700,
              color: visual.color,
            }}
          >
            <PartStatusIcon kind={visual.icon} />
            <span>{visual.text}</span>
          </span>

          {part.status === 'completed' && dlUrl && (
            <a
              data-testid={`auto-split-download-part-${part.partIndex}`}
              href={dlUrl}
              download={part.result?.outputFilename || `Part${part.partIndex}.mp4`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '4px 9px',
                borderRadius: 'var(--radius-xs)',
                background: '#059669',
                border: '1px solid #10B981',
                color: '#FFFFFF',
                fontSize: 'var(--text-2xs)',
                fontWeight: 700,
                textDecoration: 'none',
              }}
            >
              <Download size={11} />
              <span>Download Part {part.partIndex}</span>
            </a>
          )}
        </div>
      </div>

      {part.status === 'running' && (
        <div style={{ width: '100%', height: 4, borderRadius: 2, background: 'var(--bg-desktop)', overflow: 'hidden' }}>
          <div
            style={{
              width: `${Math.max(3, part.progress || 0)}%`,
              height: '100%',
              background: 'var(--primary-accent)',
              transition: 'width 0.25s ease',
            }}
          />
        </div>
      )}
    </div>
  );
}

export function AutoSplitPartsProgressList({ parts = [] }) {
  if (!Array.isArray(parts) || parts.length === 0) return null;

  return (
    <div
      data-testid="export-studio-auto-split-parts-progress"
      style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
    >
      {parts.map((part) => (
        <AutoSplitPartProgressRow key={part.jobId || part.partIndex} part={part} />
      ))}
    </div>
  );
}

export function AutoSplitCompletedDownloads({ parts = [] }) {
  const completed = Array.isArray(parts)
    ? parts.filter((part) => part?.status === 'completed' && Boolean(getPartDownloadHref(part)))
    : [];

  if (completed.length === 0) return null;

  return (
    <div
      data-testid="export-studio-auto-split-downloads"
      style={{ display: 'flex', flexDirection: 'column', gap: 7 }}
    >
      {completed.map((part) => {
        const res = part.result;
        const durText = part.estimatedDurationSec > 0
          ? `~${formatDurationShort(part.estimatedDurationSec)}`
          : null;
        return (
          <div
            key={part.jobId || part.partIndex}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              padding: '9px 12px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-primary-panel)',
              border: '1px solid rgba(52, 211, 153, 0.4)',
            }}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
              <span style={{ fontSize: 'var(--text-body)', fontWeight: 700, color: 'var(--text-primary)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Film size={14} color="#34D399" />
                <span>{res.outputFilename || `Part${part.partIndex}.mp4`}</span>
              </span>
              <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-secondary)' }}>
                {part.label} • បូក {res.mergedCount || getPartEpisodeCount(part) || ''} ភាគ{durText ? ` (${durText})` : ''}
              </span>
            </div>
            <a
              data-testid={`export-studio-finished-download-part-${part.partIndex}`}
              href={getPartDownloadHref(part)}
              download={res.outputFilename || `Part${part.partIndex}.mp4`}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '7px 13px',
                borderRadius: 'var(--radius-sm)',
                background: '#059669',
                border: '1px solid #10B981',
                color: '#FFFFFF',
                fontSize: 'var(--text-sm)',
                fontWeight: 700,
                textDecoration: 'none',
                flexShrink: 0,
              }}
            >
              <Download size={14} />
              <span>Download Part {part.partIndex}</span>
            </a>
          </div>
        );
      })}
    </div>
  );
}
