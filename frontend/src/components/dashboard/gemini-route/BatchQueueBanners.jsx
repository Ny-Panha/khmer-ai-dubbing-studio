import React from 'react';
import { CheckCircle2, AlertCircle, X } from 'lucide-react';
import { STAGE_FOCUS_META } from '../BatchStageFocusBar';

const BANNER_THEMES = {
  info: {
    bg: 'rgba(56, 189, 248, 0.12)',
    border: '1px solid rgba(56, 189, 248, 0.35)',
    color: '#BAE6FD',
    testId: 'batch-info-banner',
    role: 'status',
  },
  success: {
    bg: 'rgba(16, 185, 129, 0.14)',
    border: '1px solid rgba(16, 185, 129, 0.35)',
    color: '#6EE7B7',
    testId: 'batch-success-banner',
  },
  error: {
    bg: 'rgba(239, 68, 68, 0.14)',
    border: '1px solid rgba(239, 68, 68, 0.35)',
    color: '#FCA5A5',
    testId: 'batch-error-banner',
  },
};

export function DismissibleNotificationBanner({ variant, message, onDismiss }) {
  if (!message) return null;
  const theme = BANNER_THEMES[variant];
  const Icon = variant === 'success' ? CheckCircle2 : AlertCircle;
  return (
    <div
      role={theme.role}
      data-testid={theme.testId}
      style={{
        marginBottom: 12,
        padding: '9px 14px',
        borderRadius: 'var(--radius-sm)',
        background: theme.bg,
        border: theme.border,
        color: theme.color,
        fontSize: 'var(--text-sm)',
        fontWeight: 600,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
      }}
    >
      <span style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        <Icon size={15} color={variant === 'info' ? '#38BDF8' : undefined} />
        <span>{message}</span>
      </span>
      <button
        type="button"
        onClick={onDismiss}
        style={{ background: 'none', border: 'none', color: theme.color, cursor: 'pointer', padding: 2 }}
      >
        <X size={14} />
      </button>
    </div>
  );
}

function resolveEmptyFilterMessage({ cardStageView, stageStatusFilter, stageSummary, episodesCount }) {
  if (cardStageView === 'all') {
    if (stageStatusFilter === 'done') {
      return 'មិនទាន់មានភាគណាបានបញ្ចប់គ្រប់ជំហាននៅឡើយទេ';
    }
    return `គ្រប់ភាគទាំងអស់ (${episodesCount}/${episodesCount}) បានបញ្ចប់ជំហាន 1, 2, និង 4 រួចរាល់ 100% ហើយ!`;
  }
  const stageLabel = (STAGE_FOCUS_META[cardStageView] && STAGE_FOCUS_META[cardStageView].label) || '';
  if (stageStatusFilter === 'todo') {
    if (cardStageView === 'translate' && (stageSummary.ocrReady || 0) > 0) {
      return `គ្រប់ភាគទាំងអស់ (${episodesCount}/${episodesCount}) មាន SRT ចិន / Script ខ្មែរ រួចរាល់ហើយ! (ចុច Tab "SRT ចិន" ដើម្បីប្រែជាខ្មែរតាម ChatGPT)`;
    }
    return `គ្រប់ភាគទាំងអស់ (${episodesCount}/${episodesCount}) បានធ្វើ ${stageLabel} រួចរាល់ 100% ហើយ!`;
  }
  if (stageStatusFilter === 'ocr_ready') {
    return 'មិនទាន់មានភាគណាមាន SRT ចិនរង់ចាំបកប្រែនៅឡើយទេ';
  }
  return `មិនទាន់មានភាគណាធ្វើ ${stageLabel} រួចនៅឡើយទេ`;
}

export function QueueEmptyState({
  episodes,
  cardStageView,
  stageStatusFilter,
  stageSummary,
  setStageStatusFilter,
  handleSelectAndShowAllEpisodes,
}) {
  if (episodes.length === 0) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: 220,
          padding: '28px 16px',
          color: 'var(--text-secondary)',
          gap: 12,
          background: 'var(--bg-primary-panel)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <AlertCircle size={36} color="var(--primary-accent)" />
        <div style={{ fontSize: 'var(--text-lg)', fontWeight: 700, color: 'var(--text-primary)' }}>មិនទាន់មានភាគវីដេអូទេ</div>
        <div style={{ fontSize: 'var(--text-sm)' }}>សូមបង្ហោះវីដេអូរឿងភាគក្នុង Tab &quot;ភាគ&quot; ជាមុនសិន។</div>
      </div>
    );
  }

  const msg = resolveEmptyFilterMessage({
    cardStageView,
    stageStatusFilter,
    stageSummary,
    episodesCount: episodes.length,
  });
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: 220,
        padding: '28px 16px',
        color: 'var(--text-secondary)',
        gap: 10,
        background: 'var(--bg-primary-panel)',
        border: '1px solid rgba(16, 185, 129, 0.35)',
        borderRadius: 'var(--radius-md)',
      }}
    >
      <CheckCircle2 size={34} color="var(--color-success)" />
      <div style={{ fontSize: 'var(--text-md)', fontWeight: 700, color: 'var(--text-primary)', textAlign: 'center' }}>
        {msg}
      </div>
      <button
        type="button"
        onClick={cardStageView !== 'all' ? () => setStageStatusFilter('all') : handleSelectAndShowAllEpisodes}
        style={{
          marginTop: 4,
          padding: '6px 14px',
          borderRadius: 'var(--radius-sm)',
          background: 'rgba(56, 189, 248, 0.14)',
          border: '1px solid rgba(56, 189, 248, 0.4)',
          color: '#38BDF8',
          fontSize: 'var(--text-sm)',
          fontWeight: 600,
          cursor: 'pointer',
        }}
      >
        បង្ហាញភាគទាំងអស់ ({episodes.length} ភាគ)
      </button>
    </div>
  );
}
