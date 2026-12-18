import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowSquareOut,
  CheckCircle,
  Clock,
  FilmSlate,
  LinkSimple,
  PaperPlaneTilt,
  XCircle
} from '@phosphor-icons/react';
import { apiFetch, formatDisplayDateTime, haptic } from '../utils/telegram';

const STATUS_META = {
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

export default function UserRequestsTab({ initData, onShowToast }) {
  const [title, setTitle] = useState('');
  const [link, setLink] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [requests, setRequests] = useState([]);

  const loadMyRequests = useCallback(async () => {
    try {
      const data = await apiFetch(initData, '/api/webapp/requests/me');
      setRequests(Array.isArray(data.requests) ? data.requests : []);
    } catch (err) {
      onShowToast(err.message || 'មិនអាចទាញបញ្ជីសំណើបានទេ', 'alert');
    } finally {
      setLoading(false);
    }
  }, [initData, onShowToast]);

  useEffect(() => {
    loadMyRequests();
  }, [loadMyRequests]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      onShowToast('សូមបញ្ចូលចំណងជើងរឿងជាមុន', 'alert');
      return;
    }
    setSubmitting(true);
    try {
      await apiFetch(initData, '/api/webapp/requests', {
        method: 'POST',
        body: JSON.stringify({
          title: cleanTitle,
          link: link.trim(),
          note: note.trim()
        })
      });
      haptic('success');
      setTitle('');
      setLink('');
      setNote('');
      onShowToast('បានផ្ញើសំណើសុំរឿងរួចរាល់!', 'send');
      await loadMyRequests();
    } catch (err) {
      haptic('error');
      onShowToast(err.message || 'មិនអាចផ្ញើសំណើបានទេ', 'alert');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="px-0.5">
        <h2 className="text-[16px] font-semibold text-[#F4F4F5]">សុំរឿង / Request Drama</h2>
        <p className="text-xs text-zinc-500">
          បំពេញឈ្មោះរឿងដែលអ្នកចង់ទស្សនា Admin នឹងពិនិត្យ និងផ្ញើសារប្រាប់ពេលរួចរាល់
        </p>
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-3 rounded-2xl border border-white/[0.07] bg-[#161618] p-4"
      >
        <div>
          <label htmlFor="drama-title" className="mb-1.5 block text-xs font-medium text-zinc-300">
            ចំណងជើងរឿង <span className="text-rose-400">*</span>
          </label>
          <input
            id="drama-title"
            type="text"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="ឧ. ឈ្មោះរឿងចិន ឬ Anime..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
          />
        </div>

        <div>
          <label htmlFor="drama-link" className="mb-1.5 block text-xs font-medium text-zinc-300">
            លីង TikTok / Facebook / YouTube <span className="text-zinc-500">(ជម្រើស)</span>
          </label>
          <div className="relative">
            <LinkSimple
              size={15}
              className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-zinc-500"
            />
            <input
              id="drama-link"
              type="url"
              maxLength={500}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              placeholder="https://vt.tiktok.com/... ឬ https://fb.watch/..."
              className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] py-2.5 pl-9 pr-3.5 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
            />
          </div>
        </div>

        <div>
          <div className="mb-1.5 flex items-center justify-between text-xs">
            <label htmlFor="drama-note" className="font-medium text-zinc-300">
              កំណត់ចំណាំ <span className="text-zinc-500">(ជម្រើស)</span>
            </label>
            <span className="text-[11px] tabular-nums text-zinc-500">{note.length}/500</span>
          </div>
          <textarea
            id="drama-note"
            rows={3}
            maxLength={500}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="ព័ត៌មានបន្ថែម ឧ. ចំនួនភាគ ឬឈ្មោះតួអង្គ..."
            className="w-full rounded-xl border border-white/[0.08] bg-[#0B0B0D] px-3.5 py-2.5 text-xs text-[#F4F4F5] placeholder-zinc-600 outline-none focus:border-[#E5B84B]"
          />
        </div>

        <button
          type="submit"
          disabled={submitting || !title.trim()}
          className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-br from-[#F5C451] to-[#D99B26] text-sm font-bold text-[#111214] shadow-[0_8px_18px_rgba(217,155,38,0.18)] transition-transform active:scale-[0.99] disabled:opacity-45"
        >
          <PaperPlaneTilt size={16} weight="bold" />
          <span>{submitting ? 'កំពុងផ្ញើសំណើ...' : 'ផ្ញើសំណើសុំរឿង'}</span>
        </button>

        <p className="text-center text-[11px] text-zinc-500">
          កំណត់អតិបរមា 3 សំណើកំពុងរង់ចាំ និង 1 សំណើក្នុង 1 នាទី
        </p>
      </form>

      {/* Own Requests List */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between px-0.5">
          <h3 className="text-sm font-semibold text-[#F4F4F5]">សំណើរឿងរបស់ខ្ញុំ</h3>
          <span className="text-xs tabular-nums text-zinc-500">{requests.length} សំណើ</span>
        </div>

        {loading ? (
          <div className="space-y-2">
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
            <div className="h-20 animate-pulse rounded-2xl bg-[#161618]" />
          </div>
        ) : requests.length === 0 ? (
          <div className="flex items-center gap-3 rounded-2xl border border-white/[0.07] bg-[#161618] px-4 py-6 text-zinc-400">
            <FilmSlate size={22} weight="duotone" className="shrink-0 text-zinc-500" />
            <div>
              <div className="text-sm font-medium text-zinc-300">មិនទាន់មានសំណើរឿងទេ</div>
              <div className="text-xs text-zinc-500">
                សំណើរឿងដែលអ្នកបានផ្ញើ និងស្ថានភាពនឹងបង្ហាញនៅទីនេះ។
              </div>
            </div>
          </div>
        ) : (
          <div className="divide-y divide-white/[0.06] overflow-hidden rounded-2xl border border-white/[0.07] bg-[#161618]">
            {requests.map((req) => {
              const meta = STATUS_META[req.status] || STATUS_META.pending;
              const StatusIcon = meta.Icon;
              return (
                <div key={req.id} className="space-y-2 p-3.5">
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-[14px] font-semibold leading-snug text-[#F4F4F5]">
                        {req.title}
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500">
                        {formatDisplayDateTime(req.createdAt)}
                      </div>
                    </div>
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${meta.className}`}
                    >
                      <StatusIcon size={12} weight="fill" />
                      <span>{meta.label}</span>
                    </span>
                  </div>

                  {req.link && (
                    <a
                      href={req.link}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-white/[0.04] px-2.5 py-1.5 text-xs text-[#E5B84B] active:bg-white/[0.08]"
                    >
                      <ArrowSquareOut size={13} className="shrink-0" />
                      <span className="truncate">{req.link}</span>
                    </a>
                  )}

                  {req.note && (
                    <p className="whitespace-pre-wrap break-words rounded-lg bg-[#0B0B0D]/70 px-2.5 py-2 text-xs leading-relaxed text-zinc-300">
                      {req.note}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
