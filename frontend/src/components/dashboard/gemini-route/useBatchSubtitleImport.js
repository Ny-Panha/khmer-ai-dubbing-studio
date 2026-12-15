import { useState, useRef, useEffect } from 'react';
import { importSubtitlesApi, importFullSrtSplitApi, importGenderCsvApi } from '../../../services/api';
import { firstTruthy } from './geminiRouteBatchHelpers';

function parseTimecodeToSeconds(raw = '') {
  const m = String(raw || '').match(/(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?/);
  if (!m) return NaN;
  const h = Number(m[1]) || 0;
  const min = Number(m[2]) || 0;
  const s = Number(m[3]) || 0;
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
  return h * 3600 + min * 60 + s + ms / 1000;
}

/**
 * Lightweight client-side check for multi-episode / full-series CSV files (e.g. EP01..EP26 or
 * timestamps spanning longer than a single episode). Ensures uploading a full-series CSV from the
 * sidebar card applies to ALL episodes even if a stage tab auto-selected only 1 episode.
 */
function detectMultiEpisodeCsvContent(csvText = '', singleEpDurationSec = 300) {
  const text = String(csvText || '').replace(/^\uFEFF/, '');
  if (!text.trim()) return false;

  const partMatches = text.match(/(?:^|,)\s*"?(?:ep|part)[\s_-]*0*\d+"?\s*(?=,)/gim);
  if (partMatches && partMatches.length > 1) {
    const distinctParts = new Set(partMatches.map((tok) => tok.replace(/[^a-z0-9]/gi, '').toLowerCase()));
    if (distinctParts.size > 1) return true;
  }

  const thresholdSec = Math.max(60, Number(singleEpDurationSec) || 300) + 30;
  const timeMatches = text.match(/\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}/g);
  if (timeMatches && timeMatches.length > 0) {
    // Check last few timestamps first (fast O(1) for sorted full-movie CSVs)
    for (let i = timeMatches.length - 1; i >= Math.max(0, timeMatches.length - 10); i--) {
      const sec = parseTimecodeToSeconds(timeMatches[i]);
      if (Number.isFinite(sec) && sec > thresholdSec) return true;
    }
  }
  return false;
}

function readFileAsUtf8(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file, 'utf-8');
  });
}

function resolveImportTarget({ episodes, selectedEpIds, activeEpisode, episodeId, targetEpisodeOverride }) {
  const selectedFirst = episodes.find((ep) => selectedEpIds.has(ep.id));
  const targetEp = firstTruthy(targetEpisodeOverride, selectedFirst, activeEpisode, episodes[0]);
  const targetEpId = firstTruthy(targetEp && targetEp.id, episodeId) || 'ep_1';
  const targetEpLabel = targetEp ? `EP${targetEp.episodeNumber || targetEp.id}` : targetEpId;
  return { targetEpId, targetEpLabel };
}

function buildImportSuccessMessage(res, targetEpLabel) {
  const count = res.count || res.segments.length;
  if (res.isKhmerDirect) {
    return `Import Subtitle ខ្មែរជោគជ័យ ${count} ឃ្លា (⚡ 0 Gemini API · រួចរាល់សម្រាប់ Edge TTS) ចូល ${targetEpLabel}!`;
  }
  return `Import ជោគជ័យ ${count} ឃ្លា ចូល ${targetEpLabel}!`;
}

