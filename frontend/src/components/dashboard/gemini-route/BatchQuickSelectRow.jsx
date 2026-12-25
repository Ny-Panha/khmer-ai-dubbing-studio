import React, { useEffect, useState } from 'react';
import { Loader2, AlertTriangle, Pin, Key } from 'lucide-react';
import { computeQuotaWarningBanner } from './geminiRouteBatchHelpers';

function buildPillStyle({ active, disabled, accent = 'blue' }) {
  const palette =
    accent === 'amber'
      ? { bg: 'rgba(245, 158, 11, 0.18)', border: '1px solid rgba(245, 158, 11, 0.6)', color: '#FBBF24' }
      : { bg: 'rgba(56, 189, 248, 0.16)', border: '1px solid rgba(56, 189, 248, 0.55)', color: '#38BDF8' };
  return {
    padding: accent === 'amber' ? '4px 12px' : '4px 11px',
    borderRadius: 6,
    fontSize: '0.72rem',
    fontWeight: 700,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 5,
    background: active ? palette.bg : 'rgba(255, 255, 255, 0.04)',
    border: active ? palette.border : '1px solid rgba(255, 255, 255, 0.08)',
    color: active ? palette.color : '#CBD5E1',
    transition: 'all 0.15s ease',
    cursor: disabled ? 'not-allowed' : 'pointer',
    opacity: disabled ? 0.45 : 1,
  };
}

