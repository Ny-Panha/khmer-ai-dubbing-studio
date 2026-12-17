import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ClockCountdown,
  MagnifyingGlass,
  UserPlus,
  UsersThree,
  X
} from '@phosphor-icons/react';
import BottomSheet from './BottomSheet';
import { haptic, initialsFromName } from '../utils/telegram';

const DAY_PRESETS = [1, 3, 7, 30, 90];
const REASON_PRESETS = ['កាដូពិសេស', 'ទិញផ្ទាល់ជាមួយ Admin', 'សំណងថ្ងៃប្រព័ន្ធ', 'បន្ថែមបុណ្យទាន'];

const shortDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Phnom_Penh',
  day: '2-digit',
  month: '2-digit'
});

function formatShortExpiry(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return shortDateFormatter.format(d);
}

function getExpirySortKey(member) {
  const expMs = member?.expiresAt ? new Date(member.expiresAt).getTime() : Number.NaN;
  const safeExp = Number.isFinite(expMs) ? expMs : Number.MAX_SAFE_INTEGER;
  if (member?.isActive) {
    return [0, Number(member.daysLeft) || 0, safeExp];
  }
  // Expired members come after active ones when viewing "all", most recently expired first
  return [1, -safeExp, 0];
}

function compareBySoonestExpiry(a, b) {
  const ka = getExpirySortKey(a);
  const kb = getExpirySortKey(b);
  if (ka[0] !== kb[0]) return ka[0] - kb[0];
  if (ka[1] !== kb[1]) return ka[1] - kb[1];
  return ka[2] - kb[2];
}

function getDaysBadgeStyle(member) {
  if (!member?.isActive) {
    return {
      text: 'ផុតកំណត់',
      cls: 'border-rose-500/30 bg-rose-500/12 text-rose-300'
    };
  }
  const days = Number(member.daysLeft) || 0;
  if (days <= 3) {
    return {
      text: `សល់ ${days} ថ្ងៃ`,
      cls: 'border-amber-400/35 bg-amber-400/15 text-amber-300'
    };
  }
  if (days <= 7) {
    return {
      text: `សល់ ${days} ថ្ងៃ`,
      cls: 'border-[#E5B84B]/30 bg-[#E5B84B]/12 text-[#E5B84B]'
    };
  }
  return {
    text: `សល់ ${days} ថ្ងៃ`,
    cls: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
  };
}

function matchesFilter(member, filterId) {
  if (!member) return false;
  switch (filterId) {
    case 'exp3':
      return Boolean(member.isActive && Number(member.daysLeft) <= 3);
    case 'exp7':
      return Boolean(member.isActive && Number(member.daysLeft) <= 7);
    case 'exp14':
      return Boolean(member.isActive && Number(member.daysLeft) <= 14);
    case 'expired':
      return !member.isActive;
    case 'all':
    default:
      return true;
  }
}

