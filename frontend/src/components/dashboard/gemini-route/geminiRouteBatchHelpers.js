import { resolveDefaultAspectRatio, sanitizeAspectRatio } from '../../../utils/projectStorage';
import {
  applyElapsedCountdownToKeysHealth,
} from '../geminiRouteHelpers';
import {
  computeUnifiedStageSummary,
  filterUnifiedVisibleEpisodes,
} from '../../../features/gemini-route/utils/batchStageSelection';

/**
 * Supported Genre Options & Batch Direction (canonical from dramaGenrePresets.js)
 * - 🎭 កំប្លែង / គ្រួសារ
 * - បកប្រែឃ្លាខ្លីណែន ត្រូវចังหวាក់មាត់ 100% (<= 5.5 ព្យាង្គ/វិនាទី ដោយអត្ថន័យពេញ)
 */

export const EMPTY_EPISODES = [];
export const EMPTY_SERIES_BATCH_BUCKET = Object.freeze({});
export const EMPTY_SCOPED_ID_SET = new Set();
export const EMPTY_SCOPED_LIST = [];
export const EMPTY_SCOPED_MAP = {};

export const KEY_THEMES = {
  1: { color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.12)', border: 'rgba(56, 189, 248, 0.3)', dot: '#38bdf8' },
  2: { color: '#34d399', bg: 'rgba(52, 211, 153, 0.12)', border: 'rgba(52, 211, 153, 0.3)', dot: '#34d399' },
  3: { color: '#818cf8', bg: 'rgba(129, 140, 248, 0.12)', border: 'rgba(129, 140, 248, 0.3)', dot: '#818cf8' },
  4: { color: '#FF8577', bg: 'rgba(255, 133, 119, 0.12)', border: 'rgba(255, 133, 119, 0.3)', dot: '#FF8577' },
  5: { color: '#fbbf24', bg: 'rgba(251, 191, 36, 0.12)', border: 'rgba(251, 191, 36, 0.3)', dot: '#fbbf24' },
  6: { color: '#e879f9', bg: 'rgba(232, 121, 249, 0.12)', border: 'rgba(232, 121, 249, 0.3)', dot: '#e879f9' },
};

export const SERIES_SCOPED_BATCH_DEFAULTS = Object.freeze({
  isStartingBatch: false,
  batchError: null,
  batchSuccess: null,
  batchInfo: null,
  rescanningEpisodeIds: EMPTY_SCOPED_ID_SET,
  isGeneratingBatchTTS: false,
  activeTtsEpisodeId: null,
  activeTtsEpisodeIds: EMPTY_SCOPED_ID_SET,
  ttsCurrentEpTitle: '',
  ttsProgressPercent: 0,
  ttsLiveStats: EMPTY_SCOPED_MAP,
  completedTtsEpIds: EMPTY_SCOPED_ID_SET,
  completedDemucsEpIds: EMPTY_SCOPED_ID_SET,
  isSeparatingBatchDemucs: false,
  activeDemucsEpisodeId: null,
  activeDemucsEpisodeIds: EMPTY_SCOPED_ID_SET,
  demucsLiveStats: EMPTY_SCOPED_MAP,
  demucsCurrentEpTitle: '',
  demucsProgressPercent: 0,
  isRepairingBroken: false,
  trackedRepairJobIds: EMPTY_SCOPED_LIST,
  repairProgressSummary: null,
  runningPipelineEpIds: EMPTY_SCOPED_ID_SET,
});

const ZERO_GEMINI_SOURCES = new Set(['chatgpt_srt_bridge', 'imported_khmer_subtitles', 'khmer_direct']);

export function firstTruthy(...values) {
  for (const v of values) {
    if (v) return v;
  }
  return null;
}

export function readSavedLocalOption(storageKey, allowedValues, fallback) {
  if (typeof window === 'undefined') return fallback;
  try {
    const saved = window.localStorage?.getItem(storageKey);
    return allowedValues.includes(saved) ? saved : fallback;
  } catch (err) {
    console.warn(`[GeminiRoute] localStorage read notice (${storageKey}):`, err?.message || err);
    return fallback;
  }
}

export function writeSavedLocalOption(storageKey, value) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage?.setItem(storageKey, value);
  } catch (err) {
    console.warn(`[GeminiRoute] localStorage write notice (${storageKey}):`, err?.message || err);
  }
}

