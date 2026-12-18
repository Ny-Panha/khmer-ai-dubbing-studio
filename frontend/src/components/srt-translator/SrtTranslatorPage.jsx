import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  Languages,
  Upload,
  FolderOpen,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Square,
  Play,
  Download,
  Scissors,
  Terminal,
  FileText,
  X,
} from 'lucide-react';
import {
  getSrtTranslatorStatusApi,
  startSrtTranslationApi,
  listSrtTranslationJobsApi,
  getSrtTranslationJobApi,
  cancelSrtTranslationJobApi,
  resumeSrtTranslationJobApi,
  readGeneratedKhmerSrtApi,
  getGeneratedKhmerSrtDownloadUrl,
  importFullSrtSplitApi,
} from '../../services/api';
import SrtStoryProfileCard from './SrtStoryProfileCard';
import './SrtTranslatorPage.css';

const TIMECODE_COUNT_RE = /(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})/g;

function quickPreviewSrtStats(rawText) {
  let count = 0;
  let lastEndSec = 0;
  TIMECODE_COUNT_RE.lastIndex = 0;
  let match;
  while ((match = TIMECODE_COUNT_RE.exec(rawText || '')) !== null) {
    count++;
    const endSec = Number(match[5]) * 3600 + Number(match[6]) * 60 + Number(match[7]);
    if (endSec > lastEndSec) lastEndSec = endSec;
  }
  const h = Math.floor(lastEndSec / 3600);
  const m = String(Math.floor((lastEndSec % 3600) / 60)).padStart(2, '0');
  const s = String(lastEndSec % 60).padStart(2, '0');
  return { count, durationLabel: h > 0 ? `${h}:${m}:${s}` : `${m}:${s}` };
}

function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function getInitialQueryFileParam() {
  if (typeof window === 'undefined') return '';
  try {
    return new URLSearchParams(window.location.search).get('file') || '';
  } catch {
    return '';
  }
}

