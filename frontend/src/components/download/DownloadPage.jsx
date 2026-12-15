import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  CloudDownload,
  Link2,
  Folder,
  FolderPlus,
  Cookie,
  Upload,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Square,
  Terminal,
  Film,
  FileText,
  ArrowRight,
} from 'lucide-react';
import {
  checkYtDlpStatusApi,
  listDownloadFoldersApi,
  uploadCookiesFileApi,
  startYtDlpDownloadApi,
  getYtDlpJobStatusApi,
  listYtDlpJobsApi,
  cancelYtDlpDownloadApi,
} from '../../services/api';
import './DownloadPage.css';

function detectLinkPlatform(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (
      host === 'bilibili.com' ||
      host.endsWith('.bilibili.com') ||
      host === 'b23.tv' ||
      host.endsWith('.b23.tv') ||
      host === 'bilibili.tv' ||
      host.endsWith('.bilibili.tv')
    ) {
      return 'bilibili';
    }
    if (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtu.be' ||
      host.endsWith('.youtu.be')
    ) {
      return 'youtube';
    }
  } catch {
    return null;
  }
  return null;
}

function formatTransferMeta(stats) {
  if (!stats) return '';
  const parts = [];
  if (stats.totalSize) parts.push(stats.totalSize);
  if (stats.speed) parts.push(stats.speed);
  if (stats.eta) parts.push(`ETA ${stats.eta}`);
  return parts.join(' • ');
}

