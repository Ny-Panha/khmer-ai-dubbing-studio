const fs = require("fs");
const path = require("path");
const {
  sanitizeProjectName,
  sanitizeEpisodeId,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const {
  extractSelectiveDialogueIntervals,
  extractProtectedNonSpeechIntervals,
  normalizeProtectedIntervals,
  normalizeCleanBgmMode,
} = require("../../services/selectiveCleanBgmService");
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
  const intervals = extractSelectiveDialogueIntervals([segment]);
  return intervals.length > 0 ? intervals[0] : null;
}

function getEpisodeCleanBgmMode(seriesId, episodeId, separationPreset = null) {
  if (!seriesId || !episodeId) return null;
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);
  const presetKey = separationPreset ? String(separationPreset).trim().toLowerCase() : null;
  const pickMode = (ep) => {
    if (!ep || typeof ep !== "object") return null;
    const artMode = presetKey ? ep.separationArtifacts?.[presetKey]?.cleanBgmMode : null;
    const raw = artMode || ep.cleanBgmMode || null;
    if (raw) return normalizeCleanBgmMode(raw, "smart");
    const artRef = presetKey
      ? (ep.separationArtifacts?.[presetKey]?.bgmAudioUrl || ep.separationArtifacts?.[presetKey]?.cleanBgmPath)
      : null;
    const epRef = artRef || ep.bgmAudioUrl || ep.cleanBgmPath || "";
    if (String(epRef).toLowerCase().includes("selective_clean_bgm.wav")) return "smart";
    return null;
  };

  // Read episode-data.json first (where separationArtifacts and cleanBgmMode are persisted)
  const epDataPath = path.join(getUploadsDir(), "projects", cleanSeries, "episodes", cleanEpisode, "episode-data.json");
  try {
    if (fs.existsSync(epDataPath)) {
      const epData = JSON.parse(fs.readFileSync(epDataPath, "utf8"));
      const mode = pickMode(epData);
      if (mode) return mode;
    }
  } catch {
    // Fallback to series.json below
  }

  const seriesMetaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
  try {
    if (!fs.existsSync(seriesMetaPath)) return null;
    const seriesManifest = JSON.parse(fs.readFileSync(seriesMetaPath, "utf8"));
    const ep = (seriesManifest?.episodes || []).find(
      (item) => sanitizeEpisodeId(item.id) === cleanEpisode || String(item.id) === String(episodeId)
    );
    return pickMode(ep);
  } catch {
    return null;
  }
}

function loadEpisodeRecord(seriesId, episodeId) {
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
        ) || null;
      }
    } catch (_err) {
      episode = null;
    }
  }
  return episode;
}

function getEpisodeSelectiveIntervalData(seriesId, episodeId) {
  const empty = {
    hasSegments: false,
    speechIntervals: null,
    protectedIntervals: [],
    mixedCueCount: 0,
    mixedSplitCount: 0,
    mixedUnSplitCount: 0,
  };
  const episode = loadEpisodeRecord(seriesId, episodeId);
  if (!episode) return empty;

  // ALWAYS derive intervals from scriptData.segments when present so stale precomputed
  // episode.subtitleIntervals cannot bypass non-speech / keepOriginal / mixed-cue filtering.
  const segments = episode?.scriptData?.segments;
  if (Array.isArray(segments)) {
    const extracted = extractProtectedNonSpeechIntervals(segments);
    const speechIntervals = extracted.dialogueSegmentsInfo.length > 0
      ? normalizeSubtitleSpeechIntervals(extracted.dialogueSegmentsInfo)
      : [];
    return {
      hasSegments: true,
      speechIntervals,
      protectedIntervals: normalizeProtectedIntervals(extracted.protectedIntervals),
      mixedCueCount: extracted.mixedCueCount || 0,
      mixedSplitCount: extracted.mixedSplitCount || 0,
      mixedUnSplitCount: extracted.mixedUnSplitCount || 0,
    };
  }

  const savedIntervals = episode?.subtitleIntervals || episode?.scriptData?.subtitleIntervals;
  if (Array.isArray(savedIntervals)) {
    return {
      ...empty,
      speechIntervals: normalizeSubtitleSpeechIntervals(savedIntervals),
    };
  }
  return empty;
}

