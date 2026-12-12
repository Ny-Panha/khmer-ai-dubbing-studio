/**
 * AI SRT-Khmer Translator API (/api/srt-translator)
 * DragonDub AI Studio - Frontend Services
 */
import { parseResponseJson } from './client.js';

export async function getSrtTranslatorStatusApi() {
  const res = await fetch('/api/srt-translator/status', { cache: 'no-store' });
  return parseResponseJson(res, 'Failed to load SRT Translator status');
}

export async function startSrtTranslationApi(payload) {
  const res = await fetch('/api/srt-translator/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseResponseJson(res, 'Failed to start AI SRT translation');
}

export async function listSrtTranslationJobsApi() {
  const res = await fetch('/api/srt-translator/jobs', { cache: 'no-store' });
  return parseResponseJson(res, 'Failed to list SRT translation jobs');
}

export async function getSrtTranslationJobApi(jobId) {
  const res = await fetch(`/api/srt-translator/jobs/${encodeURIComponent(jobId)}`, {
    cache: 'no-store',
  });
  return parseResponseJson(res, 'Failed to load SRT translation job');
}

export async function cancelSrtTranslationJobApi(jobId) {
  const res = await fetch(`/api/srt-translator/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  });
  return parseResponseJson(res, 'Failed to cancel SRT translation job');
}

export async function resumeSrtTranslationJobApi(jobId, payload = {}) {
  const res = await fetch(`/api/srt-translator/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return parseResponseJson(res, 'Failed to resume SRT translation job');
}

export async function readGeneratedKhmerSrtApi(fileName) {
  const res = await fetch(`/api/srt-translator/read/${encodeURIComponent(fileName)}`, {
    cache: 'no-store',
  });
  return parseResponseJson(res, 'Failed to read generated .km.srt');
}

export function getGeneratedKhmerSrtDownloadUrl(fileName) {
  return `/api/srt-translator/download/${encodeURIComponent(fileName)}`;
}
