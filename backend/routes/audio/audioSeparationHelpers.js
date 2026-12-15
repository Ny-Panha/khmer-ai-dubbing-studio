const fs = require("fs");
const path = require("path");
const {
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const { getSegmentChineseText, shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { parseTimeToSec } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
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

const MAX_SPEECH_INTERVALS = 10000;

function normalizeSubtitleSpeechIntervals(rawIntervals) {
  if (!Array.isArray(rawIntervals)) {
    throw new TypeError("speechIntervals must be an array of start/end intervals");
  }
  if (rawIntervals.length > MAX_SPEECH_INTERVALS) {
    throw new RangeError(`speechIntervals exceeds maximum allowed length (${MAX_SPEECH_INTERVALS})`);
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
  if (shouldSkipNonSpeechTts(segment)) return null;
  const start = parseSubtitleIntervalTime(firstDefined(segment.audioStartSec, segment.startSeconds, segment.startSec, segment.start));
  if (start === null) return null;
  const explicitEnd = parseSubtitleIntervalTime(firstDefined(segment.audioEndSec, segment.endSeconds, segment.endSec, segment.end));
  const duration = parseSubtitleIntervalTime(firstDefined(segment.audioDuration, segment.audioDurationSec, segment.duration));
  const end = explicitEnd !== null ? explicitEnd : (Number.isFinite(duration) && duration > 0 ? start + duration : null);
  return end !== null && end > start ? { start, end } : null;
}

function getEpisodeSubtitleSpeechIntervals(seriesId, episodeId) {
  if (!seriesId || !episodeId) return null;
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);
  let episode = null;
  const epDataPath = path.join(getUploadsDir(), "projects", cleanSeries, "episodes", cleanEpisode, "episode-data.json");
  try {
    if (fs.existsSync(epDataPath)) {
      episode = JSON.parse(fs.readFileSync(epDataPath, "utf8"));
    }
  } catch (_err) {
    episode = null;
  }
  if (!episode) {
    const seriesMetaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    try {
      if (fs.existsSync(seriesMetaPath)) {
        const seriesManifest = JSON.parse(fs.readFileSync(seriesMetaPath, "utf8"));
        episode = (seriesManifest?.episodes || []).find(
          (item) => sanitizeEpisodeId(item.id) === cleanEpisode || String(item.id) === String(episodeId)
        );
      }
    } catch (_err) {
      episode = null;
    }
  }
  const savedIntervals = episode?.subtitleIntervals || episode?.scriptData?.subtitleIntervals;
  if (Array.isArray(savedIntervals)) return normalizeSubtitleSpeechIntervals(savedIntervals);

  const segments = episode?.scriptData?.segments;
  if (!Array.isArray(segments)) return null;
  const intervals = segments.map(extractIntervalFromSegment).filter(Boolean);
  return intervals.length > 0 ? normalizeSubtitleSpeechIntervals(intervals) : null;
}

function episodeMatchesVideoRef(ep, rawVideoRef, episodeId = null) {
  if (episodeId && sanitizeEpisodeId(ep?.id) !== sanitizeEpisodeId(episodeId)) {
    return false;
  }
  return (
    ep.originalFilename === rawVideoRef ||
    ep.videoFile === rawVideoRef ||
    ep.sourceVideoPath === rawVideoRef ||
    path.basename(ep.sourceVideoPath || "") === rawVideoRef ||
    path.basename(ep.videoFile || "") === rawVideoRef
  );
}

function findMatchingSeriesVideoOnDisk(projectsDir, sDir, rawVideoRef, episodeId) {
  const sMetaPath = path.join(projectsDir, sDir, "series.json");
  if (!fs.existsSync(sMetaPath)) return null;
  const sData = JSON.parse(fs.readFileSync(sMetaPath, "utf8"));
  for (const ep of Object.values(sData.episodes || {})) {
    if (!episodeMatchesVideoRef(ep, rawVideoRef, episodeId)) continue;
    const rawCandidate = ep.sourceVideoPath || ep.videoFile || null;
    if (!rawCandidate) continue;
    const candidate = resolveMediaFile(rawCandidate, { seriesId: sDir, episodeId: ep.id });
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function searchSeriesVideoFallback(rawVideoRef, seriesId = null, episodeId = null) {
  const projectsDir = path.join(getUploadsDir(), "projects");
  if (!fs.existsSync(projectsDir)) return null;
  // Never guess across sibling series when bare filename (e.g. S01E01.mp4) is queried without seriesId
  if (!seriesId && !/[\\/]/.test(String(rawVideoRef || ""))) return null;
  try {
    const targetDirs = seriesId ? [sanitizeProjectName(seriesId)] : fs.readdirSync(projectsDir);
    for (const sDir of targetDirs) {
      const hit = findMatchingSeriesVideoOnDisk(projectsDir, sDir, rawVideoRef, episodeId);
      if (hit) return hit;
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
  await withSeriesMetadataLock(cleanPSeries, async () => {
    await updateEpisodeMetadataAsync(cleanPSeries, cleanPEp, (targetEp) => {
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
    }, { skipDiskHydration: true, skipNormalize: true });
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