export default function DownloadPage({ onNavigateRoute = null }) {
  const [ytStatus, setYtStatus] = useState({
    loading: true,
    installed: false,
    version: null,
    error: null,
    installHints: [],
  });

  // E:\BiliBili Series Folders
  const [baseDir, setBaseDir] = useState('E:\\BiliBili');
  const [diskFolders, setDiskFolders] = useState([]);

  // Minimal Form Inputs
  const [url, setUrl] = useState('');
  const [targetMode, setTargetMode] = useState('existing');
  const [selectedFolderName, setSelectedFolderName] = useState('');
  const [newSeriesTitle, setNewSeriesTitle] = useState('');
  const [cookieFilePath, setCookieFilePath] = useState('');
  const [cookieFileName, setCookieFileName] = useState('');
  const [isUploadingCookie, setIsUploadingCookie] = useState(false);

  const detectedPlatform = useMemo(() => detectLinkPlatform(url), [url]);

  // Job State
  const [activeJob, setActiveJob] = useState(null);
  const [formError, setFormError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const pollTimerRef = useRef(null);
  const pollInFlightRef = useRef(false);
  const logBoxRef = useRef(null);
  const cookieInputRef = useRef(null);

  const loadDiskFolders = useCallback(async () => {
    try {
      const data = await listDownloadFoldersApi();
      if (data?.baseDir) setBaseDir(data.baseDir);
      const list = Array.isArray(data?.folders) ? data.folders : [];
      setDiskFolders(list);
      if (list.length > 0) {
        setSelectedFolderName((prev) => prev || list[0].name);
      } else {
        setTargetMode('new');
      }
    } catch (_err) {
      // keep existing list
    }
  }, []);

  const runYtDlpCheck = useCallback(async () => {
    setYtStatus((prev) => ({ ...prev, loading: true }));
    try {
      const data = await checkYtDlpStatusApi();
      setYtStatus({
        loading: false,
        installed: Boolean(data.installed),
        version: data.version || null,
        error: data.error || null,
        installHints: Array.isArray(data.installHints) ? data.installHints : [],
      });
      if (data.baseDir) {
        setBaseDir(data.baseDir);
      }
      if (data.hasDefaultCookies || data.defaultCookieFilePath) {
        if (data.defaultCookieFilePath) {
          setCookieFilePath((prev) => prev || data.defaultCookieFilePath);
        }
        setCookieFileName((prev) => prev || data.defaultCookieFileName || 'cookies.txt');
      }
    } catch (err) {
      setYtStatus({
        loading: false,
        installed: false,
        version: null,
        error: err.message,
        installHints: [
          'Windows (winget): winget install yt-dlp.yt-dlp',
          'Python (pip): pip install -U yt-dlp',
        ],
      });
    }
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollInFlightRef.current = false;
  }, []);

  const startPollingJob = useCallback((jobId) => {
    stopPolling();
    const pollOnce = async () => {
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const res = await getYtDlpJobStatusApi(jobId);
        if (!res?.job) return;
        setActiveJob(res.job);
        if (res.job.status !== 'running') {
          stopPolling();
          if (res.job.status === 'completed') {
            await loadDiskFolders();
          }
        }
      } catch (_err) {
        // Keep polling transiently unless unmounted
      } finally {
        pollInFlightRef.current = false;
      }
    };
    pollOnce();
    pollTimerRef.current = setInterval(pollOnce, 1000);
  }, [stopPolling, loadDiskFolders]);

  useEffect(() => {
    runYtDlpCheck();
    loadDiskFolders();

    let cancelled = false;
    listYtDlpJobsApi()
      .then((res) => {
        if (cancelled) return;
        const jobs = Array.isArray(res?.jobs) ? res.jobs : [];
        if (jobs.length === 0) return;
        const latest = jobs.find((j) => j.status === 'running') || jobs[0];
        if (!latest) return;
        setActiveJob(latest);
        if (latest.url) setUrl((prev) => prev || latest.url);
        if (latest.folderName) setSelectedFolderName((prev) => prev || latest.folderName);
        if (latest.status === 'running') {
          startPollingJob(latest.id);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [runYtDlpCheck, loadDiskFolders, startPollingJob]);

  // Auto-scroll status logs (also triggers when last [download] line updates in place)
  const lastLogTs = activeJob?.logs?.length ? activeJob.logs[activeJob.logs.length - 1]?.ts : 0;
  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [activeJob?.logs?.length, lastLogTs]);

  // Cleanup polling on unmount
  useEffect(() => {
    return () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      pollInFlightRef.current = false;
    };
  }, []);

  const handleUploadCookiesFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFormError(null);
    setIsUploadingCookie(true);
    try {
      const res = await uploadCookiesFileApi(file);
      setCookieFilePath(res.cookieFilePath || '');
      setCookieFileName(res.fileName || file.name);
    } catch (err) {
      setFormError(err.message || 'មិនអាច Upload cookies.txt បានទេ');
    } finally {
      setIsUploadingCookie(false);
      if (cookieInputRef.current) cookieInputRef.current.value = '';
    }
  };

  const handleStartDownload = async (e) => {
    if (e) e.preventDefault();
    setFormError(null);

    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setFormError('សូម Paste Link វីដេអូ (YouTube ឬ BiliBili) ជាមុនសិន');
      return;
    }
    if (targetMode === 'new' && !newSeriesTitle.trim()) {
      setFormError('សូមបញ្ចូលឈ្មោះ Series Folder ថ្មី');
      return;
    }
    if (targetMode === 'existing' && !selectedFolderName) {
      setFormError('សូមជ្រើស Series Folder គោលដៅ ឬបង្កើតថ្មី');
      return;
    }

    setIsSubmitting(true);
    try {
      const payload = {
        url: trimmedUrl,
        folderName: targetMode === 'existing' ? selectedFolderName : '',
        newSeriesTitle: targetMode === 'new' ? newSeriesTitle.trim() : '',
        cookieFilePath: detectedPlatform === 'bilibili' ? cookieFilePath.trim() : '',
      };
      const res = await startYtDlpDownloadApi(payload);
      if (res?.job) {
        setActiveJob(res.job);
        if (res.job.folderName) {
          setSelectedFolderName(res.job.folderName);
          setTargetMode('existing');
          setNewSeriesTitle('');
          loadDiskFolders();
        }
        startPollingJob(res.job.id);
      }
    } catch (err) {
      setFormError(err.message || 'មិនអាចចាប់ផ្តើមទាញយកបានទេ');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelDownload = async () => {
    if (!activeJob?.id || activeJob.cancelling) return;
    try {
      const res = await cancelYtDlpDownloadApi(activeJob.id);
      if (res?.job) {
        setActiveJob(res.job);
        // Keep polling until backend confirms process exited & status === 'cancelled'
        if (res.job.status === 'running' && !pollTimerRef.current) {
          startPollingJob(res.job.id);
        }
      }
    } catch (err) {
      setFormError(err.message || 'មិនអាចបញ្ឈប់ការទាញយកបានទេ');
    }
  };

  const handleGoHome = () => {
    if (typeof onNavigateRoute === 'function') {
      onNavigateRoute('/home');
    }
  };

  const isRunning = activeJob?.status === 'running';
  const isCancelling = Boolean(activeJob?.cancelling);
  const results = Array.isArray(activeJob?.results) ? activeJob.results : [];
  const transferMeta = isRunning ? formatTransferMeta(activeJob?.transferStats) : '';

  return (
    <section className="download-page-view" data-testid="download-page-view">
      <div className="download-page-inner">
        {/* Header + yt-dlp status */}
        <header className="download-header-card">
          <div className="download-header-top">
            <div className="download-header-title-wrap">
              <CloudDownload size={22} className="download-accent-icon" />
              <div>
                <h1 className="download-page-title">ទាញយកវីដេអូ 1080p MP4 + Subtitle ចិន (.srt)</h1>
                <p className="download-page-subtitle">
                  YouTube &amp; BiliBili → <code>{baseDir}</code> (1080p MP4 + <code>zh-Hans / zh-Hant .srt</code>)
                </p>
              </div>
            </div>

            <div className="download-ytdlp-status-box">
              {ytStatus.loading ? (
                <span className="ytdlp-badge is-checking">
                  <RefreshCw size={13} className="spin-icon" /> កំពុងឆែក yt-dlp...
                </span>
              ) : ytStatus.installed ? (
                <span className="ytdlp-badge is-ok" data-testid="ytdlp-installed-badge">
                  <CheckCircle2 size={14} /> yt-dlp {ytStatus.version}
                </span>
              ) : (
                <span className="ytdlp-badge is-missing" data-testid="ytdlp-missing-badge">
                  <AlertTriangle size={14} /> មិនទាន់មាន yt-dlp
                </span>
              )}
              <button
                type="button"
                className="download-btn-ghost"
                onClick={runYtDlpCheck}
                disabled={ytStatus.loading}
                title="ឆែក yt-dlp ម្តងទៀត"
              >
                <RefreshCw size={13} /> ឆែកម្តងទៀត
              </button>
            </div>
          </div>

          {!ytStatus.loading && !ytStatus.installed && (
            <div className="ytdlp-install-guide" role="alert">
              <div className="ytdlp-install-title">
                <AlertTriangle size={15} />
                <span>រកមិនឃើញ yt-dlp ក្នុងម៉ាស៊ីនទេ ({ytStatus.error || 'not found'})</span>
              </div>
              <ul className="ytdlp-install-list">
                {(ytStatus.installHints || []).map((hint, idx) => (
                  <li key={idx}><code>{hint}</code></li>
                ))}
              </ul>
            </div>
          )}
        </header>

        {/* Main 2-column grid */}
        <div className="download-main-grid">
          {/* Left: Clean Minimal Form */}
          <form className="download-panel" onSubmit={handleStartDownload}>
            {/* 1. URL Input */}
            <div className="download-field">
              <label className="download-label" htmlFor="ytdlp-url-input">
                <Link2 size={15} /> Link វីដេអូ ឬ Playlist (YouTube / BiliBili)
              </label>
              <input
                id="ytdlp-url-input"
                data-testid="download-url-input"
                type="url"
                className="download-input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="Paste Link YouTube ឬ BiliBili..."
                disabled={isRunning}
                required
              />
              {detectedPlatform && (
                <div className={`download-platform-hint is-${detectedPlatform}`}>
                  {detectedPlatform === 'youtube' ? (
                    <span>✨ <strong>YouTube</strong> → 1080p MP4 + Subtitle ចិន (.srt)</span>
                  ) : (
                    <span>✨ <strong>BiliBili</strong> → 1080p MP4 + Subtitle ចិន (.srt)</span>
                  )}
                </div>
              )}
            </div>

            {/* 2. Target Series Folder (E:\BiliBili\<folder>) */}
            <div className="download-field">
              <div className="download-label-row">
                <label className="download-label">
                  <Folder size={15} /> Series Folder គោលដៅ ({baseDir})
                </label>
                <div className="download-segmented">
                  <button
                    type="button"
                    className={`seg-btn ${targetMode === 'existing' ? 'active' : ''}`}
                    onClick={() => setTargetMode('existing')}
                    disabled={isRunning || diskFolders.length === 0}
                  >
                    ជ្រើស Folder មានស្រាប់
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${targetMode === 'new' ? 'active' : ''}`}
                    onClick={() => setTargetMode('new')}
                    disabled={isRunning}
                  >
                    <FolderPlus size={13} /> បង្កើត Folder ថ្មី
                  </button>
                </div>
              </div>

              {targetMode === 'existing' ? (
                <select
                  className="download-select"
                  data-testid="download-series-select"
                  value={selectedFolderName}
                  onChange={(e) => setSelectedFolderName(e.target.value)}
                  disabled={isRunning}
                >
                  {diskFolders.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.name} ({f.mp4Count} .mp4 • {f.srtCount} .srt)
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  data-testid="download-new-series-input"
                  className="download-input"
                  value={newSeriesTitle}
                  onChange={(e) => setNewSeriesTitle(e.target.value)}
                  placeholder="បញ្ចូលឈ្មោះ Folder ថ្មី (ឧ. 煉虛問道篇 EP24)"
                  disabled={isRunning}
                />
              )}
              <span className="download-sub-label">
                ទីតាំងរក្សាទុក: <code>{baseDir}\{targetMode === 'new' ? (newSeriesTitle.trim() || '<ឈ្មោះថ្មី>') : (selectedFolderName || '<ជ្រើស Folder>')}</code>
              </span>
            </div>

            {/* 3. Optional BiliBili Cookies (shown ONLY for BiliBili links) */}
            {detectedPlatform === 'bilibili' && (
              <div className="download-field">
                <div className="download-sub-box">
                  <div className="cookie-file-row">
                    <span className="download-label" style={{ flex: 1 }}>
                      <Cookie size={14} />
                      {cookieFilePath
                        ? `cookies.txt: ${cookieFileName || 'រួចរាល់'}`
                        : 'BiliBili Cookies (ស្រេចចិត្តសម្រាប់ 1080p / AI sub)'}
                    </span>
                    <input
                      ref={cookieInputRef}
                      type="file"
                      accept=".txt"
                      style={{ display: 'none' }}
                      onChange={handleUploadCookiesFile}
                    />
                    <button
                      type="button"
                      className="download-btn-secondary"
                      onClick={() => cookieInputRef.current?.click()}
                      disabled={isRunning || isUploadingCookie}
                    >
                      <Upload size={14} /> {isUploadingCookie ? 'កំពុងផ្ទុក...' : 'Upload cookies.txt'}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {formError && (
              <div className="download-error-banner" role="alert">
                <AlertTriangle size={15} />
                <span>{formError}</span>
              </div>
            )}

            {/* Action Buttons */}
            <div className="download-actions-row">
              <button
                type="submit"
                data-testid="download-start-btn"
                className="download-btn-primary"
                disabled={isRunning || isSubmitting || !ytStatus.installed}
              >
                <CloudDownload size={16} />
                {isSubmitting ? 'កំពុងចាប់ផ្តើម...' : isRunning ? 'កំពុងទាញយក...' : 'Download (1080p MP4 + .srt)'}
              </button>

              {isRunning && (
                <button
                  type="button"
                  data-testid="download-cancel-btn"
                  className="download-btn-danger"
                  onClick={handleCancelDownload}
                  disabled={isCancelling}
                >
                  <Square size={14} /> {isCancelling ? 'កំពុងបញ្ឈប់...' : 'បញ្ឈប់ (Cancel)'}
                </button>
              )}
            </div>
          </form>

          {/* Right: Progress, Results & Status Log */}
          <div className="download-panel download-status-panel">
            <div className="download-status-header">
              <h2 className="download-section-title">
                <Terminal size={15} /> ស្ថានភាព &amp; Status Log
              </h2>
              {activeJob && (
                <span className={`download-job-pill is-${activeJob.status}`}>
                  {activeJob.status === 'running' && (isCancelling ? 'កំពុងបញ្ឈប់' : 'កំពុងទាញយក')}
                  {activeJob.status === 'completed' && 'រួចរាល់'}
                  {activeJob.status === 'failed' && 'បរាជ័យ'}
                  {activeJob.status === 'cancelled' && 'បានបញ្ឈប់'}
                </span>
              )}
            </div>

            {/* Progress Bar */}
            <div className="download-progress-card">
              <div className="download-progress-meta">
                <span className="download-stage-text">
                  {activeJob ? activeJob.stage : 'រង់ចាំការចាប់ផ្តើមទាញយក...'}
                </span>
                <span className="download-pct-text">
                  {activeJob ? `${activeJob.progress || 0}%` : '0%'}
                </span>
              </div>
              <div className="download-progress-track">
                <div
                  className={`download-progress-fill is-${activeJob?.status || 'idle'}`}
                  style={{ width: `${activeJob ? activeJob.progress || 0 : 0}%` }}
                />
              </div>
              {transferMeta && (
                <div className="download-transfer-meta" data-testid="download-transfer-meta">
                  {transferMeta}
                </div>
              )}
              {activeJob?.error && (
                <div className="download-error-inline">{activeJob.error}</div>
              )}
            </div>

            {/* Downloaded Video + SRT Results */}
            {results.length > 0 && (
              <div className="download-results-box" data-testid="download-results-list">
                <div className="download-results-header">
                  <span>លទ្ធផលទាញយក ({results.length} វីដេអូ)</span>
                  <button
                    type="button"
                    className="download-btn-link"
                    onClick={handleGoHome}
                  >
                    ទៅ Home ដើម្បី Import Folder <ArrowRight size={13} />
                  </button>
                </div>
                <div className="download-results-items">
                  {results.map((item) => {
                    const srtCount = Array.isArray(item.srtFiles) ? item.srtFiles.length : (item.hasSrt ? 1 : 0);
                    return (
                      <div key={item.id || item.videoFile} className="download-result-row">
                        <div className="download-result-main">
                          <span className="download-result-ep">{item.title || item.videoFile}</span>
                          <span className="download-result-meta">{item.size}</span>
                        </div>
                        <div className="download-result-badges">
                          <span className="res-badge is-mp4">
                            <Film size={12} /> .mp4 ✓
                          </span>
                          <span className={`res-badge ${srtCount > 0 ? 'is-srt-ok' : 'is-srt-none'}`}>
                            <FileText size={12} /> {srtCount > 0 ? `${srtCount} .srt ✓` : 'គ្មាន .srt'}
                          </span>
                          {srtCount > 0 && typeof onNavigateRoute === 'function' && (
                            <button
                              type="button"
                              data-testid="download-translate-srt-ai-btn"
                              className="download-btn-link"
                              style={{ padding: '3px 8px', fontSize: 11 }}
                              onClick={() => {
                                const firstSrt = Array.isArray(item.srtFiles) ? item.srtFiles[0] : '';
                                const targetDir = activeJob?.targetDir || '';
                                const fullPath = firstSrt && targetDir ? `${targetDir}\\${firstSrt}` : '';
                                const query = fullPath ? `?file=${encodeURIComponent(fullPath)}` : '';
                                onNavigateRoute(`/srt-translator${query}`);
                              }}
                              title="បញ្ជូន .srt នេះទៅបកប្រែជាខ្មែរតាម SRT AI Skill"
                            >
                              បកប្រែ SRT AI <ArrowRight size={11} />
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Status Log Console */}
            <div className="download-log-console" ref={logBoxRef} data-testid="download-log-console">
              {!activeJob || !activeJob.logs?.length ? (
                <div className="download-log-empty">
                  Status log នឹងបង្ហាញនៅទីនេះពេលចុច Download...
                </div>
              ) : (
                activeJob.logs.map((entry, idx) => (
                  <div key={`${entry.ts}-${idx}`} className="download-log-line">
                    {entry.text}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
