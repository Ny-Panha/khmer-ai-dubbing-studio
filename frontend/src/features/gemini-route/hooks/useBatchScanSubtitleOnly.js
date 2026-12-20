import { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  scanEpisodeSubtitleOnlyApi,
  downloadEpisodeScanSrtApi,
  downloadAllChineseSrtApi,
  downloadAllChineseCsvApi,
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

const MAX_LOGS_PER_EP = 60;
const PROGRESS_TICK_MS = 1500;
const LOG_HEARTBEAT_EVERY_SEC = 10;

function clampConcurrency(value, fallback = 2) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(4, Math.max(1, Math.floor(parsed)));
}

function computeEstimatedPercent(elapsedSec) {
  return Math.min(90, Math.round(10 + 80 * (1 - Math.exp(-elapsedSec / 40))));
}

export function useBatchScanSubtitleOnly({
  episodes = [],
  activeSeries = null,
  currentSeriesId = null,
  selectedTargetEpisodes = [],
  pipelineMode = 'fast_ocr',
  ocrZone = null,
  concurrency = 2,
  onRefreshEpisode = null,
  onRefreshSeries = null,
} = {}) {
  const [isScanning, setIsScanning] = useState(false);
  const [currentEpId, setCurrentEpId] = useState(null);
  const [currentEpNumber, setCurrentEpNumber] = useState(null);
  const [activeEpIds, setActiveEpIds] = useState([]);
  const [doneCount, setDoneCount] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [completedByEpId, setCompletedByEpId] = useState({});
  const [errorsByEpId, setErrorsByEpId] = useState({});
  const [logsByEpId, setLogsByEpId] = useState({});
  const [stageByEpId, setStageByEpId] = useState({});
  const [wasCancelled, setWasCancelled] = useState(false);

  const [isDownloadingAll, setIsDownloadingAll] = useState(false);
  const [isDownloadingCsv, setIsDownloadingCsv] = useState(false);
  const [downloadReport, setDownloadReport] = useState(null);
  const [downloadError, setDownloadError] = useState(null);
  const [downloadingEpId, setDownloadingEpId] = useState(null);

  const abortControllerRef = useRef(null);
  const stopRequestedRef = useRef(false);
  const isRunningRef = useRef(false);
  const prevSeriesIdRef = useRef(currentSeriesId);
  const progressTimersRef = useRef(new Map());

  const clearEpisodeTimer = useCallback((epId) => {
    const timer = progressTimersRef.current.get(epId);
    if (timer) {
      clearInterval(timer);
      progressTimersRef.current.delete(epId);
    }
  }, []);

  const clearAllTimers = useCallback(() => {
    for (const timer of progressTimersRef.current.values()) {
      clearInterval(timer);
    }
    progressTimersRef.current.clear();
  }, []);

  const appendLog = useCallback((epId, level, message) => {
    const entry = { time: Date.now(), level, message };
    setLogsByEpId((prev) => {
      const existing = Array.isArray(prev[epId]) ? prev[epId] : [];
      const nextLogs = existing.length >= MAX_LOGS_PER_EP
        ? [...existing.slice(-(MAX_LOGS_PER_EP - 1)), entry]
        : [...existing, entry];
      return { ...prev, [epId]: nextLogs };
    });
  }, []);

  // Abort active scan and clear progress timers on unmount
  useEffect(() => () => {
    stopRequestedRef.current = true;
    clearAllTimers();
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, [clearAllTimers]);

  // Reset series-scoped live state when switching series
  useEffect(() => {
    if (prevSeriesIdRef.current !== currentSeriesId) {
      prevSeriesIdRef.current = currentSeriesId;
      stopRequestedRef.current = true;
      clearAllTimers();
      try { abortControllerRef.current?.abort(); } catch (_) {}
      isRunningRef.current = false;
      setIsScanning(false);
      setCurrentEpId(null);
      setCurrentEpNumber(null);
      setActiveEpIds([]);
      setDoneCount(0);
      setTotalCount(0);
      setCompletedByEpId({});
      setErrorsByEpId({});
      setLogsByEpId({});
      setStageByEpId({});
      setWasCancelled(false);
      setDownloadReport(null);
      setDownloadError(null);
      setDownloadingEpId(null);
    }
  }, [currentSeriesId, clearAllTimers]);

  const stopScan = useCallback(() => {
    stopRequestedRef.current = true;
    setWasCancelled(true);
    clearAllTimers();
    try { abortControllerRef.current?.abort(); } catch (_) {}
  }, [clearAllTimers]);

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
    const sortedTargets = sortEpisodesNumerically(rawTargets || []);
    const targets = options.force === true
      ? sortedTargets
      : sortedTargets.filter((ep) => !hasEpisodeChineseSrtReady(ep, completedByEpId[ep.id]));
    if (targets.length === 0) return;

    const originSeriesId = currentSeriesId || activeSeries?.id || 'drama_project';
    const effectiveMode = options.pipelineMode || (pipelineMode === 'standard' ? 'standard' : 'fast_ocr');
    const effectiveOcrZone = options.ocrZone !== undefined ? options.ocrZone : ocrZone;
    const clampedConcurrency = clampConcurrency(options.concurrency ?? concurrency, 2);
    const workerCount = Math.max(1, Math.min(targets.length, clampedConcurrency));

    const controller = new AbortController();
    abortControllerRef.current = controller;
    stopRequestedRef.current = false;
    isRunningRef.current = true;

    clearAllTimers();
    setIsScanning(true);
    setWasCancelled(false);
    setDoneCount(0);
    setTotalCount(targets.length);
    setActiveEpIds([]);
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
        const startedAt = Date.now();
        let lastHeartbeatSec = 0;

        setCurrentEpId(ep.id);
        setCurrentEpNumber(epNum);
        setActiveEpIds((prev) => (prev.includes(ep.id) ? prev : [...prev, ep.id]));
        setErrorsByEpId((prev) => {
          if (!prev || !(ep.id in prev)) return prev;
          const next = { ...prev };
          delete next[ep.id];
          return next;
        });
        setStageByEpId((prev) => ({
          ...prev,
          [ep.id]: { stage: 'scanning', startedAt, percent: 8 },
        }));
        setLogsByEpId((prev) => ({
          ...prev,
          [ep.id]: [{ time: startedAt, level: 'info', message: `Start OCR scan (${effectiveMode})...` }],
        }));

        clearEpisodeTimer(ep.id);
        const timer = setInterval(() => {
          if (stopRequestedRef.current || controller.signal.aborted) {
            clearEpisodeTimer(ep.id);
            return;
          }
          const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const percent = computeEstimatedPercent(elapsedSec);
          setStageByEpId((prev) => {
            const cur = prev[ep.id];
            if (!cur || cur.stage !== 'scanning') return prev;
            if (cur.percent === percent) return prev;
            return { ...prev, [ep.id]: { ...cur, percent } };
          });
          if (elapsedSec - lastHeartbeatSec >= LOG_HEARTBEAT_EVERY_SEC) {
            lastHeartbeatSec = elapsedSec;
            appendLog(ep.id, 'info', `Scanning OCR frames... (${elapsedSec}s elapsed)`);
          }
        }, PROGRESS_TICK_MS);
        progressTimersRef.current.set(ep.id, timer);

        try {
          const res = await scanEpisodeSubtitleOnlyApi({
            seriesId: originSeriesId,
            episodeId: ep.id,
            pipelineMode: effectiveMode,
            ocrZone: effectiveOcrZone,
            signal: controller.signal,
          });

          if (stopRequestedRef.current || controller.signal.aborted) {
            clearEpisodeTimer(ep.id);
            setStageByEpId((prev) => ({
              ...prev,
              [ep.id]: { stage: 'cancelled', startedAt, percent: prev[ep.id]?.percent ?? 0 },
            }));
            appendLog(ep.id, 'err', 'Cancelled by user');
            setWasCancelled(true);
            break;
          }

          clearEpisodeTimer(ep.id);
          const scanInfo = res?.scanOnlySrt || {};
          const cueCount = Number(scanInfo.cueCount) || 0;
          const fileName = scanInfo.fileName || formatEpisodeFileName(ep, idx);
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);

          setCompletedByEpId((prev) => ({
            ...prev,
            [ep.id]: {
              status: scanInfo.status || 'ready',
              cueCount,
              durationSec: scanInfo.durationSec ?? null,
              scannedAt: scanInfo.scannedAt || new Date().toISOString(),
              fileName,
              mode: scanInfo.mode || effectiveMode,
            },
          }));
          setStageByEpId((prev) => ({
            ...prev,
            [ep.id]: { stage: 'done', startedAt, percent: 100 },
          }));
          appendLog(ep.id, 'ok', `Saved ${cueCount} cues -> ${fileName} (${elapsed}s)`);

          succeeded += 1;
          processed += 1;
          setDoneCount(processed);

          if (typeof onRefreshEpisode === 'function') {
            Promise.resolve(onRefreshEpisode(originSeriesId, ep.id)).catch(() => {});
          }
        } catch (err) {
          clearEpisodeTimer(ep.id);
          if (stopRequestedRef.current || controller.signal.aborted || err?.name === 'AbortError') {
            setStageByEpId((prev) => ({
              ...prev,
              [ep.id]: { stage: 'cancelled', startedAt, percent: prev[ep.id]?.percent ?? 0 },
            }));
            appendLog(ep.id, 'err', 'Cancelled by user');
            setWasCancelled(true);
            break;
          }
          const errMsg = err?.message || 'Scan Subtitle Only failed';
          setErrorsByEpId((prev) => ({
            ...prev,
            [ep.id]: errMsg,
          }));
          setStageByEpId((prev) => ({
            ...prev,
            [ep.id]: { stage: 'error', startedAt, percent: prev[ep.id]?.percent ?? 0 },
          }));
          appendLog(ep.id, 'err', `Failed: ${errMsg}`);
          processed += 1;
          setDoneCount(processed);
          // Continue to next episode on per-EP error
        } finally {
          clearEpisodeTimer(ep.id);
          setActiveEpIds((prev) => prev.filter((id) => id !== ep.id));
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
      clearAllTimers();
      isRunningRef.current = false;
      abortControllerRef.current = null;
      setIsScanning(false);
      setActiveEpIds([]);
      setCurrentEpId(null);
      setCurrentEpNumber(null);
    }
  }, [
    selectedTargetEpisodes,
    completedByEpId,
    currentSeriesId,
    activeSeries,
    pipelineMode,
    ocrZone,
    concurrency,
    onRefreshEpisode,
    onRefreshSeries,
    clearEpisodeTimer,
    clearAllTimers,
    appendLog,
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

  const downloadAllChineseCsv = useCallback(async (explicitTargets = null) => {
    if (isDownloadingCsv) return;
    const rawTargets = Array.isArray(explicitTargets) ? explicitTargets : selectedTargetEpisodes;
    const targets = sortEpisodesNumerically(rawTargets || []);
    const episodeIds = targets.map((ep) => ep.id).filter(Boolean);
    if (episodeIds.length === 0) return;

    const originSeriesId = currentSeriesId || activeSeries?.id || 'drama_project';
    const projectName = activeSeries?.title || activeSeries?.name || '';

    setIsDownloadingCsv(true);
    setDownloadError(null);
    setDownloadReport(null);
    try {
      const res = await downloadAllChineseCsvApi({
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
      setDownloadError(err?.message || 'មិនអាចទាញយក CSV ចិនទាំងអស់បានទេ');
    } finally {
      setIsDownloadingCsv(false);
    }
  }, [isDownloadingCsv, selectedTargetEpisodes, currentSeriesId, activeSeries]);

  const selectedCount = Array.isArray(selectedTargetEpisodes) ? selectedTargetEpisodes.length : 0;

  const pendingTargets = useMemo(() => {
    if (!Array.isArray(selectedTargetEpisodes) || selectedTargetEpisodes.length === 0) return [];
    return sortEpisodesNumerically(
      selectedTargetEpisodes.filter((ep) => !hasEpisodeChineseSrtReady(ep, completedByEpId[ep.id]))
    );
  }, [selectedTargetEpisodes, completedByEpId]);

  const pendingCount = pendingTargets.length;
  const skippedCount = Math.max(0, selectedCount - pendingCount);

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
    activeEpIds,
    doneCount,
    totalCount,
    completedByEpId,
    errorsByEpId,
    logsByEpId,
    stageByEpId,
    wasCancelled,
    isDownloadingAll,
    isDownloadingCsv,
    downloadReport,
    downloadError,
    // Backward-compatible aliases
    isDownloadingZip: isDownloadingAll,
    zipReport: downloadReport,
    zipError: downloadError,
    downloadingEpId,
    selectedCount,
    pendingTargets,
    pendingCount,
    skippedCount,
    readySelectedCount,
    selectedReadyCount: readySelectedCount,
    totalReadyCount,
    startScan,
    stopScan,
    downloadEpisodeScanSrt,
    downloadAllChineseSrt,
    downloadAllScanSrtZip: downloadAllChineseSrt,
    downloadAllChineseCsv,
    dismissDownloadReport,
    dismissDownloadError,
    dismissZipReport: dismissDownloadReport,
    dismissZipError: dismissDownloadError,
    clearEpisodeError,
  };
}