function getEpisodeSubtitleSpeechIntervals(seriesId, episodeId) {
  const data = getEpisodeSelectiveIntervalData(seriesId, episodeId);
  if (data.speechIntervals === null) return null;
  if (data.hasSegments && data.speechIntervals.length === 0) return [];
  return data.speechIntervals;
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

async function persistCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset, noVocalsUrl, sepRes, fallbackJobId, extra = {}) {
  if (!pSeriesId || !pEpisodeId) return;
  const cleanPSeries = sanitizeProjectName(pSeriesId);
  const cleanPEp = sanitizeEpisodeId(pEpisodeId);
  const metaPath = path.join(getUploadsDir(), "projects", cleanPSeries, "series.json");
  if (!fs.existsSync(metaPath)) return;

  const resolvedCleanBgmMode = extra.cleanBgmMode || sepRes?.cleanBgmMode || null;
  const selectiveApplied = Boolean(extra.selectiveApplied ?? sepRes?.selectiveApplied);
  const intervalCount = Number.isFinite(Number(extra.intervalCount ?? sepRes?.intervalCount))
    ? Number(extra.intervalCount ?? sepRes?.intervalCount)
    : null;
  const protectedIntervalCount = Number.isFinite(Number(extra.protectedIntervalCount ?? sepRes?.protectedIntervalCount))
    ? Number(extra.protectedIntervalCount ?? sepRes?.protectedIntervalCount)
    : null;
  const protectedDurationSec = Number.isFinite(Number(extra.protectedDurationSec ?? sepRes?.protectedDurationSec))
    ? Number(extra.protectedDurationSec ?? sepRes?.protectedDurationSec)
    : null;
  const mixedCueCount = Number.isFinite(Number(extra.mixedCueCount ?? sepRes?.mixedCueCount))
    ? Number(extra.mixedCueCount ?? sepRes?.mixedCueCount)
    : null;
  const mixedSplitCount = Number.isFinite(Number(extra.mixedSplitCount ?? sepRes?.mixedSplitCount))
    ? Number(extra.mixedSplitCount ?? sepRes?.mixedSplitCount)
    : null;
  const mixedUnSplitCount = Number.isFinite(Number(extra.mixedUnSplitCount ?? sepRes?.mixedUnSplitCount))
    ? Number(extra.mixedUnSplitCount ?? sepRes?.mixedUnSplitCount)
    : null;
  const hasPureFullStem = extra.hasPureFullStem !== undefined
    ? Boolean(extra.hasPureFullStem)
    : (sepRes?.hasPureFullStem !== undefined ? Boolean(sepRes.hasPureFullStem) : undefined);
  const isLegacyStem = extra.isLegacyStem !== undefined
    ? Boolean(extra.isLegacyStem)
    : (sepRes?.isLegacyStem !== undefined ? Boolean(sepRes.isLegacyStem) : undefined);
  const legacyStemWarning = extra.legacyStemWarning || sepRes?.legacyStemWarning || null;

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
        ...(resolvedCleanBgmMode ? { cleanBgmMode: resolvedCleanBgmMode } : {}),
        selectiveApplied,
        ...(hasPureFullStem !== undefined ? { hasPureFullStem } : {}),
        ...(isLegacyStem !== undefined ? { isLegacyStem } : {}),
        ...(legacyStemWarning ? { legacyStemWarning } : {}),
        ...(intervalCount !== null ? { selectiveIntervalCount: intervalCount } : {}),
        ...(protectedIntervalCount !== null ? { protectedIntervalCount } : {}),
        ...(protectedDurationSec !== null ? { protectedDurationSec } : {}),
        ...(mixedCueCount !== null ? { mixedCueCount } : {}),
        ...(mixedSplitCount !== null ? { mixedSplitCount } : {}),
        ...(mixedUnSplitCount !== null ? { mixedUnSplitCount } : {}),
        updatedAt: Date.now(),
      };
      targetEp.bgmAudioUrl = noVocalsUrl;
      targetEp.cleanBgmPath = sepRes.noVocalsPath;
      targetEp.isDemucsDone = true;
      targetEp.hasDemucs = true;
      targetEp.separationPreset = resolvedPreset;
      if (resolvedCleanBgmMode) {
        targetEp.cleanBgmMode = resolvedCleanBgmMode;
      }
      persistedOk = true;
      console.log(`[AudioSeparation] ✅ Auto-persisted clean BGM (${resolvedPreset}${resolvedCleanBgmMode ? `/${resolvedCleanBgmMode}` : ""}) into series.json for episode ${cleanPEp}`);
      return true;
    }, { skipDiskHydration: true, skipNormalize: true });
  });

  if (!persistedOk) {
    throw new Error(`Failed to persist separated ${resolvedPreset} metadata for episode ${cleanPEp}`);
  }
}

