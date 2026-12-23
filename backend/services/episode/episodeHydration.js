const fs = require('fs');
const path = require('path');
const { isSegmentSkipTts, isSegmentMuted, getSegmentKhmerText } = require('../../models/segmentModel');
const { computeMasterAudioSignature } = require('../ttsService');
const {
  getUploadsDir,
  getProjectsDir,
  loggedHydratedEpisodes,
  pathExistsAsync,
  safeReadJsonSync,
  firstTruthy,
} = require('./episodeLocking');
const { isAudioRefForEpisode, quarantineCrossScopeEpisodeAudio } = require('./episodeAudioPreserve');
const { hydrateEpisodeSegmentAudio } = require('./episodeAudioRelink');
const { computeEpisodeSegmentAudioState, isLegacyLeakyTurboStem } = require('./episodeSummary');

function extractCompletedJobCandidate(epJobsDir, jFile) {
  const jobJson = safeReadJsonSync(path.join(epJobsDir, jFile), null);
  if (!jobJson || jobJson.status !== 'completed') return null;
  const fr = jobJson.finalResult;
  const segs = Array.isArray(fr?.segments) ? fr.segments : (Array.isArray(fr?.script) ? fr.script : null);
  if (!Array.isArray(segs) || segs.length === 0) return null;
  const sortTs = Number(firstTruthy(jobJson.completedAt, jobJson.updatedAt, jobJson.createdAt, 0));
  return { jFile, jobJson, segs, sortTs };
}

function resolveLatestCompletedJobForEpisode(epJobsDir) {
  if (!epJobsDir || !fs.existsSync(epJobsDir)) return null;
  const files = fs
    .readdirSync(epJobsDir)
    .filter((f) => f.endsWith('.json') && !f.includes('.checkpoints.') && !f.includes('.segments.'));
  const candidates = files.map((jFile) => extractCompletedJobCandidate(epJobsDir, jFile)).filter(Boolean);
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (b.sortTs !== a.sortTs ? b.sortTs - a.sortTs : b.jFile.localeCompare(a.jFile)));
  return candidates[0];
}

function resolveUploadsUrlPath(localUrl, uploadsDir) {
  if (typeof localUrl !== 'string' || !localUrl.startsWith('/uploads/')) return null;
  const rel = localUrl.slice('/uploads/'.length).split('?')[0];
  const abs = path.resolve(uploadsDir, rel);
  const relFromUploads = path.relative(path.resolve(uploadsDir), abs);
  if (relFromUploads.startsWith('..') || path.isAbsolute(relFromUploads)) return false;
  return abs;
}

function isUploadsPathValidOnDisk(localUrl, uploadsDir) {
  const resolved = resolveUploadsUrlPath(localUrl, uploadsDir);
  if (resolved === false) return false;
  return !(resolved && !fs.existsSync(resolved));
}

function hasMockRenderReference(renderedVideo) {
  const refs = typeof renderedVideo === 'string'
    ? [renderedVideo]
    : [renderedVideo.outputVideoUrl, renderedVideo.videoUrl, renderedVideo.downloadUrl, renderedVideo.outputFilename];
  return refs.some((ref) => typeof ref === 'string' && /(?:^|\/|\\)mock_(?:render|16-9|9-16|1-1)/i.test(ref.trim()));
}

function sanitizeStringRenderedVideoRef(rawStr, checkDisk, uploadsDir) {
  const cleanStr = rawStr.trim();
  if (!cleanStr) return null;
  if (checkDisk && !isUploadsPathValidOnDisk(cleanStr, uploadsDir)) return null;
  return rawStr;
}

function sanitizeRenderedVideoRef(renderedVideo, { checkDisk = false, uploadsDir = getUploadsDir() } = {}) {
  if (!renderedVideo || hasMockRenderReference(renderedVideo)) return null;
  if (typeof renderedVideo === 'string') {
    return sanitizeStringRenderedVideoRef(renderedVideo, checkDisk, uploadsDir);
  }
  const localUrl = renderedVideo.outputVideoUrl || renderedVideo.videoUrl || '';
  if (!localUrl && !renderedVideo.downloadUrl) return null;
  if (checkDisk && !isUploadsPathValidOnDisk(localUrl, uploadsDir)) return null;
  return renderedVideo;
}

