/**
 * Video & Subtitle Downloader API (yt-dlp)
 * DragonDub AI Studio - Frontend Services
 */
import { parseResponseJson } from './client.js';

export async function checkYtDlpStatusApi(binaryPath = '') {
  const query = binaryPath && binaryPath.trim()
    ? `?binaryPath=${encodeURIComponent(binaryPath.trim())}`
    : '';
  const res = await fetch(`/api/download/status${query}`, { cache: 'no-store' });
  return parseResponseJson(res, 'Failed to check yt-dlp status');
}

export async function listDownloadFoldersApi() {
  const res = await fetch('/api/download/folders', { cache: 'no-store' });
  return parseResponseJson(res, 'Failed to list download folders');
}

export async function uploadCookiesFileApi(file) {
  const formData = new FormData();
  formData.append('cookies', file);
  const res = await fetch('/api/download/cookies', {
    method: 'POST',
    body: formData,
  });
  return parseResponseJson(res, 'Failed to upload cookies.txt');
}

export async function startYtDlpDownloadApi(payload) {
  const res = await fetch('/api/download/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseResponseJson(res, 'Failed to start yt-dlp download');
}

export async function getYtDlpJobStatusApi(jobId) {
  const res = await fetch(`/api/download/jobs/${encodeURIComponent(jobId)}`, {
    cache: 'no-store',
  });
  return parseResponseJson(res, 'Failed to fetch download job status');
}

export async function listYtDlpJobsApi() {
  const res = await fetch('/api/download/jobs', {
    cache: 'no-store',
  });
  return parseResponseJson(res, 'Failed to list download jobs');
}

export async function cancelYtDlpDownloadApi(jobId) {
  const res = await fetch(`/api/download/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  return parseResponseJson(res, 'Failed to cancel download job');
}
