const fs = require('fs');
const path = require('path');
const { isSegmentSkipTts, getSegmentKhmerText } = require('../../models/segmentModel');
const { getUploadsDir, safeReadJsonSync, firstTruthy } = require('./episodeLocking');
const { computeSegmentTextSha256Candidates } = require('./episodeAudioPreserve');

function pickBestSidecarEntry(entries = []) {
  if (!entries || entries.length === 0) return null;
  return [...entries].sort((a, b) => {
    if (a.isVoiceFit !== b.isVoiceFit) return a.isVoiceFit ? -1 : 1;
    return (b.ts || 0) - (a.ts || 0);
  })[0];
}

function pickNewestFile(epAudioDir, candidates = []) {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const voicePreferred = candidates.filter((f) => f.includes('_voice_'));
  const pool = voicePreferred.length > 0 ? voicePreferred : candidates;
  let best = pool[pool.length - 1];
  let bestMtime = -1;
  for (const fname of pool) {
    try {
      const st = fs.statSync(path.join(epAudioDir, fname));
      if (st.mtimeMs >= bestMtime) {
        bestMtime = st.mtimeMs;
        best = fname;
      }
    } catch (_err) {
      continue;
    }
  }
  return best;
}

function resolveExpectedVoice(seg) {
  const genderDefault = seg.voiceGender === 'female'
    ? 'km-KH-SreymomNeural'
    : (seg.voiceGender === 'male' ? 'km-KH-PisethNeural' : '');
  const hint = String(firstTruthy(seg.voiceOverride, seg.voiceId, seg.khmerVoiceId, seg.voice, genderDefault)).trim();
  if (hint.includes('Sreymom')) return 'km-KH-SreymomNeural';
  if (hint.includes('Piseth')) return 'km-KH-PisethNeural';
  return '';
}

function buildSharedCacheIndex() {
  const index = new Map();
  const sharedCacheDir = path.join(getUploadsDir(), 'cache');
  if (!fs.existsSync(sharedCacheDir)) return index;
  try {
    const cacheJsons = fs.readdirSync(sharedCacheDir).filter((f) => f.startsWith('tts_') && f.endsWith('.json'));
    for (const jf of cacheJsons) {
      const mp3Name = jf.replace(/\.json$/i, '.mp3');
      const mp3Full = path.join(sharedCacheDir, mp3Name);
      if (!fs.existsSync(mp3Full)) continue;
      const meta = safeReadJsonSync(path.join(sharedCacheDir, jf), null);
      if (!meta?.textHash) continue;
      const hvKey = `${meta.textHash}::${meta.voiceId || meta.actualVoiceId || ''}`;
      if (!index.has(hvKey)) index.set(hvKey, []);
      index.get(hvKey).push({
        file: mp3Name,
        fullPath: mp3Full,
        relUrl: `/uploads/cache/${mp3Name}`,
        meta,
        isVoiceFit: meta.speedCacheMode === 'fit',
        ts: Number(meta.timestamp || 0),
      });
    }
  } catch (_err) {
    return index;
  }
  return index;
}

