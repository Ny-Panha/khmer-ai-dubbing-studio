import { useState } from 'react';
import {
  checkEpisodeHasScript,
  getEpisodeBrokenSummary,
  isEpisodeOcrOnlyPending,
  isTranslateQueueEnqueueBanner,
} from '../geminiRouteHelpers';
import { resolveKillTranslateTarget } from './geminiRouteApiHelpers';

export function useBatchPipelineActions({
  episodes,
  currentSeriesId,
  queueView,
  batchSetters,
  refreshSeriesIfOriginActive,
  refreshEpisodeIfOriginActive,
  executeBatchTranslateEnqueue,
  handleRepairBrokenSegments,
  handleBatchGenerateTTS,
  handleBatchDemucsSeparation,
}) {
  const { jobsByEpisodeId, selectedEpIds, setSelectedEpIds, incompleteEpisodes } = queueView;
  const {
    setIsStartingBatch,
    setBatchError,
    setBatchSuccess,
    setBatchInfo,
    setRescanningEpisodeIds,
  } = batchSetters;

  const [isStoppingAllTranslate, setIsStoppingAllTranslate] = useState(false);

  const handleKillTranslate = async (targetOrJob = null) => {
    try {
      const { targetJobId, targetEpisodeId, targetSeriesId, unresolved } = resolveKillTranslateTarget(
        targetOrJob,
        currentSeriesId,
        jobsByEpisodeId
      );
      if (unresolved) {
        const errMsg = '⚠️ មិនអាចកំណត់ Job ឬភាគដែលត្រូវ Kill បានទេ (Target unresolved)';
        setBatchError(errMsg);
        return { success: false, error: errMsg };
      }

      const res = await fetch('/api/jobs/kill', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: targetJobId || undefined,
          episodeId: targetEpisodeId || undefined,
          seriesId: targetSeriesId || undefined,
          all: !targetOrJob,
        }),
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 404 || res.status === 409) {
        setIsStartingBatch(false);
        setBatchInfo(null);
        setBatchSuccess((prev) => (isTranslateQueueEnqueueBanner(prev) ? null : prev));
        await refreshSeriesIfOriginActive(targetSeriesId);
        return { success: true, alreadyStopped: true, cancelledCount: 0, ...data };
      }
      if (!res.ok || data.success === false) {
        const errMsg = data.error || `បរាជ័យក្នុងការបញ្ឈប់ (HTTP ${res.status})`;
        setBatchError(`⚠️ ${errMsg}`);
        return { success: false, error: errMsg };
      }

      setIsStartingBatch(false);
      setBatchInfo(null);
      setBatchSuccess((prev) => (isTranslateQueueEnqueueBanner(prev) ? null : prev));
      setBatchError(data.alreadyStopped ? null : '🛑 បានបញ្ឈប់ (Kill) ដំណើរការ Translate ដោយជោគជ័យ!');
      await refreshSeriesIfOriginActive(targetSeriesId);
      return { success: true, ...data };
    } catch (err) {
      console.error('[Kill Translate] Error:', err);
      const errMsg = err.message || 'Error stopping translate job';
      setBatchError(`⚠️ ${errMsg}`);
      return { success: false, error: errMsg };
    }
  };

  const handleRescanEpisodeGender = async (targetEp) => {
    if (!targetEp || !targetEp.id) return;
    const epId = targetEp.id;
    const sId = targetEp.seriesId || currentSeriesId;
    if (!sId) {
      setBatchError('⚠️ មិនស្គាល់ Series ID សម្រាប់ស្កេនឡើងវិញទេ។');
      return;
    }

    try {
      setRescanningEpisodeIds((prev) => new Set(prev).add(epId));
      setBatchSuccess(null);
      setBatchError(null);
      const res = await fetch('/api/rescan-episode-gender', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId: sId, episodeId: epId }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'បរាជ័យក្នុងការស្កេនបែងចែកសំឡេង');

      setBatchSuccess(`🎉 ស្កេនបែងចែកសំឡេងជោគជ័យ ភាគ ${targetEp.episodeNumber || epId}: 👨 ប្រុស ${data.maleCueCount} ឃ្លា • 👩 ស្រី ${data.femaleCueCount} ឃ្លា!`);
      await refreshEpisodeIfOriginActive(sId, epId);
    } catch (err) {
      console.error('[Rescan Gender] Error:', err);
      setBatchError(`🛑 មិនអាចស្កេនសំឡេងឡើងវិញបានទេ: ${err.message}`);
    } finally {
      setRescanningEpisodeIds((prev) => {
        const next = new Set(prev);
        next.delete(epId);
        return next;
      });
    }
  };

  // Master Run All 3 Steps (Auto-Pipeline: Translate -> AI Khmer Voice -> Demucs Clean BGM)
  const handleRunAll3Steps = async (targetOverride = null) => {
    const hasOverride = Array.isArray(targetOverride) && targetOverride.length > 0;
    let targetEpisodes = hasOverride
      ? targetOverride
      : (selectedEpIds.size > 0 ? episodes.filter((ep) => selectedEpIds.has(ep.id)) : []);

    if (targetEpisodes.length === 0) {
      targetEpisodes = incompleteEpisodes.length > 0 ? incompleteEpisodes : episodes;
      if (targetEpisodes.length > 0) setSelectedEpIds(new Set(targetEpisodes.map((e) => e.id)));
    }
    if (targetEpisodes.length === 0) {
      setBatchInfo('មិនទាន់មានភាគសម្រាប់ដំណើរការទេ');
      return;
    }

    const unscripted = targetEpisodes.filter((ep) => !checkEpisodeHasScript(ep));
    const brokenTarget = targetEpisodes.filter(
      (ep) => !isEpisodeOcrOnlyPending(ep) && ((getEpisodeBrokenSummary(ep) && getEpisodeBrokenSummary(ep).totalBrokenCount) || 0) > 0
    );
    setBatchInfo(`🚀 កំពុងដំណើរការ Auto-Pipeline ទាំង 3 ជំហានលើ ${targetEpisodes.length} ភាគ...`);

    if (unscripted.length > 0) {
      await executeBatchTranslateEnqueue(unscripted, { force: false, skippedScriptedCount: targetEpisodes.length - unscripted.length });
    } else if (brokenTarget.length > 0) {
      handleRepairBrokenSegments(brokenTarget);
    }

    const readyForTts = targetEpisodes.filter((ep) => checkEpisodeHasScript(ep) && !isEpisodeOcrOnlyPending(ep));
    if (readyForTts.length > 0) {
      await handleBatchGenerateTTS(readyForTts);
    }
    await handleBatchDemucsSeparation(targetEpisodes);
  };

  return {
    isStoppingAllTranslate,
    setIsStoppingAllTranslate,
    handleKillTranslate,
    handleRescanEpisodeGender,
    handleRunAll3Steps,
  };
}
