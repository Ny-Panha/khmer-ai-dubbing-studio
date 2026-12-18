/**
 * Background Dubbing Jobs, Queue & Batch Render Lifecycle API
 * DragonDub AI Studio - Frontend Services
 */

import { parseResponseJson, fetchInteractiveApi, fetchResilientGet } from './client.js';

/**
 * Start Background Dubbing Pipeline Job (Async / Non-blocking)
 */
export async function startGenerationJob(params = {}) {
  const res = await fetchInteractiveApi('/api/jobs/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return await parseResponseJson(res, 'Failed to start background dubbing job');
}

/**
 * Poll Background Dubbing Job Status
 */
export async function getJobStatus(jobId, { seriesId, episodeId, signal } = {}) {
  const query = new URLSearchParams();
  if (seriesId) query.set('seriesId', seriesId);
  if (episodeId) query.set('episodeId', episodeId);
  const qs = query.toString() ? `?${query.toString()}` : '';
  const res = await fetchResilientGet(`/api/jobs/${jobId}/status${qs}`, { signal });
  return await parseResponseJson(res, `Failed to poll status for job ${jobId}`);
}

/**
 * Cancel Background Dubbing Job
 */
export async function cancelJobApi(jobId) {
  const res = await fetchInteractiveApi(`/api/jobs/${jobId}/cancel`, {
    method: 'POST',
  });
  return await parseResponseJson(res, `Failed to cancel job ${jobId}`);
}

/**
 * Fetch all background dubbing jobs with optional status filter (Phase 4.4 Dashboard)
 */
export async function fetchJobsListApi({ filter, signal } = {}) {
  const qs = filter && filter !== 'all' ? `?filter=${encodeURIComponent(filter)}` : '';
  const res = await fetchResilientGet(`/api/jobs${qs}`, { signal });
  return await parseResponseJson(res, 'Failed to fetch jobs list');
}

/**
 * Pause a running or queued job
 */
export async function pauseJobApi(jobId) {
  const res = await fetchInteractiveApi(`/api/jobs/${jobId}/pause`, {
    method: 'POST',
  });
  return await parseResponseJson(res, `Failed to pause job ${jobId}`);
}

/**
 * Resume a paused or failed job
 */
export async function resumeJobApi(jobId) {
  const res = await fetchInteractiveApi(`/api/jobs/${jobId}/resume`, {
    method: 'POST',
  });
  return await parseResponseJson(res, `Failed to resume job ${jobId}`);
}

/**
 * Retry a failed or cancelled job
 */
export async function retryJobApi(jobId) {
  const res = await fetchInteractiveApi(`/api/jobs/${jobId}/retry`, {
    method: 'POST',
  });
  return await parseResponseJson(res, `Failed to retry job ${jobId}`);
}

/**
 * Start background Batch Export (separate files) or Full Video Merge (single concatenated MP4)
 * @param {Object} payload
 */
export async function startBatchRenderApi(payload = {}) {
  const res = await fetchInteractiveApi('/api/render-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return await parseResponseJson(res, 'Failed to start batch export job');
}

/**
 * Poll Batch Export / Merge job progress
 * @param {string} jobId
 * @param {string|null} seriesId
 */
export async function fetchBatchRenderProgressApi(jobId, seriesId = null, { signal } = {}) {
  const query = new URLSearchParams();
  if (jobId) query.set('jobId', jobId);
  if (seriesId) query.set('seriesId', seriesId);
  const res = await fetchResilientGet(`/api/render-batch/progress?${query.toString()}`, { signal });
  return await parseResponseJson(res, 'Failed to fetch batch export progress');
}

/**
 * Fetch latest Batch Export / Merge job for a series
 * @param {string} seriesId
 */
export async function fetchLatestBatchRenderApi(seriesId, { signal } = {}) {
  if (!seriesId) return { success: true, job: null };
  const res = await fetchResilientGet(`/api/render-batch/latest?seriesId=${encodeURIComponent(seriesId)}`, { signal });
  return await parseResponseJson(res, 'Failed to fetch latest batch export job');
}

/**
 * Cancel / Kill an active Batch Export / Merge job
 */
export async function killBatchRenderApi({ jobId = null, seriesId = null } = {}) {
  const res = await fetchInteractiveApi('/api/render-batch/kill', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId, seriesId }),
  });
  return await parseResponseJson(res, 'Failed to stop batch export job');
}

/**
 * Probe missing episode durations for a series so Auto-Split live preview is exact
 * @param {string} seriesId
 */
export async function fetchBatchEpisodeDurationsApi(seriesId, { signal } = {}) {
  if (!seriesId) return { success: true, durations: {}, probedCount: 0 };
  const res = await fetchResilientGet(`/api/render-batch/durations?seriesId=${encodeURIComponent(seriesId)}`, { signal });
  return await parseResponseJson(res, 'Failed to fetch episode durations');
}

/**
 * Enqueue ONE queued repair job per episode with broken text or missing/failed audio.
 * Supports explicit scope flags: repairText, repairVoice, skipTts.
 */
export async function startRepairBrokenJobApi({
  seriesId,
  episodeIds = null,
  episodeId = null,
  apiKey = null,
  modelName = null,
  translationProvider = 'auto',
  repairText = undefined,
  repairVoice = undefined,
  skipTts = undefined,
} = {}) {
  const payload = {
    seriesId,
    episodeIds,
    episodeId,
    apiKey,
    modelName,
    translationProvider,
  };
  if (repairText !== undefined) payload.repairText = Boolean(repairText);
  if (repairVoice !== undefined) payload.repairVoice = Boolean(repairVoice);
  if (skipTts !== undefined) payload.skipTts = Boolean(skipTts);

  const res = await fetchInteractiveApi('/api/jobs/repair-broken', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return await parseResponseJson(res, 'Failed to enqueue repair broken job');
}

/**
 * Poll single job status (used by inline Script/Subs repair button & status checks)
 */
export async function fetchJobStatusApi(jobId, { seriesId = null, episodeId = null, signal } = {}) {
  const params = new URLSearchParams();
  if (seriesId) params.set('seriesId', seriesId);
  if (episodeId) params.set('episodeId', episodeId);
  const qs = params.toString();
  const res = await fetchResilientGet(`/api/jobs/${encodeURIComponent(jobId)}/status${qs ? `?${qs}` : ''}`, { signal });
  return await parseResponseJson(res, `Failed to fetch status for job ${jobId}`);
}

