'use strict';

/**
 * DragonDub AI Studio — Auto-Split Full Movie Export Partition Helpers (Backend)
 *
 * Pure deterministic episode-boundary partitioner so 100–150 episode dramas split cleanly
 * into sequential ~1h 55m (6900s) parts without ever cutting mid-episode.
 */

const DEFAULT_AUTO_SPLIT_MAX_SEC = 6900; // 1h 55m (115 minutes)

const AUTO_SPLIT_PRESETS = Object.freeze([
  Object.freeze({ id: '115m', label: '1h 55m', minutes: 115, seconds: 6900 }),
  Object.freeze({ id: '60m', label: '1h 00m', minutes: 60, seconds: 3600 }),
  Object.freeze({ id: '30m', label: '30m', minutes: 30, seconds: 1800 }),
]);

function extractEpisodeDurationSec(ep) {
  if (!ep || typeof ep !== 'object') return 0;
  const candidates = [
    ep.durationSec,
    ep.duration,
    ep.metadata?.durationSec,
    ep.metadata?.duration,
    ep.video?.durationSec,
    ep.video?.duration,
  ];
  for (const raw of candidates) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function normalizeMaxDurationSec(maxDurationSec) {
  const parsed = Number(maxDurationSec);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_AUTO_SPLIT_MAX_SEC;
  return parsed;
}

function formatPartEpRange(startEp, endEp) {
  const start = Number(startEp) || 1;
  const end = Number(endEp) || start;
  return start === end ? `EP ${start}` : `EP ${start}\u2013${end}`;
}

function formatPartFilenameRange(startEp, endEp) {
  const start = Number(startEp) || 1;
  const end = Number(endEp) || start;
  return start === end ? `EP${start}` : `EP${start}-${end}`;
}

function formatDurationShort(seconds) {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return '0m';
  const totalSec = Math.round(num);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const remSec = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  if (mins < 5 && remSec > 0) {
    return `${mins}m ${remSec}s`;
  }
  return `${mins}m`;
}

function sanitizeSeriesSlug(title, fallback = 'Drama') {
  const raw = typeof title === 'string' && title.trim() ? title : fallback;
  const cleaned = String(raw || fallback)
    .replace(/[<>:"/\\|?*\r\n\t\0]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 60)
    .trim();
  return cleaned || fallback;
}

function buildAutoSplitPartFilename(seriesTitle, partIndex, startEp, endEp, fallbackSlug = 'Drama') {
  const slug = sanitizeSeriesSlug(seriesTitle, fallbackSlug);
  const idx = Math.max(1, Math.floor(Number(partIndex) || 1));
  const range = formatPartFilenameRange(startEp, endEp);
  return `${slug}_Part${idx}_${range}.mp4`;
}

function createPartAccumulator(epId, epNum, dur) {
  return {
    episodeIds: [epId],
    startEp: epNum,
    endEp: epNum,
    estimatedDurationSec: dur,
    unknownDurationCount: dur <= 0 ? 1 : 0,
  };
}

function finalizePart(acc, partIndex) {
  const roundedSec = Math.round(acc.estimatedDurationSec * 100) / 100;
  return {
    partIndex,
    label: `Part ${partIndex} (${formatPartEpRange(acc.startEp, acc.endEp)})`,
    episodeIds: acc.episodeIds,
    startEp: acc.startEp,
    endEp: acc.endEp,
    estimatedDurationSec: roundedSec,
    episodeCount: acc.episodeIds.length,
    unknownDurationCount: acc.unknownDurationCount,
  };
}

function normalizeEpisodeInput(ep, idx) {
  if (!ep || typeof ep !== 'object') return null;
  const epId = ep.id ?? ep.episodeId;
  if (epId === undefined || epId === null || epId === '') return null;
  const parsedNum = Number(ep.episodeNumber);
  const epNum = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : idx + 1;
  return { epId, epNum, dur: extractEpisodeDurationSec(ep) };
}

function appendEpisodeToAccumulator(acc, item) {
  acc.episodeIds.push(item.epId);
  acc.endEp = item.epNum;
  acc.estimatedDurationSec += item.dur;
  if (item.dur <= 0) acc.unknownDurationCount += 1;
}

/**
 * Pack ordered whole episodes sequentially into duration-bounded Parts.
 * Never splits inside an episode; a single episode exceeding maxDurationSec becomes its own 1-episode Part.
 *
 * @param {Array<{id?: string, episodeId?: string, episodeNumber?: number, title?: string, durationSec?: number, duration?: number}>} episodes
 * @param {number} [maxDurationSec=6900]
 * @returns {Array<{partIndex: number, label: string, episodeIds: Array<string|number>, startEp: number, endEp: number, estimatedDurationSec: number, episodeCount: number, unknownDurationCount: number}>}
 */
function partitionEpisodesByDuration(episodes, maxDurationSec = DEFAULT_AUTO_SPLIT_MAX_SEC) {
  if (!Array.isArray(episodes) || episodes.length === 0) return [];
  const limitSec = normalizeMaxDurationSec(maxDurationSec);
  const EPSILON = 1e-6;
  const parts = [];
  let current = null;

  for (let i = 0; i < episodes.length; i += 1) {
    const item = normalizeEpisodeInput(episodes[i], i);
    if (!item) continue;

    if (!current) {
      current = createPartAccumulator(item.epId, item.epNum, item.dur);
      continue;
    }

    if (current.estimatedDurationSec + item.dur > limitSec + EPSILON) {
      parts.push(finalizePart(current, parts.length + 1));
      current = createPartAccumulator(item.epId, item.epNum, item.dur);
    } else {
      appendEpisodeToAccumulator(current, item);
    }
  }

  if (current) {
    parts.push(finalizePart(current, parts.length + 1));
  }

  return parts;
}

module.exports = {
  DEFAULT_AUTO_SPLIT_MAX_SEC,
  AUTO_SPLIT_PRESETS,
  extractEpisodeDurationSec,
  normalizeMaxDurationSec,
  formatPartEpRange,
  formatPartFilenameRange,
  formatDurationShort,
  sanitizeSeriesSlug,
  buildAutoSplitPartFilename,
  partitionEpisodesByDuration,
};
