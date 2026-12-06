const fs = require("fs");
const path = require("path");
const {
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const { getSegmentChineseText } = require("../../utils/translationQuality");
const { parseTimeToSec } = require("../../services/ffmpegService");
const { getSeriesMetadata, withSeriesMetadataLock, updateSeriesMetadata } = require("../../services/episodeService");
const { getUploadsDir } = require("./audioHelpers");

function firstDefined(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function parseSubtitleIntervalTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = parseTimeToSec(value, NaN);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeSubtitleSpeechIntervals(rawIntervals) {
  if (!Array.isArray(rawIntervals)) {
    throw new TypeError("speechIntervals must be an array of start/end intervals");
  }
  const intervals = [];
  for (let index = 0; index < rawIntervals.length; index += 1) {
    const item = rawIntervals[index];
    const start = parseSubtitleIntervalTime(firstDefined(item?.startSec, item?.startSeconds, item?.start));
    const end = parseSubtitleIntervalTime(firstDefined(item?.endSec, item?.endSeconds, item?.end));
    if (start === null || end === null || end <= start) {
      throw new TypeError(`speechIntervals[${index}] must have a valid start and end`);
    }
    intervals.push({ start, end });
  }
  return intervals.sort((a, b) => a.start - b.start);
}

function extractIntervalFromSegment(segment) {
  if (!getSegmentChineseText(segment)) return null;
  const start = parseSubtitleIntervalTime(firstDefined(segment.audioStartSec, segment.startSeconds, segment.startSec, segment.start));
  if (start === null) return null;
  const explicitEnd = parseSubtitleIntervalTime(firstDefined(segment.audioEndSec, segment.endSeconds, segment.endSec, segment.end));
  const duration = parseSubtitleIntervalTime(firstDefined(segment.audioDuration, segment.audioDurationSec, segment.duration));
  const end = explicitEnd !== null ? explicitEnd : (Number.isFinite(duration) && duration > 0 ? start + duration : null);
  return end !== null && end > start ? { start, end } : null;
}

function getEpisodeSubtitleSpeechIntervals(seriesId, episodeId) {
  if (!seriesId || !episodeId) return null;
  const series = getSeriesMetadata(sanitizeProjectName(seriesId), { forceDisk: true });
  const episode = (series?.episodes || []).find(
    (item) => sanitizeEpisodeId(item.id) === sanitizeEpisodeId(episodeId) || String(item.id) === String(episodeId)
  );
  const savedIntervals = episode?.subtitleIntervals || episode?.scriptData?.subtitleIntervals;
  if (Array.isArray(savedIntervals)) return normalizeSubtitleSpeechIntervals(savedIntervals);

  const segments = episode?.scriptData?.segments;
  if (!Array.isArray(segments)) return null;
  const intervals = segments.map(extractIntervalFromSegment).filter(Boolean);
  return intervals.length > 0 ? normalizeSubtitleSpeechIntervals(intervals) : null;
}

function episodeMatchesVideoRef(ep, rawVideoRef) {
  return (
    ep.originalFilename === rawVideoRef ||
    ep.videoFile === rawVideoRef ||
    ep.sourceVideoPath === rawVideoRef ||
    path.basename(ep.sourceVideoPath || "") === rawVideoRef ||
    path.basename(ep.videoFile || "") === rawVideoRef
  );
}

function searchSeriesVideoFallback(rawVideoRef) {
  const projectsDir = path.join(getUploadsDir(), "projects");
  if (!fs.existsSync(projectsDir)) return null;
  try {
    for (const sDir of fs.readdirSync(projectsDir)) {
      const sMetaPath = path.join(projectsDir, sDir, "series.json");
      if (!fs.existsSync(sMetaPath)) continue;
      const sData = JSON.parse(fs.readFileSync(sMetaPath, "utf8"));
      for (const ep of Object.values(sData.episodes || {})) {
        if (!episodeMatchesVideoRef(ep, rawVideoRef)) continue;
        const candidate = ep.sourceVideoPath || (ep.videoFile ? resolveMediaFile(ep.videoFile) : null);
        if (candidate && fs.existsSync(candidate)) return candidate;
      }
    }
  } catch (_err) {
    return null;
  }
  return null;
}

function readProvenanceJobId(cacheDir) {
  try {
    const provPath = path.join(cacheDir, "provenance.json");
    if (!fs.existsSync(provPath)) return null;
    const prov = JSON.parse(fs.readFileSync(provPath, "utf8"));
    return prov?.jobId ? String(prov.jobId) : null;
  } catch (_err) {
    return null;
  }
}

async function persistCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset, noVocalsUrl, sepRes, fallbackJobId) {
  if (!pSeriesId || !pEpisodeId) return;
  const cleanPSeries = sanitizeProjectName(pSeriesId);
  const cleanPEp = sanitizeEpisodeId(pEpisodeId);
  const metaPath = path.join(getUploadsDir(), "projects", cleanPSeries, "series.json");
  if (!fs.existsSync(metaPath)) return;

  let persistedOk = false;
  await withSeriesMetadataLock(cleanPSeries, () => {
    updateSeriesMetadata(cleanPSeries, (sMeta) => {
      const targetEp = (sMeta?.episodes || []).find(
        (e) => sanitizeEpisodeId(e.id) === cleanPEp || String(e.id) === String(pEpisodeId)
      );
      if (!targetEp) return false;
      if (!targetEp.separationArtifacts || typeof targetEp.separationArtifacts !== "object") {
        targetEp.separationArtifacts = {};
      }
      targetEp.separationArtifacts[resolvedPreset] = {
        bgmAudioUrl: noVocalsUrl,
        cleanBgmPath: sepRes.noVocalsPath,
        model: sepRes.model || null,
        cacheModelKey: sepRes.cacheModelKey || null,
        jobId: sepRes.jobId || fallbackJobId || null,
        updatedAt: Date.now(),
      };
      targetEp.bgmAudioUrl = noVocalsUrl;
      targetEp.cleanBgmPath = sepRes.noVocalsPath;
      targetEp.isDemucsDone = true;
      targetEp.hasDemucs = true;
      targetEp.separationPreset = resolvedPreset;
      persistedOk = true;
      console.log(`[AudioSeparation] ✅ Auto-persisted clean BGM (${resolvedPreset}) into series.json for episode ${cleanPEp}`);
      return true;
    });
  });

  if (!persistedOk) {
    throw new Error(`Failed to persist separated ${resolvedPreset} metadata for episode ${cleanPEp}`);
  }
}

module.exports = {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSubtitleSpeechIntervals,
  searchSeriesVideoFallback,
  readProvenanceJobId,
  persistCleanBgmMetadata,
};
