import React, { useState } from 'react';
import {
  BellRinging,
  CaretRight,
  Check,
  Database,
  Eye,
  LinkSimple,
  Megaphone,
  Plus,
  X
} from '@phosphor-icons/react';
import { apiFetch, formatDisplayDateTime, haptic, initialsFromName } from '../utils/telegram';

export default function AdminHomeTab({
  initData,
  stats,
  pendingPayments,
  onOpenAddNew,
  onOpenBroadcast,
  onCreateInvite,
  onBackupDb,
  onGoMembersFilter,
  onGoPayments,
  onInspectPayment,
  onRejectPayment,
  onRefreshAll,
  onShowToast
}) {
  const [remindingBatch, setRemindingBatch] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const handleBatchRemind = async () => {
    setRemindingBatch(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/remind-expiring', { method: 'POST' });
      haptic('success');
      onShowToast(`បានរំលឹកសមាជិកជិតផុត ${res.sentCount}/${res.totalTargets} នាក់`, 'bell');
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setRemindingBatch(false);
    }
  };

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

  const quickActions = [
    { icon: Plus, label: 'បន្ថែម VIP', onClick: onOpenAddNew },
    { icon: LinkSimple, label: 'Link 1-Time', onClick: onCreateInvite },
    { icon: Megaphone, label: 'ផ្សាយដំណឹង', onClick: onOpenBroadcast },
    { icon: Database, label: 'Backup DB', onClick: onBackupDb }
  ];

  return (
    <div className="space-y-4">
      {/* Compact Hero Summary Card (No wasted chart space) */}
      <section className="rounded-2xl border border-white/[0.07] bg-[#161618] p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <span className="text-xs text-zinc-400">សមាជិក VIP សកម្ម</span>
            <div className="mt-1 flex items-baseline gap-2">
              <strong className="text-[32px] font-bold leading-none tracking-[-0.03em] text-[#F4F4F5]">
                {stats?.activeCount || 0}
              </strong>
              <span className="text-xs text-zinc-500">នាក់</span>
            </div>
          </div>
          <div className="text-right">
            <span className="block text-[11px] text-zinc-500">ចំណូលខែនេះ</span>
            <strong className="text-lg font-bold text-emerald-400">
              ${Number(stats?.revenueMonthUsd || 0).toFixed(2)}
            </strong>
            <span className="block text-[11px] text-zinc-500">
              សរុប ${Number(stats?.revenueTotalUsd || 0).toFixed(2)}
            </span>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-3 divide-x divide-white/[0.07] border-t border-white/[0.07] pt-3 text-center">
          <button
            type="button"
            onClick={() => {
              haptic('light');
              onGoMembersFilter('expiring_soon');
            }}
            className="outline-none active:opacity-70"
          >
            <span className="block text-[11px] text-zinc-500">ជិតផុត ≤3ថ្ងៃ</span>
            <strong className="text-base font-semibold text-[#E5B84B]">{stats?.expiringSoonCount || 0}</strong>
          </button>
          <button
            type="button"
            onClick={() => {
              haptic('light');
              onGoMembersFilter('expired');
            }}
            className="outline-none active:opacity-70"
          >
            <span className="block text-[11px] text-zinc-500">ផុតកំណត់</span>
            <strong className="text-base font-semibold text-zinc-400">{stats?.expiredCount || 0}</strong>
          </button>
          <button
            type="button"
            onClick={() => {
              haptic('light');
              onGoPayments();
            }}
            className="outline-none active:opacity-70"
          >
            <span className="block text-[11px] text-zinc-500">រង់ចាំ Approve</span>
            <strong className="text-base font-semibold text-rose-400">{stats?.pendingPaymentsCount || 0}</strong>
          </button>
        </div>
      </section>

      {/* 4 Essential Quick Actions (Fintech App Dock) */}
      <section className="grid grid-cols-4 gap-2">
        {quickActions.map((act) => {
          const IconComp = act.icon;
          return (
            <button
              key={act.label}
              type="button"
              onClick={() => {
                haptic('light');
                act.onClick();
              }}
              className="flex flex-col items-center gap-2 rounded-2xl border border-white/[0.07] bg-[#161618] px-1.5 py-3 outline-none transition-transform active:scale-95"
            >
              <span className="grid h-9 w-9 place-items-center rounded-full bg-white/[0.07] text-[#F4F4F5]">
                <IconComp size={18} weight="regular" />
              </span>
              <span className="truncate text-[11px] font-medium text-zinc-300">{act.label}</span>
            </button>
          );
        })}
      </section>

      {/* Expiring Soon Alert (1-Tap Remind) */}
      {(stats?.expiringSoonCount || 0) > 0 && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-[#E5B84B]/25 bg-[#E5B84B]/[0.07] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <BellRinging size={18} weight="duotone" className="shrink-0 text-[#E5B84B]" />
            <div className="min-w-0">
              <div className="truncate text-[13.5px] font-semibold text-[#F4F4F5]">
                មាន {stats.expiringSoonCount} នាក់ជិតផុតកំណត់
              </div>
              <div className="text-[11.5px] text-zinc-400">ផ្ញើសាររំលឹកបន្តសមាជិកភាពក្នុង ១ ចុច</div>
            </div>
          </div>
          <button
            type="button"
            disabled={remindingBatch}
            onClick={handleBatchRemind}
            className="shrink-0 rounded-full bg-[#E5B84B] px-3.5 py-1.5 text-xs font-bold text-[#0B0B0D] outline-none active:scale-95 disabled:opacity-50"
          >
            {remindingBatch ? '...' : 'រំលឹក'}
          </button>
        </div>
      )}

      {/* Pending Approvals Right On Home */}
      <section className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="text-sm font-semibold text-[#F4F4F5]">
            វិក្កយបត្ររង់ចាំ ({pendingPayments.length})
          </h2>
          <button
            type="button"
            onClick={() => {
              haptic('light');
              onGoPayments();
            }}
            className="inline-flex items-center gap-0.5 text-xs text-zinc-400 outline-none active:opacity-70"
          >
            <span>មើលទាំងអស់</span>
            <CaretRight size={13} />
          </button>
        </div>

        {pendingPayments.length === 0 ? (
          <div className="rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-4 text-xs text-zinc-500">
            មិនមានវិក្កយបត្ររង់ចាំត្រួតពិនិត្យទេ។
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
            {pendingPayments.slice(0, 5).map((p) => (
              <div key={p.id} className="space-y-3 p-3.5">
                <div className="flex items-center gap-3">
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
                      <span className="truncate">{p.planTitle}</span>
                      <span className="shrink-0 text-[11px]">{formatDisplayDateTime(p.requestedAt)}</span>
                    </div>
                  </div>
                </div>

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
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