export function buildJobsByEpisodeMap(activeJobs, currentSeriesId) {
  const map = new Map();
  const sorted = [...(activeJobs || [])].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  for (const job of sorted) {
    if (currentSeriesId && String(job.seriesId || '') !== String(currentSeriesId)) continue;
    if (job.episodeId && !map.has(job.episodeId)) {
      map.set(job.episodeId, job);
    }
  }
  return map;
}

export function filterActiveSeriesRepairJobs(activeJobs, currentSeriesId) {
  return (activeJobs || []).filter((j) => {
    if (!j) return false;
    const isRepair = j.mode === 'repair_broken' || j.config?.isRepairBroken === true;
    const isActive = j.status === 'running' || j.status === 'queued';
    const matchesSeries = !currentSeriesId || String(j.seriesId || '') === String(currentSeriesId);
    return isRepair && isActive && matchesSeries;
  });
}

export function resolveEffectivePipelineMode(pipelineMode, dubbingMode) {
  if (dubbingMode === 'recap') return 'recap';
  if (pipelineMode === 'ocr_only') return 'dialogue';
  return pipelineMode === 'fast_ocr' ? 'fast_ocr' : 'dialogue';
}

export function buildGenerationJobPayload({
  ep,
  seriesId,
  pipelineMode,
  dubbingMode,
  recapStyle,
  customDirection,
  dramaGenre,
  narratorGender,
  translationProvider,
  seriesGlossary,
  apiKey,
  force = false,
}) {
  const rawVideoRef = firstTruthy(ep.video?.videoPath, ep.video?.videoId, ep.videoFile, ep.sourceVideoPath);
  const isOcrOnlyMode = pipelineMode === 'ocr_only';
  const effectiveMode = resolveEffectivePipelineMode(pipelineMode, dubbingMode);
  return {
    videoId: rawVideoRef,
    videoPath: firstTruthy(ep.video?.videoPath, ep.sourceVideoPath),
    seriesId,
    episodeId: ep.id,
    mode: effectiveMode,
    dubbingMode,
    generationMode: pipelineMode,
    ocrOnly: isOcrOnlyMode,
    recapStyle,
    customPrompt: customDirection,
    force: force === true,
    confirmed: force === true,
    genre: dramaGenre,
    narratorGender,
    translationProvider,
    seriesGlossary,
    apiKey: apiKey || undefined,
  };
}

function isDuplicateActiveJobReason(reason) {
  const msgs = [reason?.message, reason?.response?.data?.error, reason?.data?.error];
  return msgs.some((m) => String(m || '').includes('Duplicate Active Job'));
}

function extractFailureReason(settlement) {
  if (settlement.status === 'rejected') {
    if (settlement.reason?.data?.alreadyCompleted || isDuplicateActiveJobReason(settlement.reason)) return null;
    return settlement.reason?.message || 'Request failed';
  }
  if (!settlement.value?.success && !settlement.value?.alreadyCompleted) {
    return settlement.value?.error || 'Request failed';
  }
  return null;
}

export function summarizeBatchTranslateSettlement(results, { skippedActiveCount = 0, skippedScriptedCount = 0, force = false }) {
  const successfulResults = results
    .filter((r) => r.status === 'fulfilled' && r.value?.success)
    .map((r) => r.value);
  const successful = successfulResults.length;
  const queuedCount = successfulResults.filter((v) => v?.status === 'queued').length;
  const runningCount = Math.max(0, successful - queuedCount);
  const alreadyDone = results.filter(
    (r) => (r.status === 'fulfilled' && r.value?.alreadyCompleted) || (r.status === 'rejected' && r.reason?.data?.alreadyCompleted)
  ).length;
  const duplicateRaceCount = results.filter((r) => r.status === 'rejected' && isDuplicateActiveJobReason(r.reason)).length;
  const failedReasons = results.map(extractFailureReason).filter(Boolean);
  const totalSkipped = skippedScriptedCount + alreadyDone;
  const totalSkippedActive = skippedActiveCount + duplicateRaceCount;

  if (successful === 0 && totalSkipped > 0 && failedReasons.length === 0) {
    return { info: 'ភាគដែលរើសទាំងអស់មាន Script រួចរាល់ហើយ — បើចង់ធ្វើឡើងវិញ សូមប្រើ Re-Translate', success: null, error: null };
  }
  if (successful === 0 && failedReasons.length > 0) {
    return {
      error: `❌ ការចាប់ផ្ដើម Translate បរាជ័យ (${failedReasons.length} ភាគ): ${failedReasons[0]}`,
      info: skippedScriptedCount > 0 ? `រំលង ${skippedScriptedCount} ភាគ (មាន Script រួចរាល់)` : null,
      success: null,
    };
  }
  const queueNote = queuedCount > 0 ? ` (ដំណើរការ ${runningCount} + រង់ចាំក្នុង Queue ${queuedCount})` : '';
  const skipNote = totalSkipped > 0 ? ` • រំលង ${totalSkipped} ភាគ (មាន Script រួចរាល់)` : '';
  const activeSkipNote = totalSkippedActive > 0 ? ` • រំលង ${totalSkippedActive} ភាគដែលកំពុងដំណើរការស្រាប់` : '';
  return {
    success: `🎉 បានដាក់បញ្ចូល ${force ? 'Re-Translate' : 'Translate'} ចំនួន ${successful} ភាគ${queueNote}${skipNote}${activeSkipNote}!`,
    error: failedReasons.length > 0 ? `⚠️ មាន ${failedReasons.length} ភាគមិនអាចចាប់ផ្ដើមបាន: ${failedReasons[0]}` : null,
    info: null,
  };
}