function QuotaWarningStrip({
  warning,
  isUpdatingQuotaSettings,
  handleSelectPreferredModel,
  setBatchInfo,
  onOpenQuotaModal,
  handleOpenQuotaConsole,
}) {
  if (!warning) return null;
  const { totalKeys, preferredModel, readyModelsCount, totalModelsCount, bestBackup } = warning;
  const preferredLabel = preferredModel === 'auto' ? 'Primary Model' : preferredModel;
  const warningText = bestBackup
    ? `Quota លើ ${preferredLabel} កំពុងពេញ 429 — Auto Cascade នឹងរត់ទៅ Model ទំនេរ (${readyModelsCount}/${totalModelsCount} Models) ឬប្តូរទៅ «${bestBackup.displayName}»។`
    : `Key ទាំង ${totalKeys} លើ Primary Model កំពុងជាប់ 429 — ចុច «Key & Model Quota» ដើម្បីពិនិត្យ និង Test គ្រប់ Model (${totalModelsCount} Models)។`;

  return (
    <div
      data-testid="batch-quota-warning-strip"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 10,
        flexWrap: 'wrap',
        padding: '7px 12px',
        borderRadius: 10,
        background: 'linear-gradient(90deg, rgba(248, 113, 113, 0.14) 0%, rgba(255, 133, 119, 0.08) 100%)',
        border: '1px solid rgba(248, 113, 113, 0.42)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
        <AlertTriangle size={14} color="#F87171" style={{ flexShrink: 0 }} />
        <span style={{ fontSize: '0.70rem', fontWeight: 700, color: '#F8FAFC', lineHeight: 1.35 }}>{warningText}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, flexWrap: 'wrap' }}>
        {bestBackup && (
          <button
            type="button"
            disabled={isUpdatingQuotaSettings}
            onClick={async () => {
              const res = await handleSelectPreferredModel(bestBackup.id);
              if (res?.success) setBatchInfo(`📌 បានកំណត់ «${bestBackup.id}» ជា Primary Model សម្រាប់បកប្រែ និង Pipeline!`);
            }}
            className="btn-tactile"
            style={{
              padding: '4px 10px',
              borderRadius: 8,
              background: 'rgba(52, 211, 153, 0.16)',
              border: '1px solid rgba(52, 211, 153, 0.45)',
              color: '#34D399',
              fontSize: '0.67rem',
              fontWeight: 800,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Pin size={10} />
            <span>ប្តូរទៅ {bestBackup.displayName}</span>
          </button>
        )}
        {onOpenQuotaModal && (
          <button
            type="button"
            onClick={handleOpenQuotaConsole}
            className="btn-tactile"
            style={{
              padding: '4px 10px',
              borderRadius: 8,
              background: 'rgba(56, 189, 248, 0.14)',
              border: '1px solid rgba(56, 189, 248, 0.4)',
              color: '#38BDF8',
              fontSize: '0.67rem',
              fontWeight: 800,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Key size={11} />
            <span>ពិនិត្យ Key &amp; Model Quota</span>
          </button>
        )}
      </div>
    </div>
  );
}

function ClearSelectionButton({ count, disabled, lockedTitle, onClick }) {
  if (count <= 0) return null;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="btn-tactile"
      style={{
        padding: '4px 9px',
        borderRadius: 6,
        fontSize: '0.68rem',
        fontWeight: 700,
        background: 'rgba(255, 255, 255, 0.04)',
        border: '1px solid rgba(255, 255, 255, 0.12)',
        color: disabled ? '#64748B' : '#94A3B8',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
      }}
      title={disabled ? lockedTitle : 'ដកការជ្រើសរើសទាំងអស់'}
    >
      ដកជ្រើសរើស ({count})
    </button>
  );
}

function CountQuickPill({ count, label, selectedCount, disabled, lockedTitle, onSelectCount }) {
  return (
    <button
      type="button"
      onClick={() => onSelectCount(count)}
      disabled={disabled}
      className="btn-tactile"
      style={buildPillStyle({ active: selectedCount === count, disabled })}
      title={disabled ? lockedTitle : `ជ្រើសរើស ${label}`}
    >
      <span>{label}</span>
    </button>
  );
}

export default function BatchQuickSelectRow({
  episodes,
  incompleteEpisodes,
  selectedEpIds,
  episodeFilterMode,
  isSelectionLocked,
  handleSelectAndShowAllEpisodes,
  handleSelectAndShowIncompleteEpisodes,
  handleSelectCount,
  handleClearSelection,
  keysHealth,
  quotaNowMs,
  isUpdatingQuotaSettings,
  handleSelectPreferredModel,
  setBatchInfo,
  onOpenQuotaModal,
  handleOpenQuotaConsole,
}) {
  const [localNowMs, setLocalNowMs] = useState(() => Date.now());
  const needsTick = quotaNowMs == null && Boolean(
    Array.isArray(keysHealth?.keys) &&
    keysHealth.keys.some((k) => Number(k?.cooldownRemainingSec || k?.retryAfterSec || 0) > 0)
  );
  useEffect(() => {
    if (!needsTick) return undefined;
    const timer = setInterval(() => setLocalNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [needsTick]);
  const warning = computeQuotaWarningBanner(keysHealth, quotaNowMs ?? localNowMs);
  const lockedTitle = 'កំពុងដំណើរការ មិនអាចផ្លាស់ប្តូរការជ្រើសរើសបានទេ';
  const isAllSelected = episodeFilterMode === 'all' && selectedEpIds.size === episodes.length && episodes.length > 0;
  const isIncompleteActive = episodeFilterMode === 'incomplete' && incompleteEpisodes.length > 0;
  const incompleteDisabled = isSelectionLocked || incompleteEpisodes.length === 0;
  const incompleteTitle = isSelectionLocked
    ? lockedTitle
    : (incompleteEpisodes.length === 0
      ? 'គ្រប់ភាគទាំងអស់រួចរាល់ 100% ហើយ'
      : 'បង្ហាញតែភាគដែលមិនទាន់ចប់ជំហាន 1, 2, ឬ 4 (លាក់ភាគដែលធ្វើរួច)');

  return (
    <>
      <QuotaWarningStrip
        warning={warning}
        isUpdatingQuotaSettings={isUpdatingQuotaSettings}
        handleSelectPreferredModel={handleSelectPreferredModel}
        setBatchInfo={setBatchInfo}
        onOpenQuotaModal={onOpenQuotaModal}
        handleOpenQuotaConsole={handleOpenQuotaConsole}
      />

      {/* 2. Episode Quick-Select Row (Single Compact Row) */}
      <div
        data-testid="batch-quick-select-row"
        style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flexShrink: 0 }}
      >
        <span style={{ fontSize: '0.73rem', color: '#94A3B8', fontWeight: 700 }}>ជ្រើសរើសភាគ៖</span>

        {isSelectionLocked && (
          <span
            data-testid="selection-locked-badge"
            style={{
              fontSize: '0.69rem',
              fontWeight: 700,
              color: '#38BDF8',
              background: 'rgba(56, 189, 248, 0.12)',
              padding: '2px 8px',
              borderRadius: 6,
              border: '1px solid rgba(56, 189, 248, 0.35)',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Loader2 size={11} className="animate-spin" />
            <span>🔒 កំពុងដំណើរការ (Selection Locked)</span>
          </span>
        )}

        {/* Pill 1: ទាំងអស់ (${episodes.length} ភាគ) */}
        <button
          type="button"
          data-testid="pill-select-all"
          onClick={handleSelectAndShowAllEpisodes}
          disabled={isSelectionLocked}
          className="btn-tactile"
          style={buildPillStyle({ active: isAllSelected, disabled: isSelectionLocked })}
          title={isSelectionLocked ? lockedTitle : 'បង្ហាញ និងគ្រីសជ្រើសគ្រប់ភាគទាំងអស់ក្នុង Tab បច្ចុប្បន្ន (រួមទាំងភាគបានធ្វើ — សម្រាប់ធ្វើឡើងវិញ)'}
        >
          <span>ទាំងអស់ ({episodes.length} ភាគ)</span>
        </button>

        {/* Pill 2: ភាគមិនទាន់ចប់ (${incompleteEpisodes.length} ភាគ) */}
        <button
          type="button"
          data-testid="pill-select-incomplete"
          onClick={handleSelectAndShowIncompleteEpisodes}
          disabled={incompleteDisabled}
          className="btn-tactile"
          style={buildPillStyle({ active: isIncompleteActive, disabled: incompleteDisabled, accent: 'amber' })}
          title={incompleteTitle}
        >
          <span>
            {incompleteEpisodes.length === 0
              ? '✓ គ្រប់ភាគរួចរាល់ 100%'
              : `ភាគមិនទាន់ចប់ (${incompleteEpisodes.length} ភាគ)`}
          </span>
        </button>

        {/* Pill 3: ២ ភាគដំបូង (2 EPs) & Pill 4: ៤ ភាគដំបូង (4 EPs) */}
        <CountQuickPill
          count={2}
          label="២ ភាគដំបូង (2 EPs)"
          selectedCount={selectedEpIds.size}
          disabled={isSelectionLocked}
          lockedTitle={lockedTitle}
          onSelectCount={handleSelectCount}
        />
        <CountQuickPill
          count={4}
          label="៤ ភាគដំបូង (4 EPs)"
          selectedCount={selectedEpIds.size}
          disabled={isSelectionLocked}
          lockedTitle={lockedTitle}
          onSelectCount={handleSelectCount}
        />

        {/* Pill 5: ដកជ្រើសរើស (Clear) */}
        <ClearSelectionButton
          count={selectedEpIds.size}
          disabled={isSelectionLocked}
          lockedTitle={lockedTitle}
          onClick={handleClearSelection}
        />
      </div>
    </>
  );
}