function buildAudioRelinkContext(epAudioDir, cleanSeries, episodeId, allAudioDirEntries, neededSegIds) {
  const epAudioFileSet = new Set(allAudioDirEntries);
  const audioFiles = allAudioDirEntries.filter(
    (f) => f.endsWith('.mp3') && !f.includes('_narration_khmer') && !f.startsWith('.tmp')
  );
  const filesBySegId = new Map();
  const sidecarsBySegId = new Map();
  const base1xBySegId = new Map();

  const readSidecarEntry = (f) => {
    const sidecarName = f.replace(/\.mp3$/i, '.json');
    if (!epAudioFileSet.has(sidecarName)) return null;
    const meta = safeReadJsonSync(path.join(epAudioDir, sidecarName), null);
    if (!meta || typeof meta !== 'object') return null;
    return {
      file: f,
      fullPath: path.join(epAudioDir, f),
      relUrl: `/uploads/projects/${cleanSeries}/episodes/${episodeId}/audio/${f}`,
      meta,
      isVoiceFit: f.includes('_voice_') || meta.speedCacheMode === 'fit',
      ts: Number(meta.timestamp || 0),
    };
  };

  for (const f of audioFiles) {
    const m = f.match(/seg_(\d+)_/);
    const sidKey = m?.[1] ? String(m[1]) : null;
    if (!sidKey || !neededSegIds.has(sidKey)) continue;
    if (!filesBySegId.has(sidKey)) filesBySegId.set(sidKey, []);
    filesBySegId.get(sidKey).push(f);
    if (f.includes('_base1x_')) {
      if (!base1xBySegId.has(sidKey)) base1xBySegId.set(sidKey, []);
      base1xBySegId.get(sidKey).push(f);
    }
    const entry = readSidecarEntry(f);
    if (entry) {
      if (!sidecarsBySegId.has(sidKey)) sidecarsBySegId.set(sidKey, []);
      sidecarsBySegId.get(sidKey).push(entry);
    }
  }

  let epSidecarsByHashVoice = null;
  let sharedCacheByHashVoice = null;

  const getEpSidecarsByHashVoice = () => {
    if (epSidecarsByHashVoice !== null) return epSidecarsByHashVoice;
    epSidecarsByHashVoice = new Map();
    for (const f of audioFiles) {
      const entry = readSidecarEntry(f);
      if (!entry?.meta?.textHash) continue;
      const hvKey = `${entry.meta.textHash}::${entry.meta.voiceId || entry.meta.actualVoiceId || ''}`;
      if (!epSidecarsByHashVoice.has(hvKey)) epSidecarsByHashVoice.set(hvKey, []);
      epSidecarsByHashVoice.get(hvKey).push(entry);
    }
    return epSidecarsByHashVoice;
  };

  const getSharedCacheIndex = () => {
    if (sharedCacheByHashVoice === null) sharedCacheByHashVoice = buildSharedCacheIndex();
    return sharedCacheByHashVoice;
  };

  return { filesBySegId, sidecarsBySegId, base1xBySegId, getEpSidecarsByHashVoice, getSharedCacheIndex };
}

function findProvenanceHit(ctx, sid, segTextHashes, expectedVoice) {
  if (segTextHashes.length === 0 || !expectedVoice) return null;
  const segTextHashSet = new Set(segTextHashes);
  const segSidecars = sid ? (ctx.sidecarsBySegId.get(sid) || []) : [];
  const exactSegHits = segSidecars.filter(
    (e) => segTextHashSet.has(e.meta.textHash) && (e.meta.voiceId === expectedVoice || e.meta.actualVoiceId === expectedVoice)
  );
  if (exactSegHits.length > 0) return pickBestSidecarEntry(exactSegHits);

  const epHashIdx = ctx.getEpSidecarsByHashVoice();
  for (const h of segTextHashes) {
    const hits = epHashIdx.get(`${h}::${expectedVoice}`);
    if (hits?.length > 0) return pickBestSidecarEntry(hits);
  }

  const cacheIdx = ctx.getSharedCacheIndex();
  for (const h of segTextHashes) {
    const cacheHits = cacheIdx.get(`${h}::${expectedVoice}`);
    if (cacheHits?.length > 0) return pickBestSidecarEntry(cacheHits);
  }
  return null;
}

function applyProvenanceDurationAndSpeed(seg, meta) {
  const dur = Number(meta.audioDurationSec);
  if (Number.isFinite(dur) && dur > 0) {
    if (!Number(seg.audioDurationSec)) seg.audioDurationSec = dur;
    if (!Number(seg.audioDuration)) seg.audioDuration = dur;
    if (!Number(seg.finalAudioDuration)) seg.finalAudioDuration = dur;
    const startSec = Number.isFinite(Number(seg.audioStartSec))
      ? Number(seg.audioStartSec)
      : (Number.isFinite(Number(seg.startSec)) ? Number(seg.startSec) : 0);
    if (!Number.isFinite(Number(seg.audioStartSec))) seg.audioStartSec = startSec;
    if (!Number.isFinite(Number(seg.audioEndSec)) || Number(seg.audioEndSec) <= startSec) {
      seg.audioEndSec = Number((startSec + dur).toFixed(3));
    }
  }
  const appliedSpd = Number(meta.appliedSpeed);
  if (Number.isFinite(appliedSpd) && appliedSpd > 0) {
    if (!Number(seg.appliedSpeed)) seg.appliedSpeed = appliedSpd;
    if (!Number(seg.audioFileSpeed)) seg.audioFileSpeed = appliedSpd;
  }
}

