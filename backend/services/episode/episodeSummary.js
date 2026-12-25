const fs = require('fs');
const { summarizeScriptReview } = require('../pipeline/scriptReview');
const path = require('path');
const { isSegmentMuted, isSegmentSkipTts, getSegmentKhmerText } = require('../../models/segmentModel');
const {
  scanEpisodeBrokenSegments,
  shouldSkipNonSpeechTts,
  validateKhmerAcknowledgment,
} = require('../../utils/translationQuality');
const { detectSpeakerGender } = require('../../models/speakerRegistry');
const { extractChineseOnlyFromScriptSegment } = require('../../utils/scanSrtFormatter');
const { EPISODE_MANIFEST_KEYS, firstTruthy, getUploadsDir } = require('./episodeLocking');

function getSegmentStartTime(seg) {
  return Number.isFinite(Number(seg.audioStartSec))
    ? Number(seg.audioStartSec)
    : Number(seg.startSec || 0);
}

function hasAudioOverlapWithNext(spoken, index, gapTolerance = 0.035) {
  if (index + 1 >= spoken.length) return false;
  const current = spoken[index];
  const curStart = getSegmentStartTime(current);
  const curDur = Number(current.finalAudioDuration ?? current.audioDurationSec ?? current.audioDuration ?? 0);
  const nextStart = getSegmentStartTime(spoken[index + 1]);
  if (gapTolerance === 0) return Math.round((Number(current.audioEndSec) || (curStart + curDur)) * 1000) > Math.round(nextStart * 1000);
  return curDur > 0 && curStart + curDur > nextStart - gapTolerance;
}

function isAutoFitV2Ready(ep, segments) {
  if ((ep.autoFitVersion || ep.scriptData?.autoFitVersion) === 'decoded_slots_v1' && !ep.autoFitted && !ep.scriptData?.autoFitted) return false;
  if (['decoded_slots_v1', 'v3_natural_ripple'].includes(ep.autoFitVersion) || ep.scriptData?.autoFitVersion === 'v3_natural_ripple') {
    if (segments.some((s) => s && !isSegmentMuted(s) && (s.autoFitStatus === 'too_long' || s.autoFitStatus === 'review'))) return false;
    const spokenV3 = segments.filter((s) => s && !isSegmentMuted(s) && Boolean(firstTruthy(s.audioUrl, s.audioFile, s.audioPath))).sort((a, b) => getSegmentStartTime(a) - getSegmentStartTime(b));
    return !spokenV3.some((_, index) => hasAudioOverlapWithNext(spokenV3, index, 0));
  }
  const spoken = segments.filter(
    (s) => s && !isSegmentMuted(s) && Boolean(firstTruthy(s.audioUrl, s.audioFile, s.audioPath))
  );
  for (let i = 0; i < spoken.length; i++) {
    const seg = spoken[i];
    if (seg.audioTrimmed || seg.userTrimmed || seg.lipSyncStatus === 'LIP_SYNC_OVERFLOW') return false;
    if (seg.audioOverrun) return false;
    if (typeof seg.trackRow === 'number' && seg.trackRow > 0) return false;
    if (hasAudioOverlapWithNext(spoken, i)) return false;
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
    firstTruthy(
      seg.originalChineseText,
      seg.chineseText,
      seg.originalText,
      seg.original,
      seg.spokenAudioText,
      seg.originalKhmerText,
      seg.khmerText,
      seg.khmerTranslatedText,
      seg.khmer,
      seg.textKh,
      ''
    )
  ).trim();
}

