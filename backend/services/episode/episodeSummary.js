const { isSegmentMuted } = require('../../models/segmentModel');
const {
  scanEpisodeBrokenSegments,
  shouldSkipNonSpeechTts,
  validateKhmerAcknowledgment,
} = require('../../utils/translationQuality');
const { detectSpeakerGender } = require('../../models/speakerRegistry');
const { EPISODE_MANIFEST_KEYS, firstTruthy } = require('./episodeLocking');

function getSegmentStartTime(seg) {
  return Number.isFinite(Number(seg.audioStartSec))
    ? Number(seg.audioStartSec)
    : Number(seg.startSec || 0);
}

function hasAudioOverlapWithNext(spoken, index, spd) {
  if (index + 1 >= spoken.length) return false;
  const current = spoken[index];
  const curStart = getSegmentStartTime(current);
  const curDur = Number(current.finalAudioDuration ?? current.audioDurationSec ?? current.audioDuration ?? 0);
  const nextStart = getSegmentStartTime(spoken[index + 1]);
  return nextStart > curStart + 0.15 && curDur > 0 && curStart + curDur > nextStart - 0.04 && spd < 1.98;
}

function isAutoFitV2Ready(ep, segments) {
  if (ep.autoFitVersion === 'v2_2x' || ep.scriptData?.autoFitVersion === 'v2_2x') {
    return true;
  }
  const spoken = segments.filter(
    (s) => s && !isSegmentMuted(s) && Boolean(firstTruthy(s.audioUrl, s.audioFile, s.audioPath))
  );
  for (let i = 0; i < spoken.length; i++) {
    const seg = spoken[i];
    const spd = Number(seg.appliedSpeed || seg.speed || 1.0);
    if (seg.audioTrimmed || seg.userTrimmed || seg.lipSyncStatus === 'LIP_SYNC_OVERFLOW') return false;
    if (seg.audioOverrun && spd < 1.98) return false;
    if (hasAudioOverlapWithNext(spoken, i, spd)) return false;
  }
  return true;
}

function computeAutoFitReadiness(ep, segments) {
  if (segments.length === 0 || !isAutoFitV2Ready(ep, segments)) return false;
  if (ep.autoFitted || ep.scriptData?.autoFitted) return true;
  const hasOverflow = segments.some((s) => Boolean(
    (s.overflowSec && s.overflowSec > 0.05) ||
    s.audioTrimmed ||
    s.userTrimmed ||
    s.lipSyncStatus === 'LIP_SYNC_OVERFLOW'
  ));
  return !hasOverflow && Boolean(ep.scriptData || ep.audioGenerated);
}

function getSourceText(seg) {
  return String(
    firstTruthy(seg.originalChineseText, seg.chineseText, seg.originalText, seg.original, seg.spokenAudioText, '')
  ).trim();
}

function computeCompactReadiness(segments) {
  const translatable = segments.filter((s) => getSourceText(s) && !s.userAdded);
  if (translatable.length === 0) return false;
  return translatable.every((s) => {
    const source = getSourceText(s);
    const text = String(firstTruthy(s.khmerTranslatedText, s.khmerText, s.khmer, ''));
    return (
      s.compactReviewVersion === 'v10_context_fidelity' &&
      s.compactReviewedSource === source &&
      s.compactReviewedText === text &&
      Boolean(text.trim()) &&
      validateKhmerAcknowledgment(text, source, s).valid
    );
  });
}

function classifySegmentGender(seg) {
  const voiceId = String(firstTruthy(seg.voiceId, seg.khmerVoiceId, '')).toLowerCase();
  const explicit = String(
    firstTruthy(seg.gender, seg.voiceGender, seg.speakerGender, seg.acousticGender, '')
  ).toLowerCase();
  if (explicit === 'female' || explicit === 'f' || voiceId.includes('sreymom')) return 'FEMALE';
  if (explicit === 'male' || explicit === 'm' || voiceId.includes('piseth')) return 'MALE';
  return detectSpeakerGender(
    firstTruthy(seg.speaker, seg.speakerName),
    firstTruthy(seg.gender, seg.voiceGender),
    firstTruthy(seg.text, seg.khmerText, seg.khmerDialogue)
  );
}

function countSegmentGenders(segments) {
  let maleCueCount = 0;
  let femaleCueCount = 0;
  for (const seg of segments) {
    if (classifySegmentGender(seg) === 'FEMALE') femaleCueCount++;
    else maleCueCount++;
  }
  return { maleCueCount, femaleCueCount };
}

