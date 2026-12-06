const crypto = require('crypto');
const { getSegmentIdentityKeys } = require('../../models/episodeModel');
const { isSegmentSkipTts } = require('../../models/segmentModel');
const { sanitizeEpisodeId, firstTruthy } = require('./episodeLocking');

const PRESERVED_SEGMENT_AUDIO_FIELDS = [
  'audioUrl', 'audioPath', 'audioFile', 'audioFileName',
  'rawAudioPath', 'rawAudioFile',
  'audioDurationSec', 'audioDuration', 'finalAudioDuration',
  'rawAudioDurationSec', 'naturalAudioDuration', 'baseAudioDurationSec', 'rawAudioDur', 'originalAudioDuration',
  'audioFileSpeed', 'appliedSpeed', 'audioSignature', 'textHash',
  'voiceAudioVariants', 'deliveryVariants',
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

function isAudioRefForEpisode(ref, episodeId) {
  if (!ref || typeof ref !== 'string' || !episodeId) return true;
  const normalized = ref.replace(/\\/g, '/');
  const match = normalized.match(/\/episodes\/([^/]+)\//i);
  if (!match || !match[1]) return true;
  return sanitizeEpisodeId(match[1]) === sanitizeEpisodeId(episodeId);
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

function preserveSingleSegmentAudio(incSeg, diskByKey) {
  if (!incSeg || typeof incSeg !== 'object' || isSegmentSkipTts(incSeg)) return incSeg;
  if (hasAnyAudioPointer(incSeg)) return incSeg;

  const diskSeg = findMatchingDiskSegment(incSeg, diskByKey);
  if (!diskSeg || !hasAnyAudioPointer(diskSeg)) return incSeg;

  const incText = getSegmentTextForCompare(incSeg);
  const diskText = getSegmentTextForCompare(diskSeg);
  if (incText && diskText && incText !== diskText) return incSeg;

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

module.exports = {
  computeSegmentTextSha256,
  computeSegmentTextSha256Candidates,
  isAudioRefForEpisode,
  preserveSegmentAudioFromDisk,
};
