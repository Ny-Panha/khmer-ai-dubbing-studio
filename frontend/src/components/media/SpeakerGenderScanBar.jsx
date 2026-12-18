import React from 'react';
import { Activity, Square, Loader2, AlertTriangle, Lock, X } from 'lucide-react';
import {
  scanSpeakerGenderApi,
  getSpeakerGenderScanProgressApi,
  stopSpeakerGenderScanApi,
} from '../../services/api';
import { subscribeToStepProgress } from '../../services/stepProgressStream';
import { summarizeEpisodeGenderScan } from '../../utils/speakerGenderUtils';

/**
 * User-triggered "Scan boy/girl" speaker pitch scan toolbar.
 * Strictly manual trigger (never auto-run). Shows progress + Stop button,
 * summary counts, and a 1-click jump to the Uncertain (160-175 Hz) filter.
 */
export default function SpeakerGenderScanBar({
  seriesId = null,
  episodeId = null,
  videoPath = null,
  segments = [],
  onApplyScannedSegments = null,
  onSelectUncertainFilter = null,
  isUncertainFilterActive = false,
}) {
  const [isScanning, setIsScanning] = React.useState(false);
  const [isStopping, setIsStopping] = React.useState(false);
  const [progress, setProgress] = React.useState({ current: 0, total: 0, percent: 0, message: '' });
  const [banner, setBanner] = React.useState(null);

  const abortRef = React.useRef(null);
  const unsubscribeRef = React.useRef(null);
  const scopeRef = React.useRef(`${seriesId || ''}::${episodeId || ''}`);

  const cleanupSubscriptions = React.useCallback(() => {
    if (unsubscribeRef.current) {
      try { unsubscribeRef.current(); } catch (_) {}
      unsubscribeRef.current = null;
    }
    if (abortRef.current) {
      try { abortRef.current.abort(); } catch (_) {}
      abortRef.current = null;
    }
  }, []);

  // Reset UI scan state cleanly when switching episodes (never auto-run)
  React.useEffect(() => {
    scopeRef.current = `${seriesId || ''}::${episodeId || ''}`;
    cleanupSubscriptions();
    setIsScanning(false);
    setIsStopping(false);
    setProgress({ current: 0, total: 0, percent: 0, message: '' });
    setBanner(null);
    return cleanupSubscriptions;
  }, [seriesId, episodeId, cleanupSubscriptions]);

  const counts = React.useMemo(() => summarizeEpisodeGenderScan(segments), [segments]);
  const hasSegments = Array.isArray(segments) && segments.length > 0;
  const canScan = Boolean(seriesId && episodeId && hasSegments && !isScanning);

  const handleStartScan = async () => {
    if (!canScan) return;
    const activeScope = `${seriesId}::${episodeId}`;
    const total = segments.length;

    cleanupSubscriptions();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsScanning(true);
    setIsStopping(false);
    setBanner(null);
    setProgress({
      current: 0,
      total,
      percent: 2,
      message: 'កំពុងអានសំឡេងដើម (Pitch F0)...',
    });

    const startedAt = Date.now();
    unsubscribeRef.current = subscribeToStepProgress({
      step: 'gender_scan',
      seriesId,
      episodeId,
      minUpdatedAt: startedAt,
      poll: async () => {
        try {
          const data = await getSpeakerGenderScanProgressApi({ seriesId, episodeId });
          if (!data?.success) return null;
          return {
            ...data,
            progress: data.percent ?? 0,
            status: data.status || (data.isRunning ? 'running' : 'idle'),
          };
        } catch (_) {
          return null;
        }
      },
      onProgress: (ev) => {
        if (scopeRef.current !== activeScope || !ev) return;
        const nextPct = typeof ev.progress === 'number'
          ? ev.progress
          : (typeof ev.percent === 'number' ? ev.percent : 0);
        setProgress((prev) => ({
          current: typeof ev.current === 'number' ? ev.current : prev.current,
          total: typeof ev.total === 'number' && ev.total > 0 ? ev.total : (prev.total || total),
          percent: nextPct > 0 ? nextPct : prev.percent,
          message: ev.message || prev.message,
        }));
      },
    });

    try {
      const res = await scanSpeakerGenderApi({
        seriesId,
        episodeId,
        videoPath,
        signal: controller.signal,
      });

      if (scopeRef.current !== activeScope) return;

      if (res?.cancelled) {
        setBanner({
          type: 'cancelled',
          text: `បានបញ្ឈប់ការស្កេន (${res.summary?.scanned || 0}/${res.summary?.total || total}) — រក្សាទុកទិន្នន័យដើម`,
        });
        return;
      }

      const s = res?.summary || {};
      const audioSource = res?.audioSource || s.audioSource || null;
      const maleCount = res?.maleCount ?? s.maleCount ?? 0;
      const femaleCount = res?.femaleCount ?? s.femaleCount ?? 0;
      const uncertainCount = res?.uncertainCount ?? s.uncertainCount ?? 0;
      const skippedManualCount = res?.skippedManualCount ?? s.skippedManualCount ?? 0;
      const changedCount = Number(res?.changedCount ?? s.changedCount ?? 0);

      if (Array.isArray(res?.segments) && typeof onApplyScannedSegments === 'function') {
        onApplyScannedSegments(res.segments, res.updatedAt || Date.now(), {
          ...s,
          audioSource,
          changedCount,
          audioOutdated: Boolean(res?.audioOutdated),
        });
      }

      const sourceLabel = audioSource === 'vocals_stem'
        ? '🎙️ vocals.wav'
        : (audioSource === 'original_video' ? '🎬 សំឡេងដើម' : null);
      const summaryParts = [
        sourceLabel,
        `ដូរ ${changedCount} ឃ្លា`,
        `ប្រុស ${maleCount}`,
        `ស្រី ${femaleCount}`,
        `សង្ស័យ ${uncertainCount}`,
        skippedManualCount > 0 ? `រក្សា Manual ${skippedManualCount}` : null,
      ].filter(Boolean);

      setBanner({
        type: 'success',
        summary: { ...s, audioSource, changedCount },
        text: summaryParts.join(' · '),
      });
    } catch (err) {
      if (scopeRef.current !== activeScope) return;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        setBanner({
          type: 'cancelled',
          text: 'បានបញ្ឈប់ការស្កេនប្រុស/ស្រី',
        });
      } else {
        setBanner({
          type: 'error',
          text: err?.message || 'បរាជ័យក្នុងការស្កេនសំឡេងប្រុស/ស្រី',
        });
      }
    } finally {
      if (unsubscribeRef.current) {
        try { unsubscribeRef.current(); } catch (_) {}
        unsubscribeRef.current = null;
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (scopeRef.current === activeScope) {
        setIsScanning(false);
        setIsStopping(false);
      }
    }
  };

  const handleStopScan = async () => {
    if (!isScanning || isStopping) return;
    setIsStopping(true);
    setProgress((prev) => ({ ...prev, message: 'កំពុងបញ្ឈប់ការស្កេន...' }));
    try {
      await stopSpeakerGenderScanApi({ seriesId, episodeId });
    } catch (_) {}
    if (abortRef.current) {
      try { abortRef.current.abort(); } catch (_) {}
    }
  };

  if (!hasSegments) return null;

  return (
    <div
      data-testid="speaker-gender-scan-bar"
      style={{
        marginBottom: 6,
        padding: '5px 8px',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg-secondary-panel)',
        border: '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        flexShrink: 0,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <button
            type="button"
            data-testid="btn-scan-boy-girl"
            onClick={handleStartScan}
            disabled={!canScan}
            className="btn-secondary"
            style={{
              height: 28,
              minHeight: 28,
              padding: '0 10px',
              fontSize: '12px',
              fontWeight: 700,
              borderRadius: 'var(--radius-sm)',
              borderColor: isScanning ? 'rgba(56, 189, 248, 0.5)' : 'rgba(56, 189, 248, 0.35)',
              background: isScanning ? 'rgba(56, 189, 248, 0.16)' : 'rgba(56, 189, 248, 0.10)',
              color: '#7DD3FC',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              cursor: canScan ? 'pointer' : 'not-allowed',
              whiteSpace: 'nowrap',
            }}
            title="វាស់ Pitch (Hz) តាមឃ្លានីមួយៗ (ស្វ័យប្រវត្តិប្រើ vocals.wav បើមាន · Hybrid Audio/Context) — មិនជាន់ឃ្លា Manual ឡើយ"
          >
            {isScanning ? <Loader2 size={12} className="animate-spin" /> : <Activity size={12} />}
            <span>{isScanning ? 'Scanning...' : 'Scan boy/girl'}</span>
          </button>

          {isScanning && (
            <button
              type="button"
              data-testid="btn-stop-scan-boy-girl"
              onClick={handleStopScan}
              disabled={isStopping}
              className="btn-danger"
              style={{
                height: 28,
                minHeight: 28,
                padding: '0 9px',
                fontSize: '11.5px',
                fontWeight: 700,
                borderRadius: 'var(--radius-sm)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                whiteSpace: 'nowrap',
              }}
              title="បញ្ឈប់ការស្កេនភ្លាមៗ"
            >
              <Square size={10} fill="currentColor" />
              <span>{isStopping ? 'Stopping...' : 'Stop'}</span>
            </button>
          )}
        </div>

        {/* Right: Quick counts when scanned or manual locks exist */}
        {!isScanning && (counts.uncertain > 0 || counts.manual > 0) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
            {counts.uncertain > 0 && onSelectUncertainFilter && (
              <button
                type="button"
                data-testid="btn-jump-uncertain"
                onClick={onSelectUncertainFilter}
                style={{
                  height: 24,
                  padding: '0 7px',
                  fontSize: '11px',
                  fontWeight: 700,
                  borderRadius: 'var(--radius-xs)',
                  border: `1px solid ${isUncertainFilterActive ? 'rgba(245, 158, 11, 0.7)' : 'rgba(245, 158, 11, 0.4)'}`,
                  background: isUncertainFilterActive ? 'rgba(245, 158, 11, 0.22)' : 'rgba(245, 158, 11, 0.12)',
                  color: '#FCD34D',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  whiteSpace: 'nowrap',
                }}
                title="មើលតែឃ្លាសង្ស័យ (160–175 Hz) ដើម្បីឆែកដោយខ្លួនឯង"
              >
                <AlertTriangle size={10} />
                <span>សង្ស័យ {counts.uncertain}</span>
              </button>
            )}
            {counts.manual > 0 && (
              <span
                data-testid="gender-scan-manual-count"
                style={{
                  fontSize: '10.5px',
                  fontFamily: 'var(--font-mono)',
                  color: 'var(--text-secondary)',
                  background: 'var(--bg-desktop)',
                  border: '1px solid var(--border-subtle)',
                  padding: '1px 6px',
                  borderRadius: 'var(--radius-xs)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 3,
                  whiteSpace: 'nowrap',
                }}
                title="ឃ្លាដែលបានចាក់សោ Manual — Scan ម្ដងទៀតមិនជាន់ទេ"
              >
                <Lock size={9} />
                <span>{counts.manual}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Live Progress Bar while scanning */}
      {isScanning && (
        <div data-testid="gender-scan-progress" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-secondary)' }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {progress.message || 'កំពុងវាស់ Pitch F0...'}
            </span>
            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: '#7DD3FC', flexShrink: 0 }}>
              {progress.current}/{progress.total || segments.length} ({progress.percent}%)
            </span>
          </div>
          <div style={{ width: '100%', height: 4, background: 'var(--bg-desktop)', borderRadius: 999, overflow: 'hidden' }}>
            <div
              style={{
                width: `${Math.max(4, Math.min(100, progress.percent))}%`,
                height: '100%',
                background: 'var(--primary-accent)',
                borderRadius: 999,
                transition: 'width 150ms ease',
              }}
            />
          </div>
        </div>
      )}

      {/* Result / Error / Stopped Banner */}
      {banner && !isScanning && (
        <div
          data-testid="gender-scan-result-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 6,
            padding: '4px 7px',
            borderRadius: 'var(--radius-xs)',
            fontSize: '11px',
            fontWeight: 600,
            background: banner.type === 'error'
              ? 'rgba(239, 68, 68, 0.14)'
              : (banner.type === 'cancelled' ? 'rgba(245, 158, 11, 0.12)' : 'rgba(16, 185, 129, 0.12)'),
            border: banner.type === 'error'
              ? '1px solid rgba(239, 68, 68, 0.35)'
              : (banner.type === 'cancelled' ? '1px solid rgba(245, 158, 11, 0.35)' : '1px solid rgba(52, 211, 153, 0.35)'),
            color: banner.type === 'error'
              ? '#FCA5A5'
              : (banner.type === 'cancelled' ? '#FDE68A' : '#6EE7B7'),
          }}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            aria-label="Close scan notice"
            style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 1, display: 'inline-flex' }}
          >
            <X size={11} />
          </button>
        </div>
      )}
    </div>
  );
}
