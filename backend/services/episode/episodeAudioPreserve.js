const crypto = require('crypto');
const { getSegmentIdentityKeys } = require('../../models/episodeModel');
const { isSegmentSkipTts } = require('../../models/segmentModel');
const { sanitizeProjectName, sanitizeEpisodeId, firstTruthy } = require('./episodeLocking');

const PRESERVED_SEGMENT_AUDIO_FIELDS = [
  'audioUrl', 'audioPath', 'audioFile', 'audioFileName',
  'rawAudioPath', 'rawAudioFile',
  'audioDurationSec', 'audioDuration', 'finalAudioDuration',
  'rawAudioDurationSec', 'naturalAudioDuration', 'baseAudioDurationSec', 'rawAudioDur', 'originalAudioDuration',
  'audioFileSpeed', 'appliedSpeed', 'audioSignature', 'textHash',
  'voiceAudioVariants', 'deliveryVariants',
  'autoFitSpokenText', 'autoShortenedFrom', 'autoFitReTtsAttempts', 'slotPlacementBlocked', 'autoFitStatus', 'autoFitReviewReasons',
  'actualVoiceId', 'rawVoiceId', 'ttsStatus', 'audioGenerated',
];

let _ttsHashFn = null;
function getTtsComputeTextSha256() {
  if (_ttsHashFn !== null) return _ttsHashFn;
  try {
    const tts = require('../ttsService');
    _ttsHashFn = typeof tts?.computeTextSha256 === 'function' ? tts.computeTextSha256 : false;
  } catch (_err) {
    _ttsHashFn = false;
  }
  return _ttsHashFn;
}

function computeSegmentTextSha256(text = '') {
  const fn = getTtsComputeTextSha256();
  if (fn) return fn(String(text || ''));
  return crypto.createHash('sha256').update(String(text || '').trim()).digest('hex');
}

function computeSegmentTextSha256Candidates(text = '') {
  const rawStr = String(text || '').trim();
  const candidates = [];
  if (!rawStr) return candidates;
  const canonical = computeSegmentTextSha256(rawStr);
  if (canonical) candidates.push(canonical);
  const rawHash = crypto.createHash('sha256').update(rawStr).digest('hex');
  if (rawHash && rawHash !== canonical) candidates.push(rawHash);
  return candidates;
}

function safeDecodeRef(val) {
  try {
    return typeof val === 'string' && val.includes('%') ? decodeURIComponent(val) : val;
  } catch (_err) {
    return val;
  }
}

function isAudioRefForEpisode(ref, episodeId, seriesId = null) {
  if (!ref || typeof ref !== 'string') return true;
  const normalized = safeDecodeRef(ref).replace(/\\/g, '/');

  if (seriesId) {
    const projMatch = normalized.match(/(?:^|\/)projects\/([^/]+)(?:\/|$)/i);
    if (projMatch && projMatch[1]) {
      const cleanRefSeries = sanitizeProjectName(safeDecodeRef(projMatch[1]));
      const cleanExpectedSeries = sanitizeProjectName(safeDecodeRef(String(seriesId)));
      if (cleanRefSeries !== cleanExpectedSeries) return false;
    }
  }

  if (episodeId) {
    const epMatch = normalized.match(/(?:^|\/)episodes\/([^/]+)(?:\/|$)/i);
    if (epMatch && epMatch[1]) {
      const cleanRefEp = sanitizeEpisodeId(safeDecodeRef(epMatch[1]));
      const cleanExpectedEp = sanitizeEpisodeId(safeDecodeRef(String(episodeId)));
      if (cleanRefEp !== cleanExpectedEp) return false;
    }
  }

  return true;
}

function buildDiskSegmentLookup(diskSegments) {
  const diskByKey = new Map();
  for (const dSeg of diskSegments) {
    if (!dSeg || typeof dSeg !== 'object') continue;
    for (const key of getSegmentIdentityKeys(dSeg)) {
      if (key && !diskByKey.has(String(key))) diskByKey.set(String(key), dSeg);
    }
    if (dSeg.sourceCueId && !diskByKey.has(`cue:${dSeg.sourceCueId}`)) {
      diskByKey.set(`cue:${dSeg.sourceCueId}`, dSeg);
    }
  }
  return diskByKey;
}

function findMatchingDiskSegment(incSeg, diskByKey) {
  for (const key of getSegmentIdentityKeys(incSeg)) {
    if (key && diskByKey.has(String(key))) return diskByKey.get(String(key));
  }
  return incSeg.sourceCueId ? (diskByKey.get(`cue:${incSeg.sourceCueId}`) || null) : null;
}

