import { useState } from 'react';
import {
  startGenerationJob,
  startRepairBrokenJobApi,
  translateOcrEpisodeApi,
} from '../../../services/api';
import {
  checkEpisodeHasScript,
  getEpisodeBrokenSummary,
  getEpisodesBrokenSummary,
  isEpisodeOcrOnlyPending,
  partitionSelectedEpisodesForTranslate,
} from '../geminiRouteHelpers';
import {
  firstTruthy,
  buildGenerationJobPayload,
  summarizeBatchTranslateSettlement,
} from './geminiRouteBatchHelpers';
import { hydrateModalEpisodeIfSummary } from './geminiRouteApiHelpers';
import { useBatchSubtitleImport } from './useBatchSubtitleImport';

function buildReTranslateDialogConfig(targetEpisodes, pipelineMode, dubbingMode) {
  const modeStr =
    pipelineMode === 'ocr_only'
      ? '📄 Subtitle ចិន (.SRT Only · Skip Translate)'
      : (pipelineMode === 'fast_ocr' ? '⚡ Fast OCR' : '🎯 10-Step Full (OCR+ASR+ប្រែខ្មែរ)');
  const dubStr = dubbingMode === 'recap' ? 'Mode B: សម្រាយរឿង' : 'Mode A: សន្ទនាតួអង្គ';
  const modeLabel = `${modeStr} • ${dubStr}`;
  return {
    variant: 'warning',
    badge: 'FORCE RE-RUN',
    title: 'បញ្ជាក់ការ Re-Translate ឡើងវិញ',
    subtitle: `សម្រាប់ ${targetEpisodes.length} ភាគ • ${modeLabel}`,
    chips: targetEpisodes.map((e) => `EP${e.episodeNumber || e.id}`),
    bullets: [
      `នឹងដំណើរការ FULL Pipeline ឡើងវិញពីដើម (OCR + ASR + Gemini) តាម (${modeLabel})។`,
      'នឹងប្រើប្រាស់ Quota របស់ Gemini API Keys (Key Pool)។',
      'ប្រព័ន្ធនឹងធ្វើ Auto-Backup Script ចាស់ទុកជាមុនសិន រួចទើបសរសេរជាន់លើ Script បច្ចុប្បន្ន (Overwrite) ពេល Job នីមួយៗបញ្ចប់។',
    ],
    question: 'តើអ្នកប្រាកដជាចង់បន្ត Re-Translate មែនទេ?',
    confirmLabel: `Re-Translate (${targetEpisodes.length} ភាគ)`,
    cancelLabel: 'បោះបង់',
  };
}

function buildRepairConfirmDialogConfig(targetEps, textOnly, summary) {
  const n1 = summary.textBrokenCount;
  const n2 = textOnly ? 0 : summary.voiceBrokenCount;
  const targetCount = textOnly ? n1 : summary.totalBrokenCount;
  return {
    variant: 'repair',
    badge: `REPAIR • ${targetCount} ឃ្លា`,
    title: textOnly ? 'បញ្ជាក់ការជួសជុលអត្ថបទខូច (Text Only)' : 'បញ្ជាក់ការជួសជុលឃ្លាខូច & Generate ឡើងវិញ',
    subtitle: textOnly
      ? `អត្ថបទខូច: ${n1} ឃ្លា (${targetEps.length} ភាគ) • មិនរត់ OCR / មិន Generate TTS`
      : `អត្ថបទខូច: ${n1} ឃ្លា • សំឡេងខ្វះ: ${n2} ឃ្លា (${targetEps.length} ភាគ)`,
    chips: targetEps.map((e) => `EP${e.episodeNumber || e.id}`),
    bullets: textOnly
      ? [
          'ជួសជុលតែឃ្លាអក្សរខូចប៉ុណ្ណោះ (រក្សាឃ្លាល្អដដែល មិនបកប្រែឡើងវិញ មិនរត់ OCR និងមិន Generate TTS)។',
          'ប្រសិនបើ Quota អស់កណ្តាលទី ប្រព័ន្ធនឹងរក្សាទុកលទ្ធផលដែលកែរួច ហើយរាយការណ៍ដើម្បីចុចបន្ត។',
        ]
      : [
          'នឹងបកប្រែ & បង្កើតសំឡេងតែលើឃ្លាដែលខូចប៉ុណ្ណោះ (មិនប៉ះពាល់ឃ្លាដែលល្អរួចស្រាប់ទេ)។',
          'ប្រសិនបើ Gemini Quota អស់កណ្តាលទី ប្រព័ន្ធនឹងរក្សាទុកលទ្ធផលដែលកែរួច ហើយរាយការណ៍ដើម្បីចុចបន្ត។',
        ],
    question: 'តើអ្នកចង់ចាប់ផ្ដើមជួសជុលឃ្លាខូចទាំងនេះឥឡូវនេះទេ?',
    confirmLabel: `🔧 ជួសជុល (${targetCount} ឃ្លា)`,
    cancelLabel: 'បោះបង់',
  };
}

