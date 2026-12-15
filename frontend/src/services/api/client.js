/**
 * REST API Client & Shared Network Infrastructure
 * DragonDub AI Studio - Frontend Services
 */

let lastNotifiedBackendState = null;
let directInteractiveFallbackUntil = 0;

const LOCAL_DIRECT_BACKEND_ORIGIN = 'http://127.0.0.1:5000';
const DIRECT_INTERACTIVE_FALLBACK_TTL_MS = 60000;

/**
 * In local Vite dev (`localhost:5175` / `127.0.0.1:5175`), Chrome enforces a 6-socket HTTP/1.1
 * pool per origin. When batch Voice + Auto-Fit + SSE occupy all 6 sockets on `:5175`, interactive
 * clicks (single-segment VoiceBank regen, voice switch, episode load, Stop) can stall 45s in
 * Chrome's socket queue. Routing interactive requests directly to loopback `:5000` gives them a
 * separate 6-socket origin pool, with automatic fallback to same-origin `/api/...`.
 */
export function resolveInteractiveApiUrl(path) {
  if (typeof path !== 'string' || !path.startsWith('/api/')) return path;
  if (typeof window === 'undefined' || !window.location) return path;
  if (Date.now() < directInteractiveFallbackUntil) return path;
  const host = String(window.location.hostname || '').toLowerCase();
  const port = String(window.location.port || '');
  if ((host === 'localhost' || host === '127.0.0.1') && port === '5175') {
    return `${LOCAL_DIRECT_BACKEND_ORIGIN}${path}`;
  }
  return path;
}

export async function fetchInteractiveApi(path, init = undefined) {
  const targetUrl = resolveInteractiveApiUrl(path);
  if (targetUrl === path) {
    return fetch(path, init);
  }
  try {
    return await fetch(targetUrl, init);
  } catch (err) {
    if (init?.signal?.aborted || err?.name === 'AbortError') {
      throw err;
    }
    directInteractiveFallbackUntil = Date.now() + DIRECT_INTERACTIVE_FALLBACK_TTL_MS;
    return fetch(path, init);
  }
}

export function notifyBackendOffline() {
  if (typeof window !== 'undefined' && lastNotifiedBackendState !== 'offline') {
    lastNotifiedBackendState = 'offline';
    window.dispatchEvent(new CustomEvent('backend-offline'));
  }
}

export function notifyBackendOnline() {
  if (typeof window !== 'undefined' && lastNotifiedBackendState !== 'online') {
    lastNotifiedBackendState = 'online';
    window.dispatchEvent(new CustomEvent('backend-online'));
  }
}

/**
 * Safely parse JSON responses from backend or handle proxy errors (like 502 Bad Gateway)
 * @param {Response} res
 * @param {string} defaultErrMsg
 */
export async function parseResponseJson(res, defaultErrMsg = 'Request failed') {
  if (!res) {
    throw new Error(`${defaultErrMsg}: No response received from server`);
  }
  let text = '';
  try {
    text = await res.text();
  } catch (readErr) {
    throw new Error(`${defaultErrMsg}: Could not read response stream (${readErr.message})`);
  }

  let data = null;
  if (text && text.trim().length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      // Response is not JSON (e.g. 502 Bad Gateway HTML or empty string from proxy)
      if (res.status === 502) {
        notifyBackendOffline();
        const error = new Error('Backend server is temporarily unreachable or restarting (502 Bad Gateway). Please check if backend is running.');
        error.status = 502;
        throw error;
      }
      if (!res.ok) {
        const error = new Error(`${defaultErrMsg}: Server returned status ${res.status} (${res.statusText || 'Error'})`);
        error.status = res.status;
        throw error;
      }
    }
  }

  if (!res.ok) {
    if (res.status === 502) {
      notifyBackendOffline();
    }
    let rawError = data?.error;
    if (rawError === 'fetch failed' || rawError?.startsWith('fetch failed')) {
      rawError = 'ការតភ្ជាប់ទៅកាន់ Google Gemini AI បរាជ័យ (Network / Gemini API fetch failed)។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត ឬ API Key។';
    }
    const errorMsg = rawError || (res.status === 502 
      ? 'Backend server is temporarily unreachable or restarting (502 Bad Gateway).' 
      : `${defaultErrMsg} (status ${res.status})`);
    const error = new Error(errorMsg);
    error.status = res.status;
    error.data = data;
    throw error;
  }

  if (data && data.success === false) {
    let rawError = data.error;
    if (rawError === 'fetch failed' || rawError?.startsWith('fetch failed')) {
      rawError = 'ការតភ្ជាប់ទៅកាន់ Google Gemini AI បរាជ័យ (Network / Gemini API fetch failed)។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត ឬ API Key។';
    }
    const error = new Error(rawError || defaultErrMsg);
    error.status = res.status;
    error.data = data;
    throw error;
  }

  notifyBackendOnline();
  return data || {};
}

/**
 * Check backend health status
 */
export async function checkBackendHealth({ signal } = {}) {
  try {
    const res = await fetchInteractiveApi('/api/health', { signal, cache: 'no-store' });
    if (!res.ok) {
      notifyBackendOffline();
      return { online: false, data: null };
    }
    const text = await res.text();
    if (!text || !text.trim()) {
      notifyBackendOffline();
      return { online: false, data: null };
    }
    const data = JSON.parse(text);
    notifyBackendOnline();
    return { online: true, data };
  } catch (error) {
    if (error?.name === 'AbortError') {
      return { online: null, data: null };
    }
    notifyBackendOffline();
    return { online: false, data: null };
  }
}

