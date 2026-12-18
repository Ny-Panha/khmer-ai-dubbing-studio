import React, { useState } from 'react';
import {
  BellRinging,
  CalendarPlus,
  CaretRight,
  Copy,
  LinkSimple,
  MagnifyingGlass,
  Plus,
  Prohibit,
  Users,
  X
} from '@phosphor-icons/react';
import BottomSheet from './BottomSheet';
import { apiFetch, formatDisplayDate, haptic, initialsFromName } from '../utils/telegram';

const memberDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Phnom_Penh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric'
});
const memberShortDateFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Phnom_Penh',
  day: '2-digit',
  month: '2-digit'
});

function formatMemberDate(value, short = false) {
  if (!value) return 'មិនមាន';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'មិនមាន';
  return (short ? memberShortDateFormatter : memberDateFormatter).format(date);
}

export default function AdminMembersTab({
  initData,
  members,
  filter,
  search,
  advancedFilters,
  joinDatePreset,
  onFilterChange,
  onSearchChange,
  onAdvancedFiltersChange,
  onJoinDatePresetChange,
  onOpenAddNew,
  onRefresh,
  onShowToast,
  onShowInviteLink
}) {
  const [detailMember, setDetailMember] = useState(null);
  const [detailNote, setDetailNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const [addModalMember, setAddModalMember] = useState(null);
  const [addDays, setAddDays] = useState(30);
  const [addReason, setAddReason] = useState('');
  const [addNote, setAddNote] = useState('');
  const [addNotify, setAddNotify] = useState(true);
  const [submittingAdd, setSubmittingAdd] = useState(false);

  const [removeMember, setRemoveMember] = useState(null);
  const [removeMode, setRemoveMode] = useState('revoke');
  const [reduceDays, setReduceDays] = useState(7);
  const [reduceReason, setReduceReason] = useState('');
  const [kickFromGroup, setKickFromGroup] = useState(false);
  const [removeNotify, setRemoveNotify] = useState(false);
  const [submittingRemove, setSubmittingRemove] = useState(false);

  const openDetail = (m) => {
    haptic('light');
    setDetailMember(m);
    setDetailNote(m.note || '');
  };

  const handleSaveNote = async () => {
    if (!detailMember) return;
    setSavingNote(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/update-note', {
        method: 'POST',
        body: JSON.stringify({ userId: detailMember.userId, note: detailNote.trim() })
      });
      setDetailMember(res.member);
      haptic('success');
      onShowToast('បានរក្សាទុកកំណត់ចំណាំ', 'check');
      await onRefresh();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setSavingNote(false);
    }
  };

  const handleRemind = async () => {
    if (!detailMember) return;
    try {
      await apiFetch(initData, '/api/webapp/admin/vip/remind', {
        method: 'POST',
        body: JSON.stringify({ userId: detailMember.userId })
      });
      haptic('success');
      onShowToast('បានផ្ញើសាររំលឹកបន្ត VIP រួចរាល់', 'bell');
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    }
  };

  const handleInvite = async () => {
    if (!detailMember) return;
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/invite-link', {
        method: 'POST',
        body: JSON.stringify({ userId: detailMember.userId, notifyUser: true })
      });
      haptic('success');
      onShowInviteLink(res.inviteLink);
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    }
  };

  const handleSubmitQuickAdd = async (e) => {
    e.preventDefault();
    if (!addModalMember) return;
    setSubmittingAdd(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/add-days', {
        method: 'POST',
        body: JSON.stringify({
          target: addModalMember.userId,
          days: Number(addDays),
          reason: addReason.trim(),
          note: addNote.trim(),
          notifyUser: addNotify
        })
      });
      haptic('success');
      setAddModalMember(null);
      onShowToast(`បានបន្ថែម +${res.daysAdded} ថ្ងៃរួចរាល់`, 'check');
      await onRefresh();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setSubmittingAdd(false);
    }
  };

  const handleSubmitRemove = async (e) => {
    e.preventDefault();
    if (!removeMember) return;
    setSubmittingRemove(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/remove', {
        method: 'POST',
        body: JSON.stringify({
          userId: removeMember.userId,
          mode: removeMode,
          days: removeMode === 'reduce' ? Number(reduceDays) : undefined,
          reason: removeMode === 'reduce' ? reduceReason.trim() : undefined,
          removePayments: removeMode === 'purge',
          kickFromGroup,
          notifyUser: removeNotify
        })
      });
      haptic('success');
      setRemoveMember(null);
      const msg = res.mode === 'reduce'
        ? `បានដក ${res.daysReduced} ថ្ងៃរួចរាល់`
        : res.mode === 'purge'
          ? `បានលុបទិន្នន័យ & ដកលុយ $${Number(res.removedApprovedUsd || 0).toFixed(2)}${res.kicked ? ' & Kick ចេញពីក្រុម' : ''} រួចរាល់`
          : (res.kicked ? 'បានដក VIP & Kick ចេញពីក្រុមរួចរាល់' : 'បានដកសិទ្ធិ VIP រួចរាល់');
      onShowToast(msg, 'check');
      await onRefresh();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setSubmittingRemove(false);
    }
  };

  const filters = [
    { id: 'all', label: 'ទាំងអស់' },
    { id: 'active', label: 'សកម្ម' },
    { id: 'expiring_soon', label: 'ជិតផុត' },
    { id: 'expired', label: 'ផុតកំណត់' }
  ];
  const joinDateFilters = [
    { id: 'all', label: 'ទាំងអស់' },
    { id: 'today', label: 'ថ្ងៃនេះ' },
    { id: 'last7days', label: '7 ថ្ងៃ' },
    { id: 'thisMonth', label: 'ខែនេះ' },
    { id: 'custom', label: 'ជ្រើសថ្ងៃ' }
  ];

  const handleJoinDatePresetChange = preset => {
    haptic('light');
    onJoinDatePresetChange(preset);
  };

  return (
    <div className="space-y-3.5">
      {/* Search + Clean Primary Add */}
      <div className="flex items-center gap-2">
        <div className="flex h-10 flex-1 items-center gap-2 rounded-xl border border-white/[0.07] bg-[#161618] px-3 focus-within:border-white/25">
          <MagnifyingGlass size={16} className="shrink-0 text-zinc-500" />
          <input
            type="search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="ស្វែងរកឈ្មោះ, @username, ID..."
            className="w-full min-w-0 bg-transparent text-[13.5px] text-[#F4F4F5] placeholder-zinc-500 outline-none"
          />
          {search && (
            <button type="button" onClick={() => onSearchChange('')} aria-label="Clear" className="text-zinc-500">
              <X size={14} />
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={() => {
            haptic('light');
            onOpenAddNew();
          }}
          className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-[#F4F4F5] px-3.5 text-xs font-bold text-[#0B0B0D] active:scale-95"
        >
          <Plus size={15} weight="bold" />
          <span>បន្ថែម</span>
        </button>
      </div>

      {/* Segmented Filter Control */}
      <div className="grid grid-cols-4 gap-1 rounded-xl border border-white/[0.07] bg-[#161618] p-1">
        {filters.map((f) => {
          const active = filter === f.id;
          return (
            <button
              key={f.id}
              type="button"
              onClick={() => {
                haptic('light');
                onFilterChange(f.id);
              }}
              className={`h-8 rounded-lg text-xs font-semibold transition-colors ${
                active ? 'bg-white/[0.12] text-[#F4F4F5]' : 'text-zinc-500'
              }`}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      <div
        role="group"
        aria-label="តម្រងតាមថ្ងៃចូល"
        className="no-scrollbar -mx-1 flex flex-nowrap gap-1.5 overflow-x-auto px-1 pb-1"
      >
        {joinDateFilters.map(preset => {
          const active = joinDatePreset === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              aria-pressed={active}
              onClick={() => handleJoinDatePresetChange(preset.id)}
              className={`h-8 shrink-0 whitespace-nowrap rounded-full border px-3 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#E5B84B] ${
                active
                  ? 'border-[#E5B84B]/35 bg-[#E5B84B]/[0.1] text-[#E5B84B]'
                  : 'border-white/[0.08] bg-[#161618] text-zinc-400 active:bg-white/[0.08]'
              }`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      {joinDatePreset === 'custom' && (
        <div className="flex items-end gap-2 px-1">
          <label className="min-w-0 flex-1 space-y-1 text-[11px] text-zinc-400">
            <span className="block">ពីថ្ងៃ</span>
            <input
              type="date"
              value={advancedFilters.from}
              onChange={event => onAdvancedFiltersChange(current => ({
                ...current,
                from: event.target.value
              }))}
              className="h-9 w-full min-w-0 rounded-lg border border-white/[0.08] bg-[#0B0B0D] px-2 text-xs text-zinc-200 [color-scheme:dark] outline-none focus-visible:ring-2 focus-visible:ring-[#E5B84B]"
            />
          </label>
          <label className="min-w-0 flex-1 space-y-1 text-[11px] text-zinc-400">
            <span className="block">ដល់ថ្ងៃ</span>
            <input
              type="date"
              value={advancedFilters.to}
              onChange={event => onAdvancedFiltersChange(current => ({
                ...current,
                to: event.target.value
              }))}
              className="h-9 w-full min-w-0 rounded-lg border border-white/[0.08] bg-[#0B0B0D] px-2 text-xs text-zinc-200 [color-scheme:dark] outline-none focus-visible:ring-2 focus-visible:ring-[#E5B84B]"
            />
          </label>
          <button
            type="button"
            aria-label="សម្អាតថ្ងៃចូល"
            onClick={() => handleJoinDatePresetChange('all')}
            className="inline-flex h-9 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-zinc-400 outline-none active:bg-white/[0.06] focus-visible:ring-2 focus-visible:ring-[#E5B84B]"
          >
            <X size={14} />
            <span>សម្អាត</span>
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 px-1">
        <span className="shrink-0 text-xs text-zinc-500">សមាជិក {members.length} នាក់</span>
        <div className="flex min-w-0 items-center gap-1.5">
          <button
            type="button"
            aria-label={advancedFilters.sort === 'newest' ? 'តម្រៀបចូលថ្មីមុន' : 'តម្រៀបជិតផុតមុន'}
            onClick={() => onAdvancedFiltersChange(current => ({
              ...current,
              sort: current.sort === 'newest' ? 'soonest' : 'newest'
            }))}
            className="shrink-0 rounded-lg border border-white/[0.08] bg-[#161618] px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 outline-none active:bg-white/[0.08] focus-visible:ring-2 focus-visible:ring-[#E5B84B]"
          >
            {advancedFilters.sort === 'newest' ? 'ចូលថ្មី ↓' : 'ជិតផុត ↑'}
          </button>
        </div>
      </div>

      {/* True iOS Grouped Inset List (Zero Card Bloat) */}
      {members.length === 0 ? (
        <div className="flex items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-6 text-zinc-400">
          <Users size={22} weight="duotone" className="shrink-0 text-zinc-500" />
          <div>
            <div className="text-sm font-medium text-zinc-300">មិនមានសមាជិកទេ</div>
            <div className="text-xs text-zinc-500">សាកល្បងស្វែងរកឈ្មោះផ្សេង ឬចុច + បន្ថែម VIP ថ្មី។</div>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
          {members.map((m) => {
            const statusText = m.isActive ? `${m.daysLeft}d` : 'Expired';
            const statusTone = m.effectiveStatus === 'expiring_soon'
              ? 'text-[#E5B84B]'
              : m.isActive
                ? 'text-emerald-400'
                : 'text-zinc-500';
            const dotTone = m.effectiveStatus === 'expiring_soon'
              ? 'bg-[#E5B84B]'
              : m.isActive
                ? 'bg-emerald-400'
                : 'bg-zinc-600';

            return (
              <button
                key={m.userId}
                type="button"
                onClick={() => openDetail(m)}
                className="flex min-h-[72px] w-full items-center gap-3 px-3.5 py-2.5 text-left transition-colors active:bg-white/[0.04] sm:min-h-[62px]"
              >
                <div className="relative grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/[0.07] text-xs font-semibold text-zinc-200">
                  {initialsFromName(m.name, m.userId)}
                  <span className={`absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full ring-2 ring-[#161618] ${dotTone}`} />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="truncate text-[14.5px] font-semibold text-[#F4F4F5]">
                    {m.name || `User ${m.userId}`}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-4 text-zinc-500 sm:truncate sm:text-xs">
                    <span className="block truncate sm:hidden">
                      {m.username ? `@${m.username}` : `ID ${m.userId}`}
                    </span>
                    <span className="block whitespace-nowrap sm:hidden">
                      ចូល {formatMemberDate(m.joinedAt, true)} • ផុត {formatMemberDate(m.expiresAt, true)}
                    </span>
                    <span className="hidden sm:inline">
                      {m.username ? `@${m.username}` : `ID ${m.userId}`} • ចូល {m.joinedAtFormatted || formatMemberDate(m.joinedAt)} • ផុត {formatMemberDate(m.expiresAt)}
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span className={`text-xs font-semibold ${statusTone}`}>{statusText}</span>
                  <CaretRight size={15} className="text-zinc-600" />
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Member Detail Sheet */}
      <BottomSheet
        open={Boolean(detailMember)}
        onClose={() => setDetailMember(null)}
        title={detailMember?.name || `User ${detailMember?.userId || ''}`}
        subtitle={detailMember?.username ? `@${detailMember.username} • ID ${detailMember.userId}` : `ID ${detailMember?.userId || ''}`}
      >
        {detailMember && (
          <div className="space-y-4">
            <div className="grid grid-cols-2 divide-x divide-white/[0.07] rounded-2xl border border-white/[0.07] bg-[#0B0B0D] py-3 text-center">
              <div>
                <span className="block text-[11px] text-zinc-500">ថ្ងៃផុតកំណត់</span>
                <strong className="text-sm font-semibold text-[#F4F4F5]">{formatDisplayDate(detailMember.expiresAt)}</strong>
              </div>
              <div>
                <span className="block text-[11px] text-zinc-500">សុពលភាពនៅសល់</span>
                <strong className={`text-sm font-semibold ${detailMember.isActive ? 'text-[#E5B84B]' : 'text-zinc-500'}`}>
                  {detailMember.isActive ? `${detailMember.daysLeft} ថ្ងៃ` : 'ផុតកំណត់'}
                </strong>
              </div>
            </div>

            {/* Inline Note Editor */}
            <div className="flex gap-2">
              <input
                type="text"
                maxLength={200}
                value={detailNote}
                onChange={(e) => setDetailNote(e.target.value)}
                placeholder="កំណត់ចំណាំសមាជិក..."
                className="flex-1 rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 py-2 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
              />
              <button
                type="button"
                disabled={savingNote}
                onClick={handleSaveNote}
                className="rounded-xl bg-white/[0.09] px-3.5 text-xs font-semibold text-[#F4F4F5] disabled:opacity-50"
              >
                {savingNote ? '...' : 'រក្សាទុក'}
              </button>
            </div>

            {/* Primary CTA: Extend +30d */}
            <button
              type="button"
              onClick={() => {
                const m = detailMember;
                setDetailMember(null);
                setAddModalMember(m);
                setAddDays(30);
                setAddReason('');
                setAddNote(m.note || '');
                setAddNotify(true);
              }}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] active:scale-[0.99]"
            >
              <Plus size={16} weight="bold" />
              <span>បន្ថែម +30 ថ្ងៃ</span>
            </button>

            {/* Quiet Grouped Secondary Actions */}
            <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#0B0B0D]">
              <button
                type="button"
                onClick={() => {
                  const m = detailMember;
                  setDetailMember(null);
                  setAddModalMember(m);
                  setAddDays(7);
                  setAddReason('');
                  setAddNote(m.note || '');
                  setAddNotify(true);
                }}
                className="flex h-12 w-full items-center justify-between px-3.5 text-left text-[13.5px] text-zinc-200 active:bg-white/[0.04]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <CalendarPlus size={18} className="text-zinc-400" />
                  <span>បន្ថែមចំនួនថ្ងៃផ្សេង</span>
                </span>
                <CaretRight size={14} className="text-zinc-600" />
              </button>

              <button
                type="button"
                onClick={handleRemind}
                className="flex h-12 w-full items-center justify-between px-3.5 text-left text-[13.5px] text-zinc-200 active:bg-white/[0.04]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <BellRinging size={18} className="text-zinc-400" />
                  <span>ផ្ញើសាររំលឹកបន្ត VIP</span>
                </span>
                <CaretRight size={14} className="text-zinc-600" />
              </button>

              <button
                type="button"
                onClick={handleInvite}
                className="flex h-12 w-full items-center justify-between px-3.5 text-left text-[13.5px] text-zinc-200 active:bg-white/[0.04]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <LinkSimple size={18} className="text-zinc-400" />
                  <span>បង្កើត &amp; ផ្ញើ Link ចូលក្រុម 1-Time</span>
                </span>
                <CaretRight size={14} className="text-zinc-600" />
              </button>

              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard?.writeText(String(detailMember.userId));
                  haptic('success');
                  onShowToast('បាន Copy User ID រួចរាល់', 'copy');
                }}
                className="flex h-12 w-full items-center justify-between px-3.5 text-left text-[13.5px] text-zinc-200 active:bg-white/[0.04]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <Copy size={18} className="text-zinc-400" />
                  <span>Copy User ID ({detailMember.userId})</span>
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  const m = detailMember;
                  setDetailMember(null);
                  setRemoveMember(m);
                  setRemoveMode('revoke');
                  setReduceDays(7);
                  setReduceReason('');
                  setKickFromGroup(false);
                  setRemoveNotify(false);
                }}
                className="flex h-12 w-full items-center justify-between px-3.5 text-left text-[13.5px] font-medium text-rose-400 active:bg-white/[0.04]"
              >
                <span className="inline-flex items-center gap-2.5">
                  <Prohibit size={18} />
                  <span>ដកថ្ងៃ ឬ ដកសិទ្ធិ VIP</span>
                </span>
                <CaretRight size={14} className="text-rose-400/50" />
              </button>
            </div>
          </div>
        )}
      </BottomSheet>

      {/* Extend Days Sheet */}
      <BottomSheet
        open={Boolean(addModalMember)}
        onClose={() => setAddModalMember(null)}
        title={`បន្ថែមថ្ងៃ — ${addModalMember?.name || addModalMember?.userId || ''}`}
      >
        {addModalMember && (
          <form onSubmit={handleSubmitQuickAdd} className="space-y-3.5">
            <div className="grid grid-cols-3 gap-2">
              {[7, 30, 90].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => {
                    haptic('light');
                    setAddDays(d);
                  }}
                  className={`h-10 rounded-xl border text-xs font-semibold ${
                    Number(addDays) === d
                      ? 'border-[#E5B84B] bg-[#E5B84B]/15 text-[#E5B84B]'
                      : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-300'
                  }`}
                >
                  +{d} ថ្ងៃ
                </button>
              ))}
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-400">ចំនួនថ្ងៃ</label>
              <input
                type="number"
                min={1}
                max={3650}
                required
                value={addDays}
                onChange={(e) => setAddDays(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] outline-none focus:border-[#E5B84B]"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-400">មូលហេតុបន្ថែមថ្ងៃ (បង្ហាញក្នុងប្រវត្តិភ្ញៀវ)</label>
              <input
                type="text"
                maxLength={240}
                value={addReason}
                onChange={(e) => setAddReason(e.target.value)}
                placeholder="ឧ. កាដូពិសេស ឬ សំណងថ្ងៃប្រព័ន្ធ"
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
              />
              <div className="no-scrollbar mt-1.5 flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5">
                {['កាដូពិសេស', 'ទិញផ្ទាល់ជាមួយ Admin', 'សំណងថ្ងៃប្រព័ន្ធ'].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setAddReason(preset);
                    }}
                    className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                      addReason === preset
                        ? 'border-[#E5B84B]/50 bg-[#E5B84B]/15 text-[#E5B84B]'
                        : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs text-zinc-400">កំណត់ចំណាំ (Optional)</label>
              <input
                type="text"
                maxLength={200}
                value={addNote}
                onChange={(e) => setAddNote(e.target.value)}
                placeholder="ឧ. បង់ ABA 1$"
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
              />
            </div>
            <label className="flex items-center gap-2.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={addNotify}
                onChange={(e) => setAddNotify(e.target.checked)}
                className="h-4 w-4 accent-[#E5B84B]"
              />
              <span>ផ្ញើសារជូនដំណឹងទៅភ្ញៀវតាម Bot</span>
            </label>
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setAddModalMember(null)}
                className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300"
              >
                បោះបង់
              </button>
              <button
                type="submit"
                disabled={submittingAdd}
                className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50"
              >
                {submittingAdd ? '...' : 'បញ្ជាក់បន្ថែម'}
              </button>
            </div>
          </form>
        )}
      </BottomSheet>

      {/* Remove / Reduce / Purge VIP Sheet */}
      <BottomSheet
        open={Boolean(removeMember)}
        onClose={() => setRemoveMember(null)}
        title={`ដក VIP — ${removeMember?.name || removeMember?.userId || ''}`}
      >
        {removeMember && (
          <form onSubmit={handleSubmitRemove} className="space-y-3.5">
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() => setRemoveMode('revoke')}
                className={`h-10 rounded-xl border px-1.5 text-[11.5px] font-semibold ${
                  removeMode === 'revoke'
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                ដក VIP ភ្លាម
              </button>
              <button
                type="button"
                onClick={() => setRemoveMode('reduce')}
                className={`h-10 rounded-xl border px-1.5 text-[11.5px] font-semibold ${
                  removeMode === 'reduce'
                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-300'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                ដកចំនួនថ្ងៃ
              </button>
              <button
                type="button"
                onClick={() => {
                  setRemoveMode('purge');
                  setKickFromGroup(true);
                }}
                className={`h-10 rounded-xl border px-1.5 text-[11.5px] font-semibold ${
                  removeMode === 'purge'
                    ? 'border-rose-500 bg-rose-500/20 text-rose-200'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                លុប + ដកលុយ
              </button>
            </div>
            {removeMode === 'reduce' && (
              <div className="space-y-2.5">
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">ចំនួនថ្ងៃត្រូវដក</label>
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={reduceDays}
                    onChange={(e) => setReduceDays(e.target.value)}
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-zinc-400">មូលហេតុដកថ្ងៃ (Optional)</label>
                  <input
                    type="text"
                    maxLength={240}
                    value={reduceReason}
                    onChange={(e) => setReduceReason(e.target.value)}
                    placeholder="ឧ. កែតម្រូវចំនួនថ្ងៃខុស"
                    className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none"
                  />
                </div>
              </div>
            )}
            {removeMode === 'purge' && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-[11.5px] leading-relaxed text-rose-200">
                នឹងលុបឈ្មោះសមាជិក វិក្កយបត្រ និងចំណូល ($) ទាំងអស់របស់គាត់ចេញពី Database (សម្រាប់ Test ឬ ដកចេញទាំងស្រុង)។
              </div>
            )}
            <label className="flex items-center gap-2.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={kickFromGroup}
                onChange={(e) => setKickFromGroup(e.target.checked)}
                className="h-4 w-4 accent-rose-500"
              />
              <span>Kick &amp; Unban ចេញពី VIP Group ផងដែរ</span>
            </label>
            <label className="flex items-center gap-2.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={removeNotify}
                onChange={(e) => setRemoveNotify(e.target.checked)}
                className="h-4 w-4 accent-rose-500"
              />
              <span>ផ្ញើសារជូនដំណឹងទៅភ្ញៀវតាម Bot</span>
            </label>
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setRemoveMember(null)}
                className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300"
              >
                បោះបង់
              </button>
              <button
                type="submit"
                disabled={submittingRemove}
                className="h-11 rounded-xl bg-rose-600 text-sm font-bold text-white disabled:opacity-50"
              >
                {submittingRemove
                  ? '...'
                  : removeMode === 'reduce'
                    ? 'បញ្ជាក់ដកថ្ងៃ'
                    : removeMode === 'purge'
                      ? 'លុប & ដកលុយ'
                      : 'បញ្ជាក់ដក VIP'}
              </button>
            </div>
          </form>
        )}
      </BottomSheet>
    </div>
  );
}
