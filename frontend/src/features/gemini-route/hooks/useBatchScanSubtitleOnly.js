import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  scanEpisodeSubtitleOnlyApi,
  downloadEpisodeScanSrtApi,
  downloadAllChineseSrtApi,
} from '../../../services/api/subtitlesApi';
import {
  getEpisodeScanOnlyInfo,
  hasEpisodeChineseSrtReady,
} from '../../../components/dashboard/geminiRouteHelpers';
import { sortEpisodesNumerically } from '../utils/batchStageSelection';

function formatEpisodeFileName(ep, fallbackIdx = 0) {
  const num = Number(ep?.episodeNumber);
  const resolved = Number.isFinite(num) && num > 0 ? Math.floor(num) : fallbackIdx + 1;
  return `EP${String(resolved).padStart(3, '0')}.zh.srt`;
}

export function useBatchScanSubtitleOnly({
  episodes = [],
  activeSeries = null,
  currentSeriesId = null,
  selectedTargetEpisodes = [],
  pipelineMode = 'fast_ocr',
  ocrZone = null,
  concurrency = 1,
  onRefreshEpisode = null,
  onRefreshSeries = null,
} = {}) {
  const [isScanning, setIsScanning] = useState(false);
  const [currentEpId, setCurrentEpId] = useState(null);
  const [currentEpNumber, setCurrentEpNumber] = useState(null);
  const [doneCount, setDoneCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [completedByEpId, setCompletedByEpId] = useState({});
  const [errorsByEpId, setErrorsByEpId] = useState({});
  const [wasCancelled, setWasCancelled] = useState(false);

  const [isDownloadingAll, setIsDownloadingAll] = useState(false);
  const [downloadReport, setDownloadReport] = useState(null);
  const [downloadError, setDownloadError] = useState(null);
  const [downloadingEpId, setDownloadingEpId] = useState(null);

  const abortControllerRef = useRef(null);
  const stopRequestedRef = useRef(false);
  const isRunningRef = useRef(false);
  const prevSeriesIdRef = useRef(currentSeriesId);

  // Abort active scan on unmount
  useEffect(() => () => {
    stopRequestedRef.current = true;
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, []);

  // Reset series-scoped live state when switching series
  useEffect(() => {
    if (prevSeriesIdRef.current !== currentSeriesId) {
      prevSeriesIdRef.current = currentSeriesId;
      stopRequestedRef.current = true;
      try { abortControllerRef.current?.abort(); } catch (_) {}
      isRunningRef.current = false;
      setIsScanning(false);
      setCurrentEpId(null);
      setCurrentEpNumber(null);
      setDoneCount(0);
      setTotalCount(0);
      setCompletedByEpId({});
      setErrorsByEpId({});
      setWasCancelled(false);
      setDownloadReport(null);
      setDownloadError(null);
      setDownloadingEpId(null);
    }
  }, [currentSeriesId]);

  const stopScan = useCallback(() => {
    stopRequestedRef.current = true;
    setWasCancelled(true);
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, []);

  const dismissDownloadReport = useCallback(() => setDownloadReport(null), []);
  const dismissDownloadError = useCallback(() => setDownloadError(null), []);
  const clearEpisodeError = useCallback((epId) => {
    setErrorsByEpId((prev) => {
      if (!prev || !(epId in prev)) return prev;
      const next = { ...prev };
      delete next[epId];
      return next;
    });
  }, []);

  const startScan = useCallback(async (explicitTargets = null, options = {}) => {
    if (isRunningRef.current) return;

    const rawTargets = Array.isArray(explicitTargets) ? explicitTargets : selectedTargetEpisodes;
    const targets = sortEpisodesNumerically(rawTargets || []);
    if (targets.length === 0) return;

    const originSeriesId = currentSeriesId || activeSeries?.id || 'drama_project';
    const effectiveMode = options.pipelineMode || (pipelineMode === 'standard' ? 'standard' : 'fast_ocr');
    const effectiveOcrZone = options.ocrZone !== undefined ? options.ocrZone : ocrZone;
    const workerCount = Math.max(1, Math.min(targets.length, Number(options.concurrency ?? concurrency) || 1));

    const controller = new AbortController();
    abortControllerRef.current = controller;
    stopRequestedRef.current = false;
    isRunningRef.current = true;

    setIsScanning(true);
    setWasCancelled(false);
    setDoneCount(0);
    setTotalCount(targets.length);
    setCurrentEpId(targets[0]?.id || null);
    setCurrentEpNumber(targets[0]?.episodeNumber ?? 1);
    setDownloadReport(null);
    setDownloadError(null);

    let nextIndex = 0;
    let processed = 0;
    let succeeded = 0;

    const runWorker = async () => {
      while (!stopRequestedRef.current && !controller.signal.aborted) {
        const idx = nextIndex;
        nextIndex += 1;
        if (idx >= targets.length) break;

        const ep = targets[idx];
        const epNum = Number(ep?.episodeNumber) || (idx + 1);

        setCurrentEpId(ep.id);
        setCurrentEpNumber(epNum);
        setErrorsByEpId((prev) => {
          if (!prev || !(ep.id in prev)) return prev;
          const next = { ...prev };
          delete next[ep.id];
          return next;
        });

        try {
          const res = await scanEpisodeSubtitleOnlyApi({
            seriesId: originSeriesId,
            episodeId: ep.id,
            pipelineMode: effectiveMode,
            ocrZone: effectiveOcrZone,
            signal: controller.signal,
          });

          if (stopRequestedRef.current || controller.signal.aborted) {
            break;
          }

          const scanInfo = res?.scanOnlySrt || {};
          setCompletedByEpId((prev) => ({
            ...prev,
            [ep.id]: {
              status: scanInfo.status || 'ready',
              cueCount: Number(scanInfo.cueCount) || 0,
              durationSec: scanInfo.durationSec ?? null,
              scannedAt: scanInfo.scannedAt || new Date().toISOString(),
              fileName: scanInfo.fileName || formatEpisodeFileName(ep, idx),
              mode: scanInfo.mode || effectiveMode,
            },
          }));
          succeeded += 1;
          processed += 1;
          setDoneCount(processed);

          if (typeof onRefreshEpisode === 'function') {
            Promise.resolve(onRefreshEpisode(originSeriesId, ep.id)).catch(() => {});
          }
        } catch (err) {
          if (stopRequestedRef.current || controller.signal.aborted || err?.name === 'AbortError') {
            setWasCancelled(true);
            break;
          }
          const errMsg = err?.message || 'Scan Subtitle Only failed';
          setErrorsByEpId((prev) => ({
            ...prev,
            [ep.id]: errMsg,
          }));
          processed += 1;
          setDoneCount(processed);
          // Continue to next episode on per-EP error
        }
      }
    };

    try {
      const workers = Array.from({ length: workerCount }, () => runWorker());
      await Promise.all(workers);

      if (succeeded > 0 && typeof onRefreshSeries === 'function') {
        try {
          await onRefreshSeries(originSeriesId);
        } catch (_) {}
      }
    } finally {
      isRunningRef.current = false;
      abortControllerRef.current = null;
      setIsScanning(false);
      setCurrentEpId(null);
      setCurrentEpNumber(null);
    }
  }, [
    selectedTargetEpisodes,
    currentSeriesId,
    activeSeries,
    pipelineMode,
    ocrZone,
    concurrency,
    onRefreshEpisode,
    onRefreshSeries,
  ]);

  const downloadEpisodeScanSrt = useCallback(async (ep) => {
    if (!ep?.id) return;
    const originSeriesId = currentSeriesId || activeSeries?.id || ep.seriesId || 'drama_project';
    const info = getEpisodeScanOnlyInfo(ep, completedByEpId[ep.id]);
    const fallbackFileName = info.fileName || formatEpisodeFileName(ep);

    setDownloadingEpId(ep.id);
    try {
      await downloadEpisodeScanSrtApi({
        seriesId: originSeriesId,
        episodeId: ep.id,
        fallbackFileName,
      });
    } catch (err) {
      setErrorsByEpId((prev) => ({
        ...prev,
        [ep.id]: err?.message || 'Failed to download .zh.srt',
      }));
    } finally {
      setDownloadingEpId((prev) => (prev === ep.id ? null : prev));
    }
  }, [currentSeriesId, activeSeries, completedByEpId]);

  const downloadAllChineseSrt = useCallback(async (explicitTargets = null) => {
    if (isDownloadingAll) return;
    const rawTargets = Array.isArray(explicitTargets) ? explicitTargets : selectedTargetEpisodes;
    const targets = sortEpisodesNumerically(rawTargets || []);
    const episodeIds = targets.map((ep) => ep.id).filter(Boolean);
    if (episodeIds.length === 0) return;

    const originSeriesId = currentSeriesId || activeSeries?.id || 'drama_project';
    const projectName = activeSeries?.title || activeSeries?.name || '';

    setIsDownloadingAll(true);
    setDownloadError(null);
    setDownloadReport(null);
    try {
      const res = await downloadAllChineseSrtApi({
        seriesId: originSeriesId,
        episodeIds,
        projectName,
      });
      setDownloadReport({
        fileName: res.fileName,
        includedCount: res.includedCount,
        skippedCount: res.skippedCount,
        totalCues: Number(res.totalCues) || 0,
        skippedEpisodes: Array.isArray(res.skippedEpisodes) ? res.skippedEpisodes : [],
      });
    } catch (err) {
      setDownloadError(err?.message || 'មិនអាចទាញយក SRT ចិនទាំងអស់បានទេ');
    } finally {
      setIsDownloadingAll(false);
    }
  }, [isDownloadingAll, selectedTargetEpisodes, currentSeriesId, activeSeries]);

  const selectedCount = Array.isArray(selectedTargetEpisodes) ? selectedTargetEpisodes.length : 0;

  const readySelectedCount = useMemo(() => {
    if (!Array.isArray(selectedTargetEpisodes) || selectedTargetEpisodes.length === 0) return 0;
    return selectedTargetEpisodes.reduce(
      (count, ep) => count + (hasEpisodeChineseSrtReady(ep, completedByEpId[ep.id]) ? 1 : 0),
      0
    );
  }, [selectedTargetEpisodes, completedByEpId]);

  const totalReadyCount = useMemo(() => {
    if (!Array.isArray(episodes) || episodes.length === 0) return 0;
    return episodes.reduce(
      (count, ep) => count + (hasEpisodeChineseSrtReady(ep, completedByEpId[ep.id]) ? 1 : 0),
      0
    );
  }, [episodes, completedByEpId]);

  return {
    isScanning,
    currentEpId,
    currentEpNumber,
    doneCount,
    totalCount,
    completedByEpId,
    errorsByEpId,
    wasCancelled,
    isDownloadingAll,
    downloadReport,
    downloadError,
    // Backward-compatible aliases
    isDownloadingZip: isDownloadingAll,
    zipReport: downloadReport,
    zipError: downloadError,
    downloadingEpId,
    selectedCount,
    readySelectedCount,
    selectedReadyCount: readySelectedCount,
    totalReadyCount,
    startScan,
    stopScan,
    downloadEpisodeScanSrt,
    downloadAllChineseSrt,
    downloadAllScanSrtZip: downloadAllChineseSrt,
    dismissDownloadReport,
    dismissDownloadError,
    dismissZipReport: dismissDownloadReport,
    dismissZipError: dismissDownloadError,
    clearEpisodeError,
  };
}