function applyProvenanceHitToSegment(seg, provenanceHit, sid, expectedVoice, ctx, epAudioDir) {
  const meta = provenanceHit.meta || {};
  seg.audioPath = provenanceHit.fullPath;
  seg.audioUrl = provenanceHit.relUrl;
  seg.audioFile = provenanceHit.file;
  seg.audioFileName = provenanceHit.file;
  seg.ttsStatus = 'ready';
  seg.status = 'audio_ready';
  seg.audioGenerated = true;
  seg.audioOutdated = false;
  delete seg.audioFileMissing;

  if (meta.voiceId) seg.actualVoiceId = meta.actualVoiceId || meta.voiceId;
  if (meta.textHash) seg.textHash = meta.textHash;
  if (meta.audioSignature) seg.audioSignature = meta.audioSignature;
  applyProvenanceDurationAndSpeed(seg, meta);

  if (sid && !seg.rawAudioPath) {
    const baseCandidates = (ctx.base1xBySegId.get(sid) || []).filter((f) => !expectedVoice || f.includes(expectedVoice));
    const baseFile = pickNewestFile(epAudioDir, baseCandidates);
    if (baseFile) {
      seg.rawAudioFile = baseFile;
      seg.rawAudioPath = path.join(epAudioDir, baseFile);
    }
  }
}

function matchLegacySegmentFile(epAudioDir, candidates, expectedVoice) {
  if (!expectedVoice) return pickNewestFile(epAudioDir, candidates);
  const voiceMatched = candidates.filter((f) => f.includes(expectedVoice));
  if (voiceMatched.length > 0) return pickNewestFile(epAudioDir, voiceMatched);
  // Legacy filename without embedded neural voice name only (never cross-wire Sreymom <-> Piseth)
  const voiceAgnostic = candidates.filter((f) => !f.includes('Sreymom') && !f.includes('Piseth'));
  return pickNewestFile(epAudioDir, voiceAgnostic);
}

