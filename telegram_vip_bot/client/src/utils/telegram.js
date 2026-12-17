export const tg = typeof window !== 'undefined' && window.Telegram?.WebApp ? window.Telegram.WebApp : null;

export function extractInitData() {
  if (tg && tg.initData) return tg.initData;
  try {
    const hash = window.location.hash ? window.location.hash.slice(1) : '';
    const params = new URLSearchParams(hash);
    const fromHash = params.get('tgWebAppData');
    if (fromHash) return fromHash;
  } catch {
    // ignore
  }
  return '';
}

export function haptic(type = 'light') {
  try {
    if (tg && tg.HapticFeedback) {
      if (type === 'success' || type === 'error' || type === 'warning') {
        tg.HapticFeedback.notificationOccurred(type);
      } else {
        tg.HapticFeedback.impactOccurred(type);
      }
    }
  } catch {
    // ignore outside Telegram
  }
}

export async function apiFetch(initData, url, options = {}) {
  const headers = {
    'X-Telegram-Init-Data': initData,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {})
  };
  const res = await fetch(url, { ...options, headers });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.message || data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.error || 'request_failed';
    throw err;
  }
  return data;
}

export async function fetchProtectedBlobUrl(initData, url) {
  const res = await fetch(url, {
    headers: { 'X-Telegram-Init-Data': initData }
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function downloadProtectedFile(initData, url, fallbackFilename) {
  const res = await fetch(url, {
    headers: { 'X-Telegram-Init-Data': initData }
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = blobUrl;
  a.download = fallbackFilename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1500);
}

export function formatDisplayDate(iso) {
  if (!iso) return 'មិនមាន';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'មិនមាន';
  return d.toLocaleDateString('en-GB', {
    timeZone: 'Asia/Phnom_Penh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
}

export function formatDisplayDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('en-GB', {
    timeZone: 'Asia/Phnom_Penh',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function initialsFromName(name, fallbackId) {
  const clean = String(name || '').trim();
  if (!clean) return String(fallbackId || 'U').slice(-2);
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] || ''}${parts[1][0] || ''}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function stripEmojiPrefix(text) {
  return String(text || '').replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+/u, '').trim();
}
