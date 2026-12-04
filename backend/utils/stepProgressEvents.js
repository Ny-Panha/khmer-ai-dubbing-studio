const { EventEmitter } = require('node:events');

const events = new EventEmitter();
events.setMaxListeners(0);

const latestByKey = new Map();
const lastPublishedAt = new Map();
const MIN_PUBLISH_INTERVAL_MS = 150;
const TERMINAL_STATUSES = new Set(['completed', 'error', 'failed', 'cancelled']);

function stepKey({ seriesId, episodeId, step }) {
  return `${String(seriesId || '')}:${String(episodeId || '')}:${String(step || '')}`;
}

function normalizeStepProgress(input = {}) {
  const seriesId = String(input.seriesId || '').trim();
  const episodeId = String(input.episodeId || '').trim();
  const step = String(input.step || '').trim();
  if (!seriesId || !episodeId || !step) return null;

  const event = {
    seriesId,
    episodeId,
    step,
    status: String(input.status || 'running'),
    updatedAt: Date.now(),
  };
  if (Number.isFinite(Number(input.progress))) {
    event.progress = Math.max(0, Math.min(100, Math.round(Number(input.progress))));
  }
  if (Number.isFinite(Number(input.current))) event.current = Math.max(0, Math.round(Number(input.current)));
  if (Number.isFinite(Number(input.total))) event.total = Math.max(0, Math.round(Number(input.total)));
  if (typeof input.stage === 'string' && input.stage.trim()) {
    event.stage = input.stage.trim().slice(0, 32);
  }
  if (typeof input.message === 'string' && input.message.trim()) {
    event.message = input.message.trim().slice(0, 96);
  }
  if (input.jobId) event.jobId = String(input.jobId).slice(0, 48);
  return event;
}

function emitStepProgress(input) {
  const event = normalizeStepProgress(input);
  if (!event) return false;

  const key = stepKey(event);
  latestByKey.set(key, event);
  const now = Date.now();
  const terminal = TERMINAL_STATUSES.has(event.status);
  const lastPublished = lastPublishedAt.get(key) || 0;
  if (!terminal && now - lastPublished < MIN_PUBLISH_INTERVAL_MS) return false;

  lastPublishedAt.set(key, now);
  events.emit('step_progress', event);
  return true;
}

function getStepProgressSnapshot(filters = {}) {
  return Array.from(latestByKey.values()).filter((event) => (
    (!filters.seriesId || event.seriesId === String(filters.seriesId)) &&
    (!filters.episodeId || event.episodeId === String(filters.episodeId)) &&
    (!filters.step || event.step === String(filters.step))
  ));
}

function clearStepProgressForTesting() {
  latestByKey.clear();
  lastPublishedAt.clear();
}

module.exports = {
  emitStepProgress,
  getStepProgressSnapshot,
  normalizeStepProgress,
  clearStepProgressForTesting,
  events,
};
