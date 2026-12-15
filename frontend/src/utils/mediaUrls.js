const DEFAULT_DEV_BACKEND_URL = 'http://127.0.0.1:5000';

export function resolveMediaUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return value;

  const env = import.meta.env || {};
  if (!env.DEV || typeof window === 'undefined') return value;
  const { hostname, origin, port } = window.location;
  if (port !== '5175' || (hostname !== 'localhost' && hostname !== '127.0.0.1')) return value;

  let uploadPath = null;
  if (value.startsWith('/uploads/') || value === '/uploads') {
    uploadPath = value;
  } else if (value.startsWith('uploads/')) {
    uploadPath = `/${value}`;
  } else {
    try {
      const parsed = new URL(value, origin);
      const isLocalBackendOrigin =
        parsed.port === '5000' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
      if (
        (parsed.origin === origin || isLocalBackendOrigin) &&
        (parsed.pathname.startsWith('/uploads/') || parsed.pathname === '/uploads')
      ) {
        uploadPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      }
    } catch (error) {
      console.warn('Media URL resolution notice:', error);
    }
  }

  if (!uploadPath) return value;
  const backendUrl = String(env.VITE_BACKEND_URL || DEFAULT_DEV_BACKEND_URL).replace(/\/+$/, '');
  return `${backendUrl}${uploadPath}`;
}