function matchesSearch(member, q) {
  if (!q) return true;
  const hay = [
    member?.name || '',
    member?.username ? `@${member.username}` : '',
    member?.userId || '',
    member?.note || ''
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

export default function AddVipSheet({
  open,
  onClose,
  members = [],
  stats = null,
  initialMode = 'single',
  initialDays = 30,
  submitting = false,
  onSubmit
}) {
  const [addMode, setAddMode] = useState(initialMode); // 'single' | 'batch' | 'all'
  const [pickerFilter, setPickerFilter] = useState('all'); // 'exp3' | 'exp7' | 'exp14' | 'expired' | 'all'
  const [pickerSearch, setPickerSearch] = useState('');

  // Single mode state
  const [singleManualMode, setSingleManualMode] = useState(false);
  const [selectedSingleId, setSelectedSingleId] = useState('');
  const [manualTarget, setManualTarget] = useState('');
  const [manualName, setManualName] = useState('');

  // Batch mode state
  const [selectedBatchIds, setSelectedBatchIds] = useState([]);
  const [showManualBatch, setShowManualBatch] = useState(false);
  const [manualBatchText, setManualBatchText] = useState('');

  // Common form state
  const [days, setDays] = useState(initialDays);
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [notify, setNotify] = useState(true);

  const sortedMembers = useMemo(
    () => [...(Array.isArray(members) ? members : [])].sort(compareBySoonestExpiry),
    [members]
  );

  const filterCounts = useMemo(() => {
    let exp3 = 0;
    let exp7 = 0;
    let exp14 = 0;
    let expired = 0;
    for (const m of sortedMembers) {
      if (!m?.isActive) {
        expired++;
      } else {
        const d = Number(m.daysLeft) || 0;
        if (d <= 3) exp3++;
        if (d <= 7) exp7++;
        if (d <= 14) exp14++;
      }
    }
    return {
      exp3,
      exp7,
      exp14,
      expired,
      all: sortedMembers.length
    };
  }, [sortedMembers]);

  // Reset cleanly every time the sheet opens
  useEffect(() => {
    if (!open) return;
    setAddMode(initialMode || 'single');
    setDays(initialDays || 30);
    setPickerSearch('');
    setSingleManualMode(false);
    setSelectedSingleId('');
    setManualTarget('');
    setManualName('');
    setSelectedBatchIds([]);
    setShowManualBatch(false);
    setManualBatchText('');
    setReason('');
    setNote('');
    setNotify(true);
    // Default to expiring <=3d if any exist, otherwise <=7d, otherwise all (sorted soonest first)
    if (filterCounts.exp3 > 0) {
      setPickerFilter('exp3');
    } else if (filterCounts.exp7 > 0) {
      setPickerFilter('exp7');
    } else {
      setPickerFilter('all');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const normalizedQuery = pickerSearch.trim().toLowerCase();

  // When typing a search query, search across ALL members so the admin never misses a user due to an active pill
  const visibleMembers = useMemo(() => {
    if (normalizedQuery) {
      return sortedMembers.filter((m) => matchesSearch(m, normalizedQuery));
    }
    return sortedMembers.filter((m) => matchesFilter(m, pickerFilter));
  }, [sortedMembers, pickerFilter, normalizedQuery]);

  const selectedSingleMember = useMemo(
    () => sortedMembers.find((m) => String(m.userId) === String(selectedSingleId)) || null,
    [sortedMembers, selectedSingleId]
  );

  const selectedBatchSet = useMemo(() => new Set(selectedBatchIds), [selectedBatchIds]);

  const parsedManualBatchIds = useMemo(() => {
    if (!manualBatchText.trim()) return [];
    return manualBatchText
      .split(/[\s,;]+/)
      .map((t) => t.trim())
      .filter(Boolean);
  }, [manualBatchText]);

  const combinedBatchTargets = useMemo(() => {
    return [...new Set([...selectedBatchIds, ...parsedManualBatchIds])];
  }, [selectedBatchIds, parsedManualBatchIds]);

  const allVisibleSelected =
    visibleMembers.length > 0 && visibleMembers.every((m) => selectedBatchSet.has(String(m.userId)));

  const handleToggleSelectAllVisible = () => {
    haptic('light');
    if (allVisibleSelected) {
      const visibleSet = new Set(visibleMembers.map((m) => String(m.userId)));
      setSelectedBatchIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      setSelectedBatchIds((prev) => {
        const next = new Set(prev);
        for (const m of visibleMembers) next.add(String(m.userId));
        return [...next];
      });
    }
  };

  const handleToggleBatchMember = (userId) => {
    const id = String(userId);
    haptic('light');
    setSelectedBatchIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSelectSingleMember = (member) => {
    haptic('light');
    setSelectedSingleId(String(member.userId));
    setManualTarget(String(member.userId));
    setManualName(member.name || '');
    setSingleManualMode(false);
  };

  const filterChips = [
    { id: 'exp3', label: 'ជិតអស់ ≤3ថ្ងៃ', count: filterCounts.exp3, tone: 'amber' },
    { id: 'exp7', label: '≤7ថ្ងៃ', count: filterCounts.exp7, tone: 'gold' },
    { id: 'exp14', label: '≤14ថ្ងៃ', count: filterCounts.exp14, tone: 'neutral' },
    { id: 'expired', label: 'ផុតកំណត់', count: filterCounts.expired, tone: 'rose' },
    { id: 'all', label: 'ទាំងអស់', count: filterCounts.all, tone: 'neutral' }
  ];

  const getChipClass = (chip, active) => {
    if (!active) {
      return 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400 active:bg-white/[0.06]';
    }
    if (chip.tone === 'amber') {
      return 'border-amber-400/40 bg-amber-400/15 text-amber-300';
    }
    if (chip.tone === 'gold') {
      return 'border-[#E5B84B]/40 bg-[#E5B84B]/15 text-[#E5B84B]';
    }
    if (chip.tone === 'rose') {
      return 'border-rose-500/40 bg-rose-500/15 text-rose-300';
    }
    return 'border-white/30 bg-white/[0.14] text-[#F4F4F5]';
  };

  const numericDays = Number(days);
  const validDays = Number.isFinite(numericDays) && numericDays >= 1 && numericDays <= 3650;

  const canSubmit = useMemo(() => {
    if (submitting || !validDays) return false;
    if (addMode === 'all') return Number(stats?.activeCount || 0) > 0;
    if (addMode === 'batch') return combinedBatchTargets.length > 0;
    if (singleManualMode) return Boolean(manualTarget.trim());
    return Boolean(selectedSingleId || manualTarget.trim());
  }, [
    submitting,
    validDays,
    addMode,
    stats?.activeCount,
    combinedBatchTargets.length,
    singleManualMode,
    manualTarget,
    selectedSingleId
  ]);

  const submitLabel = useMemo(() => {
    if (submitting) return 'កំពុងបន្ថែម...';
    const dText = validDays ? `+${numericDays} ថ្ងៃ` : '';
    if (addMode === 'all') {
      return `បន្ថែម ${dText} (${stats?.activeCount || 0} នាក់)`;
    }
    if (addMode === 'batch') {
      return combinedBatchTargets.length > 0
        ? `បន្ថែម ${dText} (${combinedBatchTargets.length} នាក់)`
        : 'ជ្រើសសមាជិកជាមុន';
    }
    return `បញ្ជាក់បន្ថែម ${dText}`.trim();
  }, [submitting, validDays, numericDays, addMode, stats?.activeCount, combinedBatchTargets.length]);

  const handleFormSubmit = (e) => {
    e.preventDefault();
    if (!canSubmit) return;
    if (addMode === 'all') {
      onSubmit?.({
        mode: 'all',
        days: numericDays,
        reason: reason.trim(),
        notify
      });
      return;
    }
    if (addMode === 'batch') {
      onSubmit?.({
        mode: 'batch',
        targets: combinedBatchTargets,
        days: numericDays,
        reason: reason.trim(),
        note: note.trim(),
        notify
      });
      return;
    }
    onSubmit?.({
      mode: 'single',
      target: singleManualMode ? manualTarget.trim() : (selectedSingleId || manualTarget.trim()),
      name: singleManualMode ? manualName.trim() : (selectedSingleMember?.name || manualName.trim()),
      days: numericDays,
      reason: reason.trim(),
      note: note.trim(),
      notify
    });
  };

  const renderFilterAndSearch = () => (
    <div className="space-y-2">
      {/* Expiry Quick Filter Pills */}
      <div
        role="group"
        aria-label="តម្រងសមាជិកជិតផុតកំណត់"
        className="no-scrollbar -mx-0.5 flex flex-nowrap gap-1.5 overflow-x-auto px-0.5 pb-0.5"
      >
        {filterChips.map((chip) => {
          const active = !normalizedQuery && pickerFilter === chip.id;
          return (
            <button
              key={chip.id}
              type="button"
              aria-pressed={active}
              onClick={() => {
                haptic('light');
                setPickerSearch('');
                setPickerFilter(chip.id);
              }}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[11.5px] font-semibold outline-none transition-colors ${getChipClass(
                chip,
                active
              )}`}
            >
              <span>{chip.label}</span>
              <span className="rounded-full bg-black/25 px-1.5 py-0.5 text-[10px] tabular-nums">
                {chip.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Compact Search Bar */}
      <div className="flex h-9 items-center gap-2 rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 focus-within:border-white/25">
        <MagnifyingGlass size={15} className="shrink-0 text-zinc-500" />
        <input
          type="search"
          value={pickerSearch}
          onChange={(e) => setPickerSearch(e.target.value)}
          placeholder="ស្វែងរកឈ្មោះ, @username ឬ User ID..."
          className="w-full min-w-0 bg-transparent text-xs text-[#F4F4F5] placeholder-zinc-500 outline-none"
        />
        {pickerSearch && (
          <button
            type="button"
            onClick={() => setPickerSearch('')}
            aria-label="Clear search"
            className="text-zinc-500 active:text-zinc-300"
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <BottomSheet open={open} onClose={onClose} title="បន្ថែម VIP">
      <form onSubmit={handleFormSubmit} className="space-y-3">
        {/* Mode Switcher */}
        <div className="grid grid-cols-3 gap-1 rounded-xl border border-white/[0.08] bg-[#0B0B0D] p-1">
          {[
            { id: 'single', label: '១ នាក់' },
            { id: 'batch', label: 'ច្រើននាក់' },
            { id: 'all', label: 'ទាំងអស់' }
          ].map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => {
                haptic('light');
                setAddMode(m.id);
              }}
              className={`h-8 rounded-lg text-xs font-semibold outline-none transition-colors ${
                addMode === m.id ? 'bg-[#F4F4F5] text-[#0B0B0D]' : 'text-zinc-400'
              }`}
            >
              {m.label}
              {m.id === 'batch' && combinedBatchTargets.length > 0 && (
                <span
                  className={`ml-1 rounded-full px-1.5 py-0.5 text-[10px] ${
                    addMode === 'batch' ? 'bg-[#0B0B0D]/15 text-[#0B0B0D]' : 'bg-[#E5B84B]/20 text-[#E5B84B]'
                  }`}
                >
                  {combinedBatchTargets.length}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* MODE 1: SINGLE MEMBER */}
        {addMode === 'single' && (
          <div className="space-y-2.5">
            {!singleManualMode && selectedSingleMember ? (
              <div className="flex items-center gap-2.5 rounded-xl border border-[#E5B84B]/35 bg-[#E5B84B]/[0.08] p-2.5">
                <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[#E5B84B]/20 text-xs font-bold text-[#E5B84B]">
                  {initialsFromName(selectedSingleMember.name)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[#F4F4F5]">
                    {selectedSingleMember.name}
                  </div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {selectedSingleMember.username ? `@${selectedSingleMember.username} • ` : ''}
                    ID: {selectedSingleMember.userId}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${
                    getDaysBadgeStyle(selectedSingleMember).cls
                  }`}
                >
                  {getDaysBadgeStyle(selectedSingleMember).text}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    haptic('light');
                    setSelectedSingleId('');
                    setManualTarget('');
                    setManualName('');
                  }}
                  aria-label="ផ្លាស់ប្ដូរសមាជិក"
                  className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-white/[0.08] text-zinc-300 active:scale-95"
                >
                  <X size={13} weight="bold" />
                </button>
              </div>
            ) : singleManualMode ? (
              <div className="space-y-2.5 rounded-xl border border-white/[0.08] bg-[#0B0B0D]/60 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-zinc-300">បញ្ចូលសមាជិកថ្មីដោយដៃ</span>
                  <button
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setSingleManualMode(false);
                    }}
                    className="text-[11.5px] font-medium text-[#E5B84B]"
                  >
                    ← ជ្រើសពីបញ្ជី
                  </button>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">User ID ឬ @username</label>
                  <input
                    type="text"
                    required
                    value={manualTarget}
                    onChange={(e) => setManualTarget(e.target.value)}
                    placeholder="ឧ. 123456789 ឬ @username"
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">ឈ្មោះសមាជិក (Optional)</label>
                  <input
                    type="text"
                    value={manualName}
                    onChange={(e) => setManualName(e.target.value)}
                    placeholder="ឧ. Sok Dara"
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
                  />
                </div>
              </div>
            ) : (
              <>
                {renderFilterAndSearch()}

                {/* Scrollable Single-Select Member List */}
                <div className="max-h-[205px] space-y-1 overflow-y-auto rounded-xl border border-white/[0.07] bg-[#0B0B0D] p-1.5">
                  {visibleMembers.length === 0 ? (
                    <div className="py-6 text-center text-xs text-zinc-500">
                      {normalizedQuery
                        ? 'រកមិនឃើញសមាជិកតាមពាក្យស្វែងរកទេ'
                        : 'មិនមានសមាជិកក្នុងក្រុមនេះទេ'}
                    </div>
                  ) : (
                    visibleMembers.map((m) => {
                      const badge = getDaysBadgeStyle(m);
                      const expShort = formatShortExpiry(m.expiresAt);
                      return (
                        <button
                          key={m.userId}
                          type="button"
                          onClick={() => handleSelectSingleMember(m)}
                          className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-white/[0.04] active:bg-white/[0.08]"
                        >
                          <div className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white/[0.08] text-[11px] font-bold text-zinc-200">
                            {initialsFromName(m.name)}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[12.5px] font-medium text-[#F4F4F5]">
                              {m.name}
                            </div>
                            <div className="truncate text-[10.5px] text-zinc-500">
                              {m.username ? `@${m.username}` : `ID ${m.userId}`}
                              {expShort ? ` • ផុត ${expShort}` : ''}
                            </div>
                          </div>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${badge.cls}`}
                          >
                            {badge.text}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>

                <div className="flex items-center justify-between px-0.5">
                  <span className="text-[11px] text-zinc-500">
                    {normalizedQuery
                      ? `រកឃើញ ${visibleMembers.length} នាក់ (ស្វែងរកទាំងអស់)`
                      : `បង្ហាញ ${visibleMembers.length} នាក់ • ជិតផុតមុន`}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setSingleManualMode(true);
                    }}
                    className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-[#E5B84B] active:opacity-80"
                  >
                    <UserPlus size={13} weight="bold" />
                    <span>បញ្ចូល ID ថ្មី</span>
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* MODE 2: MULTI-SELECT BATCH */}
        {addMode === 'batch' && (
          <div className="space-y-2">
            {renderFilterAndSearch()}

            {/* Selection Action Bar */}
            <div className="flex items-center justify-between gap-2 px-0.5">
              <div className="flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                    combinedBatchTargets.length > 0
                      ? 'bg-[#E5B84B]/15 text-[#E5B84B]'
                      : 'bg-white/[0.06] text-zinc-400'
                  }`}
                >
                  <UsersThree size={13} weight="bold" />
                  <span>បានជ្រើស {combinedBatchTargets.length} នាក់</span>
                </span>
                {selectedBatchIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setSelectedBatchIds([]);
                    }}
                    className="text-[11px] text-zinc-400 underline underline-offset-2 active:text-zinc-200"
                  >
                    សម្អាត
                  </button>
                )}
              </div>

              {visibleMembers.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleSelectAllVisible}
                  className="rounded-lg border border-white/[0.1] bg-white/[0.05] px-2.5 py-1 text-[11px] font-semibold text-zinc-200 active:scale-95"
                >
                  {allVisibleSelected
                    ? `ដកចេញ (${visibleMembers.length})`
                    : `ជ្រើសទាំងអស់ (${visibleMembers.length})`}
                </button>
              )}
            </div>

            {/* Scrollable Multi-Select Checkbox List */}
            <div className="max-h-[215px] space-y-1 overflow-y-auto rounded-xl border border-white/[0.07] bg-[#0B0B0D] p-1.5">
              {visibleMembers.length === 0 ? (
                <div className="py-6 text-center text-xs text-zinc-500">
                  {normalizedQuery
                    ? 'រកមិនឃើញសមាជិកតាមពាក្យស្វែងរកទេ'
                    : 'មិនមានសមាជិកក្នុងក្រុមនេះទេ'}
                </div>
              ) : (
                visibleMembers.map((m) => {
                  const id = String(m.userId);
                  const checked = selectedBatchSet.has(id);
                  const badge = getDaysBadgeStyle(m);
                  const expShort = formatShortExpiry(m.expiresAt);
                  return (
                    <button
                      key={id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      onClick={() => handleToggleBatchMember(id)}
                      className={`flex w-full items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                        checked
                          ? 'border-[#E5B84B]/40 bg-[#E5B84B]/[0.09]'
                          : 'border-transparent hover:bg-white/[0.04] active:bg-white/[0.08]'
                      }`}
                    >
                      <span
                        className={`grid h-5 w-5 shrink-0 place-items-center rounded-md border transition-colors ${
                          checked
                            ? 'border-[#E5B84B] bg-[#E5B84B] text-[#0B0B0D]'
                            : 'border-white/20 bg-white/[0.03] text-transparent'
                        }`}
                      >
                        <Check size={12} weight="bold" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[12.5px] font-medium text-[#F4F4F5]">
                          {m.name}
                        </div>
                        <div className="truncate text-[10.5px] text-zinc-500">
                          {m.username ? `@${m.username}` : `ID ${id}`}
                          {expShort ? ` • ផុត ${expShort}` : ''}
                        </div>
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold tabular-nums ${badge.cls}`}
                      >
                        {badge.text}
                      </span>
                    </button>
                  );
                })
              )}
            </div>

            {/* Optional Manual IDs Fallback */}
            <div>
              <button
                type="button"
                onClick={() => {
                  haptic('light');
                  setShowManualBatch((prev) => !prev);
                }}
                className="text-[11.5px] font-medium text-zinc-400 active:text-zinc-200"
              >
                {showManualBatch ? '− លាក់ប្រអប់បញ្ចូល ID ដោយដៃ' : '+ បន្ថែម User ID / @username ដោយដៃ (Optional)'}
              </button>
              {showManualBatch && (
                <textarea
                  rows={2}
                  value={manualBatchText}
                  onChange={(e) => setManualBatchText(e.target.value)}
                  placeholder={'123456789, 987654321, @username'}
                  className="mt-1.5 w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 py-2 font-mono text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
                />
              )}
            </div>
          </div>
        )}

        {/* MODE 3: ALL ACTIVE */}
        {addMode === 'all' && (
          <div className="space-y-2 rounded-xl border border-white/[0.07] bg-[#0B0B0D] p-3">
            <div className="text-xs leading-relaxed text-zinc-300">
              នឹងបូកបន្ថែមថ្ងៃជូនសមាជិក VIP ដែលកំពុងសកម្មទាំងអស់{' '}
              <span className="font-bold text-[#F4F4F5]">({stats?.activeCount || 0} នាក់)</span>។
            </div>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/25 bg-amber-400/10 px-2 py-0.5 text-amber-300">
                <ClockCountdown size={12} weight="bold" />
                ជិតអស់ ≤3ថ្ងៃ: {filterCounts.exp3}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full border border-[#E5B84B]/25 bg-[#E5B84B]/10 px-2 py-0.5 text-[#E5B84B]">
                ≤7ថ្ងៃ: {filterCounts.exp7}
              </span>
            </div>
          </div>
        )}

        {/* Quick Days Presets (+1, +3, +7, +30, +90) */}
        <div className="space-y-2 pt-0.5">
          <div className="grid grid-cols-5 gap-1.5">
            {DAY_PRESETS.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => {
                  haptic('light');
                  setDays(d);
                }}
                className={`h-9 rounded-xl border text-xs font-semibold outline-none transition-colors ${
                  Number(days) === d
                    ? 'border-[#E5B84B]/50 bg-[#E5B84B]/15 text-[#E5B84B]'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                +{d}ថ្ងៃ
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <input
              type="number"
              min={1}
              max={3650}
              required
              value={days}
              onChange={(e) => setDays(e.target.value)}
              aria-label="ចំនួនថ្ងៃ"
              className="h-10 w-24 shrink-0 rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 text-center text-sm font-semibold text-[#F4F4F5] outline-none focus:border-white/30"
            />
            {addMode !== 'all' ? (
              <input
                type="text"
                maxLength={200}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="កំណត់ចំណាំសមាជិក (Optional)"
                className="h-10 min-w-0 flex-1 rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
              />
            ) : (
              <span className="text-xs text-zinc-400">ថ្ងៃបន្ថែមជូនសមាជិកសកម្មគ្រប់គ្នា</span>
            )}
          </div>

          {/* Reason shown in user history */}
          <div className="space-y-1.5 pt-0.5">
            <input
              type="text"
              maxLength={240}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="មូលហេតុបន្ថែមថ្ងៃ (បង្ហាញក្នុងប្រវត្តិភ្ញៀវ)"
              className="h-10 w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]/60"
            />
            <div className="no-scrollbar flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5">
              {REASON_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    haptic('light');
                    setReason(preset);
                  }}
                  className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    reason === preset
                      ? 'border-[#E5B84B]/50 bg-[#E5B84B]/15 text-[#E5B84B]'
                      : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400 active:bg-white/[0.06]'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Bot DM Notification Toggle */}
        <label className="flex items-center gap-2.5 text-xs text-zinc-300">
          <input
            type="checkbox"
            checked={notify}
            onChange={(e) => setNotify(e.target.checked)}
            className="h-4 w-4 accent-emerald-500"
          />
          <span>ផ្ញើសារជូនដំណឹងទៅភ្ញៀវតាម Bot</span>
        </label>

        {/* Action Buttons */}
        <div className="grid grid-cols-2 gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300 active:scale-[0.98]"
          >
            បោះបង់
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] active:scale-[0.98] disabled:opacity-45"
          >
            {submitLabel}
          </button>
        </div>
      </form>
    </BottomSheet>
  );
}
