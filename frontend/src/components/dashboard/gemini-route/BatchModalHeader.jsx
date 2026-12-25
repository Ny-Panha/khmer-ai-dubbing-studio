import React, { useEffect, useState } from 'react';
import { Cpu, X } from 'lucide-react';
import { computeHeaderQuotaBadge } from './geminiRouteBatchHelpers';

function hasActiveQuotaCooldown(keysHealth) {
  if (!keysHealth) return false;
  const keys = Array.isArray(keysHealth.keys) ? keysHealth.keys : [];
  return keys.some((k) => Number(k?.cooldownRemainingSec || k?.retryAfterSec || 0) > 0);
}

export default function BatchModalHeader({
  keysHealth,
  quotaNowMs,
  onOpenQuotaModal,
  handleOpenQuotaConsole,
  onClose,
}) {
  const [localNowMs, setLocalNowMs] = useState(() => Date.now());
  const needsTick = quotaNowMs == null && hasActiveQuotaCooldown(keysHealth);
  useEffect(() => {
    if (!needsTick) return undefined;
    const timer = setInterval(() => setLocalNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsTick]);
  const effectiveNowMs = quotaNowMs ?? localNowMs;
  const { pillColor, pillBg, pillBorder, pillLabel } = computeHeaderQuotaBadge(keysHealth, effectiveNowMs);

  return (
    <div
      data-testid="batch-modal-header"
      style={{
        padding: '12px 18px',
        borderBottom: '1px solid var(--border-subtle)',
        background: 'var(--bg-secondary-panel)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0 }}>
        <div
          style={{
            width: 34,
            height: 34,
            borderRadius: 'var(--radius-sm)',
            background: 'rgba(56, 189, 248, 0.12)',
            border: '1px solid rgba(56, 189, 248, 0.35)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'var(--primary-accent)',
            flexShrink: 0,
          }}
        >
          <Cpu size={17} />
        </div>
        <h1
          style={{
            margin: 0,
            fontSize: 'var(--text-lg)',
            fontWeight: 700,
            color: 'var(--text-primary)',
            letterSpacing: '0.01em',
          }}
        >
          Batch Studio · ផលិតច្រើនភាគ
        </h1>
        <button
          type="button"
          data-testid="btn-open-quota-from-batch"
          onClick={onOpenQuotaModal ? handleOpenQuotaConsole : undefined}
          title="ពិនិត្យ Gemini API Keys និង Rate Limits"
          style={{
            fontSize: '0.70rem',
            fontWeight: 700,
            padding: '3px 10px',
            borderRadius: 9999,
            background: pillBg,
            color: pillColor,
            border: `1px solid ${pillBorder}`,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            cursor: onOpenQuotaModal ? 'pointer' : 'default',
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: pillColor,
              display: 'inline-block',
            }}
          />
          <span>{pillLabel}</span>
        </button>
      </div>

      <button
        type="button"
        onClick={onClose}
        aria-label="បិទផ្ទាំងផលិតរឿងជាឈុត"
        className="btn-danger-ghost"
        style={{
          width: 32,
          height: 32,
          borderRadius: 'var(--radius-sm)',
          border: '1px solid var(--border-subtle)',
          flexShrink: 0,
        }}
        title="បិទ (ESC)"
      >
        <X size={16} />
      </button>
    </div>
  );
}

export function BatchModalFooter({
  episodesCount,
  overallStagePercent,
  unsavedCompletedJobsCount,
  isBatchExecutionActive,
  onClose,
}) {
  const unsavedPart = unsavedCompletedJobsCount > 0 ? ` • ⚠️ ${unsavedCompletedJobsCount} not saved` : '';
  const hintPart = isBatchExecutionActive
    ? '🔒 កំពុងដំណើរការ Batch មិនអាចផ្លាស់ប្តូរការជ្រើសរើសបានទេ'
    : '💡 ចុចលើ Card ដើម្បី Select ឬ Deselect ភាគ';
  return (
    <div
      style={{
        padding: '10px 18px',
        borderTop: '1px solid var(--border-subtle)',
        background: 'var(--bg-secondary-panel)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
        fontSize: 'var(--text-sm)',
        color: 'var(--text-secondary)',
        flexShrink: 0,
      }}
    >
      <span>{`សរុប ${episodesCount} ភាគ (${overallStagePercent}% Ready)${unsavedPart} • ${hintPart}`}</span>
      <button
        type="button"
        onClick={onClose}
        className="btn-secondary"
        style={{ minHeight: 32, padding: '5px 14px', fontSize: 'var(--text-sm)' }}
      >
        ត្រឡប់ទៅ Studio
      </button>
    </div>
  );
}