async function clearCleanBgmMetadata(pSeriesId, pEpisodeId, resolvedPreset = "turbo") {
  if (!pSeriesId || !pEpisodeId) return false;
  const cleanPSeries = sanitizeProjectName(pSeriesId);
  const cleanPEp = sanitizeEpisodeId(pEpisodeId);
  const metaPath = path.join(getUploadsDir(), "projects", cleanPSeries, "series.json");
  if (!fs.existsSync(metaPath)) return false;

  const targetPreset = String(resolvedPreset || "turbo").trim().toLowerCase();
  let cleared = false;
  await withSeriesMetadataLock(cleanPSeries, async () => {
    await updateEpisodeMetadataAsync(cleanPSeries, cleanPEp, (targetEp) => {
      if (!targetEp) return false;
      if (targetEp.separationArtifacts && typeof targetEp.separationArtifacts === "object") {
        delete targetEp.separationArtifacts[targetPreset];
      }
      const remainingPresets = targetEp.separationArtifacts && typeof targetEp.separationArtifacts === "object"
        ? Object.keys(targetEp.separationArtifacts).filter((k) => {
            const art = targetEp.separationArtifacts[k];
            return Boolean(art && (art.bgmAudioUrl || art.cleanBgmPath));
          })
        : [];
      targetEp.separationPresetsReady = remainingPresets;
      const activePreset = String(targetEp.separationPreset || "turbo").trim().toLowerCase();
      if (remainingPresets.length === 0 || activePreset === targetPreset) {
        const fallbackPreset = remainingPresets[0] || null;
        const fallbackArt = fallbackPreset ? targetEp.separationArtifacts[fallbackPreset] : null;
        targetEp.bgmAudioUrl = fallbackArt?.bgmAudioUrl || null;
        targetEp.cleanBgmPath = fallbackArt?.cleanBgmPath || null;
        targetEp.isDemucsDone = Boolean(fallbackArt);
        targetEp.hasDemucs = Boolean(fallbackArt);
        targetEp.separationPreset = fallbackPreset || targetPreset;
        targetEp.cleanBgmMode = fallbackArt?.cleanBgmMode || null;
      }
      cleared = true;
      return true;
    }, { skipDiskHydration: true, skipNormalize: true });
  });
  return cleared;
}

module.exports = {
  parseSubtitleIntervalTime,
  normalizeSubtitleSpeechIntervals,
  getEpisodeSelectiveIntervalData,
  getEpisodeSubtitleSpeechIntervals,
  getEpisodeCleanBgmMode,
  searchSeriesVideoFallback,
  readProvenanceJobId,
  persistCleanBgmMetadata,
  clearCleanBgmMetadata,
};
