import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowsClockwise,
  Bell,
  CheckCircle,
  Copy,
  CreditCard,
  Crown,
  GearSix,
  House,
  LockSimple,
  PaperPlaneTilt,
  QrCode,
  Receipt,
  ShareNetwork,
  ShieldCheck,
  Users,
  WarningCircle
} from '@phosphor-icons/react';
import AdminHomeTab from './components/AdminHomeTab';
import AdminMembersTab from './components/AdminMembersTab';
import AdminPaymentsTab from './components/AdminPaymentsTab';
import AdminManageTab from './components/AdminManageTab';
import UserGuestView from './components/UserGuestView';
import BottomSheet from './components/BottomSheet';
import {
  apiFetch,
  downloadProtectedFile,
  extractInitData,
  fetchProtectedBlobUrl,
  haptic,
  tg
} from './utils/telegram';

const TOAST_ICONS = {
  check: CheckCircle,
  alert: WarningCircle,
  copy: Copy,
  bell: Bell,
  send: PaperPlaneTilt,
  share: ShareNetwork
};

function getPhnomPenhDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Phnom_Penh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function shiftDateKey(dateKey, days) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export default function App() {
  const [initData] = useState(() => extractInitData());
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [me, setMe] = useState(null);

  const [mode, setMode] = useState('admin'); // 'admin' | 'user'
  const [adminTab, setAdminTab] = useState('home'); // 'home' | 'members' | 'payments' | 'manage'
  const [userTab, setUserTab] = useState('pass'); // 'pass' | 'plans' | 'library'

  const [stats, setStats] = useState(null);
  const [members, setMembers] = useState([]);
  const [memberFilter, setMemberFilter] = useState('all');
  const [memberSearch, setMemberSearch] = useState('');
  const [memberJoinDatePreset, setMemberJoinDatePreset] = useState('all');
  const [memberAdvancedFilters, setMemberAdvancedFilters] = useState({
    from: '',
    to: '',
    sort: 'soonest'
  });

  const [paymentFilter, setPaymentFilter] = useState('pending');
  const [payments, setPayments] = useState([]);
  const [pendingPayments, setPendingPayments] = useState([]);
  const [paymentCounts, setPaymentCounts] = useState({ pending: 0, approved: 0, rejected: 0 });
  const [logs, setLogs] = useState([]);

  // Shared Sheets
  const [addNewOpen, setAddNewOpen] = useState(false);
  const [addMode, setAddMode] = useState('single'); // 'single' | 'batch' | 'all'
  const [newTarget, setNewTarget] = useState('');
  const [newBatchTargets, setNewBatchTargets] = useState('');
  const [newName, setNewName] = useState('');
  const [newDays, setNewDays] = useState(30);
  const [newNote, setNewNote] = useState('');
  const [newNotify, setNewNotify] = useState(true);
  const [addingNew, setAddingNew] = useState(false);

  const [bcastOpen, setBcastOpen] = useState(false);
  const [bcastAudience, setBcastAudience] = useState('active');
  const [bcastMessage, setBcastMessage] = useState('');
  const [bcastBusy, setBcastBusy] = useState(false);

  const [photoPayment, setPhotoPayment] = useState(null);
  const [photoUrl, setPhotoUrl] = useState('');
  const [photoError, setPhotoError] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);

  const [rejectPayment, setRejectPayment] = useState(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rejectNotify, setRejectNotify] = useState(true);
  const [rejectBusy, setRejectBusy] = useState(false);

  const [inviteModalUrl, setInviteModalUrl] = useState('');
  const [spinning, setSpinning] = useState(false);
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);

  const showToast = useCallback((message, icon = 'check') => {
    setToast({ message, icon });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2600);
  }, []);

  useEffect(() => {
    if (tg) {
      tg.ready();
      tg.expand();
    }
  }, []);

  const refreshMe = useCallback(async () => {
    const meData = await apiFetch(initData, '/api/webapp/me');
    setMe(meData);
    return meData;
  }, [initData]);

  const loadMembers = useCallback(
    async (f = memberFilter, s = memberSearch, advanced = memberAdvancedFilters) => {
      const qs = new URLSearchParams({
        filter: f,
        search: s,
        dateField: 'joinedAt',
        sort: advanced.sort || 'soonest'
      });
      for (const key of ['from', 'to']) {
        if (advanced[key] !== '') qs.set(key, advanced[key]);
      }
      const data = await apiFetch(initData, `/api/webapp/admin/members?${qs.toString()}`);
      setMembers(data.members || []);
      setStats(data.stats || null);
    },
    [initData, memberFilter, memberSearch, memberAdvancedFilters]
  );

  const handleJoinDatePresetChange = preset => {
    setMemberJoinDatePreset(preset);
    if (preset === 'custom') return;

    const today = getPhnomPenhDateKey();
    const ranges = {
      all: { from: '', to: '' },
      today: { from: today, to: today },
      last7days: { from: shiftDateKey(today, -6), to: today },
      thisMonth: { from: `${today.slice(0, 7)}-01`, to: today }
    };
    const range = ranges[preset];
    if (range) {
      setMemberAdvancedFilters(current => ({ ...current, ...range }));
    }
  };

  const loadPayments = useCallback(
    async (pf = paymentFilter) => {
      const [filteredRes, pendingRes] = await Promise.all([
        apiFetch(initData, `/api/webapp/admin/payments?status=${encodeURIComponent(pf)}`),
        pf === 'pending'
          ? Promise.resolve(null)
          : apiFetch(initData, '/api/webapp/admin/payments?status=pending')
      ]);
      setPayments(filteredRes.payments || []);
      if (filteredRes.counts) setPaymentCounts(filteredRes.counts);
      setPendingPayments(pf === 'pending' ? (filteredRes.payments || []) : (pendingRes?.payments || []));
    },
    [initData, paymentFilter]
  );

  const loadLogs = useCallback(async () => {
    const logRes = await apiFetch(initData, '/api/webapp/admin/logs?limit=50');
    setLogs(logRes.logs || []);
  }, [initData]);

  const refreshAllAdmin = useCallback(async () => {
    await Promise.all([refreshMe(), loadMembers(), loadPayments(), loadLogs()]);
  }, [refreshMe, loadMembers, loadPayments, loadLogs]);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setAuthError('');
    if (!initData) {
      setLoading(false);
      setAuthError('រកមិនឃើញ Telegram initData ទេ។ សូមបើក Mini App នេះពីក្នុង Telegram Bot។');
      return;
    }
    try {
      const meData = await apiFetch(initData, '/api/webapp/me');
      setMe(meData);
      if (meData.isAdmin) {
        setMode('admin');
        const [memRes, payRes, logRes] = await Promise.all([
          apiFetch(initData, '/api/webapp/admin/members?filter=all&search='),
          apiFetch(initData, '/api/webapp/admin/payments?status=pending'),
          apiFetch(initData, '/api/webapp/admin/logs?limit=50')
        ]);
        setMembers(memRes.members || []);
        setStats(memRes.stats || null);
        setPayments(payRes.payments || []);
        setPendingPayments(payRes.payments || []);
        if (payRes.counts) setPaymentCounts(payRes.counts);
        setLogs(logRes.logs || []);
      } else {
        setMode('user');
      }
    } catch (err) {
      setAuthError(err.message || 'ការផ្ទៀងផ្ទាត់បរាជ័យ');
    } finally {
      setLoading(false);
    }
  }, [initData]);

  useEffect(() => {
    bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!me?.isAdmin || mode !== 'admin' || adminTab !== 'members') return undefined;
    const t = setTimeout(() => {
      loadMembers(memberFilter, memberSearch).catch((err) => showToast(err.message, 'alert'));
    }, 150);
    return () => clearTimeout(t);
  }, [me?.isAdmin, mode, adminTab, memberFilter, memberSearch, loadMembers, showToast]);

  useEffect(() => {
    if (!me?.isAdmin || mode !== 'admin' || adminTab !== 'payments') return;
    loadPayments(paymentFilter).catch((err) => showToast(err.message, 'alert'));
  }, [me?.isAdmin, mode, adminTab, paymentFilter, loadPayments, showToast]);

  // Load receipt photo blob when inspecting payment
  useEffect(() => {
    let active = true;
    let blobUrl = '';
    if (!photoPayment) {
      setPhotoUrl('');
      setPhotoError(false);
      return undefined;
    }
    setPhotoUrl('');
    setPhotoError(false);
    fetchProtectedBlobUrl(initData, `/api/webapp/admin/payment-photo/${encodeURIComponent(photoPayment.id)}`)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        blobUrl = url;
        setPhotoUrl(url);
      })
      .catch(() => {
        if (active) setPhotoError(true);
      });
    return () => {
      active = false;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [photoPayment, initData]);

  const handleRefresh = async () => {
    haptic('light');
    setSpinning(true);
    try {
      if (me?.isAdmin && mode === 'admin') {
        await refreshAllAdmin();
      } else {
        await refreshMe();
      }
      showToast('បានធ្វើបច្ចុប្បន្នភាពរួចរាល់', 'check');
    } catch (err) {
      showToast(err.message, 'alert');
    } finally {
      setTimeout(() => setSpinning(false), 350);
    }
  };

  const handleSubmitAddNew = async (e) => {
    e.preventDefault();
    if (Number(newDays) < 1) return;
    setAddingNew(true);
    try {
      if (addMode === 'all') {
        const res = await apiFetch(initData, '/api/webapp/admin/vip/add-days-all', {
          method: 'POST',
          body: JSON.stringify({ days: Number(newDays), notifyUsers: newNotify })
        });
        haptic('success');
        setAddNewOpen(false);
        showToast(`បានបន្ថែម +${res.daysAdded} ថ្ងៃជូន VIP ${res.updatedCount} នាក់`, 'check');
      } else if (addMode === 'batch') {
        if (!newBatchTargets.trim()) return;
        const res = await apiFetch(initData, '/api/webapp/admin/vip/add-days-batch', {
          method: 'POST',
          body: JSON.stringify({
            targets: newBatchTargets.trim(),
            days: Number(newDays),
            note: newNote.trim(),
            notifyUser: newNotify
          })
        });
        haptic('success');
        setAddNewOpen(false);
        setNewBatchTargets('');
        setNewNote('');
        const failInfo = res.failedTargets?.length ? ` (ខកខាន ${res.failedTargets.length})` : '';
        showToast(`បានបន្ថែម +${res.daysAdded} ថ្ងៃជូន ${res.updatedCount}/${res.totalTargets} នាក់${failInfo}`, 'check');
      } else {
        if (!newTarget.trim()) return;
        const res = await apiFetch(initData, '/api/webapp/admin/vip/add-days', {
          method: 'POST',
          body: JSON.stringify({
            target: newTarget.trim(),
            days: Number(newDays),
            name: newName.trim(),
            note: newNote.trim(),
            notifyUser: newNotify
          })
        });
        haptic('success');
        setAddNewOpen(false);
        setNewTarget('');
        setNewName('');
        setNewNote('');
        showToast(`បានបន្ថែម +${res.daysAdded} ថ្ងៃរួចរាល់`, 'check');
      }
      await refreshAllAdmin();
    } catch (err) {
      haptic('error');
      showToast(err.message, 'alert');
    } finally {
      setAddingNew(false);
    }
  };

  const handleCreateQuickInvite = async () => {
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/invite-link', {
        method: 'POST',
        body: JSON.stringify({})
      });
      haptic('success');
      setInviteModalUrl(res.inviteLink);
    } catch (err) {
      haptic('error');
      showToast(err.message, 'alert');
    }
  };

  const handleQuickBackup = async () => {
    try {
      await downloadProtectedFile(initData, '/api/webapp/admin/backup-db', 'vip-db-backup.json');
      showToast('កំពុងទាញយក Database Backup...', 'check');
    } catch (err) {
      showToast(err.message, 'alert');
    }
  };

  const handleBroadcastSubmit = async (e) => {
    e.preventDefault();
    setBcastBusy(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/broadcast', {
        method: 'POST',
        body: JSON.stringify({ audience: bcastAudience, message: bcastMessage.trim() })
      });
      haptic('success');
      setBcastOpen(false);
      setBcastMessage('');
      showToast(`បានផ្ញើសារជូន ${res.sentCount}/${res.totalTargets} នាក់`, 'send');
      await refreshAllAdmin();
    } catch (err) {
      haptic('error');
      showToast(err.message, 'alert');
    } finally {
      setBcastBusy(false);
    }
  };

  const handleApproveFromPhoto = async () => {
    if (!photoPayment) return;
    setPhotoBusy(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/payments/approve', {
        method: 'POST',
        body: JSON.stringify({ paymentId: photoPayment.id })
      });
      haptic('success');
      setPhotoPayment(null);
      showToast(res.inviteLink ? 'Approve & ផ្ញើ Link រួចរាល់' : 'បាន Approve វិក្កយបត្ររួចរាល់', 'check');
      await refreshAllAdmin();
    } catch (err) {
      haptic('error');
      showToast(err.message, 'alert');
    } finally {
      setPhotoBusy(false);
    }
  };

  const handleRejectSubmit = async (e) => {
    e.preventDefault();
    if (!rejectPayment) return;
    setRejectBusy(true);
    try {
      await apiFetch(initData, '/api/webapp/admin/payments/reject', {
        method: 'POST',
        body: JSON.stringify({
          paymentId: rejectPayment.id,
          reason: rejectReason.trim(),
          notifyUser: rejectNotify
        })
      });
      haptic('success');
      setRejectPayment(null);
      showToast('បានបដិសេធវិក្កយបត្ររួចរាល់', 'check');
      await refreshAllAdmin();
    } catch (err) {
      haptic('error');
      showToast(err.message, 'alert');
    } finally {
      setRejectBusy(false);
    }
  };

  const fullName = me ? `${me.user.first_name || ''} ${me.user.last_name || ''}`.trim() || `User ${me.user.id}` : '';
  const pendingCount = Number(paymentCounts?.pending || stats?.pendingPaymentsCount || 0);
  const ToastIcon = toast ? TOAST_ICONS[toast.icon] || CheckCircle : CheckCircle;
  const isAdminView = Boolean(me?.isAdmin && mode === 'admin');

  return (
    <div className={`mx-auto min-h-screen max-w-[540px] px-4 pb-[calc(86px+var(--safe-bottom))] ${isAdminView ? 'bg-[#09090B]' : 'bg-[#0B0B0D]'}`}>
      {/* Sticky Header */}
      <header className="sticky top-0 z-30 -mx-4 mb-4 border-b border-white/[0.07] bg-[#0B0B0D]/90 px-4 py-3 backdrop-blur-md">
        <div className="flex items-center gap-2.5">
          {isAdminView ? (
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-white/[0.12] bg-white/[0.08] text-[#F4F4F5]">
              <ShieldCheck size={19} weight="fill" />
            </div>
          ) : (
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[#E5B84B]/30 bg-[#E5B84B]/12 text-[#E5B84B]">
              <Crown size={18} weight="fill" />
            </div>
          )}

          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[15px] font-semibold tracking-[-0.015em] text-[#F4F4F5]">
              {isAdminView ? 'Admin Console' : (me?.brandName || 'Dragon Town VIP')}
            </h1>
            <p className={`truncate text-xs ${isAdminView ? 'text-zinc-500' : 'text-zinc-400'}`}>
              {loading
                ? 'កំពុងភ្ជាប់...'
                : authError
                  ? 'Auth Error'
                  : isAdminView
                    ? `${me?.brandName || 'Dragon Town VIP'} • ${fullName}`
                    : `${fullName} • ${me?.vip?.isActive ? 'VIP សកម្ម' : 'សមាជិកធម្មតា'}`}
            </p>
          </div>

          {me?.isAdmin && (
            <div className="flex shrink-0 items-center rounded-full border border-white/[0.09] bg-[#161618] p-0.5 text-[11px] font-semibold">
              <button
                type="button"
                onClick={() => {
                  haptic('light');
                  setMode('admin');
                }}
                className={`rounded-full px-2.5 py-1 outline-none transition-colors ${
                  isAdminView ? 'bg-[#F4F4F5] text-[#09090B]' : 'text-zinc-400'
                }`}
              >
                Admin
              </button>
              <button
                type="button"
                onClick={() => {
                  haptic('light');
                  setMode('user');
                }}
                className={`rounded-full px-2.5 py-1 outline-none transition-colors ${
                  !isAdminView ? 'bg-[#E5B84B] text-[#0B0B0D]' : 'text-zinc-400'
                }`}
              >
                ភ្ញៀវ
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={handleRefresh}
            aria-label="Refresh"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-white/[0.08] bg-[#161618] text-zinc-300 outline-none active:scale-90"
          >
            <ArrowsClockwise size={15} className={spinning ? 'animate-spin' : ''} />
          </button>
        </div>
      </header>

      {/* Skeleton */}
      {loading && (
        <div className="space-y-3 pt-1">
          <div className="h-36 animate-pulse rounded-2xl bg-[#161618]" />
          <div className="grid grid-cols-4 gap-2">
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
          </div>
          <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
        </div>
      )}

      {/* Auth Error */}
      {!loading && authError && (
        <div className="mt-4 rounded-2xl border border-white/[0.08] bg-[#161618] px-5 py-8 text-center">
          <LockSimple size={28} weight="duotone" className="mx-auto mb-3 text-rose-400" />
          <h2 className="text-sm font-semibold text-[#F4F4F5]">មិនអាចផ្ទៀងផ្ទាត់ Telegram បានទេ</h2>
          <p className="mt-1 text-xs text-zinc-500">{authError}</p>
        </div>
      )}

      {/* Active App Screen */}
      {!loading && !authError && me && (
        <>
          {isAdminView ? (
            <>
              {adminTab === 'home' && (
                <AdminHomeTab
                  initData={initData}
                  stats={stats}
                  pendingPayments={pendingPayments}
                  onOpenAddNew={() => {
                    setNewDays(30);
                    setAddNewOpen(true);
                  }}
                  onOpenBroadcast={() => setBcastOpen(true)}
                  onCreateInvite={handleCreateQuickInvite}
                  onBackupDb={handleQuickBackup}
                  onGoMembersFilter={(f) => {
                    setMemberFilter(f);
                    setAdminTab('members');
                  }}
                  onGoPayments={() => setAdminTab('payments')}
                  onInspectPayment={(p) => setPhotoPayment(p)}
                  onRejectPayment={(p) => {
                    setRejectPayment(p);
                    setRejectReason('');
                    setRejectNotify(true);
                  }}
                  onRefreshAll={refreshAllAdmin}
                  onShowToast={showToast}
                />
              )}
              {adminTab === 'members' && (
                <AdminMembersTab
                  initData={initData}
                  members={members}
                  filter={memberFilter}
                  search={memberSearch}
                  advancedFilters={memberAdvancedFilters}
                  joinDatePreset={memberJoinDatePreset}
                  onFilterChange={setMemberFilter}
                  onSearchChange={setMemberSearch}
                  onAdvancedFiltersChange={setMemberAdvancedFilters}
                  onJoinDatePresetChange={handleJoinDatePresetChange}
                  onOpenAddNew={() => {
                    setNewDays(30);
                    setAddNewOpen(true);
                  }}
                  onRefresh={refreshAllAdmin}
                  onShowToast={showToast}
                  onShowInviteLink={(url) => setInviteModalUrl(url)}
                />
              )}
              {adminTab === 'payments' && (
                <AdminPaymentsTab
                  initData={initData}
                  stats={stats}
                  payments={payments}
                  counts={paymentCounts}
                  filter={paymentFilter}
                  onFilterChange={setPaymentFilter}
                  onInspectPayment={(p) => setPhotoPayment(p)}
                  onRejectPayment={(p) => {
                    setRejectPayment(p);
                    setRejectReason('');
                    setRejectNotify(true);
                  }}
                  onRefreshAll={refreshAllAdmin}
                  onShowToast={showToast}
                />
              )}
              {adminTab === 'manage' && (
                <AdminManageTab
                  initData={initData}
                  me={me}
                  catalog={me.catalog || []}
                  logs={logs}
                  onOpenAddNew={() => {
                    setNewDays(30);
                    setAddNewOpen(true);
                  }}
                  onRefreshAll={refreshAllAdmin}
                  onShowToast={showToast}
                  onShowInviteLink={(url) => setInviteModalUrl(url)}
                />
              )}
            </>
          ) : (
            <UserGuestView
              initData={initData}
              me={me}
              userTab={userTab}
              onSwitchUserTab={setUserTab}
              onRefreshMe={refreshMe}
              onShowToast={showToast}
            />
          )}

          {/* Clean Bottom Navigation (Zero white focus box!) */}
          <nav
            aria-label="Primary navigation"
            className="fixed inset-x-0 bottom-0 z-40 border-t border-white/[0.07] bg-[#0B0B0D]/94 px-2 pt-2 backdrop-blur-lg"
            style={{ paddingBottom: 'calc(8px + var(--safe-bottom))' }}
          >
            <div className={`mx-auto grid max-w-[540px] gap-1 ${isAdminView ? 'grid-cols-4' : 'grid-cols-3'}`}>
              {isAdminView ? (
                [
                  { id: 'home', label: 'ទំព័រដើម', icon: House, badge: 0 },
                  { id: 'members', label: 'សមាជិក', icon: Users, badge: 0 },
                  { id: 'payments', label: 'វិក្កយបត្រ', icon: Receipt, badge: pendingCount },
                  { id: 'manage', label: 'កំណត់', icon: GearSix, badge: 0 }
                ].map((item) => {
                  const IconComp = item.icon;
                  const active = adminTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        haptic('light');
                        setAdminTab(item.id);
                      }}
                      className={`flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 outline-none focus:outline-none transition-colors ${
                        active ? 'text-[#F4F4F5]' : 'text-zinc-500'
                      }`}
                    >
                      <span className="relative">
                        <IconComp size={22} weight={active ? 'fill' : 'regular'} />
                        {item.badge > 0 && (
                          <span className="absolute -right-2.5 -top-1 grid h-4 min-w-[16px] place-items-center rounded-full bg-rose-500 px-1 text-[9.5px] font-bold text-white">
                            {item.badge > 99 ? '99+' : item.badge}
                          </span>
                        )}
                      </span>
                      <span className="text-[11px] font-medium">{item.label}</span>
                    </button>
                  );
                })
              ) : (
                [
                  { id: 'pass', label: 'កាត VIP', icon: CreditCard },
                  { id: 'plans', label: 'ទិញ VIP', icon: QrCode },
                  { id: 'library', label: 'ប្រវត្តិ', icon: Receipt }
                ].map((item) => {
                  const IconComp = item.icon;
                  const active = userTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        haptic('light');
                        setUserTab(item.id);
                      }}
                      className={`flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 outline-none focus:outline-none transition-colors ${
                        active ? 'text-[#E5B84B]' : 'text-zinc-500'
                      }`}
                    >
                      <IconComp size={22} weight={active ? 'fill' : 'regular'} />
                      <span className="text-[11px] font-medium">{item.label}</span>
                    </button>
                  );
                })
              )}
            </div>
          </nav>
        </>
      )}

      {/* Add VIP Sheet (Single / Batch / All Active) */}
      <BottomSheet open={addNewOpen} onClose={() => setAddNewOpen(false)} title="បន្ថែម VIP">
        <form onSubmit={handleSubmitAddNew} className="space-y-3.5">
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
              </button>
            ))}
          </div>

          {addMode === 'single' && (
            <>
              <div>
                <label className="mb-1 block text-xs text-zinc-400">User ID ឬ @username</label>
                <input
                  type="text"
                  required
                  value={newTarget}
                  onChange={(e) => setNewTarget(e.target.value)}
                  placeholder="ឧ. 123456789 ឬ @username"
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-zinc-400">ឈ្មោះសមាជិក (Optional)</label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="ឧ. Sok Dara"
                  className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
                />
              </div>
            </>
          )}

          {addMode === 'batch' && (
            <div>
              <label className="mb-1 block text-xs text-zinc-400">
                បញ្ចូល User IDs ច្រើននាក់ (ដកឃ្លា, សញ្ញា , ឬ ចុះបន្ទាត់)
              </label>
              <textarea
                rows={3}
                required
                value={newBatchTargets}
                onChange={(e) => setNewBatchTargets(e.target.value)}
                placeholder={'123456789\n987654321\n@username'}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 font-mono text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-white/30"
              />
            </div>
          )}

          {addMode === 'all' && (
            <div className="rounded-xl border border-white/[0.07] bg-[#0B0B0D] px-3.5 py-2.5 text-xs text-zinc-400">
              នឹងបូកបន្ថែមថ្ងៃជូនសមាជិក VIP ដែលកំពុងសកម្មទាំងអស់ ({stats?.activeCount || 0} នាក់)។
            </div>
          )}

          <div className="grid grid-cols-3 gap-2">
            {[7, 30, 90].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => {
                  haptic('light');
                  setNewDays(d);
                }}
                className={`h-10 rounded-xl border text-xs font-semibold outline-none ${
                  Number(newDays) === d
                    ? 'border-white/30 bg-white/[0.12] text-[#F4F4F5]'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                +{d} ថ្ងៃ
              </button>
            ))}
          </div>
          <input
            type="number"
            min={1}
            max={3650}
            required
            value={newDays}
            onChange={(e) => setNewDays(e.target.value)}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] outline-none"
          />
          {addMode !== 'all' && (
            <input
              type="text"
              maxLength={200}
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
              placeholder="កំណត់ចំណាំ (Optional)"
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none"
            />
          )}
          <label className="flex items-center gap-2.5 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={newNotify}
              onChange={(e) => setNewNotify(e.target.checked)}
              className="h-4 w-4 accent-emerald-500"
            />
            <span>ផ្ញើសារជូនដំណឹងទៅភ្ញៀវតាម Bot</span>
          </label>
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button type="button" onClick={() => setAddNewOpen(false)} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
              បោះបង់
            </button>
            <button type="submit" disabled={addingNew} className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50">
              {addingNew ? '...' : 'បញ្ជាក់បន្ថែម'}
            </button>
          </div>
        </form>
      </BottomSheet>

      {/* Broadcast Sheet */}
      <BottomSheet open={bcastOpen} onClose={() => setBcastOpen(false)} title="ផ្សាយដំណឹង (Broadcast)">
        <form onSubmit={handleBroadcastSubmit} className="space-y-3.5">
          <select
            value={bcastAudience}
            onChange={(e) => setBcastAudience(e.target.value)}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] outline-none"
          >
            <option value="active">សមាជិក VIP សកម្ម</option>
            <option value="expiring_soon">សមាជិកជិតផុតកំណត់ (≤ 3 ថ្ងៃ)</option>
            <option value="expired">សមាជិកផុតកំណត់</option>
            <option value="all">សមាជិកទាំងអស់</option>
          </select>
          <textarea
            rows={4}
            maxLength={2000}
            required
            value={bcastMessage}
            onChange={(e) => setBcastMessage(e.target.value)}
            placeholder="សរសេរសារប្រកាសរបស់អ្នកនៅទីនេះ..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none"
          />
          <div className="grid grid-cols-2 gap-2.5">
            <button type="button" onClick={() => setBcastOpen(false)} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
              បោះបង់
            </button>
            <button type="submit" disabled={bcastBusy} className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50">
              {bcastBusy ? 'កំពុងផ្ញើ...' : 'ផ្ញើឥឡូវនេះ'}
            </button>
          </div>
        </form>
      </BottomSheet>

      {/* Receipt Photo Viewer Sheet */}
      <BottomSheet
        open={Boolean(photoPayment)}
        onClose={() => setPhotoPayment(null)}
        title={`វិក្កយបត្រ — ${photoPayment?.name || photoPayment?.userId || ''}`}
        subtitle={photoPayment ? `${photoPayment.planTitle} • $${photoPayment.planPriceUsd}` : ''}
      >
        {photoPayment && (
          <div className="space-y-3.5">
            <div className="grid min-h-[220px] place-items-center rounded-2xl bg-[#0B0B0D] p-2.5">
              {photoUrl ? (
                <img src={photoUrl} alt="Receipt" className="max-h-[52vh] rounded-xl object-contain" />
              ) : (
                <span className="text-xs text-zinc-500">
                  {photoError ? 'មិនអាចទាញរូបភាពវិក្កយបត្របានទេ' : 'កំពុងទាញរូបវិក្កយបត្រ...'}
                </span>
              )}
            </div>
            {photoPayment.status === 'pending' && (
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    const p = photoPayment;
                    setPhotoPayment(null);
                    setRejectPayment(p);
                    setRejectReason('');
                    setRejectNotify(true);
                  }}
                  className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-rose-400"
                >
                  បដិសេធ
                </button>
                <button
                  type="button"
                  disabled={photoBusy}
                  onClick={handleApproveFromPhoto}
                  className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50"
                >
                  {photoBusy ? '...' : 'Approve ភ្លាម'}
                </button>
              </div>
            )}
          </div>
        )}
      </BottomSheet>

      {/* Reject Payment Sheet */}
      <BottomSheet open={Boolean(rejectPayment)} onClose={() => setRejectPayment(null)} title="បដិសេធវិក្កយបត្រ">
        {rejectPayment && (
          <form onSubmit={handleRejectSubmit} className="space-y-3.5">
            <p className="text-xs text-zinc-400">
              {rejectPayment.name || rejectPayment.userId} • {rejectPayment.planTitle} (${rejectPayment.planPriceUsd})
            </p>
            <input
              type="text"
              maxLength={200}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="មូលហេតុ (Optional)"
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none"
            />
            <label className="flex items-center gap-2.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={rejectNotify}
                onChange={(e) => setRejectNotify(e.target.checked)}
                className="h-4 w-4 accent-rose-500"
              />
              <span>ផ្ញើសារជូនដំណឹងទៅភ្ញៀវតាម Bot</span>
            </label>
            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button type="button" onClick={() => setRejectPayment(null)} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
                បោះបង់
              </button>
              <button type="submit" disabled={rejectBusy} className="h-11 rounded-xl bg-rose-600 text-sm font-bold text-white disabled:opacity-50">
                {rejectBusy ? '...' : 'បញ្ជាក់បដិសេធ'}
              </button>
            </div>
          </form>
        )}
      </BottomSheet>

      {/* Invite Link Sheet */}
      <BottomSheet open={Boolean(inviteModalUrl)} onClose={() => setInviteModalUrl('')} title="Invite Link (1-Time)">
        <div className="space-y-3.5">
          <p className="text-xs text-zinc-400">សុពលភាព ២៤ ម៉ោង និងអាចប្រើចូល VIP Group បានតែ ១ នាក់ប៉ុណ្ណោះ។</p>
          <div className="break-all rounded-xl border border-white/[0.08] bg-[#0B0B0D] p-3 font-mono text-xs text-zinc-200">
            {inviteModalUrl}
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <button type="button" onClick={() => setInviteModalUrl('')} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
              បិទ
            </button>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(inviteModalUrl);
                haptic('success');
                showToast('បាន Copy Link រួចរាល់', 'copy');
              }}
              className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D]"
            >
              Copy Link
            </button>
          </div>
        </div>
      </BottomSheet>

      {/* Minimal Toast */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[calc(76px+var(--safe-bottom))] left-1/2 z-50 flex max-w-[92%] -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-white/[0.12] bg-[#1F1F22] px-4 py-2 text-xs font-medium text-[#F4F4F5] shadow-xl"
        >
          <ToastIcon size={16} weight="fill" className="shrink-0 text-emerald-400" />
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}
