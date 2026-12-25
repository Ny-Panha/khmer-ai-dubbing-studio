import { useState, useRef, useEffect } from 'react';
import { importSubtitlesApi, importFullSrtSplitApi, importGenderCsvApi } from '../../../services/api';
import { cancelPendingSeriesSync } from '../../../utils/projectStorage';
import {
  applyExplicitImportReplacementToSegments,
  normalizeImportReportSummary,
  buildHonestImportBannerMessage,
  resolveGenderCsvImportTarget,
} from '../../../utils/subtitleImportReplace';
import { firstTruthy } from './geminiRouteBatchHelpers';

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
  const report = normalizeImportReportSummary(res, 1);
  if (report.message) return report.message;
  const honest = buildHonestImportBannerMessage(report, 'single_srt', targetEpLabel);
  if (honest) return honest;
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
  const [subtitleImportReport, setSubtitleImportReport] = useState(null);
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
    setSubtitleImportReport(null);
    setImportErrors([]);
    setImportSuccess(null);
  }, [currentSeriesId]);

  const applyImportedEpisodePatch = async (importSeriesId, targetEpId, res) => {
    cancelPendingSeriesSync(importSeriesId, [targetEpId]);
    if (typeof onPatchEpisode === 'function') {
      const registryPatch = res.speakerRegistry ? { speakerRegistry: res.speakerRegistry } : {};
      const clearOcrFlags = res.isKhmerDirect
        ? { status: 'translated', generationMode: 'dialogue' }
        : {};
      const importTimestamp = Number(res.lastImportAt || res.updatedAt || Date.now());
      onPatchEpisode(
        importSeriesId,
        targetEpId,
        (prevEp) => {
          const prevSegs = Array.isArray(prevEp?.scriptData?.segments) ? prevEp.scriptData.segments : [];
          const replaced = applyExplicitImportReplacementToSegments(prevSegs, res.segments || []);
          const hasAudioInvalidated = Boolean(
            (Number(res.audioInvalidatedCount) || 0) > 0 ||
            replaced.hasAnyAudioInvalidated ||
            replaced.replacedCount > 0 ||
            replaced.voiceChangedCount > 0
          );
          return {
            ...clearOcrFlags,
            scriptData: {
              segments: replaced.segments,
              updatedAt: importTimestamp,
              lastImportAt: importTimestamp,
              ...(res.isKhmerDirect ? { ocrOnly: false, source: 'imported_khmer_subtitles' } : {}),
            },
            ...registryPatch,
            ...(hasAudioInvalidated ? {
              audioOutdated: true,
              fullAudioUrl: null,
              fullAudioPath: null,
            } : {}),
            lastModified: importTimestamp,
          };
        },
        { syncWorkspace: true, forceReplaceScript: true }
      );
      return;
    }
    await refreshEpisodeIfOriginActive(importSeriesId, targetEpId, { forceReplace: true });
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
        const report = normalizeImportReportSummary(res, 1);
        const successMsg = buildImportSuccessMessage(res, targetEpLabel);
        if (activeSeriesIdRef.current === importSeriesId) {
          setSubtitleImportReport(report);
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
        translationProvider,
      });

      if (res.success) {
        cancelPendingSeriesSync(importSeriesId, targetEpisodeIds);
        const report = normalizeImportReportSummary(res, targetEpisodeIds ? targetEpisodeIds.length : episodes.length);
        const successMsg = report.unmatchedEpisodesCount > 0
          ? buildHonestImportBannerMessage(report, 'full_srt')
          : (res.message || buildHonestImportBannerMessage(report, 'full_srt'));
        if (activeSeriesIdRef.current === importSeriesId) {
          setSubtitleImportReport(report);
          setImportSuccess(successMsg);
          setBatchSuccess(successMsg);
        }
        if (typeof refreshSeriesIfOriginActive === 'function') {
          await refreshSeriesIfOriginActive(importSeriesId, { force: true });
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
    const { episodeIds: targetEpisodeIds, autoExpandFullCsv } = resolveGenderCsvImportTarget(episodes, selectedEpIds);

    try {
      const content = await readFileAsUtf8(file);

      const res = await importGenderCsvApi({
        fileContent: content,
        seriesId: importSeriesId,
        episodeIds: targetEpisodeIds,
        defaultGender: narratorGender,
        autoExpandFullCsv,
      });

      if (res.success) {
        cancelPendingSeriesSync(importSeriesId, targetEpisodeIds);
        const report = normalizeImportReportSummary(res, targetEpisodeIds ? targetEpisodeIds.length : episodes.length);
        const successMsg = report.unmatchedEpisodesCount > 0
          ? buildHonestImportBannerMessage(report, 'gender_csv')
          : (res.message || buildHonestImportBannerMessage(report, 'gender_csv'));
        if (activeSeriesIdRef.current === importSeriesId) {
          setImportSuccess(successMsg);
          setBatchSuccess(successMsg);
          setGenderCsvSummary({
            updatedCount: report.matchedEpisodes,
            matchedEpisodes: report.matchedEpisodes,
            totalEpisodes: report.totalEpisodes,
            unmatchedEpisodesCount: report.unmatchedEpisodesCount,
            unmatchedEpisodes: report.unmatchedEpisodes,
            matchedClips: report.matchedClips,
            replacedClips: report.replacedClips,
            voiceChangedClips: report.voiceChangedClips,
            audioInvalidatedClips: report.audioInvalidatedClips,
            ...(res.genderCsvSummary || {}),
            femaleCount: report.femaleCount,
            maleCount: report.maleCount,
            lowConfidenceCount: report.lowConfidenceCount,
          });
        }
        if (typeof refreshSeriesIfOriginActive === 'function') {
          await refreshSeriesIfOriginActive(importSeriesId, { force: true });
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
    subtitleImportReport,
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
