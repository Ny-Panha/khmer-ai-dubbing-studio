import {
  scanEpisodeBrokenSegments,
  scanSeriesBrokenSegments,
  shouldSkipNonSpeechTts,
  validateKhmerAcknowledgment,
} from '../../utils/translationQuality.js';
import { detectSpeakerGender } from '../../utils/speakerUtils.js';

/**
 * Pure single-source-of-truth helpers for GeminiRouteModal and EpisodesTab.
 *
 * INVARIANT: Script readiness and segment counts MUST derive strictly from stored
 * episode data (`ep.scriptData.segments`, the exact array rendered by the Studio Editor),
 * NEVER from job queue status, job result counts, or unbacked status flags.
 */

export function hasEpisodeVideo(ep) {
  return Boolean(ep && (ep.hasVideo || ep.video || ep.videoFile || ep.sourceVideoPath));
}

export function getStoredEpisodeSegments(ep) {
  if (!ep) return [];
  if (ep.scriptData && Array.isArray(ep.scriptData.segments)) {
    return ep.scriptData.segments;
  }
  if (Array.isArray(ep.scriptSegments)) {
    return ep.scriptSegments;
  }
  if (Array.isArray(ep.segments)) {
    return ep.segments;
  }
  return [];
}

function isSummaryEpisode(ep) {
  return Boolean(ep && ep.isSummary === true && ep.summaryStats && !Array.isArray(ep.scriptData?.segments));
}

function readStatVal(stats, shortKey, longKey) {
  if (!stats) return 0;
  if (stats[shortKey] !== undefined) return Number(stats[shortKey]) || 0;
  return Number(stats[longKey]) || 0;
}

export function checkEpisodeHasScript(ep) {
  if (isSummaryEpisode(ep)) {
    return readStatVal(ep.summaryStats, 'n', 'segmentCount') > 0;
  }
  return getStoredEpisodeSegments(ep).length > 0;
}

export function checkEpisodeHasSrtReady(ep) {
  if (!ep || !checkEpisodeHasScript(ep)) return false;
  if (isEpisodeOcrOnlyPending(ep)) return false;
  if (isSummaryEpisode(ep)) return true;
  const segments = getStoredEpisodeSegments(ep);
  return segments.some((seg) => {
    if (!seg || typeof seg !== 'object') return false;
    const km = String(
      seg.khmerText || seg.khmerTranslatedText || seg.khmer || seg.textKh || seg.khmer_dialogue || ''
    ).trim();
    if (!km) return false;
    return /[\u1780-\u17FF]/.test(km) || !/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(km);
  });
}

export function getEpisodeGenderCounts(ep) {
  if (isSummaryEpisode(ep)) {
    const maleCueCount = readStatVal(ep.summaryStats, 'mc', 'maleCueCount');
    const femaleCueCount = readStatVal(ep.summaryStats, 'fc', 'femaleCueCount');
    return {
      maleCueCount,
      femaleCueCount,
      total: readStatVal(ep.summaryStats, 'n', 'segmentCount') || (maleCueCount + femaleCueCount),
    };
  }
  const segments = getStoredEpisodeSegments(ep);
  let maleCueCount = 0;
  let femaleCueCount = 0;

  for (const seg of segments) {
    const voiceId = String(seg.voiceId || seg.khmerVoiceId || '').toLowerCase();
    const explicitGender = String(seg.gender || seg.voiceGender || seg.speakerGender || seg.acousticGender || '').toLowerCase();

    if (explicitGender === 'female' || explicitGender === 'f' || voiceId.includes('sreymom')) {
      femaleCueCount++;
    } else if (explicitGender === 'male' || explicitGender === 'm' || voiceId.includes('piseth')) {
      maleCueCount++;
    } else {
      const detected = detectSpeakerGender(
        seg.speaker || seg.speakerName,
        seg.gender || seg.voiceGender,
        seg.text || seg.khmerText || seg.khmerDialogue
      );
      if (detected === 'FEMALE') {
        femaleCueCount++;
      } else {
        maleCueCount++;
      }
    }
  }

  return { maleCueCount, femaleCueCount, total: segments.length };
}

export function getEpisodeBrokenSummary(ep) {
  if (isSummaryEpisode(ep)) {
    const textBrokenCount = readStatVal(ep.summaryStats, 'tb', 'textBrokenCount');
    const missingVoiceCount = readStatVal(ep.summaryStats, 'vb', 'voiceBrokenCount');
    const totalBrokenCount = readStatVal(ep.summaryStats, 'b', 'totalBrokenCount') || (textBrokenCount + missingVoiceCount);
    return {
      totalSegments: readStatVal(ep.summaryStats, 'n', 'segmentCount'),
      textBrokenCount,
      voiceBrokenCount: missingVoiceCount,
      missingVoiceCount,
      totalBrokenCount,
      hasTextBroken: textBrokenCount > 0,
      hasMissingVoice: missingVoiceCount > 0,
      hasBroken: totalBrokenCount > 0,
    };
  }
  const scan = scanEpisodeBrokenSegments(ep);
  const textBrokenCount = scan?.textBrokenCount || 0;
  const missingVoiceCount = scan?.voiceBrokenCount || 0;
  const totalBrokenCount = scan?.totalBrokenCount || (textBrokenCount + missingVoiceCount);
  return {
    ...scan,
    textBrokenCount,
    missingVoiceCount,
    totalBrokenCount,
    hasTextBroken: textBrokenCount > 0,
    hasMissingVoice: missingVoiceCount > 0,
    hasBroken: totalBrokenCount > 0,
  };
}