async function sanitizeRenderedVideoRefAsync(renderedVideo, { checkDisk = false, uploadsDir = getUploadsDir() } = {}) {
  const safeRef = sanitizeRenderedVideoRef(renderedVideo, { checkDisk: false, uploadsDir });
  if (!safeRef || !checkDisk) return safeRef;

  const localUrl = typeof safeRef === 'string'
    ? safeRef
    : (safeRef.outputVideoUrl || safeRef.videoUrl || '');
  const resolved = resolveUploadsUrlPath(localUrl, uploadsDir);
  if (resolved === null) return safeRef;
  if (resolved === false) return null;
  return await pathExistsAsync(resolved) ? safeRef : null;
}

function hydrateRenderedVideoRef(ep, resolvedProjectsDir) {
  if (!ep.renderedVideo) return false;
  const validRv = sanitizeRenderedVideoRef(ep.renderedVideo, {
    checkDisk: resolvedProjectsDir === getProjectsDir(),
    uploadsDir: getUploadsDir(),
  });
  if (validRv) return false;
  ep.renderedVideo = null;
  if (ep.status === 'completed') {
    const hasSegments = (ep.scriptData?.segments?.length || ep.scriptData?.totalSegments) > 0;
    ep.status = (ep.audioGenerated && !ep.audioOutdated)
      ? 'voicing'
      : (hasSegments ? 'translated' : (ep.video ? 'uploaded' : 'idle'));
  }
  return true;
}

function isChunkVideoPath(filePath, episodeId) {
  return Boolean(filePath && (filePath.includes(`_${episodeId}_`) || filePath.includes('chunk_source')));
}

function pickBestEpisodeVideoFile(vFiles, episodeId) {
  const specificChunkFile = vFiles.find((f) => isChunkVideoPath(f, episodeId));
  const vFile = specificChunkFile || vFiles.find((f) => f.includes('source')) || vFiles[0];
  return { vFile, hasSpecificChunk: Boolean(specificChunkFile) };
}

function applyHydratedDiskVideo(ep, cleanSeries, vFile, vPath, sizeBytes) {
  const vUrl = `/uploads/projects/${cleanSeries}/episodes/${ep.id}/video/${vFile}`;
  const sizeMB = sizeBytes / (1024 * 1024);
  ep.video = {
    ...(ep.video || {}),
    videoId: `projects/${cleanSeries}/episodes/${ep.id}/video/${vFile}`,
    fileName: vFile,
    originalFilename: vFile,
    displayTitle: firstTruthy(ep.displayTitle, ep.title, `Episode ${ep.episodeNumber || ep.id}`),
    videoUrl: vUrl,
    videoPath: vPath,
    sizeMB: parseFloat(sizeMB.toFixed(2)),
    size: `${sizeMB.toFixed(1)} MB`,
  };
  ep.videoFile = vUrl;
  ep.sourceVideoPath = vPath;
  if (!ep.status || ep.status === 'idle') ep.status = 'uploaded';
}

function hydrateVideoFromDisk(ep, cleanSeries, seriesDir) {
  const epVideoDir = path.join(seriesDir, 'episodes', ep.id, 'video');
  if (!fs.existsSync(epVideoDir)) return false;
  try {
    const vFiles = fs.readdirSync(epVideoDir).filter((f) => f.endsWith('.mp4') && !f.startsWith('.tmp'));
    if (vFiles.length === 0) return false;
    const { vFile, hasSpecificChunk } = pickBestEpisodeVideoFile(vFiles, ep.id);
    const vPath = path.join(epVideoDir, vFile);
    const currentPath = firstTruthy(ep.video?.videoPath, ep.sourceVideoPath);
    const currentMatchesDisk = Boolean(currentPath && fs.existsSync(currentPath));
    const shouldUpgrade = hasSpecificChunk && (!currentMatchesDisk || !isChunkVideoPath(currentPath, ep.id));
    if (currentMatchesDisk && !shouldUpgrade) return false;

    const vStat = fs.statSync(vPath);
    if (vStat.size <= 0) return false;
    applyHydratedDiskVideo(ep, cleanSeries, vFile, vPath, vStat.size);
    return true;
  } catch (_err) {
    return false;
  }
}