export function useBatchSubtitleImport({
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
}) {
  const [isImportingSubtitles, setIsImportingSubtitles] = useState(false);
  const [isImportingGenderCsv, setIsImportingGenderCsv] = useState(false);
  const [genderCsvSummary, setGenderCsvSummary] = useState(null);
  const [importErrors, setImportErrors] = useState([]);
  const [importSuccess, setImportSuccess] = useState(null);
  const subtitleFileInputRef = useRef(null);
  const fullSrtFileInputRef = useRef(null);
  const genderCsvFileInputRef = useRef(null);
  const activeSeriesIdRef = useRef(currentSeriesId);
  activeSeriesIdRef.current = currentSeriesId;
  const importBusyRef = useRef(false);

  useEffect(() => {
    setGenderCsvSummary(null);
    setImportErrors([]);
    setImportSuccess(null);
  }, [currentSeriesId]);

  const applyImportedEpisodePatch = async (importSeriesId, targetEpId, res) => {
    if (typeof onPatchEpisode === 'function') {
      const registryPatch = res.speakerRegistry ? { speakerRegistry: res.speakerRegistry } : {};
      const clearOcrFlags = res.isKhmerDirect
        ? { status: 'translated', generationMode: 'dialogue' }
        : {};
      onPatchEpisode(
        importSeriesId,
        targetEpId,
        {
          ...clearOcrFlags,
          scriptData: {
            segments: res.segments,
            updatedAt: Date.now(),
            ...(res.isKhmerDirect ? { ocrOnly: false, source: 'imported_khmer_subtitles' } : {}),
          },
          ...registryPatch,
          audioOutdated: true,
        },
        { syncWorkspace: true }
      );
      return;
    }
    await refreshEpisodeIfOriginActive(importSeriesId, targetEpId);
  };

  const handleImportBatchSubtitleFile = async (file, importMode = 'auto', targetEpisodeOverride = null) => {
    if (!file || importBusyRef.current) return;
    importBusyRef.current = true;
    setImportErrors([]);
    setImportSuccess(null);
    setBatchError(null);
    setIsImportingSubtitles(true);

    const { targetEpId, targetEpLabel } = resolveImportTarget({
      episodes,
      selectedEpIds,
      activeEpisode,
      episodeId,
      targetEpisodeOverride,
    });
    const importSeriesId = currentSeriesId || 'drama_project';

    try {
      const content = await readFileAsUtf8(file);
      const ext = file.name.split('.').pop().toLowerCase();
      const res = await importSubtitlesApi({
        fileContent: content,
        fileType: ext === 'json' ? 'json' : 'srt',
        seriesId: importSeriesId,
        episodeId: targetEpId,
        defaultGender: narratorGender,
        force: true,
        confirmed: true,
        importMode,
        skipTranslation: importMode === 'import_only',
        translationProvider,
      });

      if (res.success && res.segments) {
        const successMsg = buildImportSuccessMessage(res, targetEpLabel);
        if (activeSeriesIdRef.current === importSeriesId) {
          setImportSuccess(successMsg);
          setBatchSuccess(successMsg);
        }
        await applyImportedEpisodePatch(importSeriesId, targetEpId, res);
      }
      if (Array.isArray(res.validationErrors) && res.validationErrors.length > 0 && activeSeriesIdRef.current === importSeriesId) {
        setImportErrors(res.validationErrors);
        setBatchError(res.validationErrors[0]);
      }
    } catch (err) {
      if (activeSeriesIdRef.current === importSeriesId) {
        const errList = (err.data && err.data.validationErrors) || [err.message || 'Import Subtitle failed'];
        setImportErrors(errList);
        setBatchError(errList[0]);
      }
    } finally {
      importBusyRef.current = false;
      setIsImportingSubtitles(false);
    }
  };

  const handleImportFullSrtSplit = async (file, importMode = 'auto') => {
    if (!file || importBusyRef.current) return;
    importBusyRef.current = true;
    setImportErrors([]);
    setImportSuccess(null);
    setBatchError(null);
    setIsImportingSubtitles(true);

    const importSeriesId = currentSeriesId || 'drama_project';
    const selectedList = episodes
      .filter((ep) => selectedEpIds.has(ep.id))
      .map((ep) => ep.id);
    const targetEpisodeIds = selectedList.length > 0 && selectedList.length < episodes.length
      ? selectedList
      : null;

    try {
      const content = await readFileAsUtf8(file);
      const res = await importFullSrtSplitApi({
        fileContent: content,
        seriesId: importSeriesId,
        episodeIds: targetEpisodeIds,
        defaultGender: narratorGender,
        importMode,
      });

      if (res.success) {
        const successMsg = res.message || `កាត់ & Import Full .SRT ចូល ${res.updatedCount || 0} ភាគជោគជ័យ!`;
        if (activeSeriesIdRef.current === importSeriesId) {
          setImportSuccess(successMsg);
          setBatchSuccess(successMsg);
        }
        if (typeof refreshSeriesIfOriginActive === 'function') {
          await refreshSeriesIfOriginActive(importSeriesId);
        }
      }
    } catch (err) {
      if (activeSeriesIdRef.current === importSeriesId) {
        const errList = (err.data && err.data.validationErrors) || [err.message || 'Auto-Split Full .SRT failed'];
        setImportErrors(errList);
        setBatchError(errList[0]);
      }
    } finally {
      importBusyRef.current = false;
      setIsImportingSubtitles(false);
    }
  };

  const handleImportGenderCsv = async (file) => {
    if (!file || importBusyRef.current) return;
    importBusyRef.current = true;
    setImportErrors([]);
    setImportSuccess(null);
    setBatchError(null);
    setIsImportingGenderCsv(true);

    const importSeriesId = currentSeriesId || 'drama_project';
    const selectedList = episodes
      .filter((ep) => selectedEpIds.has(ep.id))
      .map((ep) => ep.id);

    try {
      const content = await readFileAsUtf8(file);
      const maxSelectedDur = episodes
        .filter((ep) => selectedEpIds.has(ep.id))
        .reduce((m, ep) => Math.max(m, Number(ep?.duration || ep?.video?.durationSec || 0)), 0) || 300;
      const isFullSeriesCsv = episodes.length > 1 && detectMultiEpisodeCsvContent(content, maxSelectedDur);
      const targetEpisodeIds = !isFullSeriesCsv && selectedList.length > 0 && selectedList.length < episodes.length
        ? selectedList
        : null;

      const res = await importGenderCsvApi({
        fileContent: content,
        seriesId: importSeriesId,
        episodeIds: targetEpisodeIds,
        defaultGender: narratorGender,
        autoExpandFullCsv: true,
      });

      if (res.success) {
        const successMsg = res.message || `Import CSV ភេទ/សំឡេង ជោគជ័យ (${res.updatedCount || 0} ភាគ)!`;
        if (activeSeriesIdRef.current === importSeriesId) {
          setImportSuccess(successMsg);
          setBatchSuccess(successMsg);
          setGenderCsvSummary({
            updatedCount: res.updatedCount || 0,
            totalEpisodes: res.totalEpisodes || episodes.length,
            ...(res.genderCsvSummary || {}),
          });
        }
        if (typeof refreshSeriesIfOriginActive === 'function') {
          await refreshSeriesIfOriginActive(importSeriesId);
        }
      }
    } catch (err) {
      if (activeSeriesIdRef.current === importSeriesId) {
        const errList = (err.data && err.data.validationErrors) || [err.message || 'Import CSV ភេទ/សំឡេង បរាជ័យ'];
        setImportErrors(errList);
        setBatchError(errList[0]);
      }
    } finally {
      importBusyRef.current = false;
      setIsImportingGenderCsv(false);
    }
  };

  return {
    isImportingSubtitles,
    isImportingGenderCsv,
    genderCsvSummary,
    importErrors,
    importSuccess,
    subtitleFileInputRef,
    fullSrtFileInputRef,
    genderCsvFileInputRef,
    handleImportBatchSubtitleFile,
    handleImportFullSrtSplit,
    handleImportGenderCsv,
  };
}