function getSegmentTextForCompare(seg) {
  return String(firstTruthy(seg.khmer, seg.khmerText, seg.khmerTranslatedText, seg.text, '')).trim();
}

function getSegmentVoiceForCompare(seg) {
  return String(firstTruthy(seg.voiceOverride, seg.voiceId, seg.khmerVoiceId, seg.actualVoiceId, '')).trim();
}

function hasAnyAudioPointer(seg) {
  return Boolean(firstTruthy(seg.audioUrl, seg.audioPath, seg.audioFile));
}

function mergePreservedAudioFields(incSeg, diskSeg, incText, diskText, incVoice, diskVoice) {
  const merged = { ...incSeg };
  for (const field of PRESERVED_SEGMENT_AUDIO_FIELDS) {
    const isMissing = merged[field] === undefined || merged[field] === null || merged[field] === '';
    if (diskSeg[field] !== undefined && isMissing) {
      merged[field] = diskSeg[field];
    }
  }
  if (diskSeg.ttsStatus === 'ready' && (!incSeg.ttsStatus || incSeg.ttsStatus === 'pending')) {
    merged.ttsStatus = 'ready';
    merged.audioGenerated = true;
    const unchanged = incText === diskText && (!incVoice || incVoice === diskVoice);
    if (!incSeg.audioOutdated || unchanged) merged.audioOutdated = false;
  }
  return merged;
}

function getPrimaryAudioPointer(seg) {
  const ref = firstTruthy(seg?.audioUrl, seg?.audioPath, seg?.audioFile);
  return typeof ref === 'string' ? ref.split('?')[0] : '';
}