function computeCompactReadiness(segments) {
  const translatable = segments.filter((s) => getSourceText(s) && !s.userAdded);
  if (translatable.length === 0) return false;
  return translatable.every((s) => {
    const source = getSourceText(s);
    const text = String(firstTruthy(s.khmerText, s.khmerTranslatedText, s.khmer, s.textKh, ''));
    const validationSource = /[\u3400-\u9fff]/u.test(source) ? source : '';
    return (
      s.compactReviewVersion === 'v11_surgical_polish' &&
      s.compactReviewedSource === source &&
      s.compactReviewedText === text.normalize('NFC').replace(/\s+/g, ' ').trim() &&
      Boolean(text.trim()) &&
      validateKhmerAcknowledgment(text, validationSource, s).valid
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

function resolveSeparationDirFromRef(bgmRef) {
  if (!bgmRef || typeof bgmRef !== 'string') return null;
  const cleanRef = bgmRef.split(/[?#]/)[0].trim();
  if (!cleanRef) return null;
  if (cleanRef.startsWith('/uploads/')) {
    try {
      const decoded = decodeURIComponent(cleanRef.slice('/uploads/'.length));
      return path.dirname(path.resolve(getUploadsDir(), decoded));
    } catch (_err) {
      return null;
    }
  }
  return path.dirname(cleanRef);
}

/**
 * Detects obsolete Dec-6 `v3_subtitle_hybrid` Turbo stems on disk that are known
 * to leak original Chinese dialogue into `no_vocals.wav` (~0 dB vocal cut).
 * Returns false whenever provenance.json is absent (safe for tests & mock paths).
 */
function isLegacyLeakyTurboStem(bgmRef) {
  const dir = resolveSeparationDirFromRef(bgmRef);
  if (!dir) return false;
  const provPath = path.join(dir, 'provenance.json');
  if (!fs.existsSync(provPath)) return false;
  try {
    const prov = JSON.parse(fs.readFileSync(provPath, 'utf8'));
    return prov?.separationPreset === 'turbo' && prov?.audioProcessingVersion === 'v3_subtitle_hybrid';
  } catch (_err) {
    return false;
  }
}

function buildSeparationPresetsReady(ep) {
  const presets = [];
  let rejectedLegacyTurbo = false;
  if (ep.separationArtifacts && typeof ep.separationArtifacts === 'object') {
    for (const [k, art] of Object.entries(ep.separationArtifacts)) {
      if (!art || !(art.bgmAudioUrl || art.cleanBgmPath)) continue;
      const presetKey = String(k).toLowerCase();
      if (presetKey === 'turbo' && isLegacyLeakyTurboStem(art.cleanBgmPath || art.bgmAudioUrl)) {
        rejectedLegacyTurbo = true;
        continue;
      }
      presets.push(k);
    }
  }
  const hasAnyDemucs = Boolean(firstTruthy(ep.hasDemucs, ep.isDemucsDone, ep.bgmAudioUrl, ep.cleanBgmPath));
  if (hasAnyDemucs && presets.length === 0) {
    const fallbackPreset = String(ep.separationPreset || 'turbo').toLowerCase();
    const isLegacyFallback = fallbackPreset === 'turbo' && (
      rejectedLegacyTurbo || isLegacyLeakyTurboStem(ep.cleanBgmPath || ep.bgmAudioUrl)
    );
    if (!isLegacyFallback) {
      presets.push(fallbackPreset);
    }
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

const FAILED_TTS_STATUSES = new Set(['failed', 'error', 'tts_error', 'missing']);

function isSpokenSegmentForTts(seg) {
  if (!seg || typeof seg !== 'object') return false;
  if (isSegmentSkipTts(seg) || shouldSkipNonSpeechTts(seg)) return false;
  if (seg.ttsStatus === 'empty_text') return false;
  const text = getSegmentKhmerText(seg) || String(seg.text || '').trim();
  return Boolean(text);
}

function computeEpisodeSegmentAudioState(ep = {}, segments = null) {
  const segList = Array.isArray(segments)
    ? segments
    : (Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : []);
  const hasSegments = segList.length > 0;
  let totalSpokenCount = 0;
  let voiceReadyCount = 0;
  let missingAudioCount = 0;
  let outdatedSegmentCount = 0;

  for (const seg of segList) {
    if (!isSpokenSegmentForTts(seg)) continue;
    totalSpokenCount += 1;
    const hasAudioRef = Boolean(firstTruthy(seg.audioUrl, seg.audioPath, seg.audioFile));
    const statusLower = String(seg.ttsStatus || seg.status || '').trim().toLowerCase();
    const isOutdated = seg.audioOutdated === true || statusLower === 'outdated';
    const isExplicitlyReady = hasAudioRef && !isOutdated && seg.audioFileMissing !== true && (statusLower === 'ready' || statusLower === 'audio_ready') && seg.audioGenerated !== false;
    const isFailed = FAILED_TTS_STATUSES.has(statusLower) || seg.audioFileMissing === true || (seg._failed === true && !isExplicitlyReady);
    if (isOutdated) outdatedSegmentCount += 1;
    if (hasAudioRef && !isOutdated && !isFailed) {
      voiceReadyCount += 1;
    } else {
      missingAudioCount += 1;
    }
  }

  const epHasAudioFlag = Boolean(firstTruthy(ep?.audioGenerated, ep?.fullAudioUrl, ep?.hasAudio));
  const hasAnyAudio = hasSegments
    ? (voiceReadyCount > 0 || segList.some((s) => Boolean(s && firstTruthy(s.audioUrl, s.audioFile, s.audioPath))))
    : epHasAudioFlag;
  const allSpokenReady = hasSegments
    ? (totalSpokenCount > 0 ? missingAudioCount === 0 : epHasAudioFlag)
    : Boolean(epHasAudioFlag && !ep?.audioOutdated);
  const hasAudioOutdated = hasSegments
    ? outdatedSegmentCount > 0
    : Boolean(ep?.audioOutdated);

  return {
    hasSegments,
    totalSpokenCount,
    voiceReadyCount,
    missingAudioCount,
    outdatedSegmentCount,
    hasAnyAudio,
    allSpokenReady,
    hasAudioOutdated,
  };
}

function hasAnySegmentAudio(segments, ep) {
  const segHasAudio = segments.some((s) => Boolean(s && firstTruthy(s.audioUrl, s.audioFile, s.audioPath)));
  return Boolean(segHasAudio || firstTruthy(ep.audioGenerated, ep.fullAudioUrl, ep.hasAudio));
}

function hasNonSpeechCleanupPending(segments, ep, segAudioState = null) {
  if (segments.length === 0) return false;
  const epAudioClean = segAudioState
    ? Boolean(segAudioState.allSpokenReady && !segAudioState.hasAudioOutdated)
    : Boolean(ep.audioGenerated && !ep.audioOutdated && firstTruthy(ep.hasAudio, ep.fullAudioUrl));
  return segments.some((s) => {
    if (!shouldSkipNonSpeechTts(s)) return false;
    return Boolean(firstTruthy(s.audioPath, s.audioUrl, s.audioFile)) || (s.ttsStatus !== 'skipped_non_speech' && !epAudioClean);
  });
}

function buildScanOnlySrtSummary(ep) {
  const full = ep?.scanOnlySrt;
  if (full && typeof full === 'object' && full.status === 'ready') {
    const cueCount = Number.isFinite(Number(full.cueCount))
      ? Number(full.cueCount)
      : (Array.isArray(full.cues) ? full.cues.length : 0);
    return {
      ready: true,
      cueCount,
      durationSec: Number(full.durationSec || 0),
      scannedAt: Number(full.scannedAt || 0),
      ...(full.fileName ? { fileName: full.fileName } : {}),
      ...(full.mode ? { mode: full.mode } : {}),
    };
  }
  const existing = ep?.scanOnlySrtSummary;
  if (existing && typeof existing === 'object' && existing.ready === true) {
    return {
      ready: true,
      cueCount: Number(existing.cueCount || 0),
      durationSec: Number(existing.durationSec || 0),
      scannedAt: Number(existing.scannedAt || 0),
      ...(existing.fileName ? { fileName: existing.fileName } : {}),
      ...(existing.mode ? { mode: existing.mode } : {}),
    };
  }
  return null;
}

function computeSummaryStats(ep, segments, precomputedAudioState = null) {
  const segmentCount = segments.length;
  const brokenScan = scanEpisodeBrokenSegments(ep);
  const segAudioState = precomputedAudioState || computeEpisodeSegmentAudioState(ep, segments);
  const hasAudioReady = segmentCount > 0 &&
    ((ep.autoFitVersion || ep.scriptData?.autoFitVersion) !== "decoded_slots_v1" || Boolean(ep.autoFitted || ep.scriptData?.autoFitted)) &&
    !hasNonSpeechCleanupPending(segments, ep, segAudioState) &&
    brokenScan.totalBrokenCount === 0 &&
    !segAudioState.hasAudioOutdated &&
    segAudioState.allSpokenReady;
  const { maleCueCount, femaleCueCount } = countSegmentGenders(segments);
  const isOcrPending = isEpisodeOcrOnly(ep) && segmentCount > 0 && brokenScan.textBrokenCount > 0;
  const scanSummary = buildScanOnlySrtSummary(ep);
  const hasZhSrt = (Boolean(scanSummary?.ready) || segments.some((s) => Boolean(extractChineseOnlyFromScriptSegment(s)))) ? 1 : 0;
  const runtimeCues = Array.isArray(ep.autoFitRuntime?.reviewCues) ? ep.autoFitRuntime.reviewCues : [];
  const blockedSegIds = runtimeCues.length > 0
    ? runtimeCues.map((c) => c?.id).filter((id) => id !== undefined && id !== null)
    : segments
      .filter((s) => s && !isSegmentMuted(s) && (s.slotPlacementBlocked || s.autoFitStatus === 'too_long' || s.autoFitStatus === 'review'))
      .map((s) => s.id)
      .filter((id) => id !== undefined && id !== null);

  return {
    n: segmentCount,
    reviewSummary: summarizeScriptReview(segments),
    tb: brokenScan.textBrokenCount || 0,
    vb: brokenScan.voiceBrokenCount || 0,
    b: brokenScan.totalBrokenCount || 0,
    av: (segAudioState.hasAnyAudio || hasAnySegmentAudio(segments, ep)) ? 1 : 0,
    ar: hasAudioReady ? 1 : 0,
    vr: segAudioState.voiceReadyCount,
    sc: segAudioState.totalSpokenCount,
    vm: segAudioState.missingAudioCount,
    af: computeAutoFitReadiness(ep, segments) ? 1 : 0,
    cm: computeCompactReadiness(segments) ? 1 : 0,
    ocr: isOcrPending ? 1 : 0,
    mc: maleCueCount,
    fc: femaleCueCount,
    gc: (ep.scriptData?.genderCsvAppliedAt || segments.some((s) => s?.voiceAssignmentSource === 'csv_gender_import')) ? 1 : 0,
    scanSrtReady: Boolean(scanSummary?.ready),
    scanSrtCueCount: scanSummary ? Number(scanSummary.cueCount || 0) : 0,
    hasZhSrt,
    ...(blockedSegIds.length > 0 ? { src: blockedSegIds.length, sr: blockedSegIds.slice(0, 6) } : {}),
  };
}

const OPTIONAL_COPY_KEYS = [
  'duration', 'generationMode', 'autoFitVersion', 'separationPreset', 'cleanBgmMode', 'lastModified', 'videoClipsUpdatedAt',
];

function buildOptionalEpisodeFlags(ep, separationPresetsReady, slimRv, segAudioState = null, summaryStats = null) {
  const out = {};
  if (ep.displayTitle && ep.displayTitle !== ep.title) out.displayTitle = ep.displayTitle;
  for (const key of OPTIONAL_COPY_KEYS) {
    if (ep[key]) out[key] = ep[key];
  }
  if (!out.duration) {
    const fallbackDuration = Number(
      ep.durationSec || ep.metadata?.durationSec || ep.video?.durationSec || ep.video?.duration
    ) || 0;
    if (fallbackDuration > 0) out.duration = fallbackDuration;
  }
  const effectiveAudioGenerated = segAudioState?.hasSegments
    ? Boolean(summaryStats?.ar === 1 || segAudioState.allSpokenReady || ep.audioGenerated)
    : Boolean(ep.audioGenerated);
  const effectiveHasAudio = segAudioState?.hasSegments
    ? Boolean(effectiveAudioGenerated || segAudioState.hasAnyAudio || ep.hasAudio)
    : Boolean(ep.hasAudio);
  const effectiveAudioOutdated = segAudioState?.hasSegments
    ? (summaryStats?.ar === 1 ? false : Boolean(segAudioState.hasAudioOutdated || ep.audioOutdated))
    : Boolean(ep.audioOutdated);

  const waitingForPlacement = (ep.autoFitVersion || ep.scriptData?.autoFitVersion) === 'decoded_slots_v1' &&
    !(ep.autoFitted || ep.scriptData?.autoFitted);
  if (effectiveAudioGenerated && !waitingForPlacement) out.audioGenerated = true;
  if (effectiveHasAudio) out.hasAudio = true;
  if (effectiveAudioOutdated || waitingForPlacement) out.audioOutdated = true;
  const hasLegacyOnlyTurbo = separationPresetsReady.length === 0 &&
    String(ep.separationPreset || 'turbo').toLowerCase() === 'turbo' &&
    isLegacyLeakyTurboStem(ep.cleanBgmPath || ep.bgmAudioUrl);
  if (ep.autoFitted) out.autoFitted = true;
  out.isDemucsDone = Boolean(ep.isDemucsDone && !hasLegacyOnlyTurbo);
  out.hasDemucs = Boolean((ep.hasDemucs || ep.isDemucsDone) && !hasLegacyOnlyTurbo);
  out.separationPresetsReady = separationPresetsReady;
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
      ...(ep.scriptData.status ? { status: ep.scriptData.status } : {}),
      totalSegments: Number(ep.scriptData.totalSegments || ep.summaryStats.n || 0),
      updatedAt: Number(ep.scriptData.updatedAt || 0),
    }
    : null;
  const demucsCleared = ep.isDemucsDone === false && ep.hasDemucs === false;
  const scanOnlySrtSummary = buildScanOnlySrtSummary(ep);
  const summaryStats = {
    ...ep.summaryStats,
    scanSrtReady: Boolean(scanOnlySrtSummary?.ready || ep.summaryStats?.scanSrtReady),
    scanSrtCueCount: scanOnlySrtSummary
      ? Number(scanOnlySrtSummary.cueCount || 0)
      : Number(ep.summaryStats?.scanSrtCueCount || 0),
    hasZhSrt: (scanOnlySrtSummary?.ready || Number(ep.summaryStats?.hasZhSrt || 0) > 0) ? 1 : 0,
  };
  return {
    ...ep,
    ...(demucsCleared ? { separationPresetsReady: [] } : {}),
    ...(scanOnlySrtSummary ? { scanOnlySrtSummary } : {}),
    summaryStats,
    scanOnlySrt: undefined,
    speakerRegistry: undefined,
    videoClips: undefined,
    scriptData: scriptMeta,
  };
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
  const segAudioState = computeEpisodeSegmentAudioState(ep, segments);
  const summaryStats = computeSummaryStats(ep, segments, segAudioState);
  if (segments.length > 0) {
    try {
      const { getEpisodeVoiceBankMirrorStatus } = require('../ttsService');
      const ms = getEpisodeVoiceBankMirrorStatus(segments);
      if (ms.total > 0 && (segAudioState.hasAnyAudio || ms.mirrored > 0)) {
        summaryStats.mirrorStatus = { mirrored: ms.mirrored, total: ms.total, ready: ms.ready };
      }
    } catch (_) {}
  }

  const scanOnlySrtSummary = buildScanOnlySrtSummary(ep);

  return {
    id: ep.id,
    episodeNumber: ep.episodeNumber,
    title: ep.title,
    status: ep.status || 'idle',
    hasVideo: Boolean(slimVideo),
    video: slimVideo,
    ...buildOptionalEpisodeFlags(ep, separationPresetsReady, slimRv, segAudioState, summaryStats),
    ...(scanOnlySrtSummary ? { scanOnlySrtSummary } : {}),
    isSummary: true,
    summaryStats,
    scriptData: ep.scriptData
      ? {
          ...(ep.scriptData.status ? { status: ep.scriptData.status } : {}),
          totalSegments: segments.length,
          updatedAt: ep.scriptData.updatedAt || 0,
          ...(ep.scriptData.generationMode ? { generationMode: ep.scriptData.generationMode } : {}),
          ...(ep.scriptData.step1Timing || ep.scriptData.pipelineMeta?.step1Timing
            ? { step1Timing: ep.scriptData.step1Timing || ep.scriptData.pipelineMeta.step1Timing }
            : {}),
        }
      : null,
  };
}

function pickManifestField(key, summary, ep) {
  if (key === 'scriptData') return summary?.scriptData;
  if (key === 'audioOutdated') {
    return ep?.audioOutdated !== undefined ? Boolean(ep.audioOutdated) : Boolean(summary?.audioOutdated);
  }
  if (key === 'audioGenerated') return Boolean(summary?.audioGenerated);
  if (key === 'hasAudio') return Boolean(summary?.hasAudio);
  if (key === 'isDemucsDone') return Boolean(summary?.isDemucsDone);
  if (key === 'hasDemucs') return Boolean(summary?.hasDemucs || summary?.isDemucsDone);
  if (key === 'separationPresetsReady') return Array.isArray(summary?.separationPresetsReady) ? summary.separationPresetsReady : [];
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

function mapSlimRelationship(r) {
  if (!r || typeof r !== 'object') return null;
  const from = String(r.from || '').trim();
  const to = String(r.to || '').trim();
  if (!from && !to) return null;
  return {
    ...(r.id ? { id: r.id } : {}),
    from,
    to,
    relationshipType: String(r.relationshipType || '').trim(),
    selfKh: String(r.selfKh || '').trim(),
    otherKh: String(r.otherKh || '').trim(),
    ...(r.reverseSelfKh ? { reverseSelfKh: String(r.reverseSelfKh).trim() } : {}),
    ...(r.reverseOtherKh ? { reverseOtherKh: String(r.reverseOtherKh).trim() } : {}),
    ...(r.notes ? { notes: String(r.notes).trim() } : {}),
  };
}

function buildSeriesSummary(series, options = {}) {
  if (!series || typeof series !== 'object') return null;
  const includeGlossary = options.includeGlossary !== false;
  const slimChars = includeGlossary && Array.isArray(series.glossary?.characters)
    ? series.glossary.characters.slice(0, 60).map(mapSlimCharacter)
    : [];
  const slimRelationships = includeGlossary && Array.isArray(series.glossary?.relationships)
    ? series.glossary.relationships.slice(0, 120).map(mapSlimRelationship).filter(Boolean)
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
    ...(series.ocrRegion ? { ocrRegion: series.ocrRegion } : {}),
    ...(series.translationProvider ? { translationProvider: series.translationProvider } : {}),
    glossary: { characters: slimChars, terms: [], relationships: slimRelationships },
    seriesSpeakerMapCount: speakerCount,
    isSummary: true,
    episodes: Array.isArray(series.episodes) ? series.episodes.map(buildEpisodeSummary).filter(Boolean) : [],
  };
}

module.exports = {
  computeEpisodeSegmentAudioState,
  isLegacyLeakyTurboStem,
  buildEpisodeSummary,
  buildEpisodeManifest,
  buildSeriesSummary,
};
