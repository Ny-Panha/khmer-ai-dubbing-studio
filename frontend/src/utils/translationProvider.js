// The editor can open before a changed series preference has round-tripped
// through the server and the activeSeries snapshot has been refreshed.
const selections = new Map();
const listeners = new Set();

function normalize(value) {
  const id = String(value || '').trim().toLowerCase();
  return ['gemini', 'muse4ai', 'openai', 'auto'].includes(id) ? id : '';
}

export function getTranslationProvider(series, seriesId = series?.id, defaultProvider = 'auto') {
  const saved = !series?.id || series.id === seriesId ? series?.translationProvider : null;
  return selections.get(seriesId) || normalize(saved) || normalize(defaultProvider) || 'auto';
}

export function selectTranslationProvider(seriesId, provider) {
  const next = normalize(provider);
  if (!next || !seriesId) return null;
  selections.set(seriesId, next);
  for (const notify of listeners) notify();
  return next;
}

export function subscribeToTranslationProvider(notify) {
  listeners.add(notify);
  return () => listeners.delete(notify);
}