function isTextOnlyRepairJob(job, fr) {
  const cfg = job.config || {};
  return fr.repairScope === 'text_only' || cfg.repairScope === 'text_only' || cfg.skipTts === true;
}

function isQuotaRepairOutcome(job, fr) {
  if (fr.reason === 'quota') return true;
  return /quota|429/i.test(String(firstTruthy(fr.message, job.error) || ''));
}

export function summarizeRepairJobOutcomes(jobSnapshots) {
  const summary = {
    totalFixed: 0,
    totalRemaining: 0,
    anyQuota: false,
    firstError: null,
    allTextOnly: jobSnapshots.length > 0,
  };

  for (const job of jobSnapshots) {
    const fr = job.finalResult || {};
    if (!isTextOnlyRepairJob(job, fr)) summary.allTextOnly = false;
    summary.totalFixed += Number(fr.fixedCount || 0);
    summary.totalRemaining += Number(firstTruthy(fr.remainingCount, fr.remainingBroken) || 0);
    if (isQuotaRepairOutcome(job, fr)) summary.anyQuota = true;
    if (job.status === 'failed' && !summary.firstError) {
      summary.firstError = firstTruthy(job.error, fr.message) || 'ការជួសជុលឃ្លាខូចបរាជ័យ';
    }
  }
  return summary;
}

function hasPopulatedObject(obj) {
  return Boolean(obj && typeof obj === 'object' && Object.keys(obj).length > 0);
}

function pickSpeakerRegistrySource(ep, serverEp, activeSeries) {
  const localUpdatedAt = Number((ep && ep.scriptData && ep.scriptData.updatedAt) || 0);
  const serverUpdatedAt = Number((serverEp && serverEp.scriptData && serverEp.scriptData.updatedAt) || 0);
  if (serverUpdatedAt >= localUpdatedAt && hasPopulatedObject(serverEp && serverEp.speakerRegistry)) {
    return serverEp.speakerRegistry;
  }
  if (hasPopulatedObject(ep && ep.speakerRegistry)) return ep.speakerRegistry;
  return (activeSeries && activeSeries.glossary && activeSeries.glossary.characters) || {};
}

function isGenericSpeakerName(name) {
  if (!name || name === 'តួអង្គ') return true;
  return String(name).toLowerCase() === 'speaker';
}

export function buildEpisodeSpeakerVoiceMap(ep, serverEp, activeSeries) {
  const speakerMap = {};
  const regSource = pickSpeakerRegistrySource(ep, serverEp, activeSeries);
  const sorted = Object.values(regSource).sort((a, b) => (a.lineCount || 0) - (b.lineCount || 0));

  for (const spk of sorted) {
    if (!spk || !spk.voiceId) continue;
    const key = firstTruthy(spk.id, spk.speakerId, spk.name);
    if (key) speakerMap[key] = spk.voiceId;
    if (!isGenericSpeakerName(spk.name)) speakerMap[spk.name] = spk.voiceId;
  }
  return speakerMap;
}

