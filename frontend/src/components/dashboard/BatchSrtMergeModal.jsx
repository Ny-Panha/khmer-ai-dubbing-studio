import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
  X,
  Copy,
  Check,
  ClipboardPaste,
  Upload,
  Download,
  Sparkles,
  FileText,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Trash2,
  Save,
  Layers,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import {
  BATCH_GROUP_SIZE_OPTIONS,
  buildMergedEpisodeGroups,
  buildBatchMergePrompt,
  parseMergedEpisodesImport,
  mergeAccumulatedEpisodeTranslations,
  buildMergedEpisodeSegmentsForSave,
} from '../../utils/batchSrtMerge';
import { checkEpisodeHasScript, isEpisodeOcrOnlyPending } from './geminiRouteHelpers';
import { applyBridgeScriptApi } from '../../services/api/subtitlesApi';

const STORAGE_PREFIX = 'dragondub_batch_srt_merge_v1::';

function sanitizeFileSlug(str = '') {
  return String(str || 'series')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 48);
}

export default function BatchSrtMergeModal({
  isOpen,
  onClose,
  seriesId,
  activeSeries,
  episodes = [],
  selectedEpIds = null,
  onRefreshSeries = null,
  onBatchSaved = null,
}) {
  const ocrOnlyEpisodes = useMemo(
    () => (Array.isArray(episodes) ? episodes : []).filter((ep) => isEpisodeOcrOnlyPending(ep)),
    [episodes]
  );
  const allScriptedEpisodes = useMemo(
    () => (Array.isArray(episodes) ? episodes : []).filter((ep) => checkEpisodeHasScript(ep)),
    [episodes]
  );
  const selectedScriptedEpisodes = useMemo(() => {
    if (!selectedEpIds || selectedEpIds.size === 0) return allScriptedEpisodes;
    return allScriptedEpisodes.filter((ep) => selectedEpIds.has(ep.id));
  }, [allScriptedEpisodes, selectedEpIds]);

  const [scopeMode, setScopeMode] = useState(() => (ocrOnlyEpisodes.length > 0 ? 'ocr_only' : 'all_scripted'));
  const [groupSize, setGroupSize] = useState('all');
  const [activeGroupIdx, setActiveGroupIdx] = useState(0);
  const [showPreview, setShowPreview] = useState(false);

  const [accumulatedByEpId, setAccumulatedByEpId] = useState({});
  const [pasteText, setPasteText] = useState('');
  const [lastImportNotice, setLastImportNotice] = useState(null);
  const [copyFeedback, setCopyFeedback] = useState(null); // 'all' | 'prompt' | 'downloaded' | null
  const [isSaving, setIsSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState(null); // { current, total, epLabel }
  const [saveResult, setSaveResult] = useState(null); // { ok, message }

  const fileInputRef = useRef(null);
  const storageKey = `${STORAGE_PREFIX}${seriesId || activeSeries?.id || 'default'}`;

  // Reset scope nicely when opening modal
  useEffect(() => {
    if (!isOpen) return;
    setScopeMode(ocrOnlyEpisodes.length > 0 ? 'ocr_only' : 'all_scripted');
    setActiveGroupIdx(0);
    setSaveResult(null);
    setLastImportNotice(null);
    setPasteText('');
    try {
      const saved = window.localStorage?.getItem(storageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') {
          setAccumulatedByEpId(parsed);
          return;
        }
      }
    } catch (_) {}
    setAccumulatedByEpId({});
  }, [isOpen, storageKey, ocrOnlyEpisodes.length]);

  // Persist draft matches to localStorage
  useEffect(() => {
    if (!isOpen) return;
    try {
      if (Object.keys(accumulatedByEpId).length > 0) {
        window.localStorage?.setItem(storageKey, JSON.stringify(accumulatedByEpId));
      } else {
        window.localStorage?.removeItem(storageKey);
      }
    } catch (_) {}
  }, [accumulatedByEpId, isOpen, storageKey]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isSaving) onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, isSaving, onClose]);

  const scopedEpisodes = useMemo(() => {
    if (scopeMode === 'ocr_only') {
      return ocrOnlyEpisodes.length > 0 ? ocrOnlyEpisodes : allScriptedEpisodes;
    }
    if (scopeMode === 'selected') {
      return selectedScriptedEpisodes.length > 0 ? selectedScriptedEpisodes : allScriptedEpisodes;
    }
    return allScriptedEpisodes;
  }, [scopeMode, ocrOnlyEpisodes, allScriptedEpisodes, selectedScriptedEpisodes]);

  const groups = useMemo(
    () => buildMergedEpisodeGroups(scopedEpisodes, groupSize),
    [scopedEpisodes, groupSize]
  );

  const safeGroupIdx = Math.min(activeGroupIdx, Math.max(0, groups.length - 1));
  const activeGroup = groups[safeGroupIdx] || null;

  const allPreparedTargets = useMemo(() => {
    const allGroups = buildMergedEpisodeGroups(allScriptedEpisodes, 'all');
    return allGroups[0]?.episodes || [];
  }, [allScriptedEpisodes]);

  const scopedPreparedTargets = useMemo(() => {
    const flat = buildMergedEpisodeGroups(scopedEpisodes, 'all');
    return flat[0]?.episodes || [];
  }, [scopedEpisodes]);

  const glossaryEntries = useMemo(() => {
    const chars = Array.isArray(activeSeries?.glossary?.characters) ? activeSeries.glossary.characters : [];
    const terms = Array.isArray(activeSeries?.glossary?.terms) ? activeSeries.glossary.terms : [];
    return [...chars, ...terms];
  }, [activeSeries]);

  const fullCopyPromptText = useMemo(() => {
    if (!activeGroup) return '';
    return buildBatchMergePrompt(activeGroup, {
      seriesTitle: activeSeries?.title || activeSeries?.name || '',
      genre: activeSeries?.genre || '',
      glossaryEntries,
      includeSrtBody: true,
    });
  }, [activeGroup, activeSeries, glossaryEntries]);

  const uploadOnlyPromptText = useMemo(() => {
    if (!activeGroup) return '';
    return buildBatchMergePrompt(activeGroup, {
      seriesTitle: activeSeries?.title || activeSeries?.name || '',
      genre: activeSeries?.genre || '',
      glossaryEntries,
      includeSrtBody: false,
    });
  }, [activeGroup, activeSeries, glossaryEntries]);

  // Per-episode live match stats from accumulatedByEpId
  const episodeStatuses = useMemo(() => {
    return scopedPreparedTargets.map((item) => {
      const map = accumulatedByEpId[item.epId] || {};
      let matchedCount = 0;
      for (const cue of item.cues) {
        if (String(map[cue.index] || '').trim()) matchedCount++;
      }
      const isComplete = item.totalCues > 0 && matchedCount === item.totalCues;
      const isPartial = matchedCount > 0 && matchedCount < item.totalCues;
      return {
        ...item,
        matchedCount,
        isComplete,
        isPartial,
        percent: item.totalCues > 0 ? Math.round((matchedCount / item.totalCues) * 100) : 0,
      };
    });
  }, [scopedPreparedTargets, accumulatedByEpId]);

  const readyToSaveItems = useMemo(
    () => episodeStatuses.filter((item) => item.matchedCount > 0),
    [episodeStatuses]
  );
  const completeEpisodesCount = useMemo(
    () => episodeStatuses.filter((item) => item.isComplete).length,
    [episodeStatuses]
  );
  const totalScopedCues = useMemo(
    () => episodeStatuses.reduce((sum, item) => sum + item.totalCues, 0),
    [episodeStatuses]
  );
  const totalMatchedCues = useMemo(
    () => episodeStatuses.reduce((sum, item) => sum + item.matchedCount, 0),
    [episodeStatuses]
  );

  const flashCopyState = useCallback((tag) => {
    setCopyFeedback(tag);
    setTimeout(() => {
      setCopyFeedback((prev) => (prev === tag ? null : prev));
    }, 2200);
  }, []);

  const handleCopyAllWithPrompt = async () => {
    if (!fullCopyPromptText) return;
    try {
      await navigator.clipboard.writeText(fullCopyPromptText);
      flashCopyState('all');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = fullCopyPromptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      flashCopyState('all');
    }
  };

  const handleCopyUploadPrompt = async () => {
    if (!uploadOnlyPromptText) return;
    try {
      await navigator.clipboard.writeText(uploadOnlyPromptText);
      flashCopyState('prompt');
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = uploadOnlyPromptText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      flashCopyState('prompt');
    }
  };

  const handleDownloadMergedSrt = () => {
    if (!activeGroup?.mergedSrt) return;
    const slug = sanitizeFileSlug(activeSeries?.title || activeSeries?.name || seriesId || 'series');
    const filename = `${slug}_${activeGroup.rangeLabel}_ALL_chinese.srt`;
    const blob = new Blob(['\uFEFF' + activeGroup.mergedSrt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    flashCopyState('downloaded');
  };

  const ingestImportedText = useCallback((rawText, fileName = '') => {
    const targetPool = activeGroup?.episodes?.length > 0 && groupSize !== 'all'
      ? activeGroup.episodes
      : (scopedPreparedTargets.length > 0 ? scopedPreparedTargets : allPreparedTargets);

    // First try matching against all scripted episodes when `=== EP# ===` markers exist so pasting ANY EP works seamlessly
    const primaryTargets = allPreparedTargets.length > 0 ? allPreparedTargets : targetPool;
    const res = parseMergedEpisodesImport(
      rawText,
      /===|---|###|\bEP\s*\d+|ភាគ/i.test(rawText) ? primaryTargets : targetPool,
      { fileName }
    );

    if (res.totalMatchedCues === 0) {
      setLastImportNotice({
        type: 'error',
        text: fileName
          ? `រកមិនឃើញឃ្លា SRT ត្រូវគ្នាក្នុង File "${fileName}" ទេ — សូមពិនិត្យថាមាន Timecode (00:00:00,000 --> ...) និងស្លាក === EP# ===។`
          : 'រកមិនឃើញឃ្លា SRT ត្រូវគ្នាទេ — សូមប្រាកដថា ChatGPT រក្សា === EP# === និង Timecode។',
      });
      return res;
    }

    setAccumulatedByEpId((prev) => mergeAccumulatedEpisodeTranslations(prev, res.matchedByEpId));
    const strategyText =
      res.strategyUsed === 'markers'
        ? 'Auto-Split តាម === EP# ==='
        : res.strategyUsed === 'filename'
          ? `ចាប់តាមឈ្មោះ File (${fileName})`
          : res.strategyUsed === 'timestamp_resets'
            ? 'Auto-Split តាម Timecode Reset'
            : 'Auto-Split តាមលំដាប់ឃ្លា';

    setLastImportNotice({
      type: 'success',
      text: `✅ ${strategyText}: ចាប់បាន ${res.totalMatchedEpisodes} ភាគ (${res.totalMatchedCues} ឃ្លា${res.completeEpisodesCount > 0 ? ` · ${res.completeEpisodesCount} ភាគពេញ 100%` : ''})${res.unmatchedMarkers.length > 0 ? ` • រំលងស្លាកមិនស្គាល់: ${res.unmatchedMarkers.join(', ')}` : ''}`,
    });
    return res;
  }, [activeGroup, groupSize, scopedPreparedTargets, allPreparedTargets]);

  const handlePasteFromClipboard = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip || !clip.trim()) {
        setLastImportNotice({ type: 'error', text: 'Clipboard ទទេ — សូម Copy ចម្លើយពី ChatGPT ជាមុនសិន។' });
        return;
      }
      setPasteText(clip);
      ingestImportedText(clip);
    } catch (_) {
      setLastImportNotice({
        type: 'error',
        text: 'Browser មិនអនុញ្ញាតអាន Clipboard អូតូទេ — សូមចុច Ctrl+V ចូលប្រអប់ Paste ខាងក្រោមផ្ទាល់។',
      });
    }
  };

  const handleApplyTextareaPaste = () => {
    if (!pasteText.trim()) return;
    ingestImportedText(pasteText);
  };

  const handleImportFiles = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    let combinedMatchedEps = new Set();
    let combinedMatchedCues = 0;
    let firstFilePreview = '';

    for (const file of files) {
      try {
        const text = await file.text();
        if (!firstFilePreview) firstFilePreview = text.slice(0, 4000);
        const res = ingestImportedText(text, file.name);
        if (res?.matchedByEpId) {
          Object.keys(res.matchedByEpId).forEach((id) => combinedMatchedEps.add(id));
          combinedMatchedCues += res.totalMatchedCues || 0;
        }
      } catch (err) {
        setLastImportNotice({ type: 'error', text: `អាន File "${file.name}" បរាជ័យ: ${err.message}` });
      }
    }

    if (files.length > 1 && combinedMatchedCues > 0) {
      setLastImportNotice({
        type: 'success',
        text: `✅ Import ${files.length} Files ជោគជ័យ: Auto-Split បាន ${combinedMatchedEps.size} ភាគ (${combinedMatchedCues} ឃ្លា)!`,
      });
    }
    if (firstFilePreview) {
      setPasteText(firstFilePreview);
    }
  };

  const handleClearMatches = () => {
    setAccumulatedByEpId({});
    setPasteText('');
    setLastImportNotice(null);
    setSaveResult(null);
    try {
      window.localStorage?.removeItem(storageKey);
    } catch (_) {}
  };

  const handleSaveAllMatched = async () => {
    if (isSaving || readyToSaveItems.length === 0) return;
    const resolvedSeriesId = activeSeries?.id || seriesId;
    if (!resolvedSeriesId) return;

    setIsSaving(true);
    setSaveResult(null);
    const savedEpIds = [];
    const failedEps = [];

    try {
      for (let i = 0; i < readyToSaveItems.length; i++) {
        const item = readyToSaveItems[i];
        setSaveProgress({
          current: i + 1,
          total: readyToSaveItems.length,
          epLabel: `EP${item.epNum}`,
        });

        const translatedMap = accumulatedByEpId[item.epId] || {};
        const mergedSegments = buildMergedEpisodeSegmentsForSave(item, translatedMap);

        try {
          const res = await applyBridgeScriptApi({
            seriesId: resolvedSeriesId,
            episodeId: item.epId,
            segments: mergedSegments,
            sourceMode: 'episode',
          });
          if (res?.success) {
            savedEpIds.push(item.epId);
          } else {
            failedEps.push(`EP${item.epNum}: ${res?.error || 'Save failed'}`);
          }
        } catch (err) {
          failedEps.push(`EP${item.epNum}: ${err?.message || 'Network error'}`);
        }
      }

      if (savedEpIds.length > 0) {
        setAccumulatedByEpId((prev) => {
          const next = { ...prev };
          savedEpIds.forEach((id) => delete next[id]);
          return next;
        });
        if (typeof onRefreshSeries === 'function') {
          await onRefreshSeries();
        }
        if (typeof onBatchSaved === 'function') {
          onBatchSaved({ savedCount: savedEpIds.length, failedCount: failedEps.length });
        }
      }

      if (failedEps.length === 0) {
        setSaveResult({
          ok: true,
          message: `🎉 រក្សាទុកជោគជ័យទាំង ${savedEpIds.length} ភាគ (0 Gemini API · រក្សាភេទប្រុស/ស្រី & Timecode 100%)! រួចរាល់សម្រាប់ជំហាន 2. សំឡេង AI (TTS)។`,
        });
      } else {
        setSaveResult({
          ok: false,
          message: `រក្សាទុកបាន ${savedEpIds.length} ភាគ, បរាជ័យ ${failedEps.length} ភាគ (${failedEps.slice(0, 3).join(' | ')})`,
        });
      }
    } finally {
      setIsSaving(false);
      setSaveProgress(null);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      data-testid="batch-srt-merge-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isSaving) onClose?.();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10060,
        background: 'rgba(5, 7, 12, 0.82)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }}
    >
      <div
        style={{
          width: 'min(1140px, 100%)',
          maxHeight: '92vh',
          background: '#12141D',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          borderRadius: 12,
          boxShadow: '0 24px 64px rgba(0, 0, 0, 0.65)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: '#E2E8F0',
        }}
      >
        {/* ── HEADER ── */}
        <div
          style={{
            padding: '13px 18px',
            background: '#171A26',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <div
              style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: 'rgba(16, 185, 129, 0.16)',
                border: '1px solid rgba(52, 211, 153, 0.42)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#34D399',
                flexShrink: 0,
              }}
            >
              <Layers size={16} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: '14.5px', fontWeight: 800, color: '#F8FAFC', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>Merge All .SRT Bridge (ផ្គុំគ្រប់ភាគជា ១)</span>
                <span
                  style={{
                    fontSize: '10.5px',
                    fontFamily: 'var(--font-mono)',
                    padding: '2px 7px',
                    borderRadius: 999,
                    background: 'rgba(16, 185, 129, 0.15)',
                    border: '1px solid rgba(52, 211, 153, 0.4)',
                    color: '#6EE7B7',
                  }}
                >
                  Copy/File ១ ដង → Auto-Split គ្រប់ភាគ
                </span>
              </div>
              <div style={{ fontSize: '11.5px', color: '#94A3B8', marginTop: 2 }}>
                នាំចេញ Subtitle ចិនគ្រប់ភាគរួមគ្នា (មានស្លាក === EP# ===) → ប្រែក្នុង ChatGPT → Paste ឬ Import File វិញដាក់ចូលគ្រប់ភាគស្វ័យប្រវត្តិ (0 Gemini API)
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={isSaving}
            onClick={() => onClose?.()}
            style={{
              width: 30,
              height: 30,
              borderRadius: 7,
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              color: '#CBD5E1',
              cursor: isSaving ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
            aria-label="Close Merge All SRT Bridge"
          >
            <X size={15} />
          </button>
        </div>

        {/* ── TOP CONTROLS: SCOPE & GROUP SIZE ── */}
        <div
          style={{
            padding: '10px 18px',
            background: '#141722',
            borderBottom: '1px solid rgba(255, 255, 255, 0.07)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11px', fontWeight: 700, color: '#94A3B8', marginRight: 2 }}>ជ្រើសភាគ:</span>
            {[
              { id: 'ocr_only', label: `SRT ចិន (${ocrOnlyEpisodes.length})`, disabled: ocrOnlyEpisodes.length === 0 },
              { id: 'all_scripted', label: `គ្រប់ភាគមាន Script (${allScriptedEpisodes.length})`, disabled: allScriptedEpisodes.length === 0 },
              { id: 'selected', label: `តាមភាគដែលធីក (${selectedScriptedEpisodes.length})`, disabled: selectedScriptedEpisodes.length === 0 },
            ].map((opt) => {
              const active = scopeMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={opt.disabled || isSaving}
                  onClick={() => {
                    setScopeMode(opt.id);
                    setActiveGroupIdx(0);
                  }}
                  style={{
                    height: 27,
                    padding: '0 10px',
                    borderRadius: 6,
                    fontSize: '11.5px',
                    fontWeight: 700,
                    cursor: opt.disabled ? 'not-allowed' : 'pointer',
                    opacity: opt.disabled ? 0.4 : 1,
                    background: active ? 'rgba(56, 189, 248, 0.18)' : 'rgba(255, 255, 255, 0.04)',
                    border: `1px solid ${active ? 'rgba(56, 189, 248, 0.5)' : 'rgba(255, 255, 255, 0.1)'}`,
                    color: active ? '#7DD3FC' : '#CBD5E1',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span style={{ fontSize: '11px', fontWeight: 700, color: '#94A3B8' }}>ការផ្គុំ:</span>
            {BATCH_GROUP_SIZE_OPTIONS.map((sz) => {
              const active = groupSize === sz;
              return (
                <button
                  key={String(sz)}
                  type="button"
                  disabled={isSaving}
                  onClick={() => {
                    setGroupSize(sz);
                    setActiveGroupIdx(0);
                  }}
                  style={{
                    height: 27,
                    padding: '0 9px',
                    borderRadius: 6,
                    fontSize: '11.5px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    background: active ? 'rgba(16, 185, 129, 0.18)' : 'rgba(255, 255, 255, 0.04)',
                    border: `1px solid ${active ? 'rgba(52, 211, 153, 0.5)' : 'rgba(255, 255, 255, 0.1)'}`,
                    color: active ? '#6EE7B7' : '#CBD5E1',
                  }}
                >
                  {sz === 'all' ? 'ទាំងអស់ (1 ដុំ)' : `ម្ដង ${sz} ភាគ`}
                </button>
              );
            })}
          </div>
        </div>

        {/* Group Selector Strip when split into multiple groups */}
        {groups.length > 1 && (
          <div
            style={{
              padding: '8px 18px',
              background: '#10121B',
              borderBottom: '1px solid rgba(255, 255, 255, 0.06)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              overflowX: 'auto',
            }}
          >
            {groups.map((grp, idx) => {
              const isAct = idx === safeGroupIdx;
              const grpDone = grp.episodes.every((e) => {
                const st = episodeStatuses.find((s) => s.epId === e.epId);
                return st?.isComplete;
              });
              return (
                <button
                  key={grp.groupIndex}
                  type="button"
                  onClick={() => setActiveGroupIdx(idx)}
                  style={{
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 6,
                    fontSize: '11px',
                    fontWeight: 700,
                    fontFamily: 'var(--font-mono)',
                    whiteSpace: 'nowrap',
                    cursor: 'pointer',
                    background: isAct
                      ? 'rgba(56, 189, 248, 0.18)'
                      : grpDone
                        ? 'rgba(16, 185, 129, 0.12)'
                        : 'rgba(255, 255, 255, 0.03)',
                    border: `1px solid ${isAct ? 'rgba(56, 189, 248, 0.5)' : grpDone ? 'rgba(52, 211, 153, 0.4)' : 'rgba(255, 255, 255, 0.09)'}`,
                    color: isAct ? '#7DD3FC' : grpDone ? '#6EE7B7' : '#94A3B8',
                  }}
                >
                  {grpDone ? '✓ ' : ''}{grp.label} ({grp.totalCues} ឃ្លា)
                </button>
              );
            })}
          </div>
        )}

        {/* ── MAIN 2-COLUMN WORKSPACE ── */}
        <div
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: 16,
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
            gap: 14,
            alignItems: 'start',
          }}
        >
          {/* LEFT: EXPORT MERGED CHINESE .SRT */}
          <div
            style={{
              background: '#171A26',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: 10,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 11,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#F8FAFC', display: 'flex', alignItems: 'center', gap: 6 }}>
                <FileText size={14} color="#38BDF8" />
                <span>1. នាំចេញ Subtitle ចិន (Export)</span>
              </div>
              {activeGroup && (
                <span
                  style={{
                    fontSize: '11px',
                    fontFamily: 'var(--font-mono)',
                    color: '#38BDF8',
                    fontWeight: 700,
                  }}
                >
                  {activeGroup.rangeLabel} • {activeGroup.episodeCount} ភាគ • {activeGroup.totalCues} ឃ្លា
                </span>
              )}
            </div>

            {!activeGroup ? (
              <div style={{ padding: 20, textAlign: 'center', fontSize: '12px', color: '#94A3B8' }}>
                មិនទាន់មានភាគណាមាន Subtitle ចិន / Script នៅឡើយទេ។
              </div>
            ) : (
              <>
                {/* 1-Click Export Action Buttons */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                    <button
                      type="button"
                      data-testid="btn-batch-merge-copy-all"
                      onClick={handleCopyAllWithPrompt}
                      style={{
                        height: 38,
                        padding: '0 12px',
                        borderRadius: 8,
                        background: copyFeedback === 'all' ? 'rgba(16, 185, 129, 0.28)' : 'rgba(16, 185, 129, 0.18)',
                        border: '1px solid rgba(52, 211, 153, 0.5)',
                        color: '#6EE7B7',
                        fontSize: '12px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                      }}
                    >
                      {copyFeedback === 'all' ? <Check size={14} /> : <Copy size={14} />}
                      <span>{copyFeedback === 'all' ? 'បាន Copy All ហើយ!' : 'Copy All + Prompt'}</span>
                    </button>

                    <button
                      type="button"
                      data-testid="btn-batch-merge-download-file"
                      onClick={handleDownloadMergedSrt}
                      style={{
                        height: 38,
                        padding: '0 12px',
                        borderRadius: 8,
                        background: copyFeedback === 'downloaded' ? 'rgba(56, 189, 248, 0.28)' : 'rgba(56, 189, 248, 0.16)',
                        border: '1px solid rgba(56, 189, 248, 0.48)',
                        color: '#7DD3FC',
                        fontSize: '12px',
                        fontWeight: 800,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 6,
                      }}
                    >
                      {copyFeedback === 'downloaded' ? <Check size={14} /> : <Download size={14} />}
                      <span>{copyFeedback === 'downloaded' ? 'បាន Download ហើយ!' : 'Download 1 File (.srt)'}</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    data-testid="btn-batch-merge-copy-upload-prompt"
                    onClick={handleCopyUploadPrompt}
                    style={{
                      height: 32,
                      padding: '0 12px',
                      borderRadius: 7,
                      background: 'rgba(255, 255, 255, 0.04)',
                      border: '1px solid rgba(255, 255, 255, 0.12)',
                      color: copyFeedback === 'prompt' ? '#6EE7B7' : '#CBD5E1',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 6,
                    }}
                  >
                    {copyFeedback === 'prompt' ? <Check size={13} /> : <Sparkles size={13} color="#38BDF8" />}
                    <span>
                      {copyFeedback === 'prompt'
                        ? 'បាន Copy Prompt សម្រាប់ Upload File ហើយ!'
                        : 'Copy Prompt ខ្លី (សម្រាប់ពេល Upload File .srt ចូល ChatGPT)'}
                    </span>
                  </button>
                </div>

                {/* Quick Tips */}
                <div
                  style={{
                    padding: '9px 11px',
                    borderRadius: 8,
                    background: 'rgba(56, 189, 248, 0.07)',
                    border: '1px solid rgba(56, 189, 248, 0.2)',
                    fontSize: '11.5px',
                    color: '#BAE6FD',
                    lineHeight: 1.55,
                  }}
                >
                  <div><strong>របៀបប្រើលឿនបំផុត (File):</strong> ចុច <strong>Download 1 File (.srt)</strong> → Upload File ចូល ChatGPT → ចុច <strong>Copy Prompt ខ្លី</strong> ផ្ញើឱ្យវាប្រែ → ទាញយក File មក <strong>Import File</strong> វិញ!</div>
                  <div style={{ marginTop: 4, color: '#94A3B8' }}>
                    💡 បើ ChatGPT ឆ្លើយដាច់ជា ២–៣ សារ (ឧ. ម្ដង 3–5 ភាគ) បងគ្រាន់តែចុច <strong>Paste All</strong> តគ្នាមួយសារម្ដង ប្រព័ន្ធនឹងបូកបញ្ចូលគ្រប់ភាគដោយស្វ័យប្រវត្តិ!
                  </div>
                </div>

                {/* Collapsible Merged SRT Preview */}
                <div
                  style={{
                    borderRadius: 8,
                    border: '1px solid rgba(255, 255, 255, 0.08)',
                    background: '#0C0E15',
                    overflow: 'hidden',
                  }}
                >
                  <button
                    type="button"
                    onClick={() => setShowPreview((p) => !p)}
                    style={{
                      width: '100%',
                      padding: '7px 11px',
                      background: 'transparent',
                      border: 'none',
                      color: '#94A3B8',
                      fontSize: '11px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <span>មើលគំរូ Merged .SRT ({activeGroup.rangeLabel})</span>
                    {showPreview ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>
                  {showPreview && (
                    <pre
                      style={{
                        margin: 0,
                        padding: '8px 11px',
                        maxHeight: 200,
                        overflowY: 'auto',
                        borderTop: '1px solid rgba(255, 255, 255, 0.06)',
                        fontFamily: 'var(--font-mono)',
                        fontSize: '11px',
                        color: '#CBD5E1',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                      }}
                    >
                      {activeGroup.mergedSrt.slice(0, 3500)}
                      {activeGroup.mergedSrt.length > 3500 ? '\n... (កាត់បង្ហាញត្រឹមគំរូ — Copy/Download នឹងបានពេញ 100%)' : ''}
                    </pre>
                  )}
                </div>
              </>
            )}
          </div>

          {/* RIGHT: IMPORT / PASTE & AUTO-SPLIT */}
          <div
            style={{
              background: '#171A26',
              border: '1px solid rgba(255, 255, 255, 0.08)',
              borderRadius: 10,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 11,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ fontSize: '13px', fontWeight: 800, color: '#F8FAFC', display: 'flex', alignItems: 'center', gap: 6 }}>
                <ClipboardPaste size={14} color="#34D399" />
                <span>2. បញ្ចូលអត្ថបទខ្មែរវិញ (Import &amp; Auto-Split)</span>
              </div>
              {readyToSaveItems.length > 0 && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={handleClearMatches}
                  style={{
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 5,
                    background: 'rgba(239, 68, 68, 0.12)',
                    border: '1px solid rgba(239, 68, 68, 0.3)',
                    color: '#FCA5A5',
                    fontSize: '10.5px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <Trash2 size={11} />
                  <span>សម្អាត</span>
                </button>
              )}
            </div>

            {/* 1-Click Paste All + Import File(s) */}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button
                type="button"
                data-testid="btn-batch-merge-paste-all"
                disabled={isSaving}
                onClick={handlePasteFromClipboard}
                style={{
                  height: 38,
                  padding: '0 12px',
                  borderRadius: 8,
                  background: 'rgba(16, 185, 129, 0.18)',
                  border: '1px solid rgba(52, 211, 153, 0.5)',
                  color: '#6EE7B7',
                  fontSize: '12px',
                  fontWeight: 800,
                  cursor: isSaving ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                <ClipboardPaste size={14} />
                <span>Paste All (1-Click)</span>
              </button>

              <button
                type="button"
                data-testid="btn-batch-merge-import-file"
                disabled={isSaving}
                onClick={() => fileInputRef.current?.click()}
                style={{
                  height: 38,
                  padding: '0 12px',
                  borderRadius: 8,
                  background: 'rgba(56, 189, 248, 0.16)',
                  border: '1px solid rgba(56, 189, 248, 0.48)',
                  color: '#7DD3FC',
                  fontSize: '12px',
                  fontWeight: 800,
                  cursor: isSaving ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                <Upload size={14} />
                <span>Import File (.srt / .txt)</span>
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".srt,.txt,.vtt"
                multiple
                onChange={handleImportFiles}
                style={{ display: 'none' }}
              />
            </div>

            {/* Manual Paste Box */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea
                data-testid="textarea-batch-merge-paste"
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                onPaste={(e) => {
                  const pasted = e.clipboardData?.getData('text');
                  if (pasted && pasted.trim()) {
                    setTimeout(() => ingestImportedText(pasted), 0);
                  }
                }}
                placeholder={'Paste ចម្លើយ ChatGPT នៅទីនេះ (មាន === EP6 === ... === EP25 ===) ឬចុចប៊ូតុង Import File ខាងលើ...\nប្រព័ន្ធនឹង Auto-Split បែងចែកចូលគ្រប់ភាគស្វ័យប្រវត្តិ!'}
                rows={4}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  padding: '9px 11px',
                  borderRadius: 8,
                  background: '#0C0E15',
                  border: '1px solid rgba(255, 255, 255, 0.12)',
                  color: '#E2E8F0',
                  fontFamily: 'var(--font-mono)',
                  fontSize: '11.5px',
                  lineHeight: 1.5,
                  resize: 'vertical',
                }}
              />
              {pasteText.trim().length > 0 && (
                <button
                  type="button"
                  onClick={handleApplyTextareaPaste}
                  style={{
                    alignSelf: 'flex-end',
                    height: 26,
                    padding: '0 10px',
                    borderRadius: 6,
                    background: 'rgba(56, 189, 248, 0.14)',
                    border: '1px solid rgba(56, 189, 248, 0.4)',
                    color: '#7DD3FC',
                    fontSize: '11px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  Auto-Split ពីប្រអប់ Paste
                </button>
              )}
            </div>

            {/* Last Import Feedback Banner */}
            {lastImportNotice && (
              <div
                style={{
                  padding: '8px 11px',
                  borderRadius: 7,
                  fontSize: '11.5px',
                  fontWeight: 600,
                  background: lastImportNotice.type === 'success' ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.14)',
                  border: `1px solid ${lastImportNotice.type === 'success' ? 'rgba(52, 211, 153, 0.42)' : 'rgba(239, 68, 68, 0.42)'}`,
                  color: lastImportNotice.type === 'success' ? '#6EE7B7' : '#FCA5A5',
                }}
              >
                {lastImportNotice.text}
              </div>
            )}

            {/* Live Per-Episode Auto-Split Match Grid */}
            <div
              style={{
                borderRadius: 8,
                background: '#0E1018',
                border: '1px solid rgba(255, 255, 255, 0.08)',
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11.5px' }}>
                <span style={{ fontWeight: 700, color: '#CBD5E1' }}>
                  ស្ថានភាព Auto-Split ({completeEpisodesCount}/{episodeStatuses.length} ភាគពេញ)
                </span>
                <span style={{ fontFamily: 'var(--font-mono)', color: '#34D399', fontWeight: 700 }}>
                  {totalMatchedCues}/{totalScopedCues} ឃ្លា
                </span>
              </div>

              {/* Progress Bar */}
              <div style={{ height: 5, borderRadius: 999, background: 'rgba(255, 255, 255, 0.07)', overflow: 'hidden' }}>
                <div
                  style={{
                    height: '100%',
                    width: `${totalScopedCues > 0 ? Math.min(100, Math.round((totalMatchedCues / totalScopedCues) * 100)) : 0}%`,
                    background: 'linear-gradient(90deg, #38BDF8 0%, #34D399 100%)',
                    transition: 'width 0.2s ease',
                  }}
                />
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))',
                  gap: 6,
                  maxHeight: 190,
                  overflowY: 'auto',
                  paddingRight: 2,
                }}
              >
                {episodeStatuses.map((st) => (
                  <div
                    key={st.epId}
                    data-testid={`batch-merge-ep-status-${st.epId}`}
                    style={{
                      padding: '5px 8px',
                      borderRadius: 6,
                      background: st.isComplete
                        ? 'rgba(16, 185, 129, 0.15)'
                        : st.isPartial
                          ? 'rgba(245, 158, 11, 0.14)'
                          : 'rgba(255, 255, 255, 0.03)',
                      border: `1px solid ${st.isComplete ? 'rgba(52, 211, 153, 0.45)' : st.isPartial ? 'rgba(245, 158, 11, 0.42)' : 'rgba(255, 255, 255, 0.07)'}`,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 4,
                      fontFamily: 'var(--font-mono)',
                      fontSize: '10.5px',
                    }}
                  >
                    <span style={{ fontWeight: 800, color: st.isComplete ? '#6EE7B7' : st.isPartial ? '#FDE68A' : '#94A3B8' }}>
                      EP{st.epNum}
                    </span>
                    <span style={{ color: st.isComplete ? '#34D399' : st.isPartial ? '#FBBF24' : '#64748B', fontWeight: 700 }}>
                      {st.matchedCount}/{st.totalCues}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* ── SAVE RESULT BANNER ── */}
        {saveResult && (
          <div
            style={{
              margin: '0 18px 10px',
              padding: '9px 13px',
              borderRadius: 8,
              background: saveResult.ok ? 'rgba(16, 185, 129, 0.16)' : 'rgba(239, 68, 68, 0.16)',
              border: `1px solid ${saveResult.ok ? 'rgba(52, 211, 153, 0.48)' : 'rgba(239, 68, 68, 0.48)'}`,
              color: saveResult.ok ? '#6EE7B7' : '#FCA5A5',
              fontSize: '12px',
              fontWeight: 700,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            }}
          >
            {saveResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
            <span>{saveResult.message}</span>
          </div>
        )}

        {/* ── FOOTER ── */}
        <div
          style={{
            padding: '12px 18px',
            background: '#171A26',
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div style={{ fontSize: '11.5px', color: '#94A3B8' }}>
            {saveProgress
              ? `កំពុងរក្សាទុក ${saveProgress.epLabel} (${saveProgress.current}/${saveProgress.total})...`
              : `រក្សាទុក 100% មិនប្រើ Gemini API • រក្សាសំឡេងប្រុស/ស្រី + Timecode ដើមគ្រប់ភាគ`}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => onClose?.()}
              style={{
                height: 36,
                padding: '0 14px',
                borderRadius: 8,
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                color: '#CBD5E1',
                fontSize: '12px',
                fontWeight: 700,
                cursor: isSaving ? 'not-allowed' : 'pointer',
              }}
            >
              បិទ
            </button>
            <button
              type="button"
              data-testid="btn-batch-merge-save-all"
              disabled={isSaving || readyToSaveItems.length === 0}
              onClick={handleSaveAllMatched}
              style={{
                height: 36,
                padding: '0 16px',
                borderRadius: 8,
                background: readyToSaveItems.length > 0 ? '#10B981' : 'rgba(255, 255, 255, 0.06)',
                border: 'none',
                color: readyToSaveItems.length > 0 ? '#06120D' : '#64748B',
                fontSize: '12.5px',
                fontWeight: 800,
                cursor: isSaving || readyToSaveItems.length === 0 ? 'not-allowed' : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
              }}
            >
              {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
              <span>
                {isSaving
                  ? `កំពុង Save (${saveProgress?.current || 0}/${saveProgress?.total || 0})...`
                  : `Save ចូលគ្រប់ភាគ (${readyToSaveItems.length} ភាគ)`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
