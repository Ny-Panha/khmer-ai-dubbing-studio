import { useState, useRef, useCallback, useEffect } from 'react';
import { scanSpeakerGenderApi, stopSpeakerGenderScanApi } from '../../../services/api';
import { checkEpisodeHasScript } from '../geminiRouteHelpers';
import { sortEpisodesNumerically } from '../../../features/gemini-route/utils/batchStageSelection';

const BATCH_GENDER_SCAN_CONCURRENCY = 3;

export function useBatchGenderScan({
  episodes = [],
  activeSeries = null,
  currentSeriesId = null,
  selectedTargetEpisodes = [],
  batchSetters = {},
  onPatchEpisode = null,
  refreshSeriesIfOriginActive = null,
}) {
  const [isScanningGender, setIsScanningGender] = useState(false);
  const [genderScanProgress, setGenderScanProgress] = useState(null);

  const abortControllerRef = useRef(null);
  const stopRequestedRef = useRef(false);
  const isRunningRef = useRef(false);
  const activeEpIdsRef = useRef(new Set());
  const originSeriesIdRef = useRef(null);

  useEffect(() => () => {
    stopRequestedRef.current = true;
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, []);

  const handleStopBatchGenderScan = useCallback(() => {
    stopRequestedRef.current = true;
    const originSeriesId = originSeriesIdRef.current;
    if (originSeriesId && activeEpIdsRef.current.size > 0) {
      for (const epId of activeEpIdsRef.current) {
        stopSpeakerGenderScanApi({ seriesId: originSeriesId, episodeId: epId }).catch(() => {});
      }
    }
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, []);

  const handleStartBatchGenderScan = useCallback(async () => {
    if (isRunningRef.current) return;

    const candidateScope = Array.isArray(selectedTargetEpisodes) && selectedTargetEpisodes.length > 0
      ? selectedTargetEpisodes
      : episodes;
    const scriptedTargets = sortEpisodesNumerically(
      (candidateScope || []).filter((ep) => checkEpisodeHasScript(ep))
    );

    if (scriptedTargets.length === 0) {
      batchSetters.setBatchError?.(null);
      batchSetters.setBatchSuccess?.(null);
      batchSetters.setBatchInfo?.('មិនទាន់មានភាគដែលមាន Script ខ្មែរសម្រាប់ Scan boy/girl ទេ');
      return;
    }

    const originSeriesId = currentSeriesId || activeSeries?.id || 'drama_project';
    const concurrency = Math.min(scriptedTargets.length, BATCH_GENDER_SCAN_CONCURRENCY);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    originSeriesIdRef.current = originSeriesId;
    activeEpIdsRef.current = new Set();
    stopRequestedRef.current = false;
    isRunningRef.current = true;

    setIsScanningGender(true);
    setGenderScanProgress({
      completed: 0,
      total: scriptedTargets.length,
      currentEpLabel: `EP${scriptedTargets[0].episodeNumber || scriptedTargets[0].id}`,
      totalChanged: 0,
      changedEps: 0,
      vocalsEps: 0,
      lastAudioSource: null,
      failedEps: 0,
    });

    batchSetters.setBatchError?.(null);
    batchSetters.setBatchSuccess?.(null);
    batchSetters.setBatchInfo?.(null);

    let nextIdx = 0;
    let completed = 0;
    let totalChanged = 0;
    let changedEps = 0;
    let vocalsEps = 0;
    let lastAudioSource = null;
    let failedEps = 0;
    let lastErrorMessage = '';

    const runWorker = async () => {
      while (!stopRequestedRef.current) {
        const taskIdx = nextIdx;
        nextIdx += 1;
        if (taskIdx >= scriptedTargets.length) break;

        const ep = scriptedTargets[taskIdx];
        const epLabel = `EP${ep.episodeNumber || ep.id}`;
        activeEpIdsRef.current.add(ep.id);

        setGenderScanProgress((prev) => ({
          ...(prev || {}),
          completed,
          total: scriptedTargets.length,
          currentEpLabel: epLabel,
          totalChanged,
          changedEps,
          vocalsEps,
          lastAudioSource,
          failedEps,
        }));

        try {
          const res = await scanSpeakerGenderApi({
            seriesId: originSeriesId,
            episodeId: ep.id,
            signal: controller.signal,
          });

          if (res?.cancelled || stopRequestedRef.current || controller.signal.aborted) {
            break;
          }

          const audioSource = res?.audioSource || res?.summary?.audioSource || null;
          if (audioSource) {
            lastAudioSource = audioSource;
            if (audioSource === 'vocals_stem') {
              vocalsEps += 1;
            }
          }

          const epChanged = Number(res?.changedCount ?? res?.summary?.changedCount ?? 0);
          if (epChanged > 0) {
            totalChanged += epChanged;
            changedEps += 1;

            if (typeof onPatchEpisode === 'function' && Array.isArray(res?.segments)) {
              onPatchEpisode(
                originSeriesId,
                ep.id,
                {
                  scriptData: {
                    ...(ep.scriptData || {}),
                    segments: res.segments,
                    updatedAt: res.updatedAt || Date.now(),
                  },
                  audioOutdated: true,
                  isAudioOutdated: true,
                  isAudioReady: false,
                  fullAudioUrl: null,
                  fullAudioPath: null,
                },
                { syncWorkspace: true }
              );
            }

            if (typeof batchSetters.setCompletedTtsEpIds === 'function') {
              batchSetters.setCompletedTtsEpIds((prev) => {
                if (!(prev instanceof Set) || !prev.has(ep.id)) return prev;
                const next = new Set(prev);
                next.delete(ep.id);
                return next;
              });
            }

            if (typeof batchSetters.setTtsLiveStats === 'function') {
              batchSetters.setTtsLiveStats((prev) => {
                if (!prev || typeof prev !== 'object' || !(ep.id in prev)) return prev;
                const next = { ...prev };
                delete next[ep.id];
                return next;
              });
            }
          }
        } catch (err) {
          if (stopRequestedRef.current || controller.signal.aborted || err?.name === 'AbortError') {
            break;
          }
          failedEps += 1;
          lastErrorMessage = err?.message || 'Failed to scan speaker gender';
          console.error(`[BatchGenderScan] Failed for ${epLabel}:`, err);
        } finally {
          activeEpIdsRef.current.delete(ep.id);
          if (!stopRequestedRef.current && !controller.signal.aborted) {
            completed += 1;
            setGenderScanProgress({
              completed,
              total: scriptedTargets.length,
              currentEpLabel: epLabel,
              totalChanged,
              changedEps,
              vocalsEps,
              lastAudioSource,
              failedEps,
            });
          }
        }
      }
    };

    try {
      const workers = Array.from({ length: Math.max(1, concurrency) }, () => runWorker());
      await Promise.all(workers);

      if (changedEps > 0 && typeof refreshSeriesIfOriginActive === 'function') {
        try {
          await refreshSeriesIfOriginActive(originSeriesId);
        } catch (_) {}
      }

      const vocalsPart = vocalsEps > 0 ? ` (${vocalsEps} ភាគប្រើ vocals.wav)` : '';
      const failSuffix = failedEps > 0 ? ` (${failedEps} ភាគមានបញ្ហា)` : '';

      if (stopRequestedRef.current) {
        batchSetters.setBatchInfo?.(
          `⏹️ បានឈប់ Scan boy/girl ត្រឹម ${completed}/${scriptedTargets.length} ភាគ · ដូរភេទ ${totalChanged} ឃ្លា ក្នុង ${changedEps} ភាគ${vocalsPart}`
        );
      } else if (totalChanged > 0) {
        batchSetters.setBatchSuccess?.(
          `🎙️ Scan boy/girl រួចរាល់! ដូរភេទ ${totalChanged} ឃ្លា ក្នុង ${changedEps} ភាគ${vocalsPart} — ចុច Step 2 សំឡេង AI ដើម្បីធ្វើសំឡេងតែឃ្លាដែលដូរ${failSuffix}`
        );
      } else if (failedEps > 0 && completed === failedEps) {
        batchSetters.setBatchError?.(
          `❌ Scan boy/girl បរាជ័យ (${failedEps}/${scriptedTargets.length} ភាគ): ${lastErrorMessage}`
        );
      } else {
        batchSetters.setBatchInfo?.(
          `✅ Scan boy/girl រួចរាល់ (${completed}/${scriptedTargets.length} ភាគ${vocalsPart}) — ភេទប្រុស/ស្រីត្រឹមត្រូវទាំងអស់ (ដូរ 0 ឃ្លា)${failSuffix}`
        );
      }
    } finally {
      isRunningRef.current = false;
      abortControllerRef.current = null;
      originSeriesIdRef.current = null;
      activeEpIdsRef.current.clear();
      setIsScanningGender(false);
    }
  }, [
    episodes,
    selectedTargetEpisodes,
    currentSeriesId,
    activeSeries,
    batchSetters,
    onPatchEpisode,
    refreshSeriesIfOriginActive,
  ]);

  return {
    isScanningGender,
    genderScanProgress,
    handleStartBatchGenderScan,
    handleStopBatchGenderScan,
  };
}
