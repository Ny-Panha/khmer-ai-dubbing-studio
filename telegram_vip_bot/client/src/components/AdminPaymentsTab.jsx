import React, { useState } from 'react';
import { CaretRight, Check, Eye, Receipt, X } from '@phosphor-icons/react';
import { apiFetch, formatDisplayDateTime, haptic, initialsFromName } from '../utils/telegram';

export default function AdminPaymentsTab({
  initData,
  stats,
  payments,
  counts,
  filter,
  onFilterChange,
  onInspectPayment,
  onRejectPayment,
  onRefreshAll,
  onShowToast
}) {
  const [busyId, setBusyId] = useState(null);

  const handleApprove = async (payment) => {
    setBusyId(payment.id);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/payments/approve', {
        method: 'POST',
        body: JSON.stringify({ paymentId: payment.id })
      });
      haptic('success');
      onShowToast(res.inviteLink ? 'Approve & ផ្ញើ Link រួចរាល់' : 'បាន Approve វិក្កយបត្ររួចរាល់', 'check');
      await onRefreshAll();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setBusyId(null);
    }
  };

  const filters = [
    { id: 'pending', label: `រង់ចាំ (${counts?.pending || 0})` },
    { id: 'approved', label: `អនុម័ត (${counts?.approved || 0})` },
    { id: 'rejected', label: 'បដិសេធ' },
    { id: 'all', label: 'ទាំងអស់' }
  ];

  return (
    <div className="space-y-4">
      {/* Compact Revenue Strip */}
      <div className="grid grid-cols-3 divide-x divide-white/[0.07] rounded-2xl border border-white/[0.07] bg-[#161618] py-3 text-center">
        <div>
          <span className="block text-[11px] text-zinc-500">សរុប</span>
          <strong className="text-sm font-bold text-[#F4F4F5]">${Number(stats?.revenueTotalUsd || 0).toFixed(2)}</strong>
        </div>
        <div>
          <span className="block text-[11px] text-zinc-500">ខែនេះ</span>
          <strong className="text-sm font-bold text-emerald-400">${Number(stats?.revenueMonthUsd || 0).toFixed(2)}</strong>
        </div>
        <div>
          <span className="block text-[11px] text-zinc-500">ថ្ងៃនេះ</span>
          <strong className="text-sm font-bold text-zinc-200">${Number(stats?.revenueTodayUsd || 0).toFixed(2)}</strong>
        </div>
      </div>

      {/* Segmented Filter */}
      <div className="grid grid-cols-4 gap-1 rounded-xl border border-white/[0.07] bg-[#161618] p-1">
        {filters.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => {
              haptic('light');
              onFilterChange(f.id);
            }}
            className={`h-8 rounded-lg text-[11px] font-semibold outline-none transition-colors ${
              filter === f.id ? 'bg-white/[0.12] text-[#F4F4F5]' : 'text-zinc-500'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Grouped Payments List */}
      {payments.length === 0 ? (
        <div className="flex items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-6 text-zinc-400">
          <Receipt size={22} weight="duotone" className="shrink-0 text-zinc-500" />
          <div>
            <div className="text-sm font-medium text-zinc-300">មិនមានវិក្កយបត្រទេ</div>
            <div className="text-xs text-zinc-500">វិក្កយបត្រថ្មីពី Bot ឬ Mini App នឹងបង្ហាញនៅទីនេះ។</div>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
          {payments.map((p) => (
            <div key={p.id} className="space-y-3 p-3.5">
              <div
                onClick={() => p.hasPhoto && onInspectPayment(p)}
                className={`flex items-center gap-3 ${p.hasPhoto ? 'cursor-pointer' : ''}`}
              >
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/[0.07] text-xs font-semibold text-zinc-200">
                  {initialsFromName(p.name, p.userId)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <strong className="truncate text-[14px] font-semibold text-[#F4F4F5]">
                      {p.name || `User ${p.userId}`}
                    </strong>
                    <span className="shrink-0 text-sm font-semibold text-emerald-400">${p.planPriceUsd}</span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-zinc-500">
                    <span className="truncate">
                      {p.planTitle} {p.transactionId ? `• ${p.transactionId}` : ''}
                    </span>
                    <span className="shrink-0 text-[11px]">{formatDisplayDateTime(p.requestedAt)}</span>
                  </div>
                </div>
                {p.hasPhoto && <CaretRight size={15} className="shrink-0 text-zinc-600" />}
              </div>

              {p.status === 'pending' && (
                <div className="flex items-center gap-2">
                  {p.hasPhoto && (
                    <button
                      type="button"
                      onClick={() => onInspectPayment(p)}
                      className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-white/[0.06] px-3 text-xs font-medium text-zinc-200 outline-none active:scale-95"
                    >
                      <Eye size={15} />
                      <span>មើលរូប</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyId === p.id}
                    onClick={() => handleApprove(p)}
                    className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-xl bg-[#F4F4F5] text-xs font-bold text-[#0B0B0D] outline-none active:scale-95 disabled:opacity-50"
                  >
                    <Check size={15} weight="bold" />
                    <span>Approve</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyId === p.id}
                    onClick={() => onRejectPayment(p)}
                    className="inline-flex h-9 items-center justify-center gap-1 rounded-xl bg-white/[0.06] px-3 text-xs font-medium text-rose-400 outline-none active:scale-95 disabled:opacity-50"
                  >
                    <X size={15} />
                    <span>បដិសេធ</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