function collectRepairJobIds(res) {
  const enqueuedJobs = Array.isArray(res && res.jobs) ? res.jobs : [];
  const conflictJobs = Array.isArray(res && res.conflicts) ? res.conflicts : [];
  const allJobIds = [
    ...enqueuedJobs.map((j) => j.jobId || j.id).filter(Boolean),
    ...conflictJobs.map((c) => c.existingJobId).filter(Boolean),
  ];
  return { enqueuedCount: enqueuedJobs.length, allJobIds };
}

// Pre-filter active jobs when force: false to prevent 409 DUPLICATE_ACTIVE_JOB
function filterIdleEpisodesForTranslate(episodesToTranslate, jobsByEpisodeId, force) {
  if (force) return { episodesToProcess: episodesToTranslate, skippedActiveCount: 0 };
  let skippedActiveCount = 0;
  const episodesToProcess = episodesToTranslate.filter((ep) => {
    const activeJob = jobsByEpisodeId.get(ep.id);
    const isBusy = activeJob && (activeJob.status === 'running' || activeJob.status === 'queued');
    if (isBusy) {
      skippedActiveCount += 1;
      return false;
    }
    return true;
  });
  return { episodesToProcess, skippedActiveCount };
}

function selectBrokenEpisodesForRepair(candidateEps, textOnly) {
  return candidateEps.filter((ep) => {
    if (isEpisodeOcrOnlyPending(ep)) return false;
    const scan = getEpisodeBrokenSummary(ep);
    const count = textOnly ? (scan && scan.textBrokenCount) : (scan && scan.totalBrokenCount);
    return Number(count || 0) > 0;
  });
}

function formatRepairRunningBanner(jobCount, summary, textOnly) {
  const n1 = summary.textBrokenCount;
  if (textOnly) return `🔧 កំពុងជួសជុលអត្ថបទខូច ${jobCount} ភាគ (${n1} ឃ្លា)...`;
  return `🔧 កំពុងជួសជុលឃ្លាខូច ${jobCount} ភាគ (អត្ថបទខូច: ${n1} ឃ្លា • សំឡេងខ្វះ: ${summary.voiceBrokenCount} ឃ្លា)...`;
}

function resolveRepairCandidates(episodesOverride, selectedTargetEpisodes, episodes) {
  if (Array.isArray(episodesOverride) && episodesOverride.length > 0) return episodesOverride;
  return selectedTargetEpisodes.length > 0 ? selectedTargetEpisodes : episodes;
}

