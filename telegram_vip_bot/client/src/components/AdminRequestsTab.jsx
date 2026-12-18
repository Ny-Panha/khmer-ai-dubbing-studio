import React, { useState } from 'react';
import {
  ArrowSquareOut,
  Check,
  CheckCircle,
  Clock,
  FilmSlate,
  Trash,
  X,
  XCircle
} from '@phosphor-icons/react';
import { apiFetch, formatDisplayDateTime, haptic, initialsFromName } from '../utils/telegram';

const STATUS_BADGES = {
  pending: {
    label: 'កំពុងរង់ចាំ',
    className: 'border-[#E5B84B]/25 bg-[#E5B84B]/10 text-[#E5B84B]',
    Icon: Clock
  },
  approved: {
    label: 'អនុម័ត',
    className: 'border-sky-400/25 bg-sky-400/10 text-sky-300',
    Icon: CheckCircle
  },
  done: {
    label: 'រួចរាល់',
    className: 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300',
    Icon: CheckCircle
  },
  rejected: {
    label: 'បដិសេធ',
    className: 'border-rose-400/25 bg-rose-400/10 text-rose-300',
    Icon: XCircle
  }
};

export default function AdminRequestsTab({
  initData,
  requests,
  counts,
  filter,
  onFilterChange,
  onRefreshRequests,
  onShowToast
}) {
  const [busyKey, setBusyKey] = useState('');

  const handleChangeStatus = async (reqItem, nextStatus) => {
    setBusyKey(`${reqItem.id}:${nextStatus}`);
    try {
      const res = await apiFetch(
        initData,
        `/api/webapp/admin/requests/${encodeURIComponent(reqItem.id)}/status`,
        {
          method: 'POST',
          body: JSON.stringify({ status: nextStatus })
        }
      );
      haptic('success');
      const label = STATUS_BADGES[nextStatus]?.label || nextStatus;
      onShowToast(
        res.notified
          ? `បានប្តូរទៅ "${label}" និងជូនដំណឹងដល់អ្នកសុំ`
          : `បានប្តូរទៅ "${label}" រួចរាល់`,
        'check'
      );
      await onRefreshRequests();
    } catch (err) {
      haptic('error');
      onShowToast(err.message || 'មិនអាចប្តូរស្ថានភាពបានទេ', 'alert');
    } finally {
      setBusyKey('');
    }
  };

  const handleDelete = async (reqItem) => {
    setBusyKey(`${reqItem.id}:delete`);
    try {
      await apiFetch(
        initData,
        `/api/webapp/admin/requests/${encodeURIComponent(reqItem.id)}`,
        { method: 'DELETE' }
      );
      haptic('success');
      onShowToast('បានលុបសំណើរឿងរួចរាល់', 'check');
      await onRefreshRequests();
    } catch (err) {
      haptic('error');
      onShowToast(err.message || 'មិនអាចលុបសំណើបានទេ', 'alert');
    } finally {
      setBusyKey('');
    }
  };

  const filters = [
    { id: 'pending', label: `រង់ចាំ (${counts?.pending || 0})` },
    { id: 'approved', label: `អនុម័ត (${counts?.approved || 0})` },
    { id: 'done', label: `រួចរាល់ (${counts?.done || 0})` },
    { id: 'rejected', label: 'បដិសេធ' },
    { id: 'all', label: 'ទាំងអស់' }
  ];

  return (
    <div className="space-y-4">
      {/* Compact Summary Strip */}
      <div className="grid grid-cols-4 divide-x divide-white/[0.07] rounded-2xl border border-white/[0.07] bg-[#161618] py-3 text-center">
        <div>
          <span className="block text-[11px] text-zinc-500">រង់ចាំ</span>
          <strong className="text-sm font-bold text-[#E5B84B]">{counts?.pending || 0}</strong>
        </div>
        <div>
          <span className="block text-[11px] text-zinc-500">អនុម័ត</span>
          <strong className="text-sm font-bold text-sky-300">{counts?.approved || 0}</strong>
        </div>
        <div>
          <span className="block text-[11px] text-zinc-500">រួចរាល់</span>
          <strong className="text-sm font-bold text-emerald-400">{counts?.done || 0}</strong>
        </div>
        <div>
          <span className="block text-[11px] text-zinc-500">សរុប</span>
          <strong className="text-sm font-bold text-[#F4F4F5]">{counts?.all || 0}</strong>
        </div>
      </div>

      {/* Filter Pills */}
      <div className="flex gap-1 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#161618] p-1">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => {
              haptic('light');
              onFilterChange(f.id);
            }}
            className={`h-8 shrink-0 flex-1 rounded-lg px-2 text-[11px] font-semibold outline-none transition-colors ${
              filter === f.id ? 'bg-white/[0.12] text-[#F4F4F5]' : 'text-zinc-500'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Requests List */}
      {requests.length === 0 ? (
        <div className="flex items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-6 text-zinc-400">
          <FilmSlate size={22} weight="duotone" className="shrink-0 text-zinc-500" />
          <div>
            <div className="text-sm font-medium text-zinc-300">មិនមានសំណើរឿងទេ</div>
            <div className="text-xs text-zinc-500">
              សំណើសុំរឿងថ្មីពីភ្ញៀវតាម Bot ឬ Mini App នឹងបង្ហាញនៅទីនេះ។
            </div>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
          {requests.map((item) => {
            const badge = STATUS_BADGES[item.status] || STATUS_BADGES.pending;
            const BadgeIcon = badge.Icon;
            const isItemBusy = busyKey.startsWith(`${item.id}:`);

            return (
              <div key={item.id} className="space-y-3 p-3.5">
                <div className="flex items-start gap-3">
                  <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-white/[0.07] text-xs font-semibold text-zinc-200">
                    {initialsFromName(item.name, item.userId)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <strong className="break-words text-[14px] font-semibold leading-snug text-[#F4F4F5]">
                        {item.title}
                      </strong>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${badge.className}`}
                      >
                        <BadgeIcon size={11} weight="fill" />
                        <span>{badge.label}</span>
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                      <span className="text-zinc-300">{item.name}</span>
                      {item.username && <span>@{item.username}</span>}
                      <span className="font-mono">ID {item.userId}</span>
                      <span>• {formatDisplayDateTime(item.createdAt)}</span>
                    </div>
                  </div>
                </div>

                {item.link && (
                  <a
                    href={item.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#E5B84B] active:bg-white/[0.08]"
                  >
                    <ArrowSquareOut size={13} className="shrink-0" />
                    <span className="truncate">{item.link}</span>
                  </a>
                )}

                {item.note && (
                  <p className="whitespace-pre-wrap break-words rounded-lg bg-[#0B0B0D]/70 px-2.5 py-2 text-xs leading-relaxed text-zinc-300">
                    {item.note}
                  </p>
                )}

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isItemBusy || item.status === 'approved'}
                    onClick={() => handleChangeStatus(item, 'approved')}
                    className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-lg bg-sky-500/15 px-2 text-[11.5px] font-semibold text-sky-300 active:scale-[0.98] disabled:opacity-40"
                  >
                    <Check size={13} weight="bold" />
                    <span>អនុម័ត</span>
                  </button>
                  <button
                    type="button"
                    disabled={isItemBusy || item.status === 'done'}
                    onClick={() => handleChangeStatus(item, 'done')}
                    className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-500/15 px-2 text-[11.5px] font-semibold text-emerald-300 active:scale-[0.98] disabled:opacity-40"
                  >
                    <CheckCircle size={13} weight="bold" />
                    <span>រួចរាល់</span>
                  </button>
                  <button
                    type="button"
                    disabled={isItemBusy || item.status === 'rejected'}
                    onClick={() => handleChangeStatus(item, 'rejected')}
                    className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-lg bg-rose-500/15 px-2 text-[11.5px] font-semibold text-rose-300 active:scale-[0.98] disabled:opacity-40"
                  >
                    <X size={13} weight="bold" />
                    <span>បដិសេធ</span>
                  </button>
                  <button
                    type="button"
                    aria-label="លុបសំណើ"
                    disabled={isItemBusy}
                    onClick={() => handleDelete(item)}
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-white/[0.06] text-zinc-400 active:scale-95 active:text-rose-400 disabled:opacity-40"
                  >
                    <Trash size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
