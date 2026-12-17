import React, { useState } from 'react';
import {
  CaretRight,
  ClockCounterClockwise,
  Database,
  DownloadSimple,
  FilmSlate,
  Gift,
  LinkSimple,
  Megaphone,
  Plus,
  SlidersHorizontal,
  Trash
} from '@phosphor-icons/react';
import BottomSheet from './BottomSheet';
import { apiFetch, downloadProtectedFile, formatDisplayDateTime, haptic } from '../utils/telegram';

function SettingsGroup({ title, items }) {
  return (
    <section className="space-y-2">
      <h3 className="px-1 text-xs font-medium text-zinc-500">{title}</h3>
      <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
        {items.map((item) => {
          const IconComp = item.icon;
          return (
            <button
              key={item.label}
              type="button"
              onClick={item.onClick}
              className="flex min-h-[54px] w-full items-center gap-3 px-4 py-2.5 text-left transition-colors active:bg-white/[0.04]"
            >
              <IconComp size={20} weight="regular" className="shrink-0 text-zinc-400" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[14px] font-medium text-[#F4F4F5]">{item.label}</div>
                {item.sub && <div className="truncate text-[11.5px] text-zinc-500">{item.sub}</div>}
              </div>
              {item.value && <span className="shrink-0 text-xs text-zinc-500">{item.value}</span>}
              <CaretRight size={15} className="shrink-0 text-zinc-600" />
            </button>
          );
        })}
      </div>
    </section>
  );
}

export default function AdminManageTab({
  initData,
  me,
  catalog,
  logs,
  onOpenAddNew,
  onRefreshAll,
  onShowToast,
  onShowInviteLink
}) {
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkDays, setBulkDays] = useState(7);
  const [bulkReason, setBulkReason] = useState('');
  const [bulkNotify, setBulkNotify] = useState(true);
  const [bulkBusy, setBulkBusy] = useState(false);

  const [bcastOpen, setBcastOpen] = useState(false);
  const [bcastAudience, setBcastAudience] = useState('active');
  const [bcastMessage, setBcastMessage] = useState('');
  const [bcastBusy, setBcastBusy] = useState(false);

  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catTitle, setCatTitle] = useState('');
  const [catGenre, setCatGenre] = useState('រឿងចិន');
  const [catEpisodes, setCatEpisodes] = useState('');
  const [catQuality, setCatQuality] = useState('Full HD');
  const [catBusy, setCatBusy] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [price1m, setPrice1m] = useState('');
  const [price3m, setPrice3m] = useState('');
  const [price6m, setPrice6m] = useState('');
  const [refBonusDays, setRefBonusDays] = useState(3);
  const [bannerText, setBannerText] = useState('');
  const [settingsBusy, setSettingsBusy] = useState(false);

  const [logsOpen, setLogsOpen] = useState(false);

  const openSettings = async () => {
    haptic('light');
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/settings');
      const plans = res.plans || [];
      setPrice1m(plans.find((p) => p.id === '1m')?.priceUsd || '1.00');
      setPrice3m(plans.find((p) => p.id === '3m')?.priceUsd || '2.50');
      setPrice6m(plans.find((p) => p.id === '6m')?.priceUsd || '4.50');
      setRefBonusDays(Number(res.settings?.referralBonusDays ?? 3));
      setBannerText(res.settings?.announcementBanner || '');
      setSettingsOpen(true);
    } catch (err) {
      onShowToast(err.message, 'alert');
    }
  };

  const handleBulkSubmit = async (e) => {
    e.preventDefault();
    setBulkBusy(true);
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/add-days-all', {
        method: 'POST',
        body: JSON.stringify({ days: Number(bulkDays), reason: bulkReason.trim(), notifyUsers: bulkNotify })
      });
      haptic('success');
      setBulkOpen(false);
      setBulkReason('');
      onShowToast(`បានបន្ថែម +${res.daysAdded} ថ្ងៃជូន ${res.updatedCount} នាក់`, 'check');
      await onRefreshAll();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setBulkBusy(false);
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
      onShowToast(`បានផ្ញើសារជូន ${res.sentCount}/${res.totalTargets} នាក់`, 'send');
      await onRefreshAll();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setBcastBusy(false);
    }
  };

  const handleInvite = async () => {
    haptic('light');
    try {
      const res = await apiFetch(initData, '/api/webapp/admin/vip/invite-link', {
        method: 'POST',
        body: JSON.stringify({})
      });
      haptic('success');
      onShowInviteLink(res.inviteLink);
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    }
  };

  const handleAddCatalog = async (e) => {
    e.preventDefault();
    if (!catTitle.trim()) return;
    setCatBusy(true);
    try {
      await apiFetch(initData, '/api/webapp/admin/catalog', {
        method: 'POST',
        body: JSON.stringify({
          title: catTitle.trim(),
          genre: catGenre,
          episodesCount: catEpisodes.trim(),
          quality: catQuality
        })
      });
      haptic('success');
      setCatTitle('');
      setCatEpisodes('');
      onShowToast('បានបន្ថែមរឿងថ្មីចូល Catalog', 'check');
      await onRefreshAll();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setCatBusy(false);
    }
  };

  const handleDeleteCatalog = async (id) => {
    try {
      await apiFetch(initData, `/api/webapp/admin/catalog/${encodeURIComponent(id)}`, { method: 'DELETE' });
      haptic('success');
      onShowToast('បានលុបរឿងចេញពី Catalog', 'check');
      await onRefreshAll();
    } catch (err) {
      onShowToast(err.message, 'alert');
    }
  };

  const handleSaveSettings = async (e) => {
    e.preventDefault();
    setSettingsBusy(true);
    try {
      await apiFetch(initData, '/api/webapp/admin/settings', {
        method: 'POST',
        body: JSON.stringify({
          price1m,
          price3m,
          price6m,
          referralBonusDays: Number(refBonusDays),
          announcementBanner: bannerText.trim()
        })
      });
      haptic('success');
      setSettingsOpen(false);
      onShowToast('បានរក្សាទុកការកំណត់ VIP App', 'check');
      await onRefreshAll();
    } catch (err) {
      haptic('error');
      onShowToast(err.message, 'alert');
    } finally {
      setSettingsBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <SettingsGroup
        title="កញ្ចប់ VIP និង មាតិកា"
        items={[
          {
            icon: SlidersHorizontal,
            label: 'តម្លៃកញ្ចប់ VIP & Referral Bonus',
            value: `+${me?.referral?.bonusDays ?? 3}d`,
            onClick: openSettings
          },
          {
            icon: Gift,
            label: 'បន្ថែមថ្ងៃ VIP សកម្មទាំងអស់',
            sub: 'ផ្តល់ថ្ងៃបន្ថែមជូនសមាជិកគ្រប់គ្នា',
            onClick: () => {
              haptic('light');
              setBulkOpen(true);
            }
          }
        ]}
      />

      <SettingsGroup
        title="ទិន្នន័យ និង កំណត់ត្រា"
        items={[
          {
            icon: ClockCounterClockwise,
            label: 'ប្រវត្តិសកម្មភាព Admin',
            value: `${logs.length}`,
            onClick: () => {
              haptic('light');
              setLogsOpen(true);
            }
          },
          {
            icon: DownloadSimple,
            label: 'Export បញ្ជីសមាជិក (CSV)',
            onClick: async () => {
              haptic('light');
              try {
                await downloadProtectedFile(initData, '/api/webapp/admin/export-csv', 'vip-members.csv');
                onShowToast('កំពុងទាញយក CSV...', 'check');
              } catch (err) {
                onShowToast(err.message, 'alert');
              }
            }
          },
          {
            icon: Database,
            label: 'Backup Database (JSON)',
            onClick: async () => {
              haptic('light');
              try {
                await downloadProtectedFile(initData, '/api/webapp/admin/backup-db', 'vip-db-backup.json');
                onShowToast('កំពុងទាញយក Database Backup...', 'check');
              } catch (err) {
                onShowToast(err.message, 'alert');
              }
            }
          }
        ]}
      />

      {/* Bulk Days Sheet */}
      <BottomSheet open={bulkOpen} onClose={() => setBulkOpen(false)} title="បន្ថែមថ្ងៃ VIP ទាំងអស់">
        <form onSubmit={handleBulkSubmit} className="space-y-3.5">
          <p className="text-xs text-zinc-400">ថ្ងៃថ្មីនឹងបូកបន្ថែមជូនសមាជិក VIP សកម្មទាំងអស់ដោយស្វ័យប្រវត្តិ។</p>
          <input
            type="number"
            min={1}
            max={3650}
            required
            value={bulkDays}
            onChange={(e) => setBulkDays(e.target.value)}
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] outline-none focus:border-[#E5B84B]"
          />
          <input
            type="text"
            maxLength={240}
            value={bulkReason}
            onChange={(e) => setBulkReason(e.target.value)}
            placeholder="មូលហេតុបន្ថែមថ្ងៃ (បង្ហាញក្នុងប្រវត្តិភ្ញៀវ)"
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
          />
          <div className="no-scrollbar flex flex-nowrap gap-1.5 overflow-x-auto pb-0.5">
            {['កាដូពិសេស', 'សំណងថ្ងៃប្រព័ន្ធ', 'បន្ថែមបុណ្យទាន'].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  haptic('light');
                  setBulkReason(preset);
                }}
                className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                  bulkReason === preset
                    ? 'border-[#E5B84B]/50 bg-[#E5B84B]/15 text-[#E5B84B]'
                    : 'border-white/[0.08] bg-[#0B0B0D] text-zinc-400'
                }`}
              >
                {preset}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2.5 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={bulkNotify}
              onChange={(e) => setBulkNotify(e.target.checked)}
              className="h-4 w-4 accent-[#E5B84B]"
            />
            <span>ផ្ញើសារជូនដំណឹងទៅសមាជិកគ្រប់គ្នា</span>
          </label>
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button type="button" onClick={() => setBulkOpen(false)} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
              បោះបង់
            </button>
            <button type="submit" disabled={bulkBusy} className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50">
              {bulkBusy ? '...' : 'បញ្ជាក់បន្ថែម'}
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
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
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

      {/* Catalog Manager Sheet */}
      <BottomSheet open={catalogOpen} onClose={() => setCatalogOpen(false)} title="បញ្ជីរឿង VIP Catalog">
        <div className="space-y-4">
          <form onSubmit={handleAddCatalog} className="space-y-2.5">
            <input
              type="text"
              required
              maxLength={140}
              value={catTitle}
              onChange={(e) => setCatTitle(e.target.value)}
              placeholder="ចំណងជើងរឿងថ្មី..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
            />
            <div className="grid grid-cols-3 gap-2">
              <select
                value={catGenre}
                onChange={(e) => setCatGenre(e.target.value)}
                className="rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-2.5 py-2 text-xs text-[#F4F4F5] outline-none"
              >
                <option value="រឿងចិន">រឿងចិន</option>
                <option value="Anime">Anime</option>
                <option value="កុនភាគ">កុនភាគ</option>
              </select>
              <input
                type="text"
                value={catEpisodes}
                onChange={(e) => setCatEpisodes(e.target.value)}
                placeholder="EP 1-40"
                className="rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-2.5 py-2 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none"
              />
              <input
                type="text"
                value={catQuality}
                onChange={(e) => setCatQuality(e.target.value)}
                placeholder="Full HD"
                className="rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-2.5 py-2 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none"
              />
            </div>
            <button type="submit" disabled={catBusy} className="h-10 w-full rounded-xl bg-[#F4F4F5] text-xs font-bold text-[#0B0B0D]">
              {catBusy ? '...' : 'បន្ថែមរឿងថ្មី'}
            </button>
          </form>

          {catalog.length > 0 && (
            <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#0B0B0D]">
              {catalog.map((item) => (
                <div key={item.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-[#F4F4F5]">{item.title}</div>
                    <div className="text-xs text-zinc-500">
                      {item.genre} {item.episodesCount ? `• ${item.episodesCount}` : ''} • {item.quality}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteCatalog(item.id)}
                    aria-label="Delete"
                    className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-zinc-500 hover:text-rose-400"
                  >
                    <Trash size={16} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </BottomSheet>

      {/* Settings Sheet */}
      <BottomSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} title="តម្លៃកញ្ចប់ & ការកំណត់">
        <form onSubmit={handleSaveSettings} className="space-y-3.5">
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">1 ខែ ($)</label>
              <input
                type="number"
                step="0.01"
                value={price1m}
                onChange={(e) => setPrice1m(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 py-2 text-sm text-[#F4F4F5] outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">3 ខែ ($)</label>
              <input
                type="number"
                step="0.01"
                value={price3m}
                onChange={(e) => setPrice3m(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 py-2 text-sm text-[#F4F4F5] outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-zinc-400">6 ខែ ($)</label>
              <input
                type="number"
                step="0.01"
                value={price6m}
                onChange={(e) => setPrice6m(e.target.value)}
                className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3 py-2 text-sm text-[#F4F4F5] outline-none"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-xs text-zinc-400">ថ្ងៃបន្ថែមណែនាំមិត្ត (Referral Bonus)</label>
            <input
              type="number"
              min={0}
              max={90}
              value={refBonusDays}
              onChange={(e) => setRefBonusDays(e.target.value)}
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2 text-sm text-[#F4F4F5] outline-none"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-zinc-400">Banner ប្រកាស (Optional)</label>
            <input
              type="text"
              maxLength={240}
              value={bannerText}
              onChange={(e) => setBannerText(e.target.value)}
              placeholder="ឧ. Promotion ខែថ្មី..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5 pt-1">
            <button type="button" onClick={() => setSettingsOpen(false)} className="h-11 rounded-xl bg-white/[0.07] text-sm font-semibold text-zinc-300">
              បោះបង់
            </button>
            <button type="submit" disabled={settingsBusy} className="h-11 rounded-xl bg-[#F4F4F5] text-sm font-bold text-[#0B0B0D] disabled:opacity-50">
              {settingsBusy ? '...' : 'រក្សាទុក'}
            </button>
          </div>
        </form>
      </BottomSheet>

      {/* Activity Logs Sheet */}
      <BottomSheet open={logsOpen} onClose={() => setLogsOpen(false)} title="ប្រវត្តិសកម្មភាព Admin">
        {logs.length === 0 ? (
          <p className="py-6 text-center text-xs text-zinc-500">មិនទាន់មានកំណត់ត្រាទេ</p>
        ) : (
          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#0B0B0D]">
            {logs.map((log) => (
              <div key={log.id} className="px-3.5 py-2.5">
                <div className="text-[13px] font-medium text-[#F4F4F5]">{log.summary || log.type}</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  {log.actorName ? `${log.actorName} • ` : ''}
                  {formatDisplayDateTime(log.createdAt)}
                </div>
              </div>
            ))}
          </div>
        )}
      </BottomSheet>
    </div>
  );
}
