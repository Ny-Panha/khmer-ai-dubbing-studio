import { useState, useRef } from 'react';
import { importSubtitlesApi, importFullSrtSplitApi } from '../../../services/api';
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
  const [importErrors, setImportErrors] = useState([]);
  const [importSuccess, setImportSuccess] = useState(null);
  const subtitleFileInputRef = useRef(null);
  const fullSrtFileInputRef = useRef(null);

  const applyImportedEpisodePatch = async (importSeriesId, targetEpId, res) => {
    if (typeof onPatchEpisode === 'function') {
      const registryPatch = res.speakerRegistry ? { speakerRegistry: res.speakerRegistry } : {};
      onPatchEpisode(
        importSeriesId,
        targetEpId,
        {
          scriptData: { segments: res.segments, updatedAt: Date.now() },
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
    if (!file) return;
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
        setImportSuccess(successMsg);
        setBatchSuccess(successMsg);
        await applyImportedEpisodePatch(importSeriesId, targetEpId, res);
      }
      if (Array.isArray(res.validationErrors) && res.validationErrors.length > 0) {
        setImportErrors(res.validationErrors);
        setBatchError(res.validationErrors[0]);
      }
    } catch (err) {
      const errList = (err.data && err.data.validationErrors) || [err.message || 'Import Subtitle failed'];
      setImportErrors(errList);
      setBatchError(errList[0]);
    } finally {
      setIsImportingSubtitles(false);
    }
  };

  const handleImportFullSrtSplit = async (file, importMode = 'auto') => {
    if (!file) return;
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
        setImportSuccess(successMsg);
        setBatchSuccess(successMsg);
        if (typeof refreshSeriesIfOriginActive === 'function') {
          await refreshSeriesIfOriginActive(importSeriesId);
        }
      }
    } catch (err) {
      const errList = (err.data && err.data.validationErrors) || [err.message || 'Auto-Split Full .SRT failed'];
      setImportErrors(errList);
      setBatchError(errList[0]);
    } finally {
      setIsImportingSubtitles(false);
    }
  };

  return {
    isImportingSubtitles,
    importErrors,
    importSuccess,
    subtitleFileInputRef,
    fullSrtFileInputRef,
    handleImportBatchSubtitleFile,
    handleImportFullSrtSplit,
  };
}