export function isEpisodeOcrOnlyPending(ep) {
  if (!ep) return false;
  if (isSummaryEpisode(ep)) {
    return Boolean(readStatVal(ep.summaryStats, 'ocr', 'isOcrOnlyPending'));
  }
  const segments = getStoredEpisodeSegments(ep);
  if (segments.length === 0) return false;
  const markedOcrOnly = Boolean(
    ep.generationMode === 'ocr_only' ||
    ep.scriptData?.ocrOnly === true ||
    ep.scriptData?.generationMode === 'ocr_only' ||
    ep.scriptData?.source === 'ocr_only_srt' ||
    ep.status === 'ocr_ready'
  );
  if (!markedOcrOnly) return false;
  return (getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0;
}

/**
 * Classifies an episode for Stage 1 (1. Script ខ្មែរ / Subtitle ចិន .SRT) into 3 mutually exclusive buckets:
 * - 'done': Has script segments and 0 broken text segments (100% valid Khmer script)
 * - 'ocr_ready': Extracted Chinese .SRT via OCR-only mode, awaiting ChatGPT Khmer translation
 * - 'todo': No script/.SRT yet, OR has genuinely broken Khmer translation needing repair
 */
export function getEpisodeTranslateBucket(ep) {
  if (!ep || !checkEpisodeHasScript(ep)) return 'todo';
  if (isEpisodeOcrOnlyPending(ep)) return 'ocr_ready';
  if ((getEpisodeBrokenSummary(ep)?.textBrokenCount || 0) > 0) return 'todo';
  return 'done';
}

export function getEpisodesBrokenSummary(episodes = []) {
  return scanSeriesBrokenSegments(episodes);
}

export function hasVerifiedVoicePlacement(ep) {
  const version = ep?.autoFitVersion || ep?.scriptData?.autoFitVersion;
  return version === 'decoded_slots_v1' && Boolean(ep.autoFitted || ep.scriptData?.autoFitted) &&
    !ep.audioOutdated && checkEpisodeHasAudioReady(ep);
}

export function checkEpisodeHasAudioReady(ep, completedTtsEpIds = null, ttsLiveStats = null) {
  if (!ep) return false;
  if ((ep.autoFitVersion || ep.scriptData?.autoFitVersion) === 'decoded_slots_v1' && !ep.autoFitted && !ep.scriptData?.autoFitted) return false;
  if (ttsLiveStats && ttsLiveStats[ep.id]?.isDone) return true;
  const isSummary = Boolean(ep.isSummary === true && ep.summaryStats && !Array.isArray(ep.scriptData?.segments));
  if (isSummary) {
    const stats = ep.summaryStats;
    const arVal = stats.ar !== undefined ? Number(stats.ar) : Number(stats.hasAudioReady);
    if (arVal > 0) return true;
    if (stats.sc !== undefined && stats.vm !== undefined) {
      const scVal = Number(stats.sc) || 0;
      const vmVal = Number(stats.vm) || 0;
      const brokenVal = Number(stats.b !== undefined ? stats.b : stats.totalBrokenCount) || 0;
      if (scVal > 0 && vmVal === 0 && brokenVal === 0) return true;
    }
    if (ep.audioOutdated) return false;
    return Boolean(completedTtsEpIds && typeof completedTtsEpIds.has === 'function' && completedTtsEpIds.has(ep.id));
  }
  const hasExplicitSegmentsArray = Boolean(ep.scriptData && Array.isArray(ep.scriptData.segments));
  const segments = getStoredEpisodeSegments(ep);
  if (hasExplicitSegmentsArray && segments.length === 0) return false;

  // Segment-level truth: per-segment audio readiness overrides stale episode-level fullAudioUrl/audioOutdated
  if (segments.length > 0) {
    const failedStatuses = new Set(['failed', 'error', 'tts_error', 'missing']);
    let spokenCount = 0;
    let missingCount = 0;
    for (const s of segments) {
      if (!s || typeof s !== 'object') continue;
      const skip = Boolean(
        s.skipTts === true ||
        s.skipTTS === true ||
        s.ttsStatus === 'skipped_non_speech' ||
        s.status === 'skipped_non_speech' ||
        s.ttsStatus === 'empty_text' ||
        shouldSkipNonSpeechTts(s)
      );
      if (skip) continue;
      const text = String(s.textKh || s.khmer || s.khmerText || s.khmerTranslatedText || s.text || '').trim();
      if (!text) continue;
      spokenCount += 1;
      const hasAudioRef = Boolean(s.audioUrl || s.audioPath || s.audioFile);
      const statusLower = String(s.ttsStatus || s.status || '').trim().toLowerCase();
      const isOutdated = s.audioOutdated === true || statusLower === 'outdated';
      const isExplicitlyReady = hasAudioRef && !isOutdated && s.audioFileMissing !== true && (statusLower === 'ready' || statusLower === 'audio_ready') && s.audioGenerated !== false;
      const isFailed = failedStatuses.has(statusLower) || s.audioFileMissing === true || (s._failed === true && !isExplicitlyReady);
      if (!hasAudioRef || isOutdated || isFailed) {
        missingCount += 1;
      }
    }

    const epAudioClean = spokenCount > 0
      ? missingCount === 0
      : Boolean(ep.audioGenerated && !ep.audioOutdated && (ep.hasAudio || ep.fullAudioUrl));

    if (segments.some((s) => shouldSkipNonSpeechTts(s) && (
      Boolean(s.audioPath || s.audioUrl || s.audioFile) ||
      (s.ttsStatus !== 'skipped_non_speech' && !epAudioClean)
    ))) return false;

    const brokenScan = scanEpisodeBrokenSegments(ep);
    if (brokenScan.totalBrokenCount > 0) return false;

    if (spokenCount > 0) {
      return missingCount === 0;
    }
  }

  if (ep.audioOutdated) return false;
  if (ep.audioGenerated || ep.fullAudioUrl || ep.hasAudio) return true;
  return Boolean(completedTtsEpIds && typeof completedTtsEpIds.has === 'function' && completedTtsEpIds.has(ep.id));
}

export function resolveEpisodeBgmForPreset(ep, expectedPreset = null) {
  if (!ep) return null;
  const preset = expectedPreset ? String(expectedPreset).toLowerCase() : null;
  if (preset && ep.separationArtifacts && typeof ep.separationArtifacts === 'object') {
    const art = ep.separationArtifacts[preset];
    if (art && (art.bgmAudioUrl || art.cleanBgmPath)) {
      return {
        bgmAudioUrl: art.bgmAudioUrl || null,
        cleanBgmPath: art.cleanBgmPath || null,
        separationPreset: preset,
        cleanBgmMode: art.cleanBgmMode || ep.cleanBgmMode || null,
      };
    }
  }
  const activePreset = String(ep.separationPreset || 'turbo').toLowerCase();
  if (!preset || activePreset === preset) {
    const url = ep.bgmAudioUrl || ep.cleanBgmUrl || null;
    const pathVal = ep.cleanBgmPath || null;
    if (url || pathVal) {
      return {
        bgmAudioUrl: url,
        cleanBgmPath: pathVal,
        separationPreset: activePreset,
        cleanBgmMode: ep.cleanBgmMode || null,
      };
    }
  }
  return null;
}

export function getEpisodeMissingAudioCount(ep, { isAudioReady = null, epBrokenScan = null, segmentCount = null } = {}) {
  if (!ep) return 0;
  const ready = isAudioReady !== null ? Boolean(isAudioReady) : checkEpisodeHasAudioReady(ep);
  if (ready) return 0;

  if (isSummaryEpisode(ep)) {
    const stats = ep.summaryStats || {};
    const voiceBroken = epBrokenScan?.voiceBrokenCount ?? readStatVal(stats, 'vb', 'voiceBrokenCount');
    if (stats.vm !== undefined) {
      return Math.max(Number(stats.vm) || 0, voiceBroken);
    }
    if (voiceBroken > 0) return voiceBroken;
    return segmentCount ?? readStatVal(stats, 'sc', 'totalSpokenCount') ?? readStatVal(stats, 'n', 'segmentCount');
  }

  const segments = getStoredEpisodeSegments(ep);
  if (segments.length > 0) {
    const failedStatuses = new Set(['failed', 'error', 'tts_error', 'missing']);
    let missingCount = 0;
    for (const s of segments) {
      if (!s || typeof s !== 'object') continue;
      const skip = Boolean(
        s.skipTts === true ||
        s.skipTTS === true ||
        s.ttsStatus === 'skipped_non_speech' ||
        s.status === 'skipped_non_speech' ||
        s.ttsStatus === 'empty_text' ||
        shouldSkipNonSpeechTts(s)
      );
      if (skip) continue;
      const text = String(s.textKh || s.khmer || s.khmerText || s.khmerTranslatedText || s.text || '').trim();
      if (!text) continue;
      const hasAudioRef = Boolean(s.audioUrl || s.audioPath || s.audioFile);
      const statusLower = String(s.ttsStatus || s.status || '').trim().toLowerCase();
      const isOutdated = s.audioOutdated === true || statusLower === 'outdated';
      const isExplicitlyReady = hasAudioRef && !isOutdated && s.audioFileMissing !== true && (statusLower === 'ready' || statusLower === 'audio_ready') && s.audioGenerated !== false;
      const isFailed = failedStatuses.has(statusLower) || s.audioFileMissing === true || (s._failed === true && !isExplicitlyReady);
      if (!hasAudioRef || isOutdated || isFailed) {
        missingCount += 1;
      }
    }
    return Math.max(missingCount, epBrokenScan?.voiceBrokenCount || 0);
  }

  if (epBrokenScan?.voiceBrokenCount > 0) return epBrokenScan.voiceBrokenCount;
  return Number(segmentCount || 0);
}

export function checkEpisodeHasDemucsReady(ep, completedDemucsEpIds = null, demucsLiveStats = null, expectedPreset = null, expectedCleanBgmMode = null) {
  if (!ep) return false;
  const preset = expectedPreset ? String(expectedPreset).toLowerCase() : null;
  const desiredMode = (expectedCleanBgmMode && preset !== 'fight_sfx')
    ? String(expectedCleanBgmMode).toLowerCase()
    : null;
  if (demucsLiveStats && demucsLiveStats[ep.id]?.isDone) {
    const livePreset = demucsLiveStats[ep.id]?.separationPreset ? String(demucsLiveStats[ep.id].separationPreset).toLowerCase() : null;
    const liveMode = demucsLiveStats[ep.id]?.cleanBgmMode ? String(demucsLiveStats[ep.id].cleanBgmMode).toLowerCase() : null;
    if ((!preset || !livePreset || livePreset === preset) && (!desiredMode || !liveMode || liveMode === desiredMode)) {
      return true;
    }
  }
  if (ep.isDemucsDone === false && ep.hasDemucs === false) {
    return false;
  }
  if (preset) {
    const resolved = resolveEpisodeBgmForPreset(ep, preset);
    if (resolved) {
      if (!desiredMode) return true;
      const isSelectiveUrl = String(resolved.bgmAudioUrl || resolved.cleanBgmPath || '').includes('selective_clean_bgm.wav');
      const actualMode = String(resolved.cleanBgmMode || (isSelectiveUrl ? 'smart' : 'full')).toLowerCase();
      return actualMode === desiredMode;
    }
    const hasPresetInSummary =
      (Array.isArray(ep.separationPresetsReady) &&
        ep.separationPresetsReady.some((p) => String(p || '').toLowerCase() === preset)) ||
      ((ep.hasDemucs || ep.isDemucsDone) && String(ep.separationPreset || 'turbo').toLowerCase() === preset);
    if (hasPresetInSummary) {
      if (!desiredMode) return true;
      const summaryMode = String(ep.cleanBgmMode || 'full').toLowerCase();
      return summaryMode === desiredMode;
    }
    return false;
  }
  return Boolean(
    ep.bgmAudioUrl ||
    ep.cleanBgmPath ||
    ep.hasDemucs ||
    ep.isDemucsDone ||
    (Array.isArray(ep.separationPresetsReady) && ep.separationPresetsReady.length > 0) ||
    (completedDemucsEpIds && typeof completedDemucsEpIds.has === 'function' && completedDemucsEpIds.has(ep.id))
  );
}

/**
 * Lightweight audio check for Auto-Fit eligibility:
 * returns true if the episode has synthesized segment/master voice audio,
 * even when 1-2 individual clips are still flagged outdated/broken (matching Studio Auto-Fit behavior).
 */
export function checkEpisodeHasAnyVoiceAudio(ep) {
  if (!ep) return false;
  if (isSummaryEpisode(ep)) {
    return Boolean(readStatVal(ep.summaryStats, 'av', 'hasAnyVoiceAudio') || ep.audioGenerated || ep.fullAudioUrl || ep.hasAudio);
  }
  const segments = getStoredEpisodeSegments(ep);
  if (segments.some((s) => Boolean(s && (s.audioUrl || s.audioFile || s.audioPath)))) {
    return true;
  }
  return Boolean(ep.audioGenerated || ep.fullAudioUrl || ep.hasAudio);
}

export function checkEpisodeHasAutoFitReady(ep) {
  if (!ep) return false;
  if (ep.autoFitClearedForRerun === true) return false;
  if (isSummaryEpisode(ep)) {
    return Boolean(readStatVal(ep.summaryStats, 'af', 'autoFitReady'));
  }
  const segments = getStoredEpisodeSegments(ep);
  if (!segments || segments.length === 0) return false;
  if ((ep.autoFitVersion || ep.scriptData?.autoFitVersion) === 'decoded_slots_v1') return hasVerifiedVoicePlacement(ep);
  const isV3Fit = ep.autoFitVersion === 'v3_natural_ripple' || ep.scriptData?.autoFitVersion === 'v3_natural_ripple';
  if (isV3Fit && segments.some((s) => s && !s.muted && !s.isMuted && (s.autoFitStatus === 'too_long' || s.autoFitStatus === 'review'))) return false;
  if (isV3Fit) {
    const start = (s) => Number.isFinite(Number(s.audioStartSec)) ? Number(s.audioStartSec) : Number(s.startSec || 0);
    const spoken = segments.filter((s) => s && !s.muted && !s.isMuted && Boolean(s.audioUrl || s.audioFile || s.audioPath)).sort((a, b) => start(a) - start(b));
    if (spoken.some((s, i) => i + 1 < spoken.length && Math.round((Number(s.audioEndSec) || (start(s) + Number(s.finalAudioDuration ?? s.audioDurationSec ?? s.audioDuration ?? 0))) * 1000) > Math.round(start(spoken[i + 1]) * 1000))) return false;
  }
  // If episode was not yet fitted with the 2-Stage 1.50x + Smart Ripple VOICE 1 engine,
  // check for any trimmed clips, overruns, VOICE 2 staggers, or overlaps so Run 1-by-1 picks it up automatically.
  if (!isV3Fit) {
    const spoken = segments.filter((s) => s && !s.muted && !s.isMuted && Boolean(s.audioUrl || s.audioFile || s.audioPath));
    for (let i = 0; i < spoken.length; i++) {
      const s = spoken[i];
      if (s.audioTrimmed || s.userTrimmed || s.lipSyncStatus === 'LIP_SYNC_OVERFLOW' || s.audioOverrun) return false;
      if (typeof s.trackRow === 'number' && s.trackRow > 0) return false;
      if (i + 1 < spoken.length) {
        const curStart = Number.isFinite(Number(s.audioStartSec)) ? Number(s.audioStartSec) : Number(s.startSec || 0);
        const curDur = Number(s.finalAudioDuration ?? s.audioDurationSec ?? s.audioDuration ?? 0);
        const nextStart = Number.isFinite(Number(spoken[i + 1].audioStartSec)) ? Number(spoken[i + 1].audioStartSec) : Number(spoken[i + 1].startSec || 0);
        if (curDur > 0 && (curStart + curDur) > (nextStart - 0.035)) {
          return false;
        }
      }
    }
  }
  if (ep.autoFitted || ep.scriptData?.autoFitted) return true;
  const hasOverflow = segments.some((s) => Boolean(
    (s.overflowSec && s.overflowSec > 0.05) ||
    s.audioTrimmed ||
    s.userTrimmed ||
    s.lipSyncStatus === 'LIP_SYNC_OVERFLOW'
  ));
  return !hasOverflow && Boolean(ep.scriptData || ep.audioGenerated);
}

export function checkEpisodeHasCompactReady(ep) {
  if (!ep) return false;
  if (isSummaryEpisode(ep)) {
    return Boolean(readStatVal(ep.summaryStats, 'cm', 'compactReady'));
  }
  const segments = getStoredEpisodeSegments(ep);
  if (!Array.isArray(segments) || !segments.length) return false;
  const sourceOf = s => String(s.originalChineseText || s.chineseText || s.originalText || s.original || s.spokenAudioText || s.originalKhmerText || s.textKh || s.khmerTranslatedText || s.khmerText || s.khmer || '').trim();
  const translatable = segments.filter(s => sourceOf(s) && !s.userAdded);
  return translatable.length > 0 && translatable.every(s => {
    const text = String(s.textKh || s.khmerTranslatedText || s.khmerText || s.khmer || '');
    const source = sourceOf(s);
    const validationSource = /[\u3400-\u9fff]/u.test(source) ? source : '';
    return s.compactReviewVersion === 'v11_surgical_polish' && s.compactReviewedSource === source &&
      s.compactReviewedText === text.normalize('NFC').replace(/\s+/g, ' ').trim() &&
      Boolean(text.trim()) && validateKhmerAcknowledgment(text, validationSource, s).valid;
  });
}

export function getEpisodeSegmentCount(ep) {
  if (isSummaryEpisode(ep)) {
    return readStatVal(ep.summaryStats, 'n', 'segmentCount');
  }
  return getStoredEpisodeSegments(ep).length;
}

export function computeClampedStagePercent(completedCount = 0, totalCount = 0) {
  const safeTotal = Number(totalCount);
  if (!Number.isFinite(safeTotal) || safeTotal <= 0) {
    return 0;
  }
  const safeDone = Number(completedCount);
  if (!Number.isFinite(safeDone) || safeDone <= 0) {
    return 0;
  }
  const rawPct = Math.round((safeDone / safeTotal) * 100);
  return Math.min(100, Math.max(0, rawPct));
}

export function partitionSelectedEpisodesForTranslate(selectedEpisodes = []) {
  const safeSelected = Array.isArray(selectedEpisodes) ? selectedEpisodes : [];
  const unscriptedEpisodes = [];
  const scriptedEpisodes = [];

  for (const ep of safeSelected) {
    if (checkEpisodeHasScript(ep)) {
      scriptedEpisodes.push(ep);
    } else {
      unscriptedEpisodes.push(ep);
    }
  }

  return {
    unscriptedEpisodes,
    scriptedEpisodes,
  };
}

export function isJobCompletedSegmentsMissing(ep, activeJob) {
  return Boolean(
    activeJob &&
    activeJob.status === 'completed' &&
    !checkEpisodeHasScript(ep)
  );
}

export function computeSeriesTranslateSummary(episodes = [], jobsByEpisodeId = null) {
  const safeEpisodes = Array.isArray(episodes) ? episodes : [];
  const totalEpisodes = safeEpisodes.length;
  let completedCount = 0;
  let healthyScriptedCount = 0;
  let totalTextBrokenCount = 0;
  let unscriptedWithVideoCount = 0;
  let unsavedCompletedJobsCount = 0;

  for (const ep of safeEpisodes) {
    const hasScript = checkEpisodeHasScript(ep);
    if (hasScript) {
      completedCount += 1;
      const scan = getEpisodeBrokenSummary(ep);
      totalTextBrokenCount += scan.textBrokenCount;
      if (scan.textBrokenCount === 0) {
        healthyScriptedCount += 1;
      }
    } else {
      if (hasEpisodeVideo(ep)) {
        unscriptedWithVideoCount += 1;
      }
      const activeJob =
        jobsByEpisodeId && typeof jobsByEpisodeId.get === 'function'
          ? jobsByEpisodeId.get(ep?.id)
          : null;
      if (isJobCompletedSegmentsMissing(ep, activeJob)) {
        unsavedCompletedJobsCount += 1;
      }
    }
  }

  const remainingCount = Math.max(0, totalEpisodes - completedCount);
  const isTranslateAllDone =
    totalEpisodes > 0 &&
    healthyScriptedCount === totalEpisodes &&
    totalTextBrokenCount === 0;
  const translatePercent = computeClampedStagePercent(healthyScriptedCount, totalEpisodes);

  return {
    totalEpisodes,
    completedCount,
    healthyScriptedCount,
    totalTextBrokenCount,
    remainingCount,
    unscriptedCount: remainingCount,
    unscriptedWithVideoCount,
    unsavedCompletedJobsCount,
    isTranslateAllDone,
    translatePercent,
  };
}

export function formatQuotaDuration(totalSeconds = 0) {
  const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (sec <= 0) return 'Ready';
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function formatCompactTokenCount(tokens = 0) {
  const n = Math.max(0, Number(tokens) || 0);
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function formatQuotaMetricCount(value = 0) {
  const n = Math.max(0, Number(value) || 0);
  if (n >= 1000000) {
    const val = n % 1000000 === 0 ? String(n / 1000000) : (n / 1000000).toFixed(2).replace(/\.?0+$/, '');
    return `${val}M`;
  }
  if (n >= 1000) {
    const val = n % 1000 === 0 ? String(n / 1000) : (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${val}K`;
  }
  return String(Math.round(n));
}

export function getEffectiveModelMetrics(row, scopeMode = 'pool') {
  const bucket = (scopeMode === 'per_key' ? row?.perKey : row?.pool) || {};
  const rpmUsed = Math.max(0, Number(bucket.rpmUsed) || 0);
  const rpmLimit = Math.max(0, Number(bucket.rpmLimit) || 0);
  const tpmUsed = Math.max(0, Number(bucket.tpmUsed) || 0);
  const tpmLimit = Math.max(0, Number(bucket.tpmLimit) || 0);
  const rpdUsed = Math.max(0, Number(bucket.rpdUsed) || 0);
  const rpdLimit = Math.max(0, Number(bucket.rpdLimit) || 0);

  const calcPct = (used, limit) => {
    if (limit <= 0) return 0;
    return Math.min(100, Math.round((used / limit) * 100));
  };

  return {
    rpmUsed,
    rpmLimit,
    rpmPct: calcPct(rpmUsed, rpmLimit),
    tpmUsed,
    tpmLimit,
    tpmPct: calcPct(tpmUsed, tpmLimit),
    rpdUsed,
    rpdLimit,
    rpdPct: calcPct(rpdUsed, rpdLimit),
  };
}

export function getModelRateStatusMeta(row) {
  const status = row?.liveStatus || 'untested';
  if (status === 'ready') {
    return {
      label: row?.lastProbeCode === 200 ? '✓ 200 Ready' : '✓ Ready',
      color: '#34D399',
      bg: 'rgba(16, 185, 129, 0.14)',
      border: 'rgba(52, 211, 153, 0.35)',
    };
  }
  if (status === 'partial') {
    const ready = row?.readyKeysForModel ?? 0;
    const total = row?.totalActiveKeys ?? 0;
    return {
      label: total > 0 ? `${ready}/${total} Keys` : 'Partial Ready',
      color: '#38BDF8',
      bg: 'rgba(56, 189, 248, 0.14)',
      border: 'rgba(56, 189, 248, 0.35)',
    };
  }
  if (status === 'busy') {
    return {
      label: '⚠ 503 Busy',
      color: '#FBBF24',
      bg: 'rgba(251, 191, 36, 0.14)',
      border: 'rgba(251, 191, 36, 0.35)',
    };
  }
  if (status === 'timeout') {
    return {
      label: '⌛ Timeout',
      color: '#FBBF24',
      bg: 'rgba(251, 191, 36, 0.14)',
      border: 'rgba(251, 191, 36, 0.35)',
    };
  }
  if (status === 'rate_limited') {
    const cdSec = Number(row?.cooldownSec) || 0;
    return {
      label: cdSec > 0 ? `⏳ Wait ${formatQuotaDuration(cdSec)}` : '⏳ 429 Wait',
      color: '#FBBF24',
      bg: 'rgba(251, 191, 36, 0.14)',
      border: 'rgba(251, 191, 36, 0.35)',
    };
  }
  if (status === 'exhausted') {
    return {
      label: '🔴 429 Full',
      color: '#F87171',
      bg: 'rgba(248, 113, 113, 0.15)',
      border: 'rgba(248, 113, 113, 0.42)',
    };
  }
  if (status === 'deprecated') {
    return {
      label: 'Retired (404)',
      color: '#94A3B8',
      bg: 'rgba(148, 163, 184, 0.10)',
      border: 'rgba(148, 163, 184, 0.25)',
    };
  }
  if (status === 'zero_limit') {
    return {
      label: '0/0 Free Limit',
      color: '#64748B',
      bg: 'rgba(100, 116, 139, 0.10)',
      border: 'rgba(100, 116, 139, 0.25)',
    };
  }
  return {
    label: 'Standby',
    color: '#94A3B8',
    bg: 'rgba(148, 163, 184, 0.10)',
    border: 'rgba(148, 163, 184, 0.25)',
  };
}

export function getQuotaBarAccent(percent = 0, isExhausted = false) {
  if (isExhausted || percent >= 90) {
    return { bar: '#F87171', glow: 'rgba(248, 113, 113, 0.4)', text: '#FCA5A5' };
  }
  if (percent >= 65) {
    return { bar: '#FBBF24', glow: 'rgba(251, 191, 36, 0.35)', text: '#FDE68A' };
  }
  return { bar: '#34D399', glow: 'rgba(52, 211, 153, 0.35)', text: '#6EE7B7' };
}

export function applyElapsedCountdownToKeysHealth(keysHealth, nowMs = Date.now()) {
  if (!keysHealth || typeof keysHealth !== 'object') return null;
  const capturedAt = Number(keysHealth.timestamp) || nowMs;
  const elapsedSec = Math.max(0, Math.floor((nowMs - capturedAt) / 1000));
  const summary = keysHealth.quotaSummary || null;

  const adjustSummary = summary
    ? {
        ...summary,
        rpmResetsInSec: Math.max(0, (Number(summary.rpmResetsInSec) || 0) - elapsedSec),
        dailyResetsInSec: Math.max(0, (Number(summary.dailyResetsInSec) || 0) - elapsedSec),
      }
    : null;

  const adjustedKeys = Array.isArray(keysHealth.keys)
    ? keysHealth.keys.map((k) => {
        const nextCd = Math.max(0, (Number(k.cooldownSec) || 0) - elapsedSec);
        const nextRpmReset = Math.max(0, (Number(k.rpmResetsInSec) || 0) - elapsedSec);
        const recovered = k.status === 'rate_limited' && nextCd === 0;
        return {
          ...k,
          cooldownSec: nextCd,
          rpmResetsInSec: nextRpmReset,
          status: recovered ? 'ready' : k.status,
          badge: recovered
            ? `${k.rpmLimit || 15}/${k.rpmLimit || 15} RPM`
            : k.status === 'rate_limited' && nextCd > 0
              ? `Wait ${formatQuotaDuration(nextCd)}`
              : k.badge,
          isRateLimited: k.status === 'daily_exhausted' ? true : (k.isRateLimited && nextCd > 0),
        };
      })
    : [];

  const adjustedModels = Array.isArray(keysHealth.modelRateLimits)
    ? keysHealth.modelRateLimits.map((m) => {
        const nextCd = Math.max(0, (Number(m.cooldownSec) || 0) - elapsedSec);
        const modelRecovered = m.liveStatus === 'rate_limited' && nextCd === 0;
        return {
          ...m,
          cooldownSec: nextCd,
          liveStatus: modelRecovered
            ? (m.exhaustedDailyKeys > 0 ? 'partial' : 'ready')
            : m.liveStatus,
          readyKeysForModel: modelRecovered
            ? Math.max(0, (m.totalActiveKeys || 0) - (m.exhaustedDailyKeys || 0))
            : m.readyKeysForModel,
        };
      })
    : [];

  return {
    ...keysHealth,
    quotaSummary: adjustSummary,
    keys: adjustedKeys,
    modelRateLimits: adjustedModels,
  };
}

export function getActiveSeriesTranslateJobs(activeJobs = [], currentSeriesId = null) {
  if (!Array.isArray(activeJobs)) return [];
  return activeJobs.filter(
    (j) =>
      j &&
      j.mode !== 'repair_broken' &&
      j.config?.isRepairBroken !== true &&
      (!currentSeriesId || String(j.seriesId || '') === String(currentSeriesId)) &&
      (j.status === 'running' || j.status === 'queued')
  );
}

export function isTranslateQueueEnqueueBanner(message = '') {
  return typeof message === 'string' && /បានដាក់បញ្ចូល\s+(?:Re-)?Translate/.test(message);
}

/**
 * Resolves Scan Subtitle Only (.zh.srt) readiness & metadata from:
 * 1) Live session state (`liveScanEntry` from `useBatchScanSubtitleOnly`)
 * 2) Full episode payload (`ep.scanOnlySrt`)
 * 3) Summary episode payload (`ep.scanOnlySrtSummary` or `ep.summaryStats.scanSrtReady` / `scanSrtCueCount`)
 */
export function getEpisodeScanOnlyInfo(ep, liveScanEntry = null) {
  const pickPositiveNum = (...vals) => {
    for (const v of vals) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return 0;
  };
  const pickNullableNum = (...vals) => {
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return null;
  };

  if (liveScanEntry && typeof liveScanEntry === 'object') {
    const liveReady = Boolean(
      liveScanEntry.status === 'ready' ||
      liveScanEntry.ready === true ||
      Number(liveScanEntry.cueCount) > 0 ||
      liveScanEntry.fileName
    );
    if (liveReady) {
      return {
        ready: true,
        cueCount: pickPositiveNum(liveScanEntry.cueCount, liveScanEntry.cuesCount),
        durationSec: pickNullableNum(liveScanEntry.durationSec),
        scannedAt: liveScanEntry.scannedAt || null,
        fileName: liveScanEntry.fileName || null,
        mode: liveScanEntry.mode || null,
      };
    }
  }

  if (!ep || typeof ep !== 'object') {
    return { ready: false, cueCount: 0, durationSec: null, scannedAt: null, fileName: null, mode: null };
  }

  const direct = ep.scanOnlySrt && typeof ep.scanOnlySrt === 'object' ? ep.scanOnlySrt : null;
  if (direct && (direct.status === 'ready' || direct.ready === true || Number(direct.cueCount) > 0 || direct.fileName)) {
    return {
      ready: true,
      cueCount: pickPositiveNum(direct.cueCount, direct.cuesCount),
      durationSec: pickNullableNum(direct.durationSec),
      scannedAt: direct.scannedAt || null,
      fileName: direct.fileName || null,
      mode: direct.mode || null,
    };
  }

  const summaryObj = ep.scanOnlySrtSummary && typeof ep.scanOnlySrtSummary === 'object' ? ep.scanOnlySrtSummary : null;
  if (summaryObj && (summaryObj.status === 'ready' || summaryObj.ready === true || Number(summaryObj.cueCount) > 0 || summaryObj.fileName)) {
    return {
      ready: true,
      cueCount: pickPositiveNum(summaryObj.cueCount, summaryObj.cuesCount),
      durationSec: pickNullableNum(summaryObj.durationSec),
      scannedAt: summaryObj.scannedAt || null,
      fileName: summaryObj.fileName || null,
      mode: summaryObj.mode || null,
    };
  }

  const stats = ep.summaryStats && typeof ep.summaryStats === 'object' ? ep.summaryStats : null;
  if (stats && (Boolean(stats.scanSrtReady) || Number(stats.scanSrtCueCount) > 0)) {
    return {
      ready: true,
      cueCount: pickPositiveNum(stats.scanSrtCueCount),
      durationSec: pickNullableNum(stats.scanSrtDurationSec),
      scannedAt: stats.scanSrtScannedAt || null,
      fileName: stats.scanSrtFileName || null,
      mode: stats.scanSrtMode || null,
    };
  }

  return { ready: false, cueCount: 0, durationSec: null, scannedAt: null, fileName: null, mode: null };
}

export function hasEpisodeScanOnlySrt(ep, liveScanEntry = null) {
  return Boolean(getEpisodeScanOnlyInfo(ep, liveScanEntry).ready);
}

const CJK_CHAR_RE = /[\u3400-\u9fff]/u;

/**
 * Returns true when an episode can contribute Chinese-only subtitle cues to the
 * merged `.zh.srt` download — either via Scan Subtitle Only (`scanOnlySrt`) or
 * existing Chinese source text stored in `scriptData.segments` (or summary stats).
 */
export function hasEpisodeChineseSrtReady(ep, liveScanEntry = null) {
  if (hasEpisodeScanOnlySrt(ep, liveScanEntry)) return true;
  if (!ep || typeof ep !== 'object') return false;

  const stats = ep.summaryStats && typeof ep.summaryStats === 'object' ? ep.summaryStats : null;
  if (stats && stats.hasZhSrt !== undefined) {
    return Number(stats.hasZhSrt) > 0;
  }
  if (isSummaryEpisode(ep)) {
    return checkEpisodeHasScript(ep);
  }

  const segments = getStoredEpisodeSegments(ep);
  if (segments.length === 0) return false;
  return segments.some((seg) => {
    if (!seg || typeof seg !== 'object') return false;
    const raw =
      seg.originalChineseText ||
      seg.chineseText ||
      seg.textZh ||
      seg.originalText ||
      seg.original ||
      '';
    return CJK_CHAR_RE.test(String(raw));
  });
}