function buildRecoveredScriptData(jobJson, segs, fallbackGenMode) {
  const fr = jobJson.finalResult || {};
  const cfg = jobJson.config || {};
  const resolvedGenMode = firstTruthy(fr.generationMode, cfg.generationMode, fallbackGenMode, jobJson.mode, 'dialogue');
  const scriptData = {
    mode: firstTruthy(fr.mode, cfg.mode, jobJson.mode, 'dialogue'),
    generationMode: resolvedGenMode,
    genre: firstTruthy(fr.genre, cfg.genre, jobJson.genre, 'auto'),
    segments: segs,
    hasScript: true,
    totalSegments: segs.length,
    updatedAt: jobJson.completedAt || Date.now(),
  };
  if (fr.detectedGenre) scriptData.detectedGenre = fr.detectedGenre;
  if (fr.summary) scriptData.summary = fr.summary;
  if (Array.isArray(fr.speakers)) scriptData.speakers = fr.speakers;
  if (fr.speakerRegistry) scriptData.speakerRegistry = fr.speakerRegistry;
  return { scriptData, resolvedGenMode };
}

function hydrateScriptFromCompletedJob(ep, cleanSeries, seriesDir, resolvedProjectsDir) {
  if (ep.scriptData?.explicitClear) return false;
  if (Array.isArray(ep.scriptData?.segments) && ep.scriptData.segments.length > 0) return false;

  const recoveredJob = resolveLatestCompletedJobForEpisode(path.join(seriesDir, 'episodes', ep.id, 'jobs'));
  if (!recoveredJob) return false;

  const { jobJson, segs, jFile } = recoveredJob;
  const { scriptData, resolvedGenMode } = buildRecoveredScriptData(jobJson, segs, ep.generationMode);
  ep.scriptData = scriptData;
  if (!ep.generationMode) ep.generationMode = resolvedGenMode;
  if (!ep.status || ep.status === 'uploaded') ep.status = 'translated';

  const hydrateKey = `${resolvedProjectsDir}::${cleanSeries}:${ep.id}`;
  if (!loggedHydratedEpisodes.has(hydrateKey)) {
    loggedHydratedEpisodes.add(hydrateKey);
    console.log(`[Hydration] Recovered ${segs.length} segments for ${cleanSeries}/${ep.id} from completed job ${jobJson.jobId || jFile}`);
  }
  return true;
}

function syncScriptSegmentCounts(ep) {
  const segments = ep.scriptData?.segments;
  if (!Array.isArray(segments) || segments.length === 0) return false;
  if (ep.scriptData.hasScript && ep.scriptData.totalSegments === segments.length) return false;
  ep.scriptData.hasScript = true;
  ep.scriptData.totalSegments = segments.length;
  if (!ep.status || ep.status === 'uploaded') ep.status = 'translated';
  return true;
}

function hasOutdatedSegmentAudio(ep) {
  const segments = ep.scriptData?.segments;
  if (!Array.isArray(segments)) return false;
  return segments.some((s) => {
    if (!s || s.ttsStatus === 'empty_text' || isSegmentSkipTts(s)) return false;
    const txt = getSegmentKhmerText(s) || String(s.text || '').trim();
    return Boolean(txt && (s.audioOutdated || s.ttsStatus === 'outdated'));
  });
}

function hasOutdatedEpisodeAudio(ep) {
  if (ep.audioOutdated || ep.isAudioOutdated) return true;
  return hasOutdatedSegmentAudio(ep);
}

function needsDryInnerThoughtEffect(seg) {
  if (!seg || typeof seg !== 'object') return false;
  const isThought = seg.deliveryType === 'inner_thought' || seg.audioEffect === 'inner_thought_reverb';
  if (!isThought) return false;
  const ref = seg.audioPath || seg.audioFile || seg.audioUrl || '';
  return !/_thought_/i.test(String(ref).split('?')[0]);
}