function normalizeTextForSplitCompare(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function isTrimmedSplitPortionOfText(incText, diskText) {
  const normInc = normalizeTextForSplitCompare(incText);
  const normDisk = normalizeTextForSplitCompare(diskText);
  if (!normInc || !normDisk) return false;
  if (normInc.length >= normDisk.length) return false;
  if (normDisk.includes(normInc)) return true;
  const compactInc = normInc.replace(/\s+/g, '');
  const compactDisk = normDisk.replace(/\s+/g, '');
  return Boolean(compactInc && compactDisk && compactInc.length < compactDisk.length && compactDisk.includes(compactInc));
}

function preserveSingleSegmentAudio(incSeg, diskByKey) {
  if (!incSeg || typeof incSeg !== 'object' || isSegmentSkipTts(incSeg)) return incSeg;

  const diskSeg = findMatchingDiskSegment(incSeg, diskByKey);
  if (!diskSeg || !hasAnyAudioPointer(diskSeg)) return incSeg;

  const incText = getSegmentTextForCompare(incSeg);
  const diskText = getSegmentTextForCompare(diskSeg);

  if (hasAnyAudioPointer(incSeg)) {
    const sameAudioRef = getPrimaryAudioPointer(incSeg) === getPrimaryAudioPointer(diskSeg);
    const isTrimmedSplitSlice = Boolean(
      (incSeg.audioTrimmed || incSeg.userTrimmed) &&
      isTrimmedSplitPortionOfText(incText, diskText)
    );
    if (sameAudioRef && incText && diskText && incText !== diskText && !incSeg.audioOutdated && !isTrimmedSplitSlice) {
      return {
        ...incSeg,
        audioOutdated: true,
        audioGenerated: false,
        ttsStatus: 'outdated',
      };
    }
    return incSeg;
  }

  if (incText && diskText && incText !== diskText) {
    return incSeg.audioOutdated
      ? incSeg
      : { ...incSeg, audioOutdated: true, audioGenerated: false };
  }

  const incVoice = String(firstTruthy(incSeg.voiceOverride, incSeg.voiceId, incSeg.khmerVoiceId, '')).trim();
  const diskVoice = getSegmentVoiceForCompare(diskSeg);
  if (incVoice && diskVoice && incVoice !== diskVoice) return incSeg;

  return mergePreservedAudioFields(incSeg, diskSeg, incText, diskText, incVoice, diskVoice);
}

function preserveSegmentAudioFromDisk(incomingSegments, diskSegments) {
  if (!Array.isArray(incomingSegments) || incomingSegments.length === 0) return incomingSegments;
  if (!Array.isArray(diskSegments) || diskSegments.length === 0) return incomingSegments;
  const diskByKey = buildDiskSegmentLookup(diskSegments);
  return incomingSegments.map((incSeg) => preserveSingleSegmentAudio(incSeg, diskByKey));
}

function sanitizeVariantMapScope(varMap, episodeId, seriesId) {
  if (!varMap || typeof varMap !== 'object') return false;
  let mutated = false;
  for (const [k, v] of Object.entries(varMap)) {
    if (!v || typeof v !== 'object') continue;
    const badUrl = v.audioUrl && !isAudioRefForEpisode(v.audioUrl, episodeId, seriesId);
    const badPath = v.audioPath && !isAudioRefForEpisode(v.audioPath, episodeId, seriesId);
    if (badUrl || badPath) {
      delete varMap[k];
      mutated = true;
    }
  }
  return mutated;
}

function clearOutOfScopeOptionalSegmentRefs(seg, episodeId, seriesId) {
  let mutated = false;
  if (seg.rawAudioPath && !isAudioRefForEpisode(seg.rawAudioPath, episodeId, seriesId)) {
    seg.rawAudioPath = null;
    seg.rawAudioFile = null;
    mutated = true;
  }
  if (seg.fullAudioUrl && !isAudioRefForEpisode(seg.fullAudioUrl, episodeId, seriesId)) {
    seg.fullAudioUrl = null;
    mutated = true;
  }
  if (seg.fullAudioPath && !isAudioRefForEpisode(seg.fullAudioPath, episodeId, seriesId)) {
    seg.fullAudioPath = null;
    mutated = true;
  }
  return mutated;
}

function sanitizeSegmentMediaScope(seg, episodeId, seriesId = null) {
  if (!seg || typeof seg !== 'object') return false;
  let mutated = false;
  const badUrl = seg.audioUrl && !isAudioRefForEpisode(seg.audioUrl, episodeId, seriesId);
  const badPath = seg.audioPath && !isAudioRefForEpisode(seg.audioPath, episodeId, seriesId);
  if (badUrl || badPath) {
    seg.audioUrl = null;
    seg.audioPath = null;
    seg.audioFile = null;
    seg.audioFileName = null;
    seg.audioGenerated = false;
    seg.ttsStatus = 'pending';
    delete seg.audioFileMissing;
    mutated = true;
  }
  if (clearOutOfScopeOptionalSegmentRefs(seg, episodeId, seriesId)) mutated = true;
  if (sanitizeVariantMapScope(seg.voiceAudioVariants, episodeId, seriesId)) mutated = true;
  if (sanitizeVariantMapScope(seg.deliveryVariants, episodeId, seriesId)) mutated = true;
  return mutated;
}

function quarantineCrossScopeSegments(segments, episodeId, seriesId = null) {
  if (!Array.isArray(segments) || segments.length === 0) return false;
  let mutated = false;
  for (const seg of segments) {
    if (sanitizeSegmentMediaScope(seg, episodeId, seriesId)) mutated = true;
  }
  return mutated;
}

function clearEpisodeRefPairIfCrossScope(ep, urlField, pathField, episodeId, seriesId) {
  const badUrl = ep[urlField] && !isAudioRefForEpisode(ep[urlField], episodeId, seriesId);
  const badPath = ep[pathField] && !isAudioRefForEpisode(ep[pathField], episodeId, seriesId);
  if (!badUrl && !badPath) return false;
  ep[urlField] = null;
  ep[pathField] = null;
  return true;
}

function quarantineCrossScopeEpisodeAudio(ep, episodeId = null, seriesId = null) {
  if (!ep || typeof ep !== 'object') return false;
  const epId = episodeId || ep.id || null;
  let mutated = false;
  if (clearEpisodeRefPairIfCrossScope(ep, 'fullAudioUrl', 'fullAudioPath', epId, seriesId)) {
    ep.audioGenerated = false;
    ep.hasAudio = false;
    mutated = true;
  }
  if (clearEpisodeRefPairIfCrossScope(ep, 'bgmAudioUrl', 'cleanBgmPath', epId, seriesId)) {
    mutated = true;
  }
  if (Array.isArray(ep.videoClips) && seriesId) {
    const kept = ep.videoClips.filter((clip) => (
      clip &&
      typeof clip === 'object' &&
      (!clip.videoUrl || isAudioRefForEpisode(clip.videoUrl, null, seriesId)) &&
      (!clip.videoPath || isAudioRefForEpisode(clip.videoPath, null, seriesId))
    ));
    if (kept.length !== ep.videoClips.length) {
      ep.videoClips = kept;
      mutated = true;
    }
  }
  if (quarantineCrossScopeSegments(ep.scriptData?.segments, epId, seriesId)) {
    mutated = true;
  }
  return mutated;
}

module.exports = {
  computeSegmentTextSha256,
  computeSegmentTextSha256Candidates,
  isAudioRefForEpisode,
  sanitizeSegmentMediaScope,
  quarantineCrossScopeSegments,
  quarantineCrossScopeEpisodeAudio,
  preserveSegmentAudioFromDisk,
};
