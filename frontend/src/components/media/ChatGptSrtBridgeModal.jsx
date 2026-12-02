import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  X, Copy, Check, ClipboardPaste, Upload, Download, ExternalLink,
  AlertTriangle, CheckCircle2, ArrowRight, ArrowLeft, Loader2,
  Trash2, Sparkles, FileText, RotateCcw, Layers
} from 'lucide-react';
import { applyBridgeScriptApi } from '../../services/api';
import {
  DEFAULT_BRIDGE_CHUNK_SIZE,
  AUTO_SINGLE_CHUNK_MAX_CUES,
  BRIDGE_CHUNK_SIZE_OPTIONS,
  parseBridgeSrt,
  segmentsToBridgeCues,
  buildBridgeChunks,
  extractSeriesGlossaryLines,
  buildChatGptChunkPrompt,
  matchAndValidatePastedChunk,
  mergeBridgeTranslationsToSrt,
  mergeBridgeTranslationsToSegments,
} from '../../utils/chatgptSrtBridge';

function getDraftStorageKey(seriesId, episodeId) {
  return `dragondub_chatgpt_bridge_v1:${seriesId || 'default'}:${episodeId || 'ep_1'}`;
}

async function copyTextSafe(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text);
    return true;
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  return ok;
}

export default function ChatGptSrtBridgeModal({
  isOpen,
  onClose,
  seriesId = null,
  episodeId = null,
  activeSeries = null,
  activeEpisode = null,
  scriptData = null,
  selectedGenre = 'auto',
  narratorGender = 'male',
  initialCustomDirection = '',
  onSaved = null,
}) {
  const episodeSegments = useMemo(
    () => (Array.isArray(scriptData?.segments) ? scriptData.segments : []),
    [scriptData?.segments]
  );

  const [sourceMode, setSourceMode] = useState(() => (episodeSegments.length > 0 ? 'episode' : 'external_srt'));
  const [externalFileName, setExternalFileName] = useState('');
  const [externalCues, setExternalCues] = useState([]);
  const [externalLoadError, setExternalLoadError] = useState(null);

  const [chunkSize, setChunkSize] = useState(() => (
    episodeSegments.length > 0 && episodeSegments.length <= AUTO_SINGLE_CHUNK_MAX_CUES
      ? 'all'
      : DEFAULT_BRIDGE_CHUNK_SIZE
  ));
  const [activeChunkIdx, setActiveChunkIdx] = useState(0);
  const [includeMasterPrompt, setIncludeMasterPrompt] = useState(true);
  const [includePrevContext, setIncludePrevContext] = useState(true);
  const [customDirection, setCustomDirection] = useState(initialCustomDirection || '');

  // Pasted raw ChatGPT text keyed by chunk key `${startIndex}-${endIndex}` AND canonical translated map by cue index
  const [rawPasteByChunkKey, setRawPasteByChunkKey] = useState({});
  const [translatedByIndex, setTranslatedByIndex] = useState({});
  const [copiedChunkKeys, setCopiedChunkKeys] = useState({});
  const [justCopiedKey, setJustCopiedKey] = useState(null);

  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [clipboardNotice, setClipboardNotice] = useState(null);

  const srtInputRef = useRef(null);
  const draftLoadedRef = useRef('');

  const resolvedSeriesId = seriesId || activeSeries?.id || activeEpisode?.seriesId || 'drama_project';
  const resolvedEpisodeId = episodeId || activeEpisode?.id || 'ep_1';
  const draftKey = useMemo(
    () => getDraftStorageKey(resolvedSeriesId, resolvedEpisodeId),
    [resolvedSeriesId, resolvedEpisodeId]
  );

  // Restore saved draft for this episode when opening modal
  useEffect(() => {
    if (!isOpen) return;
    if (draftLoadedRef.current === draftKey) return;
    draftLoadedRef.current = draftKey;

    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          if (parsed.sourceMode === 'external_srt' && Array.isArray(parsed.externalCues) && parsed.externalCues.length > 0) {
            setSourceMode('external_srt');
            setExternalFileName(parsed.externalFileName || 'imported.srt');
            setExternalCues(parsed.externalCues);
          } else if (episodeSegments.length > 0) {
            setSourceMode('episode');
          }
          const hasSavedTranslations = parsed.translatedByIndex && Object.keys(parsed.translatedByIndex).length > 0;
          if (parsed.chunkSize === 'all') {
            setChunkSize('all');
          } else if (Number.isFinite(parsed.chunkSize) && hasSavedTranslations) {
            setChunkSize(parsed.chunkSize);
          } else {
            const count = parsed.sourceMode === 'external_srt' && Array.isArray(parsed.externalCues) && parsed.externalCues.length > 0
              ? parsed.externalCues.length
              : episodeSegments.length;
            setChunkSize(count > 0 && count <= AUTO_SINGLE_CHUNK_MAX_CUES ? 'all' : DEFAULT_BRIDGE_CHUNK_SIZE);
          }
          if (parsed.rawPasteByChunkKey && typeof parsed.rawPasteByChunkKey === 'object') {
            setRawPasteByChunkKey(parsed.rawPasteByChunkKey);
          }
          if (parsed.translatedByIndex && typeof parsed.translatedByIndex === 'object') {
            setTranslatedByIndex(parsed.translatedByIndex);
          }
          if (parsed.copiedChunkKeys && typeof parsed.copiedChunkKeys === 'object') {
            setCopiedChunkKeys(parsed.copiedChunkKeys);
          }
          if (typeof parsed.customDirection === 'string') {
            setCustomDirection(parsed.customDirection);
          }
          return;
        }
      }
    } catch (_) {}

    // Default fresh state for episode
    setSourceMode(episodeSegments.length > 0 ? 'episode' : 'external_srt');
    setChunkSize(
      episodeSegments.length > 0 && episodeSegments.length <= AUTO_SINGLE_CHUNK_MAX_CUES
        ? 'all'
        : DEFAULT_BRIDGE_CHUNK_SIZE
    );
    setRawPasteByChunkKey({});
    setTranslatedByIndex({});
    setCopiedChunkKeys({});
    setActiveChunkIdx(0);
    setSaveError(null);
  }, [isOpen, draftKey, episodeSegments.length]);

  // Auto-save draft progress to localStorage so user never loses translated chunks
  useEffect(() => {
    if (!isOpen) return;
    try {
      const payload = {
        sourceMode,
        externalFileName,
        externalCues: sourceMode === 'external_srt' ? externalCues : [],
        chunkSize,
        rawPasteByChunkKey,
        translatedByIndex,
        copiedChunkKeys,
        customDirection,
        savedAt: Date.now(),
      };
      localStorage.setItem(draftKey, JSON.stringify(payload));
    } catch (_) {}
  }, [isOpen, draftKey, sourceMode, externalFileName, externalCues, chunkSize, rawPasteByChunkKey, translatedByIndex, copiedChunkKeys, customDirection]);

  // Active cues list based on source mode
  const cues = useMemo(() => {
    if (sourceMode === 'external_srt') return externalCues;
    return segmentsToBridgeCues(episodeSegments);
  }, [sourceMode, externalCues, episodeSegments]);

  const chunks = useMemo(() => buildBridgeChunks(cues, chunkSize), [cues, chunkSize]);

  // Keep activeChunkIdx within valid bounds when chunkSize or cues change
  const safeActiveChunkIdx = chunks.length > 0 ? Math.min(activeChunkIdx, chunks.length - 1) : 0;
  const activeChunk = chunks[safeActiveChunkIdx] || null;
  const activeChunkKey = activeChunk ? `${activeChunk.startIndex}-${activeChunk.endIndex}` : '';

  const glossaryLines = useMemo(
    () => extractSeriesGlossaryLines(activeSeries, episodeSegments),
    [activeSeries, episodeSegments]
  );

  // Per-chunk status computed from translatedByIndex & raw pasted validation
  const chunkStatuses = useMemo(() => {
    return chunks.map((chunk) => {
      const key = `${chunk.startIndex}-${chunk.endIndex}`;
      const rawText = rawPasteByChunkKey[key] || '';
      if (rawText.trim()) {
        return { key, ...matchAndValidatePastedChunk(chunk, rawText) };
      }
      // Check if cues in this chunk already have translations from previous chunkSize split
      let matched = 0;
      const missing = [];
      for (const c of chunk.cues) {
        if (String(translatedByIndex[c.index] || '').trim()) {
          matched++;
        } else {
          missing.push(c.index);
        }
      }
      return {
        key,
        ok: matched === chunk.cues.length && chunk.cues.length > 0,
        empty: matched === 0,
        parsedCount: matched,
        expectedCount: chunk.cues.length,
        matchedCount: matched,
        missingIndices: missing,
        extraCount: 0,
        renumberedFallback: false,
        qualityIssues: [],
        parseWarnings: [],
        translatedByIndex: {},
      };
    });
  }, [chunks, rawPasteByChunkKey, translatedByIndex]);

  const activeChunkStatus = chunkStatuses[safeActiveChunkIdx] || null;

  const activePromptText = useMemo(() => {
    if (!activeChunk) return '';
    return buildChatGptChunkPrompt(activeChunk, {
      totalChunks: chunks.length,
      includeMasterPrompt,
      includePrevContext,
      genre: selectedGenre,
      customDirection,
      glossaryLines,
      prevTranslatedMap: translatedByIndex,
    });
  }, [
    activeChunk,
    chunks.length,
    includeMasterPrompt,
    includePrevContext,
    selectedGenre,
    customDirection,
    glossaryLines,
    translatedByIndex,
  ]);

  const totalTranslatedCount = useMemo(() => {
    if (cues.length === 0) return 0;
    let count = 0;
    for (const c of cues) {
      if (String(translatedByIndex[c.index] || '').trim()) count++;
    }
    return count;
  }, [cues, translatedByIndex]);

  const completedChunksCount = useMemo(
    () => chunkStatuses.filter((st) => st.ok).length,
    [chunkStatuses]
  );

  const overallPercent = cues.length > 0 ? Math.round((totalTranslatedCount / cues.length) * 100) : 0;

  const handleLoadExternalSrt = (file) => {
    if (!file) return;
    setExternalLoadError(null);
    const reader = new FileReader();
    reader.onerror = () => setExternalLoadError('មិនអាចអាន File .srt បានទេ');
    reader.onload = (e) => {
      const content = String(e.target?.result || '');
      const parsed = parseBridgeSrt(content);
      if (!parsed.cues || parsed.cues.length === 0) {
        setExternalLoadError('រកមិនឃើញឃ្លា Subtitle ត្រឹមត្រូវក្នុង File .srt នេះទេ!');
        return;
      }
      // Normalize sequential indices 1..N while keeping original timestamps
      const normalized = parsed.cues.map((c, idx) => ({
        ...c,
        index: idx + 1,
      }));
      setSourceMode('external_srt');
      setExternalFileName(file.name);
      setExternalCues(normalized);
      setChunkSize(normalized.length <= AUTO_SINGLE_CHUNK_MAX_CUES ? 'all' : DEFAULT_BRIDGE_CHUNK_SIZE);
      setRawPasteByChunkKey({});
      setTranslatedByIndex({});
      setCopiedChunkKeys({});
      setActiveChunkIdx(0);
      setSaveError(null);
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleCopyActiveChunk = useCallback(async () => {
    if (!activePromptText || !activeChunkKey) return;
    try {
      await copyTextSafe(activePromptText);
      setCopiedChunkKeys((prev) => ({ ...prev, [activeChunkKey]: true }));
      setJustCopiedKey(activeChunkKey);
      setClipboardNotice(null);
      setTimeout(() => {
        setJustCopiedKey((cur) => (cur === activeChunkKey ? null : cur));
      }, 2800);
    } catch (err) {
      setClipboardNotice(`មិនអាច Copy បានដោយស្វ័យប្រវត្តិ (${err.message}) — សូម select & Ctrl+C`);
    }
  }, [activePromptText, activeChunkKey]);

  const applyPastedTextForChunk = useCallback((chunk, key, text) => {
    setRawPasteByChunkKey((prev) => ({ ...prev, [key]: text }));
    const res = matchAndValidatePastedChunk(chunk, text);
    setTranslatedByIndex((prev) => {
      const next = { ...prev };
      for (const c of chunk.cues) {
        if (res.translatedByIndex[c.index]) {
          next[c.index] = res.translatedByIndex[c.index];
        } else {
          delete next[c.index];
        }
      }
      return next;
    });
  }, []);

  const handlePasteFromClipboard = useCallback(async () => {
    if (!activeChunk || !activeChunkKey) return;
    setClipboardNotice(null);
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
        setClipboardNotice('Browser មិនអនុញ្ញាតអាន Clipboard ដោយផ្ទាល់ទេ — សូមចុច Ctrl+V ក្នុងប្រអប់ខាងក្រោម');
        return;
      }
      const clipText = await navigator.clipboard.readText();
      if (!clipText || !clipText.trim()) {
        setClipboardNotice('Clipboard ទទេ! សូម Copy ចម្លើយពី ChatGPT ជាមុនសិន។');
        return;
      }
      applyPastedTextForChunk(activeChunk, activeChunkKey, clipText);
    } catch (_) {
      setClipboardNotice('សូមចុច Ctrl+V ក្នុងប្រអប់ខាងក្រោម (Browser សុំសិទ្ធិ Clipboard)');
    }
  }, [activeChunk, activeChunkKey, applyPastedTextForChunk]);

  const handleDownloadMergedSrt = () => {
    if (cues.length === 0) return;
    const mergedSrt = mergeBridgeTranslationsToSrt(cues, translatedByIndex);
    const blob = new Blob(['\uFEFF' + mergedSrt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const baseName = externalFileName
      ? externalFileName.replace(/\.srt$/i, '')
      : `${activeEpisode?.title || resolvedEpisodeId || 'episode'}`;
    a.href = url;
    a.download = `${baseName}_khmer_chatgpt.srt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleResetDraft = () => {
    setRawPasteByChunkKey({});
    setTranslatedByIndex({});
    setCopiedChunkKeys({});
    setActiveChunkIdx(0);
    setSaveError(null);
    setClipboardNotice(null);
    try {
      localStorage.removeItem(draftKey);
    } catch (_) {}
  };

  const handleApplyToEpisode = async () => {
    if (isSaving || cues.length === 0 || totalTranslatedCount === 0) return;
    setIsSaving(true);
    setSaveError(null);

    try {
      const mergedSegments = mergeBridgeTranslationsToSegments(
        sourceMode,
        episodeSegments,
        cues,
        translatedByIndex
      );

      const res = await applyBridgeScriptApi({
        seriesId: resolvedSeriesId,
        episodeId: resolvedEpisodeId,
        segments: mergedSegments,
        sourceMode,
        defaultGender: narratorGender,
      });

      if (!res?.success) {
        throw new Error(res?.error || 'រក្សាទុក ChatGPT Bridge បរាជ័យ');
      }

      try {
        localStorage.removeItem(draftKey);
      } catch (_) {}

      if (typeof onSaved === 'function') {
        await onSaved(res, mergedSegments);
      }
      onClose?.();
    } catch (err) {
      setSaveError(err.message || 'រក្សាទុក ChatGPT Bridge បរាជ័យ');
    } finally {
      setIsSaving(false);
    }
  };

  if (!isOpen) return null;

  const currentPasteValue = activeChunkKey ? (rawPasteByChunkKey[activeChunkKey] || '') : '';
  const hasNextChunk = safeActiveChunkIdx < chunks.length - 1;
  const hasPrevChunk = safeActiveChunkIdx > 0;

  return (
    <div
      data-testid="modal-chatgpt-srt-bridge"
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(5, 7, 12, 0.82)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10050,
        padding: 16,
      }}
      onClick={() => !isSaving && onClose?.()}
    >
      <div
        style={{
          background: '#12141D',
          border: '1px solid rgba(56, 189, 248, 0.28)',
          borderRadius: 12,
          width: 'min(1040px, 96vw)',
          maxHeight: '92vh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.78)',
          color: '#F8FAFC',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Hidden .srt file input */}
        <input
          ref={srtInputRef}
          type="file"
          accept=".srt,.txt"
          data-testid="input-bridge-external-srt"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) handleLoadExternalSrt(f);
            e.target.value = '';
          }}
        />

        {/* 1. Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '13px 18px',
            background: '#171A26',
            borderBottom: '1px solid rgba(255, 255, 255, 0.08)',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                background: 'rgba(16, 185, 129, 0.14)',
                border: '1px solid rgba(52, 211, 153, 0.35)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#34D399',
                flexShrink: 0,
              }}
            >
              <Sparkles size={17} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: '14.5px', fontWeight: 700, color: '#F8FAFC' }}>
                  ChatGPT 1-Click SRT Bridge
                </span>
                <span
                  style={{
                    fontSize: '10px',
                    fontFamily: 'var(--font-mono)',
                    fontWeight: 700,
                    padding: '2px 7px',
                    borderRadius: 4,
                    background: 'rgba(16, 185, 129, 0.16)',
                    color: '#34D399',
                    border: '1px solid rgba(52, 211, 153, 0.3)',
                  }}
                >
                  0 GEMINI API · FREE
                </span>
              </div>
              <div style={{ fontSize: '11.5px', color: '#8E9EB5', marginTop: 1 }}>
                កាត់ SRT ជាដុំ ភ្ជាប់ Master Prompt → Copy ដាក់ ChatGPT Web → Paste ត្រឡប់មកវិញ → ចុច Generate TTS
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <a
              href="https://chatgpt.com"
              target="_blank"
              rel="noopener noreferrer"
              style={{
                height: 32,
                padding: '0 11px',
                borderRadius: 6,
                border: '1px solid rgba(56, 189, 248, 0.35)',
                background: 'rgba(56, 189, 248, 0.12)',
                color: '#7DD3FC',
                fontSize: '11.5px',
                fontWeight: 600,
                textDecoration: 'none',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <span>បើក ChatGPT Web</span>
              <ExternalLink size={12} />
            </a>
            <button
              type="button"
              onClick={() => !isSaving && onClose?.()}
              aria-label="Close ChatGPT Bridge"
              style={{
                width: 32,
                height: 32,
                borderRadius: 6,
                border: '1px solid rgba(255, 255, 255, 0.1)',
                background: '#1E2231',
                color: '#A8B5C8',
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* 2. Source & Chunk Controls Toolbar */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 8,
            padding: '10px 18px',
            background: '#12141D',
            borderBottom: '1px solid rgba(255, 255, 255, 0.07)',
          }}
        >
          {/* Left: Source Switcher */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {episodeSegments.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSourceMode('episode');
                  setActiveChunkIdx(0);
                  setExternalLoadError(null);
                }}
                style={{
                  height: 30,
                  padding: '0 10px',
                  borderRadius: 6,
                  fontSize: '11.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  border: sourceMode === 'episode'
                    ? '1px solid rgba(56, 189, 248, 0.5)'
                    : '1px solid rgba(255, 255, 255, 0.1)',
                  background: sourceMode === 'episode'
                    ? 'rgba(56, 189, 248, 0.14)'
                    : '#171A26',
                  color: sourceMode === 'episode' ? '#7DD3FC' : '#A8B5C8',
                }}
              >
                <Layers size={12} />
                <span>Script ភាគនេះ ({episodeSegments.length} ឃ្លា)</span>
              </button>
            )}

            <button
              type="button"
              data-testid="btn-bridge-load-srt"
              onClick={() => srtInputRef.current?.click()}
              style={{
                height: 30,
                padding: '0 10px',
                borderRadius: 6,
                fontSize: '11.5px',
                fontWeight: 600,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                border: sourceMode === 'external_srt' && externalCues.length > 0
                  ? '1px solid rgba(52, 211, 153, 0.5)'
                  : '1px solid rgba(255, 255, 255, 0.12)',
                background: sourceMode === 'external_srt' && externalCues.length > 0
                  ? 'rgba(16, 185, 129, 0.14)'
                  : '#171A26',
                color: sourceMode === 'external_srt' && externalCues.length > 0 ? '#6EE7B7' : '#E2E8F0',
              }}
            >
              <Upload size={12} />
              <span>
                {sourceMode === 'external_srt' && externalCues.length > 0
                  ? `${externalFileName} (${externalCues.length} ឃ្លា)`
                  : 'ផ្ទុក File .SRT ពីម៉ាស៊ីន'}
              </span>
            </button>
          </div>

          {/* Right: Chunk Size & Prompt Toggles */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: '11.5px', color: '#A8B5C8' }}>
              <span>ទំហំ ១ ដុំ:</span>
              <select
                data-testid="select-bridge-chunk-size"
                value={chunkSize}
                onChange={(e) => {
                  const val = e.target.value;
                  setChunkSize(val === 'all' ? 'all' : Number(val));
                  setActiveChunkIdx(0);
                }}
                style={{
                  height: 28,
                  padding: '0 8px',
                  borderRadius: 5,
                  background: '#171A26',
                  color: '#F8FAFC',
                  border: '1px solid rgba(255, 255, 255, 0.14)',
                  fontSize: '11.5px',
                  fontFamily: 'var(--font-mono)',
                  cursor: 'pointer',
                }}
              >
                {BRIDGE_CHUNK_SIZE_OPTIONS.map((sz) => (
                  <option key={sz} value={sz}>
                    {sz === 'all'
                      ? 'ទាំងអស់ (1 ដុំ — Copy ១ ដងចប់)'
                      : `${sz} ឃ្លា/ដុំ${sz === DEFAULT_BRIDGE_CHUNK_SIZE ? ' (វីដេអូវែង)' : ''}`}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '11px', color: '#CBD5E1', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={includeMasterPrompt}
                onChange={(e) => setIncludeMasterPrompt(e.target.checked)}
                style={{ accentColor: '#38BDF8', margin: 0 }}
              />
              <span>Master Prompt</span>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '11px', color: '#CBD5E1', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={includePrevContext}
                onChange={(e) => setIncludePrevContext(e.target.checked)}
                style={{ accentColor: '#38BDF8', margin: 0 }}
              />
              <span>បរិបទ 2 ឃ្លាមុន</span>
            </label>
          </div>
        </div>

        {/* 3. Body */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {externalLoadError && (
            <div style={{ padding: '8px 11px', borderRadius: 6, background: 'rgba(239, 68, 68, 0.12)', border: '1px solid rgba(239, 68, 68, 0.35)', color: '#FCA5A5', fontSize: '12px', display: 'flex', alignItems: 'center', gap: 6 }}>
              <AlertTriangle size={14} />
              <span>{externalLoadError}</span>
            </div>
          )}

          {cues.length === 0 ? (
            <div
              style={{
                padding: '44px 20px',
                borderRadius: 10,
                border: '1.5px dashed rgba(52, 211, 153, 0.35)',
                background: 'rgba(16, 185, 129, 0.04)',
                textAlign: 'center',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 10,
              }}
            >
              <FileText size={32} color="#34D399" />
              <div style={{ fontSize: '14px', fontWeight: 700, color: '#F8FAFC' }}>
                ផ្ទុក File .SRT ដើម្បីចាប់ផ្ដើម ChatGPT Bridge
              </div>
              <div style={{ fontSize: '12px', color: '#8E9EB5', maxWidth: 420, lineHeight: 1.6 }}>
                គាំទ្រ File .srt ចិន / អង់គ្លេស រហូតដល់ 700+ ឃ្លា (វីដេអូ ១ ម៉ោង) — UI នឹងកាត់ជាដុំ ៨០–១០០ ឃ្លាដោយស្វ័យប្រវត្តិ។
              </div>
              <button
                type="button"
                onClick={() => srtInputRef.current?.click()}
                style={{
                  marginTop: 4,
                  height: 36,
                  padding: '0 16px',
                  borderRadius: 6,
                  border: 'none',
                  background: '#059669',
                  color: '#FFFFFF',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <Upload size={14} />
                <span>ជ្រើសរើស File .SRT</span>
              </button>
            </div>
          ) : (
            <>
              {/* Overall Progress + Chunk Pills */}
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: '#171A26',
                  border: '1px solid rgba(255, 255, 255, 0.07)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: '#E2E8F0' }}>
                    វឌ្ឍនភាព៖{' '}
                    <span style={{ fontFamily: 'var(--font-mono)', color: '#34D399', fontWeight: 700 }}>
                      {completedChunksCount}/{chunks.length} ដុំ
                    </span>
                    <span style={{ color: '#7A8BA3', margin: '0 6px' }}>•</span>
                    <span style={{ fontFamily: 'var(--font-mono)', color: '#7DD3FC', fontWeight: 700 }}>
                      {totalTranslatedCount}/{cues.length} ឃ្លា ({overallPercent}%)
                    </span>
                  </div>
                  {glossaryLines.length > 0 && (
                    <span style={{ fontSize: '10.5px', color: '#94A3B8' }}>
                      Glossary តួអង្គភ្ជាប់ស្រាប់៖ <strong style={{ color: '#7DD3FC' }}>{glossaryLines.length}</strong>
                    </span>
                  )}
                </div>

                {/* Progress Track */}
                <div style={{ width: '100%', height: 6, borderRadius: 999, background: '#090A0F', overflow: 'hidden' }}>
                  <div
                    style={{
                      width: `${overallPercent}%`,
                      height: '100%',
                      background: overallPercent >= 100 ? '#10B981' : '#38BDF8',
                      transition: 'width 0.25s ease',
                    }}
                  />
                </div>

                  {chunks.length > 1 && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                      {chunks.map((chunk, idx) => {
                        const st = chunkStatuses[idx];
                        const isActive = idx === safeActiveChunkIdx;
                        const isCopied = Boolean(copiedChunkKeys[st.key]);
                        const hasWarn = !st.empty && (!st.ok || st.qualityIssues.length > 0);

                        let borderCol = 'rgba(255, 255, 255, 0.1)';
                        let bgCol = '#12141D';
                        let textCol = '#A8B5C8';
                        if (st.ok && st.qualityIssues.length === 0) {
                          borderCol = isActive ? '#34D399' : 'rgba(52, 211, 153, 0.4)';
                          bgCol = 'rgba(16, 185, 129, 0.14)';
                          textCol = '#6EE7B7';
                        } else if (hasWarn) {
                          borderCol = isActive ? '#F59E0B' : 'rgba(245, 158, 11, 0.45)';
                          bgCol = 'rgba(245, 158, 11, 0.12)';
                          textCol = '#FDE68A';
                        } else if (isActive) {
                          borderCol = '#38BDF8';
                          bgCol = 'rgba(56, 189, 248, 0.15)';
                          textCol = '#7DD3FC';
                        } else if (isCopied) {
                          borderCol = 'rgba(56, 189, 248, 0.3)';
                          bgCol = 'rgba(56, 189, 248, 0.06)';
                          textCol = '#CBD5E1';
                        }

                        return (
                          <button
                            key={st.key}
                            type="button"
                            data-testid={`btn-bridge-chunk-${chunk.chunkNumber}`}
                            onClick={() => setActiveChunkIdx(idx)}
                            style={{
                              padding: '4px 9px',
                              borderRadius: 6,
                              border: `1.5px solid ${borderCol}`,
                              background: bgCol,
                              color: textCol,
                              fontSize: '11px',
                              fontWeight: isActive ? 700 : 600,
                              fontFamily: 'var(--font-mono)',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 5,
                            }}
                            title={`ដុំទី ${chunk.chunkNumber}: ឃ្លា #${chunk.startIndex}..#${chunk.endIndex} (${st.matchedCount}/${st.expectedCount})`}
                          >
                            {st.ok && st.qualityIssues.length === 0 ? (
                              <CheckCircle2 size={11} color="#34D399" />
                            ) : hasWarn ? (
                              <AlertTriangle size={11} color="#F59E0B" />
                            ) : null}
                            <span>ដុំ {chunk.chunkNumber}</span>
                            <span style={{ opacity: 0.72, fontSize: '10px' }}>
                              #{chunk.startIndex}-{chunk.endIndex}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {chunkSize === 'all' && cues.length > 220 && (
                    <div style={{ fontSize: '11px', color: '#FDE68A' }}>
                      ⚠️ មាន {cues.length} ឃ្លា — បើ ChatGPT កាត់ចម្លើយដាច់ សូមប្ដូរ `ទំហំ ១ ដុំ` ទៅ 90 ឃ្លា/ដុំ។
                    </div>
                  )}
              </div>

              {/* Optional Custom Direction Note */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: '11px', color: '#8E9EB5', fontWeight: 600, flexShrink: 0 }}>
                  Direction (ស្រេចចិត្ត):
                </span>
                <input
                  type="text"
                  value={customDirection}
                  onChange={(e) => setCustomDirection(e.target.value)}
                  placeholder="ឧ. រឿងសម័យ CEO, តួប្រុស Lin Feng, តួស្រី Su Mei, សង្សារហៅ បង/អូន..."
                  style={{
                    flex: 1,
                    height: 30,
                    padding: '0 10px',
                    borderRadius: 6,
                    background: '#07080C',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    color: '#F8FAFC',
                    fontSize: '11.5px',
                  }}
                />
              </div>

              {/* 2-Column Active Chunk Workspace */}
              {activeChunk && (
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                    gap: 12,
                    alignItems: 'stretch',
                  }}
                >
                  {/* STEP 1: Copy Prompt + SRT */}
                  <div
                    style={{
                      background: '#171A26',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: 8,
                      padding: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 9,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#7DD3FC' }}>
                        {chunks.length === 1
                          ? `1. Copy ទាំងអស់ (#${activeChunk.startIndex}–#${activeChunk.endIndex})`
                          : `1. Copy ដុំទី ${activeChunk.chunkNumber}/${chunks.length} (#${activeChunk.startIndex}–#${activeChunk.endIndex})`}
                      </div>
                      <span style={{ fontSize: '10.5px', fontFamily: 'var(--font-mono)', color: '#8E9EB5' }}>
                        {activeChunk.cues.length} ឃ្លា
                      </span>
                    </div>

                    <button
                      type="button"
                      data-testid="btn-bridge-copy-chunk"
                      onClick={handleCopyActiveChunk}
                      style={{
                        width: '100%',
                        height: 38,
                        borderRadius: 6,
                        border: justCopiedKey === activeChunkKey
                          ? '1px solid rgba(52, 211, 153, 0.6)'
                          : 'none',
                        background: justCopiedKey === activeChunkKey ? '#059669' : '#0369A1',
                        color: '#FFFFFF',
                        fontSize: '12.5px',
                        fontWeight: 700,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 7,
                      }}
                    >
                      {justCopiedKey === activeChunkKey ? (
                        <>
                          <Check size={15} />
                          <span>
                            {chunks.length === 1
                              ? 'បាន Copy ទាំងអស់! ទៅ Paste ក្នុង ChatGPT'
                              : `បាន Copy ដុំទី ${activeChunk.chunkNumber}! ទៅ Paste ក្នុង ChatGPT`}
                          </span>
                        </>
                      ) : (
                        <>
                          <Copy size={14} />
                          <span>
                            {chunks.length === 1
                              ? `Copy Prompt + SRT ទាំងអស់ (${activeChunk.cues.length} ឃ្លា)`
                              : `Copy Prompt + SRT ដុំទី ${activeChunk.chunkNumber}`}
                          </span>
                        </>
                      )}
                    </button>

                    <textarea
                      readOnly
                      value={activePromptText}
                      rows={13}
                      style={{
                        width: '100%',
                        flex: 1,
                        minHeight: 240,
                        padding: '9px 10px',
                        borderRadius: 6,
                        background: '#07080C',
                        border: '1px solid rgba(255, 255, 255, 0.08)',
                        color: '#CBD5E1',
                        fontFamily: 'var(--font-mono)',
                        fontSize: '11px',
                        lineHeight: 1.5,
                        resize: 'vertical',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>

                  {/* STEP 2: Paste ChatGPT Reply */}
                  <div
                    style={{
                      background: '#171A26',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: 8,
                      padding: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 9,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                      <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#6EE7B7' }}>
                        {chunks.length === 1
                          ? '2. Paste ចម្លើយ SRT ខ្មែរទាំងអស់'
                          : `2. Paste ចម្លើយ SRT ខ្មែរ (ដុំទី ${activeChunk.chunkNumber})`}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <button
                          type="button"
                          data-testid="btn-bridge-paste-clipboard"
                          onClick={handlePasteFromClipboard}
                          style={{
                            height: 28,
                            padding: '0 9px',
                            borderRadius: 5,
                            border: '1px solid rgba(52, 211, 153, 0.4)',
                            background: 'rgba(16, 185, 129, 0.14)',
                            color: '#6EE7B7',
                            fontSize: '11px',
                            fontWeight: 600,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                          }}
                        >
                          <ClipboardPaste size={12} />
                          <span>Paste ពី Clipboard</span>
                        </button>
                        {currentPasteValue && (
                          <button
                            type="button"
                            onClick={() => applyPastedTextForChunk(activeChunk, activeChunkKey, '')}
                            style={{
                              height: 28,
                              padding: '0 8px',
                              borderRadius: 5,
                              border: '1px solid rgba(255, 255, 255, 0.1)',
                              background: '#1E2231',
                              color: '#94A3B8',
                              fontSize: '11px',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                            }}
                            title="សម្អាតដុំនេះ"
                          >
                            <Trash2 size={11} />
                          </button>
                        )}
                      </div>
                    </div>

                    {clipboardNotice && (
                      <div style={{ fontSize: '11px', color: '#FDE68A', background: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: 5, padding: '5px 8px' }}>
                        {clipboardNotice}
                      </div>
                    )}

                    <textarea
                      data-testid="textarea-bridge-paste"
                      value={currentPasteValue}
                      onChange={(e) => applyPastedTextForChunk(activeChunk, activeChunkKey, e.target.value)}
                      placeholder={`Paste ចម្លើយ SRT ពី ChatGPT សម្រាប់ដុំទី ${activeChunk.chunkNumber} (#${activeChunk.startIndex}..#${activeChunk.endIndex}) ដាក់ទីនេះ...\n(អាច Paste ទាំង \`\`\`srt ... \`\`\` បាន ប្រព័ន្ធចាប់យកដោយស្វ័យប្រវត្តិ)`}
                      rows={13}
                      style={{
                        width: '100%',
                        flex: 1,
                        minHeight: 240,
                        padding: '9px 10px',
                        borderRadius: 6,
                        background: '#07080C',
                        border: activeChunkStatus?.ok && activeChunkStatus.qualityIssues.length === 0
                          ? '1px solid rgba(52, 211, 153, 0.5)'
                          : (!activeChunkStatus?.empty && !activeChunkStatus?.ok
                            ? '1px solid rgba(245, 158, 11, 0.55)'
                            : '1px solid rgba(255, 255, 255, 0.1)'),
                        color: '#F8FAFC',
                        fontFamily: 'var(--font-mono)',
                        fontSize: '11.5px',
                        lineHeight: 1.5,
                        resize: 'vertical',
                        boxSizing: 'border-box',
                      }}
                    />

                    {/* Instant Validation Strip */}
                    {activeChunkStatus && !activeChunkStatus.empty && (
                      <div
                        data-testid="bridge-chunk-validation"
                        style={{
                          padding: '8px 10px',
                          borderRadius: 6,
                          fontSize: '11.5px',
                          background: activeChunkStatus.ok && activeChunkStatus.qualityIssues.length === 0
                            ? 'rgba(16, 185, 129, 0.12)'
                            : 'rgba(245, 158, 11, 0.12)',
                          border: activeChunkStatus.ok && activeChunkStatus.qualityIssues.length === 0
                            ? '1px solid rgba(52, 211, 153, 0.35)'
                            : '1px solid rgba(245, 158, 11, 0.35)',
                          color: activeChunkStatus.ok && activeChunkStatus.qualityIssues.length === 0
                            ? '#6EE7B7'
                            : '#FDE68A',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 5,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <span style={{ fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                            {activeChunkStatus.ok && activeChunkStatus.qualityIssues.length === 0 ? (
                              <CheckCircle2 size={13} color="#34D399" />
                            ) : (
                              <AlertTriangle size={13} color="#F59E0B" />
                            )}
                            <span>
                              ផ្គូផ្គងបាន {activeChunkStatus.matchedCount}/{activeChunkStatus.expectedCount} ឃ្លា
                              {activeChunkStatus.renumberedFallback ? ' (Auto-matched តាម Timecode)' : ''}
                            </span>
                          </span>

                          {activeChunkStatus.ok && hasNextChunk ? (
                            <button
                              type="button"
                              data-testid="btn-bridge-next-chunk"
                              onClick={() => setActiveChunkIdx((prev) => Math.min(chunks.length - 1, prev + 1))}
                              style={{
                                height: 26,
                                padding: '0 10px',
                                borderRadius: 5,
                                border: 'none',
                                background: '#059669',
                                color: '#FFFFFF',
                                fontSize: '11px',
                                fontWeight: 700,
                                cursor: 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <span>ដុំបន្ទាប់ (ដុំ {activeChunk.chunkNumber + 1})</span>
                              <ArrowRight size={12} />
                            </button>
                          ) : activeChunkStatus.ok && !hasNextChunk ? (
                            <button
                              type="button"
                              onClick={handleApplyToEpisode}
                              disabled={isSaving}
                              style={{
                                height: 26,
                                padding: '0 10px',
                                borderRadius: 5,
                                border: 'none',
                                background: '#059669',
                                color: '#FFFFFF',
                                fontSize: '11px',
                                fontWeight: 700,
                                cursor: isSaving ? 'not-allowed' : 'pointer',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                              }}
                            >
                              <CheckCircle2 size={12} />
                              <span>រក្សាទុកចូលភាគឥឡូវនេះ</span>
                            </button>
                          ) : null}
                        </div>

                        {activeChunkStatus.missingIndices.length > 0 && (
                          <div style={{ fontSize: '10.5px', color: '#FCA5A5' }}>
                            ខ្វះឃ្លាលេខ៖{' '}
                            {activeChunkStatus.missingIndices.slice(0, 12).map((n) => `#${n}`).join(', ')}
                            {activeChunkStatus.missingIndices.length > 12 ? ` (+${activeChunkStatus.missingIndices.length - 12} ទៀត)` : ''}
                          </div>
                        )}

                        {activeChunkStatus.qualityIssues.length > 0 && (
                          <div style={{ fontSize: '10.5px', color: '#FDE68A' }}>
                            ⚠️ ពិនិត្យគុណភាព ({activeChunkStatus.qualityIssues.length} ឃ្លា)៖{' '}
                            {activeChunkStatus.qualityIssues.slice(0, 4).map((q) => `#${q.index} (${q.reason})`).join(', ')}
                          </div>
                        )}

                        {activeChunkStatus.parseWarnings.length > 0 && activeChunkStatus.matchedCount === 0 && (
                          <div style={{ fontSize: '10.5px', color: '#FCA5A5' }}>
                            {activeChunkStatus.parseWarnings[0]}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Chunk Prev / Next Navigation Row */}
              {chunks.length > 1 && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <button
                    type="button"
                    disabled={!hasPrevChunk}
                    onClick={() => setActiveChunkIdx((i) => Math.max(0, i - 1))}
                    style={{
                      height: 30,
                      padding: '0 11px',
                      borderRadius: 6,
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      background: '#171A26',
                      color: hasPrevChunk ? '#E2E8F0' : '#475569',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      cursor: hasPrevChunk ? 'pointer' : 'not-allowed',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <ArrowLeft size={12} />
                    <span>ដុំមុន</span>
                  </button>

                  <span style={{ fontSize: '11.5px', fontFamily: 'var(--font-mono)', color: '#8E9EB5' }}>
                    ដុំ {safeActiveChunkIdx + 1} / {chunks.length}
                  </span>

                  <button
                    type="button"
                    disabled={!hasNextChunk}
                    onClick={() => setActiveChunkIdx((i) => Math.min(chunks.length - 1, i + 1))}
                    style={{
                      height: 30,
                      padding: '0 11px',
                      borderRadius: 6,
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                      background: '#171A26',
                      color: hasNextChunk ? '#E2E8F0' : '#475569',
                      fontSize: '11.5px',
                      fontWeight: 600,
                      cursor: hasNextChunk ? 'pointer' : 'not-allowed',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <span>ដុំបន្ទាប់</span>
                    <ArrowRight size={12} />
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* 4. Footer Actions */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
            padding: '12px 18px',
            background: '#171A26',
            borderTop: '1px solid rgba(255, 255, 255, 0.08)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              disabled={cues.length === 0 || totalTranslatedCount === 0}
              onClick={handleDownloadMergedSrt}
              style={{
                height: 34,
                padding: '0 12px',
                borderRadius: 6,
                border: '1px solid rgba(255, 255, 255, 0.12)',
                background: '#1E2231',
                color: cues.length > 0 && totalTranslatedCount > 0 ? '#E2E8F0' : '#475569',
                fontSize: '11.5px',
                fontWeight: 600,
                cursor: cues.length > 0 && totalTranslatedCount > 0 ? 'pointer' : 'not-allowed',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
              }}
            >
              <Download size={13} />
              <span>ទាញយក .SRT ខ្មែរ</span>
            </button>

            {totalTranslatedCount > 0 && (
              <button
                type="button"
                onClick={handleResetDraft}
                style={{
                  height: 34,
                  padding: '0 10px',
                  borderRadius: 6,
                  border: '1px solid rgba(255, 255, 255, 0.08)',
                  background: 'transparent',
                  color: '#94A3B8',
                  fontSize: '11.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <RotateCcw size={12} />
                <span>សម្អាត Draft</span>
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            {saveError && (
              <span style={{ fontSize: '11.5px', color: '#FCA5A5', fontWeight: 600 }}>
                ⚠️ {saveError}
              </span>
            )}

            <button
              type="button"
              data-testid="btn-bridge-save-episode"
              disabled={isSaving || cues.length === 0 || totalTranslatedCount === 0}
              onClick={handleApplyToEpisode}
              style={{
                height: 36,
                padding: '0 18px',
                borderRadius: 6,
                border: 'none',
                background: isSaving || cues.length === 0 || totalTranslatedCount === 0
                  ? '#1E293B'
                  : '#059669',
                color: isSaving || cues.length === 0 || totalTranslatedCount === 0
                  ? '#64748B'
                  : '#FFFFFF',
                fontSize: '12.5px',
                fontWeight: 700,
                cursor: isSaving || cues.length === 0 || totalTranslatedCount === 0
                  ? 'not-allowed'
                  : 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
              }}
            >
              {isSaving ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  <span>កំពុងរក្សាទុកចូលភាគ...</span>
                </>
              ) : (
                <>
                  <CheckCircle2 size={14} />
                  <span>
                    រក្សាទុកចូលភាគ ({totalTranslatedCount}/{cues.length} ឃ្លា) · រួចរាល់សម្រាប់ TTS
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