function buildSeparationPresetsReady(ep) {
  const presets = [];
  if (ep.separationArtifacts && typeof ep.separationArtifacts === 'object') {
    for (const [k, art] of Object.entries(ep.separationArtifacts)) {
      if (art && (art.bgmAudioUrl || art.cleanBgmPath)) presets.push(k);
    }
  }
  const hasAnyDemucs = Boolean(firstTruthy(ep.hasDemucs, ep.isDemucsDone, ep.bgmAudioUrl, ep.cleanBgmPath));
  if (hasAnyDemucs && presets.length === 0) {
    presets.push(String(ep.separationPreset || 'turbo').toLowerCase());
  }
  return presets;
}

function buildSlimRenderedVideo(renderedVideo) {
  if (!renderedVideo) return null;
  if (typeof renderedVideo === 'string') return { success: true, videoUrl: renderedVideo };
  return {
    ...(renderedVideo.success !== undefined ? { success: Boolean(renderedVideo.success) } : {}),
    ...(renderedVideo.outputFilename ? { outputFilename: renderedVideo.outputFilename } : {}),
    ...(renderedVideo.renderedAt ? { renderedAt: renderedVideo.renderedAt } : {}),
  };
}

function isEpisodeOcrOnly(ep) {
  return Boolean(
    ep.generationMode === 'ocr_only' ||
    ep.scriptData?.ocrOnly === true ||
    ep.scriptData?.generationMode === 'ocr_only' ||
    ep.scriptData?.source === 'ocr_only_srt' ||
    ep.status === 'ocr_ready'
  );
}

function hasAnySegmentAudio(segments, ep) {
  const segHasAudio = segments.some((s) => Boolean(s && firstTruthy(s.audioUrl, s.audioFile, s.audioPath)));
  return Boolean(segHasAudio || firstTruthy(ep.audioGenerated, ep.fullAudioUrl, ep.hasAudio));
}

function hasNonSpeechCleanupPending(segments, ep) {
  if (segments.length === 0) return false;
  const epAudioClean = Boolean(ep.audioGenerated && !ep.audioOutdated && firstTruthy(ep.hasAudio, ep.fullAudioUrl));
  return segments.some((s) => {
    if (!shouldSkipNonSpeechTts(s)) return false;
    return Boolean(firstTruthy(s.audioPath, s.audioUrl, s.audioFile)) || (s.ttsStatus !== 'skipped_non_speech' && !epAudioClean);
  });
}

function computeSummaryStats(ep, segments) {
  const segmentCount = segments.length;
  const brokenScan = scanEpisodeBrokenSegments(ep);
  const hasAudioFlag = Boolean(firstTruthy(ep.audioGenerated, ep.fullAudioUrl, ep.hasAudio));
  const hasAudioReady = segmentCount > 0 &&
    !hasNonSpeechCleanupPending(segments, ep) &&
    brokenScan.totalBrokenCount === 0 &&
    !ep.audioOutdated &&
    hasAudioFlag;
  const { maleCueCount, femaleCueCount } = countSegmentGenders(segments);
  const isOcrPending = isEpisodeOcrOnly(ep) && segmentCount > 0 && brokenScan.textBrokenCount > 0;

  return {
    n: segmentCount,
    tb: brokenScan.textBrokenCount || 0,
    vb: brokenScan.voiceBrokenCount || 0,
    b: brokenScan.totalBrokenCount || 0,
    av: hasAnySegmentAudio(segments, ep) ? 1 : 0,
    ar: hasAudioReady ? 1 : 0,
    af: computeAutoFitReadiness(ep, segments) ? 1 : 0,
    cm: computeCompactReadiness(segments) ? 1 : 0,
    ocr: isOcrPending ? 1 : 0,
    mc: maleCueCount,
    fc: femaleCueCount,
  };
}

const OPTIONAL_COPY_KEYS = [
  'duration', 'generationMode', 'autoFitVersion', 'separationPreset', 'lastModified',
];
const OPTIONAL_BOOL_KEYS = ['audioGenerated', 'audioOutdated', 'autoFitted', 'isDemucsDone'];

function buildOptionalEpisodeFlags(ep, separationPresetsReady, slimRv) {
  const out = {};
  if (ep.displayTitle && ep.displayTitle !== ep.title) out.displayTitle = ep.displayTitle;
  for (const key of OPTIONAL_COPY_KEYS) {
    if (ep[key]) out[key] = ep[key];
  }
  for (const key of OPTIONAL_BOOL_KEYS) {
    if (ep[key]) out[key] = true;
  }
  if (separationPresetsReady.length > 0) out.separationPresetsReady = separationPresetsReady;
  if (slimRv) out.renderedVideo = slimRv;
  if (slimRv && ep.renderInvalidatedAt) out.renderInvalidatedAt = ep.renderInvalidatedAt;
  if (ep.videoEditSettings?.scope === 'episode') out.videoEditSettings = ep.videoEditSettings;
  return out;
}