export function useBatchTranslateAndRepair({
  episodes,
  activeSeries,
  activeEpisode,
  currentSeriesId,
  episodeId,
  apiKey,
  setup,
  queueView,
  batchFields,
  batchSetters,
  openStudioDialog,
  onPatchEpisode,
  refreshSeriesIfOriginActive,
  refreshEpisodeIfOriginActive,
}) {
  const {
    pipelineMode,
    dubbingMode,
    recapStyle,
    dramaGenre,
    narratorGender,
    translationProvider,
    customDirection,
  } = setup;
  const {
    jobsByEpisodeId,
    hasActiveTranslateQueue,
    selectedEpIds,
    setSelectedEpIds,
    selectedTargetEpisodes,
    stepConcurrencies,
  } = queueView;
  const { isStartingBatch } = batchFields;
  const {
    setIsStartingBatch,
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
    setIsRepairingBroken,
    setTrackedRepairJobIds,
    setRepairProgressSummary,
  } = batchSetters;

  const [translatingOcrEpId, setTranslatingOcrEpId] = useState(null);

  const subtitleImport = useBatchSubtitleImport({
    episodes,
    activeEpisode,
    currentSeriesId,
    episodeId,
    selectedEpIds,
    narratorGender,
    translationProvider,
    setBatchError,
    setBatchSuccess,
    onPatchEpisode,
    refreshSeriesIfOriginActive,
    refreshEpisodeIfOriginActive,
  });

  const buildPayload = (ep, targetSeriesId, force, pipelineModeOverride = null) =>
    buildGenerationJobPayload({
      ep,
      seriesId: targetSeriesId,
      pipelineMode: pipelineModeOverride || pipelineMode,
      dubbingMode,
      recapStyle,
      customDirection,
      dramaGenre,
      narratorGender,
      translationProvider,
      seriesGlossary: activeSeries && activeSeries.glossary,
      apiKey,
      force,
    });

  const handleRetryEpisode = async (ep) => {
    try {
      setBatchError(null);
      const targetSeriesId = currentSeriesId || 'drama_project';
      const hydratedEp = await hydrateModalEpisodeIfSummary(targetSeriesId, ep, { needVideo: true });
      await startGenerationJob({
        ...buildPayload(hydratedEp, targetSeriesId, true),
        generationMode: pipelineMode,
        customPrompt: customDirection,
        genre: dramaGenre,
      });
    } catch (err) {
      setBatchError(err.message || 'ការ Retry បរាជ័យ');
    }
  };

  const executeBatchTranslateEnqueue = async (
    episodesToTranslate,
    { force = false, skippedScriptedCount = 0, pipelineModeOverride = null } = {}
  ) => {
    try {
      setIsStartingBatch(true);
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo(null);

      const { episodesToProcess, skippedActiveCount } = filterIdleEpisodesForTranslate(
        episodesToTranslate,
        jobsByEpisodeId,
        force
      );
      if (episodesToProcess.length === 0 && skippedActiveCount > 0) {
        setBatchInfo(`គ្រប់ ${skippedActiveCount} ភាគកំពុងដំណើរការ Translate ក្នុង Queue ស្រាប់ហើយ (រំលងស្វ័យប្រវត្តិ)`);
        return;
      }

      const batchTargetSeriesId = currentSeriesId || 'drama_project';
      const translateConcurrency = Number(stepConcurrencies?.translate) || 1;
      if (typeof fetch === 'function') {
        await fetch('/api/jobs/concurrency', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ maxConcurrency: translateConcurrency }),
        }).catch(() => {});
      }
      const results = await Promise.allSettled(
        episodesToProcess.map(async (rawEp) => {
          const ep = await hydrateModalEpisodeIfSummary(batchTargetSeriesId, rawEp, { needVideo: true });
          return startGenerationJob(buildPayload(ep, batchTargetSeriesId, force, pipelineModeOverride));
        })
      );

      const summary = summarizeBatchTranslateSettlement(results, { skippedActiveCount, skippedScriptedCount, force });
      if (summary.info) setBatchInfo(summary.info);
      if (summary.success) setBatchSuccess(summary.success);
      if (summary.error) setBatchError(summary.error);
      await refreshSeriesIfOriginActive(currentSeriesId);
    } catch (err) {
      console.error(err);
      const isDuplicate = String((err && err.message) || '').includes('Duplicate Active Job');
      if (isDuplicate) setBatchInfo('ℹ️ ភាគនេះកំពុងដំណើរការក្នុង Queue ស្រាប់ហើយ');
      else setBatchError(err.message || 'ការចាប់ផ្ដើម Translate បរាជ័យ');
    } finally {
      setIsStartingBatch(false);
    }
  };

  const dispatchRepairBrokenApi = async (targetEps, summary, textOnly) => {
    try {
      setIsRepairingBroken(true);
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo(null);

      const res = await startRepairBrokenJobApi({
        seriesId: currentSeriesId || 'drama_project',
        episodeIds: targetEps.map((ep) => ep.id),
        apiKey: apiKey || undefined,
        translationProvider,
        repairText: true,
        repairVoice: !textOnly,
        skipTts: textOnly,
      });

      const { enqueuedCount, allJobIds } = collectRepairJobIds(res);
      if (allJobIds.length === 0) {
        setIsRepairingBroken(false);
        await refreshSeriesIfOriginActive(currentSeriesId);
        const cleanMsg = textOnly ? '✅ គ្រប់អត្ថបទខ្មែររួចរាល់ 100% — គ្មានឃ្លាអក្សរខូចទេ!' : '✅ គ្រប់ឃ្លារួចរាល់ 100% — គ្មានឃ្លាខូចទេ!';
        setBatchSuccess(cleanMsg);
        return;
      }

      setRepairProgressSummary(formatRepairRunningBanner(enqueuedCount || allJobIds.length, summary, textOnly));
      setTrackedRepairJobIds(allJobIds);
    } catch (err) {
      console.error('[Repair Broken] Error:', err);
      setIsRepairingBroken(false);
      setRepairProgressSummary(null);
      setBatchError(`❌ ${err.message || 'ការជួសជុលឃ្លាខូចបរាជ័យ'}`);
    }
  };

  const handleRepairBrokenSegments = async (episodesOverride = null, repairOpts = {}) => {
    if (hasActiveTranslateQueue || isStartingBatch) {
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo('⏳ កំពុងដំណើរការ Translate / Re-Translate — សូមរង់ចាំឱ្យ Queue ចប់សិន មុននឹងចុចជួសជុលឃ្លាខូច!');
      return;
    }

    const candidateEps = resolveRepairCandidates(episodesOverride, selectedTargetEpisodes, episodes);
    if (candidateEps.length === 0) {
      await openStudioDialog({
        showCancel: false,
        variant: 'warning',
        badge: 'REPAIR',
        title: 'មិនទាន់មានភាគសម្រាប់ជួសជុលទេ',
        message: 'សូមបន្ថែម ឬជ្រើសរើសភាគវីដេអូជាមុនសិន។',
        confirmLabel: 'យល់ព្រម',
      });
      return;
    }

    const textOnly = !repairOpts || repairOpts.textOnly !== false;
    const targetEps = selectBrokenEpisodesForRepair(candidateEps, textOnly);
    if (targetEps.length === 0) {
      setBatchError(null);
      setBatchSuccess(null);
      setBatchInfo(textOnly ? 'គ្រប់អត្ថបទខ្មែររួចរាល់ 100% — គ្មានឃ្លាអក្សរខូចទេ!' : 'គ្រប់ឃ្លារួចរាល់ 100% — គ្មានឃ្លាខូចទេ!');
      return;
    }

    const summary = getEpisodesBrokenSummary(targetEps);
    const confirmed = await openStudioDialog(buildRepairConfirmDialogConfig(targetEps, textOnly, summary));
    if (confirmed) await dispatchRepairBrokenApi(targetEps, summary, textOnly);
  };

  // Default batch click = fill gaps ONLY (always force: false, skips stored scripted episodes)
  const handleStartBatchTranslate = async (episodesOverride = null) => {
    const hasOverride = Array.isArray(episodesOverride) && episodesOverride.length > 0;
    let targetEpisodes = hasOverride ? episodesOverride : episodes.filter((ep) => selectedEpIds.has(ep.id));

    if (targetEpisodes.length === 0) {
      const unscripted = episodes.filter((ep) => !checkEpisodeHasScript(ep));
      targetEpisodes = unscripted.length > 0 ? unscripted : episodes;
      if (targetEpisodes.length > 0) setSelectedEpIds(new Set(targetEpisodes.map((e) => e.id)));
    }
    if (targetEpisodes.length === 0) {
      setBatchInfo('មិនទាន់មានភាគសម្រាប់ដំណើរការ Translate ទេ');
      return;
    }

    const { unscriptedEpisodes, scriptedEpisodes } = partitionSelectedEpisodesForTranslate(targetEpisodes);
    if (unscriptedEpisodes.length === 0) {
      setBatchError(null);
      setBatchSuccess(null);
      const brokenTarget = selectBrokenEpisodesForRepair(targetEpisodes, true);
      const ocrReadyCount = targetEpisodes.filter((ep) => isEpisodeOcrOnlyPending(ep)).length;
      if (brokenTarget.length > 0) {
        setBatchInfo(`ភាគដែលរើសមាន Script រួច ប៉ុន្តែមាន ${brokenTarget.length} ភាគមានអក្សរខូច — កំពុងចាប់ផ្ដើមជួសជុល...`);
        handleRepairBrokenSegments(brokenTarget);
      } else if (ocrReadyCount > 0) {
        setBatchInfo(`ភាគដែលរើសទាំងអស់មាន SRT ចិន / Script រួចរាល់ហើយ (${ocrReadyCount} ភាគរង់ចាំ Import Khmer .SRT) — បើចង់ធ្វើឡើងវិញ សូមប្រើ "ធ្វើឡើងវិញ"`);
      } else {
        setBatchInfo('ភាគដែលរើសទាំងអស់មាន Script រួចរាល់ 100% ហើយ — បើចង់ធ្វើឡើងវិញ សូមប្រើ Re-Translate');
      }
      return;
    }

    await executeBatchTranslateEnqueue(unscriptedEpisodes, { force: false, skippedScriptedCount: scriptedEpisodes.length });
  };

  const handleTranslateOcrEpisode = async (targetEp) => {
    if (!targetEp || !targetEp.id || translatingOcrEpId) return;
    setBatchError(null);
    setBatchSuccess(null);
    setTranslatingOcrEpId(targetEp.id);
    try {
      const targetSeriesId = currentSeriesId || 'drama_project';
      const res = await translateOcrEpisodeApi({
        seriesId: targetSeriesId,
        episodeId: targetEp.id,
        translationProvider,
        apiKey: apiKey || undefined,
        narratorGender,
        genre: dramaGenre,
        customPrompt: customDirection,
      });
      setBatchSuccess((res && res.message) || `✅ បកប្រែ EP${targetEp.episodeNumber || targetEp.id} ជោគជ័យ!`);
      await refreshEpisodeIfOriginActive(targetSeriesId, targetEp.id);
    } catch (err) {
      setBatchError(`❌ ${err.message || 'បកប្រែស្វ័យប្រវត្តិបរាជ័យ'}`);
    } finally {
      setTranslatingOcrEpId(null);
    }
  };

  // Separate explicit Re-Translate control (the ONLY path allowed to send force: true)
  const handleReTranslateSelected = async () => {
    const targetEpisodes = episodes.filter((ep) => selectedEpIds.has(ep.id));
    if (targetEpisodes.length === 0) {
      await openStudioDialog({
        showCancel: false,
        variant: 'warning',
        badge: 'RE-TRANSLATE',
        title: 'សូមជ្រើសរើសភាគជាមុនសិន',
        message: 'សូមជ្រើសរើសភាគដែលចង់ Re-Translate ជាមុនសិន!',
        confirmLabel: 'យល់ព្រម',
      });
      return;
    }

    const episodesWithoutVideo = targetEpisodes.filter((ep) => !firstTruthy(ep.video, ep.videoFile, ep.sourceVideoPath));
    if (episodesWithoutVideo.length > 0) {
      await openStudioDialog({
        showCancel: false,
        variant: 'warning',
        badge: 'MISSING VIDEO',
        title: 'ភាគមួយចំនួនមិនទាន់មានវីដេអូទេ',
        chips: episodesWithoutVideo.map((e) => `EP${e.episodeNumber || e.id}`),
        message: 'សូម Upload វីដេអូសម្រាប់ភាគទាំងនេះជាមុនសិន មុននឹងចាប់ផ្ដើម Re-Translate។',
        confirmLabel: 'យល់ព្រម',
      });
      return;
    }

    const confirmed = await openStudioDialog(buildReTranslateDialogConfig(targetEpisodes, pipelineMode, dubbingMode));
    if (!confirmed) return;
    await executeBatchTranslateEnqueue(targetEpisodes, { force: true, skippedScriptedCount: 0 });
  };

  return {
    translatingOcrEpId,
    ...subtitleImport,
    executeBatchTranslateEnqueue,
    handleStartBatchTranslate,
    handleReTranslateSelected,
    handleRetryEpisode,
    handleTranslateOcrEpisode,
    handleRepairBrokenSegments,
  };
}