function normalizeEpisodeAudioRef(ref) {
  if (!ref || typeof ref !== 'string') return '';
  return ref.split(/[?#]/)[0].replace(/\\/g, '/').trim().toLowerCase();
}

function isDiskMasterNarrationStaleForEpisode(ep, narrationPath, segAudioState = null) {
  if (hasOutdatedSegmentAudio(ep)) return true;
  const rawSegments = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments : [];
  const activeSegments = rawSegments.filter((s) => (
    s
    && !isSegmentSkipTts(s)
    && !isSegmentMuted(s)
    && (s.audioPath || s.audioFile || s.audioUrl)
  ));
  if (activeSegments.length === 0) return hasOutdatedEpisodeAudio(ep);

  const sigPath = `${narrationPath}.sig`;
  const recordedSig = fs.existsSync(sigPath) ? fs.readFileSync(sigPath, 'utf8').trim() : null;
  const epSig = typeof ep.masterAudioSignature === 'string' ? ep.masterAudioSignature.trim() : null;
  const expectedActiveSig = computeMasterAudioSignature(activeSegments);
  const expectedAllSig = computeMasterAudioSignature(rawSegments);
  const sigMatches = Boolean(
    recordedSig && (recordedSig === expectedActiveSig || recordedSig === expectedAllSig)
  );
  const epSigMatches = Boolean(
    epSig && (epSig === expectedActiveSig || epSig === expectedAllSig)
  );

  if (hasOutdatedEpisodeAudio(ep)) {
    const canHealStaleEpisodeFlag = Boolean(
      segAudioState?.allSpokenReady &&
      !segAudioState.hasAudioOutdated &&
      sigMatches &&
      (!epSig || epSigMatches) &&
      (!activeSegments.some(needsDryInnerThoughtEffect) || sigMatches)
    );
    return !canHealStaleEpisodeFlag;
  }
  if (recordedSig && !sigMatches) return true;
  if (epSig && !epSigMatches) return true;
  if (ep.masterAudioSignature === null && !sigMatches) return true;
  if (activeSegments.some(needsDryInnerThoughtEffect) && !sigMatches) return true;
  return false;
}

function hydrateMasterNarrationAudio(ep, cleanSeries, seriesDir) {
  // An older master can still exist on disk after cancellation or review.
  if ((ep.autoFitVersion || ep.scriptData?.autoFitVersion) === 'decoded_slots_v1' &&
      !(ep.autoFitted || ep.scriptData?.autoFitted)) {
    const changed = Boolean(ep.audioGenerated || ep.fullAudioUrl || ep.fullAudioPath || ep.masterAudioSignature || !ep.audioOutdated);
    Object.assign(ep, { audioGenerated: false, audioOutdated: true, isAudioOutdated: true,
      fullAudioUrl: null, fullAudioPath: null, masterAudioSignature: null });
    return changed;
  }
  let mutated = false;
  const narrationFilename = `${ep.id}_narration_khmer.mp3`;
  const narrationPath = path.join(seriesDir, 'episodes', ep.id, 'audio', narrationFilename);
  const relAudioUrl = `/uploads/projects/${cleanSeries}/episodes/${ep.id}/audio/${narrationFilename}`;
  const segments = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments : [];
  const segAudioState = segments.length > 0 ? computeEpisodeSegmentAudioState(ep, segments) : null;
  const hasNarrationFile = fs.existsSync(narrationPath) && fs.statSync(narrationPath).size > 0;
  const masterStale = hasNarrationFile ? isDiskMasterNarrationStaleForEpisode(ep, narrationPath, segAudioState) : false;

  const normFullUrl = normalizeEpisodeAudioRef(ep.fullAudioUrl);
  const normFullPath = normalizeEpisodeAudioRef(ep.fullAudioPath);
  const normRelUrl = normalizeEpisodeAudioRef(relAudioUrl);
  const normNarrationPath = normalizeEpisodeAudioRef(narrationPath);
  const pointsToOwnNarration = Boolean(
    (normFullPath && normFullPath === normNarrationPath) ||
    (normFullUrl && normFullUrl === normRelUrl)
  );

  if (!hasNarrationFile && (pointsToOwnNarration || hasOutdatedEpisodeAudio(ep) || Boolean(ep.fullAudioPath)) && (ep.fullAudioUrl || ep.fullAudioPath)) {
    ep.fullAudioUrl = null;
    ep.fullAudioPath = null;
    if (ep.masterAudioSignature !== undefined && ep.masterAudioSignature !== null) {
      ep.masterAudioSignature = null;
    }
    mutated = true;
  }

  if (masterStale && (pointsToOwnNarration || ep.fullAudioUrl || ep.fullAudioPath || ep.masterAudioSignature)) {
    ep.fullAudioUrl = null;
    ep.fullAudioPath = null;
    ep.masterAudioSignature = null;
    mutated = true;
  }

  if (segAudioState) {
    if (segAudioState.allSpokenReady && !segAudioState.hasAudioOutdated) {
      if (!ep.audioGenerated || !ep.hasAudio) {
        ep.audioGenerated = true;
        ep.hasAudio = true;
        mutated = true;
      }
      if (hasNarrationFile && !masterStale && (ep.audioOutdated || ep.isAudioOutdated)) {
        ep.audioOutdated = false;
        ep.isAudioOutdated = false;
        mutated = true;
      }
      if (ep.status === 'translated' || ep.status === 'uploaded') {
        ep.status = 'voicing';
        mutated = true;
      }
    } else if (segAudioState.hasAudioOutdated && (!ep.audioOutdated || !ep.isAudioOutdated)) {
      ep.audioOutdated = true;
      ep.isAudioOutdated = true;
      mutated = true;
    }
  } else if (ep.isAudioOutdated === true && !ep.audioOutdated) {
    ep.audioOutdated = true;
    mutated = true;
  }

  const isCrossEpisodeFullAudio = Boolean(
    (ep.fullAudioUrl && !isAudioRefForEpisode(ep.fullAudioUrl, ep.id, cleanSeries)) ||
    (ep.fullAudioPath && !isAudioRefForEpisode(ep.fullAudioPath, ep.id, cleanSeries))
  );
  if (isCrossEpisodeFullAudio) {
    const canAttachOwnNarration = hasNarrationFile && !hasOutdatedEpisodeAudio(ep) && !masterStale;
    ep.fullAudioUrl = canAttachOwnNarration ? relAudioUrl : null;
    ep.fullAudioPath = canAttachOwnNarration ? narrationPath : null;
    ep.audioGenerated = canAttachOwnNarration || Boolean(segAudioState?.allSpokenReady);
    ep.hasAudio = canAttachOwnNarration || Boolean(segAudioState?.hasAnyAudio);
    mutated = true;
  }

  const missingFullAudio = !ep.audioGenerated || !ep.fullAudioUrl || !ep.fullAudioPath || !fs.existsSync(ep.fullAudioPath);
  if (!hasOutdatedEpisodeAudio(ep) && !masterStale && hasNarrationFile && missingFullAudio) {
    ep.audioGenerated = true;
    ep.fullAudioUrl = relAudioUrl;
    ep.fullAudioPath = narrationPath;
    ep.hasAudio = true;
    mutated = true;
  }

  return mutated;
}

function quarantineLegacyLeakyTurboDemucs(ep) {
  let mutated = false;
  if (ep.separationArtifacts && typeof ep.separationArtifacts === 'object' && ep.separationArtifacts.turbo) {
    const turboArt = ep.separationArtifacts.turbo;
    if (isLegacyLeakyTurboStem(turboArt.cleanBgmPath || turboArt.bgmAudioUrl)) {
      delete ep.separationArtifacts.turbo;
      mutated = true;
    }
  }
  const activePreset = String(ep.separationPreset || 'turbo').toLowerCase();
  if (activePreset === 'turbo' && isLegacyLeakyTurboStem(ep.cleanBgmPath || ep.bgmAudioUrl)) {
    ep.bgmAudioUrl = null;
    ep.cleanBgmPath = null;
    ep.isDemucsDone = false;
    ep.hasDemucs = false;
    mutated = true;
  } else if (mutated && activePreset === 'turbo' && !ep.separationArtifacts?.turbo) {
    ep.bgmAudioUrl = null;
    ep.cleanBgmPath = null;
    ep.isDemucsDone = false;
    ep.hasDemucs = false;
  }
  return mutated;
}

function applySafeDiskHydration(ep, cleanSeries, seriesDir, resolvedProjectsDir = getProjectsDir()) {
  if (!ep || ep.isSummary === true) return false;
  let mutated = quarantineCrossScopeEpisodeAudio(ep, ep.id || null, cleanSeries);
  if (quarantineLegacyLeakyTurboDemucs(ep)) mutated = true;
  if (!ep.id) return mutated;
  if (hydrateRenderedVideoRef(ep, resolvedProjectsDir)) mutated = true;
  if (hydrateVideoFromDisk(ep, cleanSeries, seriesDir)) mutated = true;
  if (hydrateScriptFromCompletedJob(ep, cleanSeries, seriesDir, resolvedProjectsDir)) mutated = true;
  if (syncScriptSegmentCounts(ep)) mutated = true;
  if (hydrateEpisodeSegmentAudio(ep, cleanSeries, seriesDir)) mutated = true;
  if (hydrateMasterNarrationAudio(ep, cleanSeries, seriesDir)) mutated = true;
  return mutated;
}

module.exports = {
  resolveLatestCompletedJobForEpisode,
  sanitizeRenderedVideoRef,
  sanitizeRenderedVideoRefAsync,
  applySafeDiskHydration,
};