function buildSlimVideo(ep) {
  if (!firstTruthy(ep.video, ep.videoFile, ep.sourceVideoPath)) return null;
  const slim = {};
  if (ep.video?.width) slim.width = ep.video.width;
  if (ep.video?.height) slim.height = ep.video.height;
  return slim;
}

function buildCachedSummaryPassthrough(ep) {
  const scriptMeta = ep.scriptData
    ? {
      totalSegments: Number(ep.scriptData.totalSegments || ep.summaryStats.n || 0),
      updatedAt: Number(ep.scriptData.updatedAt || 0),
    }
    : null;
  return { ...ep, speakerRegistry: undefined, videoClips: undefined, scriptData: scriptMeta };
}

/**
 * Build a lightweight episode summary (no scriptData.segments, speakerRegistry, or videoClips)
 * so 55-episode queue/series list payloads stay well under 30 KB instead of 45+ MB.
 */
function buildEpisodeSummary(ep) {
  if (!ep || typeof ep !== 'object') return null;
  if (ep.isSummary && ep.summaryStats) return buildCachedSummaryPassthrough(ep);

  const segments = Array.isArray(ep.scriptData?.segments) ? ep.scriptData.segments : [];
  const slimVideo = buildSlimVideo(ep);
  const separationPresetsReady = buildSeparationPresetsReady(ep);
  const slimRv = buildSlimRenderedVideo(ep.renderedVideo);

  return {
    id: ep.id,
    episodeNumber: ep.episodeNumber,
    title: ep.title,
    status: ep.status || 'idle',
    hasVideo: Boolean(slimVideo),
    video: slimVideo,
    ...buildOptionalEpisodeFlags(ep, separationPresetsReady, slimRv),
    isSummary: true,
    summaryStats: computeSummaryStats(ep, segments),
    scriptData: ep.scriptData
      ? { totalSegments: segments.length, updatedAt: ep.scriptData.updatedAt || 0 }
      : null,
  };
}

function pickManifestField(key, summary, ep) {
  if (key === 'scriptData') return summary?.scriptData;
  return summary?.[key] !== undefined ? summary[key] : ep?.[key];
}

function buildEpisodeManifest(ep) {
  const summary = buildEpisodeSummary(ep);
  const manifest = {};
  for (const key of EPISODE_MANIFEST_KEYS) {
    const val = pickManifestField(key, summary, ep);
    if (val !== undefined) manifest[key] = val;
  }
  manifest.id = ep.id;
  manifest.isSummary = true;
  if (summary?.summaryStats) manifest.summaryStats = summary.summaryStats;
  if (Array.isArray(ep?.videoClips)) manifest.hasVideoClips = ep.videoClips.length > 0;
  if (ep?.speakerRegistry && typeof ep.speakerRegistry === 'object') {
    manifest.speakerRegistryCount = Object.keys(ep.speakerRegistry).length;
  }
  return manifest;
}

function mapSlimCharacter(c) {
  return {
    id: c.id || c.speakerId || c.name,
    ...(c.characterId ? { characterId: c.characterId } : {}),
    name: c.name || c.khmerName || '',
    ...(c.gender ? { gender: c.gender } : {}),
    ...(c.voiceId ? { voiceId: c.voiceId } : {}),
    ...(c.userOverridden ? { userOverridden: true } : {}),
    ...(c.manualCharacterOverridden ? { manualCharacterOverridden: true } : {}),
  };
}

function buildSeriesSummary(series, options = {}) {
  if (!series || typeof series !== 'object') return null;
  const includeGlossary = options.includeGlossary !== false;
  const slimChars = includeGlossary && Array.isArray(series.glossary?.characters)
    ? series.glossary.characters.slice(0, 60).map(mapSlimCharacter)
    : [];
  const speakerCount = series.seriesSpeakerMap
    ? Object.keys(series.seriesSpeakerMap).length
    : Number(series.seriesSpeakerMapCount || 0);

  return {
    id: series.id,
    title: series.title,
    ...(series.createdAt ? { createdAt: series.createdAt } : {}),
    ...(series.genre ? { genre: series.genre } : {}),
    ...(series.detectedGenre ? { detectedGenre: series.detectedGenre } : {}),
    ...(series.videoEditSettings ? { videoEditSettings: series.videoEditSettings } : {}),
    glossary: { characters: slimChars, terms: [] },
    seriesSpeakerMapCount: speakerCount,
    isSummary: true,
    episodes: Array.isArray(series.episodes) ? series.episodes.map(buildEpisodeSummary).filter(Boolean) : [],
  };
}

module.exports = {
  buildEpisodeSummary,
  buildEpisodeManifest,
  buildSeriesSummary,
};
