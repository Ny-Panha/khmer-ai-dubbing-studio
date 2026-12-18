import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowSquareOut,
  CalendarPlus,
  Check,
  ChatCircleDots,
  Copy,
  Crown,
  FilmSlate,
  Gift,
  MonitorPlay,
  QrCode,
  Receipt,
  ShareNetwork,
  Sparkle,
  SpeakerSlash,
  UploadSimple,
  X
} from '@phosphor-icons/react';
import {
  apiFetch,
  fetchProtectedBlobUrl,
  formatDisplayDate,
  formatDisplayDateTime,
  haptic,
  stripEmojiPrefix,
  tg
} from '../utils/telegram';
import UserRequestsTab from './UserRequestsTab';

function fileToCompressedDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('មិនអាចអានរូបភាពបានទេ'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result));
      img.onload = () => {
        const maxDim = 1280;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export default function UserGuestView({
  initData,
  me,
  userTab,
  onSwitchUserTab,
  onRefreshMe,
  onShowToast
}) {
  const vip = me?.vip || {};
  const plans = me?.plans || [];
  const [selectedPlanId, setSelectedPlanId] = useState(me?.selectedPlanId || plans[0]?.id || '1m');
  const [khqrUrl, setKhqrUrl] = useState('');
  const [khqrMsg, setKhqrMsg] = useState('កំពុងទាញរូប KHQR...');

  const [slipPreview, setSlipPreview] = useState('');
  const [slipTrxId, setSlipTrxId] = useState('');
  const [submittingSlip, setSubmittingSlip] = useState(false);
  const [idCopied, setIdCopied] = useState(false);
  const [historyFilter, setHistoryFilter] = useState('topup'); // 'topup' | 'days'
  const fileInputRef = useRef(null);
  const copyIdTimerRef = useRef(null);

  useEffect(() => {
    if (me?.selectedPlanId) setSelectedPlanId(me.selectedPlanId);
  }, [me?.selectedPlanId]);

  useEffect(() => () => clearTimeout(copyIdTimerRef.current), []);

  useEffect(() => {
    if (userTab !== 'plans') return undefined;
    const plan = plans.find((p) => p.id === selectedPlanId) || plans[0];
    if (!plan) return undefined;

    let active = true;
    let blobUrl = '';
    setKhqrUrl('');
    if (!plan.hasKhqr) {
      setKhqrMsg('សូមផ្ទេរតាមលេខគណនីធនាគារខាងក្រោម');
      return undefined;
    }
    setKhqrMsg('កំពុងទាញរូប KHQR...');

    fetchProtectedBlobUrl(initData, `/api/webapp/khqr/${encodeURIComponent(plan.id)}`)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        blobUrl = url;
        setKhqrUrl(url);
      })
      .catch(() => {
        if (active) setKhqrMsg('មិនអាចបង្ហាញរូប KHQR បានទេ — សូមផ្ទេរតាមលេខគណនីខាងក្រោម');
      });

    return () => {
      active = false;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [userTab, selectedPlanId, plans, initData]);

  const activePlan = plans.find((p) => p.id === selectedPlanId) || plans[0];
  const cheapestPlan = plans.reduce((cheapest, plan) => (
    Number(plan.priceUsd) < Number(cheapest.priceUsd) ? plan : cheapest
  ), plans[0]);
  const bestValuePlan = plans.reduce((best, plan) => (
    Number(plan.days) > 0 &&
    Number(plan.priceUsd) / Number(plan.days) < Number(best.priceUsd) / Number(best.days)
      ? plan
      : best
  ), plans[0]);
  const startingPrice = cheapestPlan?.fullPrice || (
    cheapestPlan ? `$${Number(cheapestPlan.priceUsd).toFixed(2)}` : ''
  );

  const handleSelectPlan = async (planId) => {
    haptic('light');
    setSelectedPlanId(planId);
    try {
      await apiFetch(initData, '/api/webapp/me/select-plan', {
        method: 'POST',
        body: JSON.stringify({ planId })
      });
    } catch {
      // non-blocking
    }
  };

  const handlePickSlip = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await fileToCompressedDataUrl(file);
      setSlipPreview(dataUrl);
      haptic('light');
    } catch (err) {
      onShowToast(err.message, 'alert');
    }
  };

  const handleSubmitSlip = async (e) => {
    e.preventDefault();
    if (!slipPreview) return;
    setSubmittingSlip(true);
    try {
      await apiFetch(initData, '/api/webapp/me/submit-receipt', {
        method: 'POST',
        body: JSON.stringify({
          planId: selectedPlanId,
          imageBase64: slipPreview,
          transactionId: slipTrxId.trim()
        })
      });
      haptic('success');
      setSlipPreview('');
      setSlipTrxId('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      onShowToast('បានផ្ញើវិក្កយបត្ររួចរាល់! Admin កំពុងពិនិត្យ', 'check');
      await onRefreshMe();
      onSwitchUserTab('library');
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setSubmittingSlip(false);
    }
  };

  const botUsername = me?.botUsername || '';
  const referralUrl = botUsername
    ? `https://t.me/${botUsername}?start=ref_${me?.user?.id || ''}`
    : `ref_${me?.user?.id || ''}`;

  const totalPlanDays = Math.max(Number(vip.planDays || 30), Number(vip.daysLeft || 1));
  const progressPct = Math.max(6, Math.min(100, Math.round((Number(vip.daysLeft || 0) / totalPlanDays) * 100)));

  return (
    <div className="space-y-4">
      {me?.announcementBanner && (
        <div className="rounded-xl border border-[#E5B84B]/25 bg-[#E5B84B]/[0.07] px-3.5 py-2.5 text-xs text-[#F3D786]">
          {me.announcementBanner}
        </div>
      )}

      {/* ==================== TAB 1: QUIET LUXURY BLACK/GOLD VIP PASS ==================== */}
      {userTab === 'pass' && (
        <div className="space-y-4">
          <div className="relative isolate overflow-hidden rounded-[22px] border border-[rgba(245,196,81,0.28)] bg-gradient-to-br from-[#1B1915] via-[#131315] to-[#0D0D0F] p-5 shadow-[0_12px_30px_rgba(0,0,0,0.28)]">
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0"
              style={{
                background: 'radial-gradient(ellipse at 92% 0%, rgba(245, 196, 81, 0.16), transparent 48%)'
              }}
            />
            <div className="relative z-10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Crown size={18} weight="fill" className="text-[#E5B84B]" />
                <span className="text-xs font-semibold tracking-[0.06em] uppercase text-[#E5B84B]">
                  {me?.brandName || 'Dragon Town VIP'}
                </span>
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold ${
                  vip.isActive
                    ? 'border-emerald-400/25 bg-emerald-400/10 text-emerald-300'
                    : vip.hasPendingPayment
                      ? 'border-[#E5B84B]/25 bg-[#E5B84B]/[0.08] text-[#E5B84B]'
                      : 'border-[#E5B84B]/20 bg-[#E5B84B]/[0.06] text-[#D7C18A]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    vip.isActive ? 'bg-emerald-300' : vip.hasPendingPayment ? 'bg-[#E5B84B]' : 'bg-[#B9A36B]'
                  }`}
                />
                {vip.isActive
                  ? 'VIP សកម្ម'
                  : vip.hasPendingPayment
                    ? 'កំពុងពិនិត្យ'
                    : 'មិនទាន់ជា VIP'}
              </span>
            </div>

            <div className="relative z-10 mt-5">
              <div className="text-xs text-zinc-400">សមាជិក</div>
              <h2 className="mt-0.5 text-xl font-bold tracking-[-0.02em] text-[#F4F4F5]">
                {me?.user?.first_name || 'សមាជិក VIP'} {me?.user?.last_name || ''}
              </h2>
            </div>

            {vip.isActive ? (
              <div className="relative z-10 mt-5 space-y-2">
                <div className="flex items-baseline justify-between">
                  <strong className={`text-2xl font-bold tracking-[-0.02em] ${
                    vip.isExpiringSoon ? 'text-[#F3D786]' : 'text-[#E5B84B]'
                  }`}>
                    នៅសល់ {vip.daysLeft} ថ្ងៃ
                  </strong>
                  <span className="text-xs text-zinc-400">
                    ផុត {vip.expiresAtFormatted || formatDisplayDate(vip.expiresAt)}
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label="ថ្ងៃសមាជិកភាព VIP នៅសល់"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPct}
                  className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]"
                >
                  <div
                    className="h-full rounded-full bg-emerald-400 transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            ) : (
              <p className="relative z-10 mt-3 text-xs leading-relaxed text-zinc-400">
                {vip.hasPendingPayment
                  ? 'Admin កំពុងពិនិត្យវិក្កយបត្ររបស់អ្នក ហើយនឹងផ្ញើ Link ចូលក្រុម VIP ភ្លាមៗ។'
                  : 'ទិញកញ្ចប់ VIP ដើម្បីទស្សនារឿងចិន & Anime Full HD គ្មានពាណិជ្ជកម្ម។'}
              </p>
            )}

            <div className="relative z-10 mt-5 flex items-center justify-between gap-3 border-t border-white/[0.1] pt-3.5 text-xs">
              <span className="font-mono text-zinc-400">ID {me?.user?.id || '-'}</span>
              <button
                type="button"
                onClick={async () => {
                  try {
                    if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
                    await navigator.clipboard.writeText(String(me?.user?.id || ''));
                    setIdCopied(true);
                    clearTimeout(copyIdTimerRef.current);
                    copyIdTimerRef.current = setTimeout(() => setIdCopied(false), 1800);
                    haptic('success');
                    onShowToast('បាន Copy Telegram ID រួចរាល់', 'copy');
                  } catch {
                    onShowToast('មិនអាចចម្លង Telegram ID បានទេ', 'alert');
                  }
                }}
                className="inline-flex shrink-0 items-center gap-1 text-zinc-300 active:opacity-60"
              >
                {idCopied ? <Check size={14} weight="bold" className="text-emerald-400" /> : <Copy size={14} />}
                <span>{idCopied ? 'បានចម្លង' : 'Copy ID'}</span>
              </button>
            </div>
          </div>

          {/* One Primary CTA */}
          {vip.isActive && vip.inviteLink ? (
            <a
              href={vip.inviteLink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-br from-[#F5C451] to-[#D99B26] px-4 py-2 text-sm font-bold text-[#111214] shadow-[0_8px_18px_rgba(217,155,38,0.18)] transition-transform active:scale-[0.99]"
            >
              <ArrowSquareOut size={17} weight="bold" />
              <span>ចូលក្រុម VIP ឥឡូវនេះ</span>
            </a>
          ) : (
            <button
              type="button"
              onClick={() => {
                haptic('light');
                onSwitchUserTab('plans');
              }}
              className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-br from-[#F5C451] to-[#D99B26] px-4 py-2 text-sm font-bold text-[#111214] shadow-[0_8px_18px_rgba(217,155,38,0.18)] transition-transform active:scale-[0.99]"
            >
              <span>{vip.isActive ? 'បន្តសមាជិកភាព VIP' : 'ទិញកញ្ចប់ VIP ឥឡូវនេះ'}</span>
              <ArrowRight size={17} weight="bold" />
            </button>
          )}

          {!vip.isActive && cheapestPlan && (
            <p className="-mt-2 text-center text-xs text-zinc-400">
              ចាប់ពី {startingPrice} • {cheapestPlan.label}
            </p>
          )}

          <section aria-label="អត្ថប្រយោជន៍ VIP" className="grid grid-cols-3 gap-2">
            {[
              { label: 'Full HD 1080p', Icon: MonitorPlay },
              { label: 'គ្មានពាណិជ្ជកម្ម', Icon: SpeakerSlash },
              { label: 'រឿងថ្មីរាល់ថ្ងៃ', Icon: Sparkle }
            ].map(({ label, Icon }) => (
              <div
                key={label}
                className="flex min-h-[78px] flex-col items-center justify-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.025] px-1.5 py-2 text-center"
              >
                <Icon size={19} weight="duotone" className="text-[#E5B84B]" />
                <span className="text-xs leading-snug text-zinc-300">{label}</span>
              </div>
            ))}
          </section>

          {(!vip.isActive || vip.isExpiringSoon) && plans.length > 0 && (
            <div className="grid grid-cols-3 gap-2">
              {plans.map((plan) => {
                const isBestValue = plan.id === bestValuePlan?.id;
                return (
                  <button
                    key={plan.id}
                    type="button"
                    onClick={() => {
                      void handleSelectPlan(plan.id);
                      onSwitchUserTab('plans');
                    }}
                    className={`relative flex min-h-[74px] min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl border px-1.5 py-2 text-center transition-colors active:scale-[0.98] ${
                      isBestValue
                        ? 'border-[#E5B84B]/45 bg-[#E5B84B]/[0.08]'
                        : 'border-white/[0.07] bg-[#161618]'
                    }`}
                  >
                    {isBestValue && (
                      <span className="absolute -top-2 rounded-full bg-[#D99B26] px-2 py-0.5 text-xs font-bold text-[#111214]">
                        ល្អបំផុត
                      </span>
                    )}
                    <span className="text-xs text-zinc-400">{plan.label}</span>
                    <strong className="text-sm font-bold text-[#F3D786]">
                      {plan.fullPrice || `$${Number(plan.priceUsd).toFixed(2)}`}
                    </strong>
                  </button>
                );
              })}
            </div>
          )}

          {/* Grouped Secondary Actions (Request Drama + Referral + Contact Admin) */}
          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
            <button
              type="button"
              onClick={() => {
                haptic('light');
                onSwitchUserTab('request');
              }}
              className="flex min-h-[68px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-white/[0.04]"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[#E5B84B]/15 bg-[#E5B84B]/[0.08]">
                <FilmSlate size={19} weight="duotone" className="text-[#E5B84B]" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-[#F4F4F5]">សុំរឿង / Request Drama</span>
                <span className="mt-0.5 block text-xs text-zinc-400">ស្នើសុំរឿងដែលអ្នកចង់ទស្សនា និងតាមដានស្ថានភាព</span>
              </span>
              <ArrowRight size={16} className="shrink-0 text-zinc-500" />
            </button>

            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard?.writeText(referralUrl);
                haptic('success');
                onShowToast('បាន Copy Link ណែនាំមិត្តរួចរាល់', 'share');
              }}
              className="flex min-h-[68px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-white/[0.04]"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[#E5B84B]/15 bg-[#E5B84B]/[0.08]">
                <Gift size={19} weight="duotone" className="text-[#E5B84B]" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-[#F4F4F5]">
                  ណែនាំមិត្ត ទទួល +{me?.referral?.bonusDays ?? 3} ថ្ងៃ
                </div>
                <div className="text-xs text-zinc-400">
                  បានណែនាំ {me?.referral?.totalReferred || 0} នាក់ • ទទួល {me?.referral?.totalRewardDays || 0} ថ្ងៃ
                </div>
              </div>
              <ShareNetwork size={16} className="shrink-0 text-zinc-500" />
            </button>

            {vip.isActive && vip.inviteLink && (
              <button
                type="button"
                onClick={() => {
                  haptic('light');
                  onSwitchUserTab('plans');
                }}
                className="flex min-h-[68px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-white/[0.04]"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[#E5B84B]/15 bg-[#E5B84B]/[0.08]">
                  <QrCode size={19} weight="duotone" className="text-[#E5B84B]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-[#F4F4F5]">បន្តកញ្ចប់ VIP ជាមុន</span>
                  <span className="mt-0.5 block text-xs text-zinc-400">ជ្រើសរើសផែនការដែលសមនឹងអ្នក</span>
                </span>
              </button>
            )}

            {me?.adminContactUrl && (
              <a
                href={me.adminContactUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex min-h-[68px] w-full items-center gap-3 px-4 py-2.5 text-left active:bg-white/[0.04]"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-[#E5B84B]/15 bg-[#E5B84B]/[0.08]">
                  <ChatCircleDots size={19} weight="duotone" className="text-[#E5B84B]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium text-[#F4F4F5]">ទាក់ទង Admin ផ្ទាល់</span>
                  <span className="mt-0.5 block text-xs text-zinc-400">ឆ្លើយតបរហ័ស ជំនួយការទូទាត់</span>
                </span>
                <ArrowSquareOut size={16} className="shrink-0 text-zinc-500" />
              </a>
            )}
          </div>
        </div>
      )}

      {/* ==================== TAB 2: RENEW / KHQR / IN-APP UPLOAD ==================== */}
      {userTab === 'plans' && (
        <div className="space-y-4">
          {/* 3-Plan Clean Segmented Selector */}
          <div className="grid grid-cols-3 gap-2">
            {plans.map((p) => {
              const selected = p.id === selectedPlanId;
              const cleanSavings = stripEmojiPrefix(p.savingsText);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectPlan(p.id)}
                  className={`flex flex-col items-center rounded-2xl border px-2 py-3 text-center transition-colors ${
                    selected
                      ? 'border-[#E5B84B] bg-[#E5B84B]/[0.1]'
                      : 'border-white/[0.07] bg-[#161618]'
                  }`}
                >
                  <span className="text-xs font-medium text-zinc-400">{p.label}</span>
                  <strong className={`mt-1 text-lg font-bold ${selected ? 'text-[#E5B84B]' : 'text-[#F4F4F5]'}`}>
                    {p.fullPrice || `$${p.priceUsd}`}
                  </strong>
                  <span className="mt-0.5 text-[10.5px] text-zinc-500">
                    {cleanSavings || `${p.days} ថ្ងៃ`}
                  </span>
                </button>
              );
            })}
          </div>

          {/* KHQR Card */}
          {activePlan && (
            <div className="rounded-2xl border border-white/[0.07] bg-[#161618] p-4">
              <div className="mb-3 flex items-center justify-between text-xs">
                <span className="font-semibold text-[#F4F4F5]">ស្កេន KHQR — {activePlan.label}</span>
                <span className="font-semibold text-[#E5B84B]">{activePlan.fullPrice || `$${activePlan.priceUsd}`}</span>
              </div>
              <div className="grid min-h-[190px] place-items-center rounded-xl bg-white p-3">
                {khqrUrl ? (
                  <img src={khqrUrl} alt="KHQR" className="max-h-[250px] rounded-lg object-contain" />
                ) : (
                  <span className="text-xs text-zinc-500">{khqrMsg}</span>
                )}
              </div>
            </div>
          )}

          {/* Bank Details Grouped Rows */}
          {me?.bankInfo?.accountUsd && (
            <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618] text-xs">
              <div className="flex items-center justify-between px-4 py-3">
                <span className="text-zinc-400">ធនាគារ</span>
                <strong className="text-[#F4F4F5]">{me.bankInfo.bankName}</strong>
              </div>
              <div className="flex items-center justify-between px-4 py-3">
                <span className="text-zinc-400">ឈ្មោះគណនី</span>
                <strong className="text-[#F4F4F5]">{me.bankInfo.accountName}</strong>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await navigator.clipboard?.writeText(me.bankInfo.accountUsd);
                  haptic('success');
                  onShowToast('បាន Copy លេខគណនីរួចរាល់', 'copy');
                }}
                className="flex w-full items-center justify-between px-4 py-3 text-left active:bg-white/[0.04]"
              >
                <span className="text-zinc-400">លេខគណនី (USD)</span>
                <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[#E5B84B]">
                  {me.bankInfo.accountUsd}
                  <Copy size={14} />
                </span>
              </button>
            </div>
          )}

          {/* In-App Receipt Upload */}
          <form onSubmit={handleSubmitSlip} className="space-y-3 rounded-2xl border border-white/[0.07] bg-[#161618] p-4">
            <div className="text-sm font-semibold text-[#F4F4F5]">បញ្ជូនវិក្កយបត្របង់ប្រាក់</div>
            <input ref={fileInputRef} type="file" accept="image/*" onChange={handlePickSlip} className="hidden" />

            {slipPreview ? (
              <div className="relative overflow-hidden rounded-xl bg-[#0B0B0D] p-2">
                <img src={slipPreview} alt="Receipt" className="mx-auto max-h-48 rounded-lg object-contain" />
                <button
                  type="button"
                  onClick={() => {
                    setSlipPreview('');
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }}
                  className="absolute right-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-black/80 text-white"
                >
                  <X size={14} weight="bold" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex min-h-[78px] w-full flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-white/[0.15] bg-[#0B0B0D] text-xs font-medium text-zinc-300 active:scale-[0.99]"
              >
                <UploadSimple size={20} className="text-[#E5B84B]" />
                <span>ជ្រើសរូបភាពវិក្កយបត្រ (Screenshot)</span>
              </button>
            )}

            <input
              type="text"
              value={slipTrxId}
              onChange={(e) => setSlipTrxId(e.target.value)}
              placeholder="លេខ Transaction ID (Optional)"
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
            />

            <button
              type="submit"
              disabled={submittingSlip || !slipPreview}
              className="inline-flex h-11 w-full items-center justify-center gap-1.5 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-40"
            >
              <Check size={16} weight="bold" />
              <span>{submittingSlip ? 'កំពុងផ្ញើ...' : 'បញ្ជូនវិក្កយបត្រ'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                haptic('light');
                if (tg && typeof tg.close === 'function') tg.close();
                else onShowToast('សូមត្រឡប់ទៅ Bot Chat ដើម្បីផ្ញើវិក្កយបត្រ', 'send');
              }}
              className="w-full py-1 text-center text-xs text-zinc-500"
            >
              ឬ ត្រឡប់ទៅផ្ញើរូបក្នុង Bot Chat
            </button>
          </form>
        </div>
      )}

      {/* ==================== TAB 3: DRAMA REQUESTS ==================== */}
      {userTab === 'request' && (
        <UserRequestsTab initData={initData} onShowToast={onShowToast} />
      )}

      {/* ==================== TAB 4: TOPUP & ADMIN-GRANTED DAYS HISTORY ==================== */}
      {userTab === 'library' && (() => {
        const myPayments = Array.isArray(me?.myPayments) ? me.myPayments : [];
        const myDayHistory = (Array.isArray(me?.myDayHistory) ? me.myDayHistory : [])
          .filter((item) => item?.type === 'admin_grant');
        const visibleEntries = historyFilter === 'days' ? myDayHistory : myPayments;
        const filterPills = [
          { id: 'topup', label: 'Topup', count: myPayments.length },
          { id: 'days', label: 'ថែមថ្ងៃ', count: myDayHistory.length }
        ];
        return (
          <div className="space-y-4">
            <div className="space-y-2.5 px-0.5">
              <div><h2 className="text-[16px] font-semibold text-[#F4F4F5]">ប្រវត្តិគណនី VIP</h2><p className="text-xs text-zinc-500">ប្រវត្តិ Topup និងថ្ងៃ VIP ដែល Admin បានបន្ថែមជូនអ្នក</p></div>
              <div role="tablist" aria-label="ប្រវត្តិ VIP" className="grid grid-cols-2 gap-1 rounded-xl border border-white/[0.08] bg-[#0B0B0D] p-1">
                {filterPills.map((pill) => { const active = historyFilter === pill.id; return <button key={pill.id} type="button" role="tab" aria-selected={active} onClick={() => { haptic('light'); setHistoryFilter(pill.id); }} className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-lg text-xs font-semibold transition-colors ${active ? 'bg-gradient-to-br from-[#F5C451] to-[#D99B26] text-[#111214]' : 'text-zinc-400 active:bg-white/[0.05]'}`}><span>{pill.label}</span><span className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${active ? 'bg-black/15' : 'bg-white/[0.06]'}`}>{pill.count}</span></button>; })}
              </div>
            </div>
            {visibleEntries.length === 0 ? <div className="flex items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-6 text-zinc-400">{historyFilter === 'days' ? <CalendarPlus size={22} weight="duotone" className="shrink-0 text-zinc-500" /> : <Receipt size={22} weight="duotone" className="shrink-0 text-zinc-500" />}<div><div className="text-sm font-medium text-zinc-300">{historyFilter === 'days' ? 'មិនទាន់មាន admin ថែមថ្ងៃទេ' : 'មិនទាន់មានប្រវត្តិ Topup ទេ'}</div><div className="text-xs text-zinc-500">{historyFilter === 'days' ? 'ពេល Admin បន្ថែមថ្ងៃ VIP ជូនអ្នក វានឹងបង្ហាញនៅទីនេះ។' : 'វិក្កយបត្រ Topup របស់អ្នកនឹងបង្ហាញនៅទីនេះ។'}</div></div></div> : <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
              {historyFilter === 'days' ? visibleEntries.map((d) => { const daysNum = Number(d.days || 0); const daysText = daysNum > 0 ? `+${daysNum} ថ្ងៃ` : `${daysNum} ថ្ងៃ`; const oldExpiry = d.old_expiry || d.previousExpiresAt; const newExpiry = d.new_expiry || d.newExpiresAt; return <div key={d.id || `day_${d.added_at || d.createdAt}`} className="flex items-start gap-3 px-4 py-3.5"><span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-400"><CalendarPlus size={16} weight="duotone" /></span><div className="min-w-0"><div className="text-[13.5px] font-semibold leading-snug text-[#F4F4F5]">Admin ថែម VIP {daysText}</div><div className="mt-1 text-xs text-zinc-400">{formatDisplayDateTime(d.added_at || d.createdAt)} • ដោយ {d.admin || d.actorName || 'Admin'}</div><div className="mt-0.5 text-[11px] text-zinc-400">{d.caption || d.reason || 'Admin បន្ថែមថ្ងៃ VIP'}</div>{(oldExpiry || newExpiry) && <div className="mt-0.5 text-[11px] text-zinc-500">{oldExpiry ? formatDisplayDate(oldExpiry) : '-'} → {newExpiry ? formatDisplayDate(newExpiry) : '-'}</div>}</div></div>; }) : visibleEntries.map((p) => (
                <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
                  <div className="min-w-0">
                    <div className="truncate text-[14px] font-semibold text-[#F4F4F5]">{p.planTitle} (${p.planPriceUsd})</div>
                    <div className="mt-0.5 truncate text-xs text-zinc-500">
                      {formatDisplayDateTime(p.requestedAt)}
                      {p.rejectReason ? ` • ${p.rejectReason}` : p.transactionId ? ` • ${p.transactionId}` : ''}
                    </div>
                  </div>
                  <span className={`shrink-0 text-xs font-semibold ${p.status === 'approved' ? 'text-emerald-400' : p.status === 'rejected' ? 'text-rose-400' : 'text-[#E5B84B]'}`}>
                    {p.status === 'approved' ? 'អនុម័ត' : p.status === 'rejected' ? 'បដិសេធ' : 'រង់ចាំ'}
                  </span>
                </div>
              ))}
            </div>}
          </div>
        );
      })()}
    </div>
  );
}