function resolveSegmentAudioPathOnDisk(seg, urlClean, epAudioDir) {
  if (seg.audioPath && typeof seg.audioPath === 'string' && fs.existsSync(seg.audioPath)) {
    return seg.audioPath;
  }
  if (urlClean.startsWith('/uploads/')) {
    const uploadsDir = getUploadsDir();
    const candidate = path.resolve(uploadsDir, urlClean.slice('/uploads/'.length));
    const rel = path.relative(path.resolve(uploadsDir), candidate);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(candidate)) return candidate;
  }
  if (seg.audioFile && typeof seg.audioFile === 'string') {
    const candidate = path.join(epAudioDir, path.basename(seg.audioFile));
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isSegmentAudioValidOnDisk(seg, epAudioPrefix, epAudioFileSet, epAudioDir) {
  const urlClean = typeof seg.audioUrl === 'string' ? seg.audioUrl.split('?')[0] : '';
  if (urlClean.startsWith(epAudioPrefix)) {
    const fname = urlClean.slice(epAudioPrefix.length);
    if (fname && !fname.includes('/') && epAudioFileSet.has(fname)) return true;
  } else if (seg.audioFile && typeof seg.audioFile === 'string' && epAudioFileSet.has(path.basename(seg.audioFile))) {
    return true;
  }
  const resolved = resolveSegmentAudioPathOnDisk(seg, urlClean, epAudioDir);
  return Boolean(resolved && fs.statSync(resolved).size > 0);
}

function verifySegmentAudioRefsOnDisk(segments, cleanSeries, episodeId, epAudioDir, epAudioFileSet) {
  let mutated = false;
  const epAudioPrefix = `/uploads/projects/${cleanSeries}/episodes/${episodeId}/audio/`;
  for (const seg of segments) {
    if (!seg) continue;
    if (!firstTruthy(seg.audioUrl, seg.audioPath, seg.audioFile)) {
      if (seg.audioFileMissing) {
        delete seg.audioFileMissing;
        mutated = true;
      }
      continue;
    }
    const existsValid = isSegmentAudioValidOnDisk(seg, epAudioPrefix, epAudioFileSet, epAudioDir);
    if (!existsValid && !seg.audioFileMissing) {
      seg.audioFileMissing = true;
      mutated = true;
    } else if (existsValid && seg.audioFileMissing) {
      delete seg.audioFileMissing;
      mutated = true;
    }
  }
  return mutated;
}

function relinkSingleSegment(seg, ctx, cleanSeries, episodeId, epAudioDir) {
  const sid = String(firstTruthy(seg.segmentId, seg.id, ''));
  const segText = String(firstTruthy(seg.khmer, seg.khmerText, seg.khmerTranslatedText, seg.text, '')).trim();
  const expectedVoice = resolveExpectedVoice(seg);
  const segTextHashes = segText ? computeSegmentTextSha256Candidates(segText) : [];
  const provenanceHit = findProvenanceHit(ctx, sid, segTextHashes, expectedVoice);
  if (provenanceHit) {
    applyProvenanceHitToSegment(seg, provenanceHit, sid, expectedVoice, ctx, epAudioDir);
    return true;
  }
  if (seg.audioOutdated || seg.ttsStatus === 'outdated' || !sid) return false;
  const candidates = ctx.filesBySegId.get(sid) || [];
  if (candidates.length === 0) return false;
  const matchedFile = matchLegacySegmentFile(epAudioDir, candidates, expectedVoice);
  if (!matchedFile) return false;
  seg.audioPath = path.join(epAudioDir, matchedFile);
  seg.audioUrl = `/uploads/projects/${cleanSeries}/episodes/${episodeId}/audio/${matchedFile}`;
  seg.audioFile = matchedFile;
  seg.ttsStatus = 'ready';
  seg.audioGenerated = true;
  delete seg.audioFileMissing;
  return true;
}

function syncEpisodeReadyFlagsIfAllValid(ep, segments) {
  if (ep.audioOutdated) return false;
  const allValidReady = segments.every((s) => {
    if (!s || isSegmentSkipTts(s) || !getSegmentKhmerText(s)) return true;
    return !s.audioOutdated && s.ttsStatus !== 'outdated' && !s.audioFileMissing && Boolean(s.audioUrl || s.audioPath);
  });
  if (!allValidReady) return false;
  let mutated = false;
  if (!ep.audioGenerated || !ep.hasAudio) {
    ep.audioGenerated = true;
    ep.hasAudio = true;
    mutated = true;
  }
  if (ep.status === 'translated' || ep.status === 'uploaded') {
    ep.status = 'voicing';
    mutated = true;
  }
  return mutated;
}

function segmentNeedsRelink(seg) {
  if (!seg || isSegmentSkipTts(seg)) return false;
  return !seg.audioUrl || !seg.audioPath || seg.ttsStatus !== 'ready' || Boolean(seg.audioFileMissing) || Boolean(seg.audioOutdated);
}

function hydrateEpisodeSegmentAudio(ep, cleanSeries, seriesDir) {
  const segments = ep.scriptData?.segments;
  if (!Array.isArray(segments) || segments.length === 0) return false;
  const epAudioDir = path.join(seriesDir, 'episodes', ep.id, 'audio');
  let mutated = false;

  try {
    const allEntries = fs.existsSync(epAudioDir) ? fs.readdirSync(epAudioDir) : [];
    const segmentsNeedingRelink = segments.filter(segmentNeedsRelink);
    let hydratedCount = 0;

    if (segmentsNeedingRelink.length > 0) {
      const neededIds = new Set(segmentsNeedingRelink.map((s) => String(s.segmentId || s.id || '')).filter(Boolean));
      const ctx = buildAudioRelinkContext(epAudioDir, cleanSeries, ep.id, allEntries, neededIds);
      for (const seg of segmentsNeedingRelink) {
        if (relinkSingleSegment(seg, ctx, cleanSeries, ep.id, epAudioDir)) {
          hydratedCount++;
          mutated = true;
        }
      }
    }

    if (verifySegmentAudioRefsOnDisk(segments, cleanSeries, ep.id, epAudioDir, new Set(allEntries))) {
      mutated = true;
    }
    if (hydratedCount > 0 && syncEpisodeReadyFlagsIfAllValid(ep, segments)) {
      mutated = true;
    }
  } catch (_err) {
    return mutated;
  }
  return mutated;
}

module.exports = {
  hydrateEpisodeSegmentAudio,
};