export function isEpisodeZeroGeminiTts(ep, serverEp, segs) {
  const epTransSrc = String(
    firstTruthy(
      serverEp?.translationSource,
      serverEp?.scriptData?.translationSource,
      ep?.translationSource,
      ep?.scriptData?.translationSource
    ) || ''
  ).trim().toLowerCase();
  if (ZERO_GEMINI_SOURCES.has(epTransSrc)) return true;
  if (!Array.isArray(segs) || segs.length === 0) return false;
  return segs.every((s) => ZERO_GEMINI_SOURCES.has(String(firstTruthy(s?.translationSource, s?.source) || '').trim().toLowerCase()));
}

function extractVideoDimensions(episode) {
  if (!episode) return { width: 0, height: 0 };
  const meta = episode.metadata || {};
  const video = episode.video || {};
  return {
    width: Number(firstTruthy(meta.width, video.width)) || 0,
    height: Number(firstTruthy(meta.height, video.height)) || 0,
  };
}

export function resolveStep4AspectRatio(selectedEpisodesForExport, activeEpisode, currentAspectRatio, voiceSettings) {
  const targetEp = firstTruthy(selectedEpisodesForExport[0], activeEpisode);
  const { width, height } = extractVideoDimensions(targetEp);
  const explicitRatio = sanitizeAspectRatio(currentAspectRatio);
  const settingsRatio = sanitizeAspectRatio(voiceSettings && voiceSettings.aspectRatio);
  return firstTruthy(explicitRatio, settingsRatio, resolveDefaultAspectRatio(width, height)) || '16:9';
}

export function computeStageSummary(episodes, cardStageView, stageCtxOrPredicate) {
  if (typeof stageCtxOrPredicate === 'function') {
    const ctx = {
      isEpisodeFullyDone: (ep) => Boolean(stageCtxOrPredicate(ep, 'all')),
    };
    if (cardStageView === 'all') {
      return computeUnifiedStageSummary(episodes, 'all', ctx);
    }
    const safeEpisodes = Array.isArray(episodes) ? episodes : [];
    const allIds = [];
    const doneIds = [];
    const todoIds = [];
    const ocrReadyIds = [];
    for (const ep of safeEpisodes) {
      if (!ep || ep.id === undefined || ep.id === null) continue;
      allIds.push(ep.id);
      if (cardStageView === 'translate') {
        const sub = computeUnifiedStageSummary([ep], 'translate');
        if (sub.done > 0) doneIds.push(ep.id);
        else if (sub.ocrReady > 0) ocrReadyIds.push(ep.id);
        else todoIds.push(ep.id);
      } else if (stageCtxOrPredicate(ep, cardStageView)) {
        doneIds.push(ep.id);
      } else {
        todoIds.push(ep.id);
      }
    }
    return {
      stageKey: cardStageView,
      total: allIds.length,
      done: doneIds.length,
      ocrReady: ocrReadyIds.length,
      todo: todoIds.length,
      allIds,
      doneIds,
      todoIds,
      ocrReadyIds,
    };
  }
  return computeUnifiedStageSummary(episodes, cardStageView, stageCtxOrPredicate || {});
}

export function filterVisibleEpisodeEntries(
  episodes,
  { cardStageView, stageStatusFilter, episodeFilterMode, stageCtx, isEpisodeDoneForStage, isEpisodeFullyDone }
) {
  if (stageCtx) {
    return filterUnifiedVisibleEpisodes(episodes, {
      stageKey: cardStageView,
      statusFilter: stageStatusFilter,
      episodeFilterMode,
      ctx: stageCtx,
    });
  }
  const allEntries = episodes.map((ep, origIdx) => ({ ep, origIdx }));
  if (cardStageView !== 'all') {
    if (stageStatusFilter === 'todo') return allEntries.filter(({ ep }) => !isEpisodeDoneForStage(ep, cardStageView));
    if (stageStatusFilter === 'done') return allEntries.filter(({ ep }) => isEpisodeDoneForStage(ep, cardStageView));
    return filterUnifiedVisibleEpisodes(episodes, {
      stageKey: cardStageView,
      statusFilter: stageStatusFilter,
      episodeFilterMode,
      ctx: { isEpisodeFullyDone },
    });
  }
  if (stageStatusFilter === 'done') return allEntries.filter(({ ep }) => isEpisodeFullyDone(ep));
  if (stageStatusFilter === 'todo' || episodeFilterMode === 'incomplete') {
    return allEntries.filter(({ ep }) => !isEpisodeFullyDone(ep));
  }
  return allEntries;
}