export default function SrtTranslatorPage({
  activeSeries = null,
  onNavigateRoute = null,
  onRefreshSeries = null,
}) {
  const [statusData, setStatusData] = useState(null);
  const [sourceTab, setSourceTab] = useState(() => (getInitialQueryFileParam() ? 'downloaded' : 'upload'));

  // Uploaded file state
  const [primaryFileName, setPrimaryFileName] = useState('');
  const [primarySrtContent, setPrimarySrtContent] = useState('');
  const [primaryStats, setPrimaryStats] = useState(null);
  const [secondaryFileName, setSecondaryFileName] = useState('');
  const [secondarySrtContent, setSecondarySrtContent] = useState('');

  // Downloaded E:\BiliBili file state
  const [selectedLocalPath, setSelectedLocalPath] = useState(() => getInitialQueryFileParam());

  // Translation options
  const [sourceLanguage, setSourceLanguage] = useState('auto');
  const [provider, setProvider] = useState('auto');
  const [outputFileName, setOutputFileName] = useState('');
  const [customDirection, setCustomDirection] = useState('');

  // Active job & library state
  const [activeJob, setActiveJob] = useState(null);
  const [recentJobs, setRecentJobs] = useState([]);
  const [formError, setFormError] = useState(null);
  const [splitNotice, setSplitNotice] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const [isSplittingToSeries, setIsSplittingToSeries] = useState(false);

  const primaryInputRef = useRef(null);
  const secondaryInputRef = useRef(null);
  const logBoxRef = useRef(null);
  const pollTimerRef = useRef(null);
  const pollBusyRef = useRef(false);
  const isMountedRef = useRef(true);
  const pollSeqRef = useRef(0);

  const loadStatus = useCallback(async () => {
    try {
      const data = await getSrtTranslatorStatusApi();
      if (!isMountedRef.current) return;
      setStatusData(data);
      const downloaded = Array.isArray(data?.downloadedSrts) ? data.downloadedSrts : [];
      setSelectedLocalPath((prev) => prev || (downloaded[0]?.filePath || ''));
    } catch (err) {
      if (!isMountedRef.current) return;
      setFormError(err.message || 'មិនអាចភ្ជាប់ទៅ SRT Translator API បានទេ');
    }
  }, []);

  const stopPolling = useCallback(() => {
    pollSeqRef.current += 1;
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollBusyRef.current = false;
  }, []);

  const startPollingJob = useCallback((jobId) => {
    if (!isMountedRef.current || !jobId) return;
    stopPolling();
    const mySeq = pollSeqRef.current;
    let consecutiveErrors = 0;
    const pollOnce = async () => {
      if (pollBusyRef.current || !isMountedRef.current || pollSeqRef.current !== mySeq) return;
      pollBusyRef.current = true;
      try {
        const res = await getSrtTranslationJobApi(jobId);
        if (!isMountedRef.current || pollSeqRef.current !== mySeq) return;
        consecutiveErrors = 0;
        if (res?.job) {
          setActiveJob(res.job);
          if (res.job.status !== 'running') {
            stopPolling();
            loadStatus();
            listSrtTranslationJobsApi()
              .then((r) => { if (isMountedRef.current) setRecentJobs(r?.jobs || []); })
              .catch(() => {});
          }
        }
      } catch (pollErr) {
        if (!isMountedRef.current || pollSeqRef.current !== mySeq) return;
        consecutiveErrors += 1;
        const isNotFound = Number(pollErr?.status) === 404 || /404|រកមិនឃើញ/.test(String(pollErr?.message || ''));
        if (isNotFound || consecutiveErrors >= 5) {
          stopPolling();
          setActiveJob((prev) => (prev && prev.id === jobId && prev.status === 'running'
            ? { ...prev, status: 'failed', error: pollErr?.message || 'Lost connection to translation job' }
            : prev));
          setFormError(isNotFound
            ? 'រកមិនឃើញ SRT Translator Job លើ Backend ទេ (អាចមកពី Backend Restart) — សូមចុច បន្ត ឬ ចាប់ផ្តើមថ្មី'
            : (pollErr?.message || 'បាត់ការភ្ជាប់ទៅ Backend'));
        }
      } finally {
        pollBusyRef.current = false;
      }
    };
    pollOnce();
    pollTimerRef.current = setInterval(pollOnce, 1500);
  }, [stopPolling, loadStatus]);

  useEffect(() => {
    isMountedRef.current = true;
    loadStatus();
    listSrtTranslationJobsApi()
      .then((res) => {
        if (!isMountedRef.current) return;
        const list = Array.isArray(res?.jobs) ? res.jobs : [];
        setRecentJobs(list);
        const running = list.find((j) => j.status === 'running') || list[0] || null;
        if (running) {
          setActiveJob(running);
          if (running.status === 'running') startPollingJob(running.id);
        }
      })
      .catch(() => {});
    return () => {
      isMountedRef.current = false;
      stopPolling();
    };
  }, [loadStatus, startPollingJob, stopPolling]);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [activeJob?.logs?.length]);

  const handlePrimaryFileSelect = async (file) => {
    if (!file) return;
    setFormError(null);
    const text = await file.text();
    const stats = quickPreviewSrtStats(text);
    if (stats.count === 0) {
      setFormError('File .srt នេះរកមិនឃើញ timecode ត្រឹមត្រូវទេ!');
      return;
    }
    setPrimaryFileName(file.name);
    setPrimarySrtContent(text);
    setPrimaryStats(stats);
  };

  const handleSecondaryFileSelect = async (file) => {
    if (!file) return;
    const text = await file.text();
    setSecondaryFileName(file.name);
    setSecondarySrtContent(text);
  };

  const handleStartTranslation = async (e) => {
    e.preventDefault();
    setFormError(null);
    setSplitNotice(null);

    if (sourceTab === 'upload' && !primarySrtContent.trim()) {
      setFormError('សូម Upload File .srt ជាមុនសិន!');
      return;
    }
    if (sourceTab === 'downloaded' && !selectedLocalPath) {
      setFormError('សូមជ្រើស File .srt ពី Download ជាមុនសិន!');
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        sourceLanguage,
        provider,
        outputFileName: outputFileName.trim(),
        customDirection: customDirection.trim(),
        secondarySrtContent: secondarySrtContent.trim() || null,
      };
      if (sourceTab === 'upload') {
        payload.primarySrtContent = primarySrtContent;
        payload.primaryFileName = primaryFileName;
      } else {
        payload.localFilePath = selectedLocalPath;
      }

      const res = await startSrtTranslationApi(payload);
      if (!isMountedRef.current) return;
      if (res?.job) {
        setActiveJob(res.job);
        startPollingJob(res.job.id);
      }
    } catch (err) {
      if (isMountedRef.current) setFormError(err.message || 'មិនអាចចាប់ផ្តើមបកប្រែ .srt បានទេ');
    } finally {
      if (isMountedRef.current) setIsSubmitting(false);
    }
  };

  const handleCancelJob = async () => {
    if (!activeJob?.id) return;
    try {
      const res = await cancelSrtTranslationJobApi(activeJob.id);
      if (!isMountedRef.current) return;
      if (res?.job) {
        setActiveJob(res.job);
        if (res.job.status !== 'running') stopPolling();
      }
    } catch (err) {
      if (isMountedRef.current) setFormError(err.message || 'Cancel បរាជ័យ');
    }
  };

  const handleResumeJob = async (jobId) => {
    if (!jobId || isResuming) return;
    setFormError(null);
    setIsResuming(true);
    try {
      const res = await resumeSrtTranslationJobApi(jobId, { provider });
      if (!isMountedRef.current) return;
      if (res?.job) {
        setActiveJob(res.job);
        startPollingJob(res.job.id);
      }
    } catch (err) {
      if (isMountedRef.current) setFormError(err.message || 'Resume បរាជ័យ');
    } finally {
      if (isMountedRef.current) setIsResuming(false);
    }
  };

  const handleAutoSplitIntoActiveSeries = async (fileName) => {
    if (!fileName || !activeSeries?.id) return;
    setIsSplittingToSeries(true);
    setSplitNotice(null);
    setFormError(null);
    try {
      const fileRes = await readGeneratedKhmerSrtApi(fileName);
      const splitRes = await importFullSrtSplitApi({
        fileContent: fileRes.content,
        seriesId: activeSeries.id,
        importMode: 'khmer_direct',
      });
      if (typeof onRefreshSeries === 'function') {
        await onRefreshSeries({ force: true });
      }
      setSplitNotice(splitRes.message || `Auto-Split ចូល ${splitRes.updatedCount || 0} ភាគជោគជ័យ!`);
    } catch (err) {
      setFormError(err.message || 'Auto-Split ចូល Series បរាជ័យ');
    } finally {
      setIsSplittingToSeries(false);
    }
  };

  const isLoadingStatus = statusData === null;
  const providers = statusData?.providers || {};
  const hasAnyKey = Boolean(providers.openai?.available || providers.gemini?.available);
  const downloadedSrts = Array.isArray(statusData?.downloadedSrts) ? statusData.downloadedSrts : [];
  const generatedFiles = Array.isArray(statusData?.generatedFiles) ? statusData.generatedFiles : [];
  const isRunning = activeJob?.status === 'running';
  const isPausedQuota = activeJob?.status === 'paused_quota';
  const stageCode = activeJob?.stageCode || 'idle';
  const epCount = activeSeries?.episodes?.length || 0;

  return (
    <section className="srt-page-view" data-testid="srt-translator-page">
      <div className="srt-page-inner">
        {/* Header */}
        <header className="srt-header-card">
          <div className="srt-header-top">
            <div className="srt-header-title-wrap">
              <Languages size={22} className="srt-accent-cyan" />
              <div>
                <h1 className="srt-page-title">SRT AI Translator (srt-khmer Skill Built-in)</h1>
                <p className="srt-page-subtitle">
                  វិភាគសាច់រឿង ប្រភេទរឿង &amp; Lock ឈ្មោះតួអង្គជាមុន ➜ បកប្រែភាសានិយាយខ្មែរតាម Chunk + Auto-Repair 0 Errors
                </p>
              </div>
            </div>

            <div className="srt-header-badges">
              <span className={`srt-status-pill ${statusData?.skill?.skillLoaded ? 'is-ok' : isLoadingStatus ? '' : 'is-warn'}`}>
                <Sparkles size={12} /> srt-khmer Skill {isLoadingStatus ? '...' : (statusData?.skill?.skillLoaded ? 'Active' : 'Builtin')}
              </span>
              <span className={`srt-status-pill ${providers.openai?.available ? 'is-ok' : ''}`}>
                GPT: {isLoadingStatus ? '…' : `${providers.openai?.keyCount || 0} key`}
              </span>
              <span className={`srt-status-pill ${providers.gemini?.available ? 'is-ok' : ''}`}>
                Gemini: {isLoadingStatus ? '…' : `${providers.gemini?.keyCount || 0} key`}
              </span>
              <button type="button" className="srt-btn-secondary" onClick={loadStatus}>
                <RefreshCw size={13} /> ពិនិត្យឡើងវិញ
              </button>
            </div>
          </div>
        </header>

        <div className="srt-grid">
          {/* LEFT PANEL: Upload & AI Config */}
          <form className="srt-panel srt-form-panel" onSubmit={handleStartTranslation}>
            <div className="srt-field">
              <div className="srt-label-row">
                <span className="srt-label"><FileText size={14} /> 1. ជ្រើសរើស File Subtitle (.srt — zh-Hans / zh-Hant / English)</span>
                <div className="srt-seg-group">
                  <button
                    type="button"
                    className={`srt-seg-btn ${sourceTab === 'upload' ? 'active' : ''}`}
                    onClick={() => setSourceTab('upload')}
                    disabled={isRunning}
                  >
                    <Upload size={12} /> Upload .srt
                  </button>
                  <button
                    type="button"
                    className={`srt-seg-btn ${sourceTab === 'downloaded' ? 'active' : ''}`}
                    onClick={() => setSourceTab('downloaded')}
                    disabled={isRunning}
                  >
                    <FolderOpen size={12} /> ពី Download ({downloadedSrts.length})
                  </button>
                </div>
              </div>

              {sourceTab === 'upload' ? (
                <>
                  <input
                    ref={primaryInputRef}
                    type="file"
                    accept=".srt"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handlePrimaryFileSelect(f);
                      e.target.value = '';
                    }}
                  />
                  <div
                    role="button"
                    tabIndex={0}
                    data-testid="srt-upload-dropzone"
                    className={`srt-dropzone ${primarySrtContent ? 'is-loaded' : ''}`}
                    onClick={() => !isRunning && primaryInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && !isRunning) {
                        e.preventDefault();
                        primaryInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (!isRunning && e.dataTransfer.files?.[0]) handlePrimaryFileSelect(e.dataTransfer.files[0]);
                    }}
                  >
                    <Upload size={20} className="srt-accent-cyan" />
                    <span className="srt-dropzone-name">
                      {primaryFileName || 'ចុច ឬ អូស File .srt ដាក់ទីនេះ (zh-Hans / zh-Hant / English)'}
                    </span>
                    {primaryStats && (
                      <span className="srt-dropzone-meta">
                        ✓ {primaryStats.count.toLocaleString()} ឃ្លា • រយៈពេល {primaryStats.durationLabel}
                      </span>
                    )}
                  </div>
                </>
              ) : (
                <select
                  className="srt-select"
                  data-testid="srt-downloaded-select"
                  value={selectedLocalPath}
                  onChange={(e) => setSelectedLocalPath(e.target.value)}
                  disabled={isRunning}
                >
                  {downloadedSrts.length === 0 && (
                    <option value="">មិនទាន់មាន File .srt ក្នុង E:\BiliBili ទេ</option>
                  )}
                  {downloadedSrts.map((item) => (
                    <option key={item.filePath} value={item.filePath}>
                      [{item.folderName}] {item.fileName} ({formatFileSize(item.sizeBytes)})
                    </option>
                  ))}
                </select>
              )}

              {/* Optional Secondary comparison file */}
              <div className="srt-secondary-row">
                <input
                  ref={secondaryInputRef}
                  type="file"
                  accept=".srt"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleSecondaryFileSelect(f);
                    e.target.value = '';
                  }}
                />
                <span>
                  {secondaryFileName
                    ? `✓ ផ្ទៀងផ្ទាត់បន្ថែម: ${secondaryFileName}`
                    : 'ស្រេចចិត្ត: File .srt ទី២ (ភាសាដូចគ្នា — ឧ. zh-Hant ឬ same-language comparison)'}
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  {secondaryFileName && (
                    <button
                      type="button"
                      className="srt-btn-secondary"
                      onClick={() => { setSecondaryFileName(''); setSecondarySrtContent(''); }}
                    >
                      <X size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="srt-btn-secondary"
                    disabled={isRunning}
                    onClick={() => secondaryInputRef.current?.click()}
                  >
                    + ជ្រើស .srt ទី២
                  </button>
                </div>
              </div>
            </div>

            {/* 1.5 Source Language Selector */}
            <div className="srt-field">
              <div className="srt-label-row">
                <span className="srt-label"><Languages size={14} /> ភាសាដើមនៃ File .srt (Source Language)</span>
                <div className="srt-seg-group" data-testid="srt-source-language-selector">
                  {[
                    { id: 'auto', label: 'Auto (ស្គាល់ស្វ័យប្រវត្តិ)' },
                    { id: 'zh', label: 'Chinese' },
                    { id: 'en', label: 'English' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`srt-seg-btn ${sourceLanguage === opt.id ? 'active' : ''}`}
                      onClick={() => setSourceLanguage(opt.id)}
                      disabled={isRunning}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 2. AI Engine */}
            <div className="srt-field">
              <span className="srt-label"><Sparkles size={14} /> 2. AI API Engine (Auto-Cascade &amp; Anti-Stall)</span>
              <div className="srt-provider-row">
                {[
                  { id: 'auto', title: '⚡ Auto', meta: providers.defaultProvider === 'openai' ? 'GPT ➜ Gemini' : 'Gemini ➜ GPT' },
                  { id: 'openai', title: '🤖 OpenAI GPT', meta: `${providers.openai?.keyCount || 0} keys` },
                  { id: 'gemini', title: '✨ Gemini Flash', meta: `${providers.gemini?.keyCount || 0} keys` },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`srt-provider-btn ${provider === opt.id ? 'active' : ''}`}
                    onClick={() => setProvider(opt.id)}
                    disabled={isRunning}
                  >
                    <span>{opt.title}</span>
                    <span className="srt-provider-meta">{opt.meta}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 3. Output Filename */}
            <div className="srt-field">
              <label className="srt-label" htmlFor="srt-output-name">
                3. ឈ្មោះ File លទ្ធផលក្នុង <code>SRT-KHMER/</code> (ស្រេចចិត្ត)
              </label>
              <input
                id="srt-output-name"
                type="text"
                className="srt-input"
                value={outputFileName}
                onChange={(e) => setOutputFileName(e.target.value)}
                placeholder="ទុកទទេ = AI ដាក់ឈ្មោះស្អាតស្វ័យប្រវត្តិ (ឧ. GeneralsManorComedyGems.km.srt)"
                disabled={isRunning}
              />
            </div>

            {/* 4. Optional Direction */}
            <div className="srt-field">
              <label className="srt-label" htmlFor="srt-custom-dir">
                4. កំណត់ស្ទីលបន្ថែម (ស្រេចចិត្ត — AI ស្គាល់ប្រភេទរឿងស្វ័យប្រវត្តិស្រាប់)
              </label>
              <textarea
                id="srt-custom-dir"
                className="srt-textarea"
                value={customDirection}
                onChange={(e) => setCustomDirection(e.target.value)}
                placeholder="ឧ. កំប្លែងលេងសើចឌឺដងគ្នា ថាឱ្យបែបឈ្លាសវៃ ប្រើ យើង/ឯង មិនជេរគ្រោតគ្រាត..."
                disabled={isRunning}
              />
            </div>

            {!isLoadingStatus && !hasAnyKey && (
              <div className="srt-error-banner">
                <AlertTriangle size={15} />
                <span>មិនទាន់មាន GEMINI_API_KEY ឬ OPENAI_API_KEY ក្នុង backend/.env ទេ — សូមបន្ថែម Key ជាមុនសិន។</span>
              </div>
            )}

            {formError && (
              <div className="srt-error-banner" role="alert">
                <AlertTriangle size={15} />
                <span>{formError}</span>
              </div>
            )}

            {splitNotice && (
              <div className="srt-notice-banner">
                <CheckCircle2 size={15} />
                <span>{splitNotice}</span>
                {onNavigateRoute && (
                  <button
                    type="button"
                    className="srt-btn-secondary"
                    style={{ marginLeft: 'auto' }}
                    onClick={() => onNavigateRoute('/studio')}
                  >
                    បើក Studio →
                  </button>
                )}
              </div>
            )}

            <div className="srt-actions-row">
              <button
                type="submit"
                data-testid="srt-start-translate-btn"
                className="srt-btn-primary"
                disabled={isRunning || isSubmitting || isLoadingStatus || !hasAnyKey}
              >
                <Sparkles size={15} />
                {isSubmitting ? 'កំពុងចាប់ផ្តើម...' : isRunning ? 'កំពុងវិភាគ & បកប្រែ...' : 'វិភាគសាច់រឿង & បកប្រែជា .km.srt'}
              </button>

              {isRunning && (
                <button type="button" className="srt-btn-danger" onClick={handleCancelJob}>
                  <Square size={13} /> បញ្ឈប់
                </button>
              )}

              {activeJob?.canResume && !isRunning && (
                <button
                  type="button"
                  className="srt-btn-amber"
                  onClick={() => handleResumeJob(activeJob.id)}
                >
                  <Play size={13} /> បន្តពីឃ្លា {activeJob.completedCues}/{activeJob.totalCues}
                </button>
              )}
            </div>
          </form>

          {/* RIGHT PANEL: Story Brain, Progress, Quality Gate & SRT-KHMER Library */}
          <div className="srt-panel srt-status-panel">
            <div className="srt-status-header">
              <h2 className="srt-section-title">
                <Terminal size={15} /> ស្ថានភាព &amp; ការវិភាគសាច់រឿង AI
              </h2>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {activeJob?.sourceLanguage && (
                  <span className="srt-status-pill" data-testid="srt-source-language-badge">
                    🌐 {activeJob.sourceLanguage === 'en' ? 'English' : (activeJob.sourceLanguage === 'mixed' ? 'Mixed' : 'Chinese')}
                  </span>
                )}
                {isPausedQuota && (
                  <span className="srt-status-pill is-warn" data-testid="srt-status-paused-quota-pill">
                    ⏸ ផ្អាក Quota ថ្ងៃនេះ
                  </span>
                )}
                {activeJob?.usedModel && (
                  <span className="srt-status-pill is-ok">
                    {activeJob.usedProvider}/{activeJob.usedModel}
                  </span>
                )}
              </div>
            </div>

            {/* 3-Stage Progress Card */}
            <div className="srt-progress-card">
              <div className="srt-milestones">
                <div className={`srt-milestone ${stageCode === 'analyzing' ? 'is-active' : (activeJob?.storyProfile ? 'is-done' : '')}`}>
                  1. វិភាគសាច់រឿង
                </div>
                <div className={`srt-milestone ${stageCode === 'translating' ? 'is-active' : (['verifying', 'repairing', 'completed'].includes(stageCode) ? 'is-done' : '')}`}>
                  2. បកប្រែ ({activeJob?.completedCues || 0}/{activeJob?.totalCues || 0})
                </div>
                <div className={`srt-milestone ${['verifying', 'repairing'].includes(stageCode) ? 'is-active' : (stageCode === 'completed' ? 'is-done' : '')}`}>
                  3. Verify &amp; Repair
                </div>
              </div>

              <div className="srt-label-row">
                <span className="srt-sub-hint">{activeJob ? activeJob.stage : 'រង់ចាំ Upload File .srt ដើម្បីចាប់ផ្តើម...'}</span>
                <strong style={{ fontSize: 12, fontFamily: 'var(--font-mono)', color: '#7dd3fc' }}>
                  {activeJob ? `${activeJob.progress || 0}%` : '0%'}
                </strong>
              </div>
              <div className="srt-progress-track">
                <div
                  className={`srt-progress-fill is-${activeJob?.status || 'idle'}`}
                  style={{ width: `${activeJob ? activeJob.progress || 0 : 0}%` }}
                />
              </div>
            </div>

            {/* Daily Quota Paused Callout */}
            {isPausedQuota && (
              <div className="srt-quota-paused-box" data-testid="srt-paused-quota-banner" role="status">
                <div className="srt-label-row">
                  <span className="srt-label" style={{ color: '#fde68a' }}>
                    <AlertTriangle size={15} /> ផ្អាកដោយសារអស់ Quota ប្រចាំថ្ងៃ (Checkpoint ត្រូវបានរក្សាទុក)
                  </span>
                  <button
                    type="button"
                    className="srt-btn-amber"
                    onClick={() => handleResumeJob(activeJob.id)}
                  >
                    <Play size={13} /> បន្តពីឃ្លា {activeJob.completedCues}/{activeJob.totalCues}
                  </button>
                </div>
                <span className="srt-sub-hint">
                  {activeJob.error || 'គ្រប់ Model និងគ្រប់ Key អស់ Quota ប្រចាំថ្ងៃហើយ — អ្នកអាចចុច "បន្ត" ពេល Quota ត្រឡប់មកវិញ ឬប្តូរ Provider/Key ថ្មី។'}
                </span>
              </div>
            )}

            {/* Live Story Analysis Card */}
            <SrtStoryProfileCard
              profile={activeJob?.storyProfile}
              sourceLanguage={activeJob?.sourceLanguage || 'zh'}
            />

            {/* Verification Gate & 1-Click Delivery */}
            {activeJob?.status === 'completed' && activeJob.outputFileName && (
              <div className="srt-result-box" data-testid="srt-completed-result">
                <div className="srt-label-row">
                  <span className="srt-label" style={{ color: '#6ee7b7' }}>
                    <CheckCircle2 size={15} /> {activeJob.outputRelativePath}
                  </span>
                  {activeJob.verificationReport && (
                    <span className={`srt-status-pill ${activeJob.verificationReport.passed ? 'is-ok' : 'is-warn'}`}>
                      {activeJob.verificationReport.cleanCues}/{activeJob.verificationReport.totalCues} • Errors: {activeJob.verificationReport.errorCount} • Warnings: {activeJob.verificationReport.warningCount}
                    </span>
                  )}
                </div>

                <div className="srt-result-actions">
                  <a
                    href={getGeneratedKhmerSrtDownloadUrl(activeJob.outputFileName)}
                    download={activeJob.outputFileName}
                    className="srt-btn-success"
                  >
                    <Download size={14} /> Download .km.srt
                  </a>
                  {activeSeries?.id && (
                    <button
                      type="button"
                      className="srt-btn-amber"
                      disabled={isSplittingToSeries}
                      onClick={() => handleAutoSplitIntoActiveSeries(activeJob.outputFileName)}
                    >
                      <Scissors size={14} />
                      {isSplittingToSeries
                        ? 'កំពុង Auto-Split...'
                        : `Auto-Split ចូល Series នេះ (${epCount} ភាគ)`}
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Live Logs */}
            <div className="srt-log-console" ref={logBoxRef}>
              {!activeJob || !activeJob.logs?.length ? (
                <div style={{ color: 'var(--text-dim)' }}>
                  Log ដំណើរការវិភាគសាច់រឿង បកប្រែ និង Verify នឹងបង្ហាញនៅទីនេះ...
                </div>
              ) : (
                activeJob.logs.map((entry, idx) => (
                  <div key={`${entry.ts}-${idx}`}>{entry.text}</div>
                ))
              )}
            </div>

            {/* SRT-KHMER Library */}
            {generatedFiles.length > 0 && (
              <div className="srt-field">
                <span className="srt-label">📚 ឯកសារក្នុង SRT-KHMER/ ({generatedFiles.length})</span>
                <div className="srt-library-list">
                  {generatedFiles.map((file) => (
                    <div key={file.fileName} className="srt-library-row">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="srt-library-name">{file.fileName}</div>
                        <div className="srt-library-meta">{formatFileSize(file.sizeBytes)}</div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <a
                          href={getGeneratedKhmerSrtDownloadUrl(file.fileName)}
                          download={file.fileName}
                          className="srt-btn-secondary"
                          title="Download .km.srt"
                        >
                          <Download size={12} />
                        </a>
                        {activeSeries?.id && (
                          <button
                            type="button"
                            className="srt-btn-amber"
                            style={{ padding: '4px 9px', fontSize: 11 }}
                            disabled={isSplittingToSeries}
                            onClick={() => handleAutoSplitIntoActiveSeries(file.fileName)}
                            title={`Auto-Split ចូល ${activeSeries.title || activeSeries.id}`}
                          >
                            <Scissors size={11} /> Auto-Split ({epCount})
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Resumable past jobs if any */}
            {recentJobs.some((j) => j.id !== activeJob?.id && j.canResume) && (
              <div className="srt-field">
                <span className="srt-label">♻️ Jobs ដែលអាចបន្តបាន</span>
                <div className="srt-library-list">
                  {recentJobs
                    .filter((j) => j.id !== activeJob?.id && j.canResume)
                    .map((j) => (
                      <div key={j.id} className="srt-library-row">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="srt-library-name">{j.sourceFileName}</div>
                          <div className="srt-library-meta">
                            {j.completedCues}/{j.totalCues} ឃ្លា ({j.progress}%)
                            {j.status === 'paused_quota' ? ' • ⏸ ផ្អាក Quota ថ្ងៃនេះ' : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="srt-btn-amber"
                          style={{ padding: '4px 9px', fontSize: 11 }}
                          disabled={isRunning}
                          onClick={() => handleResumeJob(j.id)}
                        >
                          <Play size={11} /> បន្ត
                        </button>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