const HEADER_PILL_PALETTES = {
  none: { pillColor: '#F87171', pillBg: 'rgba(248, 113, 113, 0.10)', pillBorder: 'rgba(248, 113, 113, 0.30)' },
  all: { pillColor: '#34D399', pillBg: 'rgba(52, 211, 153, 0.10)', pillBorder: 'rgba(52, 211, 153, 0.28)' },
  partial: { pillColor: '#FBBF24', pillBg: 'rgba(251, 191, 36, 0.10)', pillBorder: 'rgba(251, 191, 36, 0.30)' },
};

function firstDefined(...values) {
  for (const val of values) {
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

function readQuotaTotals(liveView, fallbackTotal) {
  const summary = (liveView && liveView.quotaSummary) || {};
  const settings = (liveView && liveView.settings) || {};
  const keys = Array.isArray(liveView && liveView.keys) ? liveView.keys : [];
  const totalKeys = firstDefined(summary.totalKeys, liveView && liveView.totalKeys, fallbackTotal(keys));
  const readyKeys = firstDefined(summary.readyKeys, liveView && liveView.activeCount, totalKeys);
  return { summary, settings, keys, totalKeys, readyKeys };
}

export function computeHeaderQuotaBadge(keysHealth, quotaNowMs) {
  const hdrView = applyElapsedCountdownToKeysHealth(keysHealth, quotaNowMs);
  const { settings, keys, totalKeys, readyKeys } = readQuotaTotals(hdrView, (list) => list.length || 6);
  const perKeyLimit = settings.dailyRpdPerKey || 500;
  const exhaustedCount = keys.filter((k) => (k.todayRequests || 0) >= perKeyLimit).length;
  const hdrReady = Math.max(0, Math.min(readyKeys, totalKeys - exhaustedCount));
  const hdrRpmReady = hdrReady * (settings.rpmPerKey || 15);
  const allReady = hdrReady === totalKeys && totalKeys > 0;
  const paletteKey = hdrReady === 0 && totalKeys > 0 ? 'none' : (allReady ? 'all' : 'partial');
  const exhaustedNote = exhaustedCount > 0 ? ` • ⚠️ ${exhaustedCount} អស់ Quota` : '';
  const pillLabel =
    totalKeys <= 0
      ? 'No Keys Configured'
      : (allReady
        ? `${hdrReady}/${totalKeys} Keys Ready (${hdrRpmReady} RPM Pool)`
        : `${hdrReady}/${totalKeys} Keys Ready (${hdrRpmReady} RPM)${exhaustedNote}`);
  return { ...HEADER_PILL_PALETTES[paletteKey], pillLabel };
}

const USABLE_MODEL_STATUSES = new Set(['ready', 'partial', 'untested']);

function findBestBackupModel(cascadeRows, preferredModel) {
  const readyBackup = cascadeRows.find((m) => m.id !== preferredModel && m.liveStatus === 'ready');
  if (readyBackup) return readyBackup;
  const firstId = cascadeRows[0] ? cascadeRows[0].id : null;
  return cascadeRows.find(
    (m) => m.id !== preferredModel && m.liveStatus === 'partial' && (preferredModel !== 'auto' || m.id !== firstId)
  ) || null;
}

export function computeQuotaWarningBanner(keysHealth, quotaNowMs) {
  const liveView = applyElapsedCountdownToKeysHealth(keysHealth, quotaNowMs);
  const { summary, settings, totalKeys, readyKeys } = readQuotaTotals(liveView, () => 0);
  if (totalKeys <= 0 || readyKeys > 0) return null;

  const preferredModel = settings.preferredModel || 'auto';
  const rawModels = Array.isArray(liveView && liveView.modelRateLimits) ? liveView.modelRateLimits : [];
  const cascadeRows = rawModels.filter((m) => m.usableInDubbing);
  const fallbackReady = cascadeRows.filter((m) => USABLE_MODEL_STATUSES.has(m.liveStatus)).length;
  const readyModelsCount = firstDefined(summary.readyCascadeModelsCount, fallbackReady);
  const totalModelsCount = firstDefined(summary.totalCascadeModelsCount, cascadeRows.length || 10);
  const bestBackup = findBestBackupModel(cascadeRows, preferredModel);
  return { totalKeys, preferredModel, readyModelsCount, totalModelsCount, bestBackup };
}
