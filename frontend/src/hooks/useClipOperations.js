import { useCallback, useRef, useEffect } from 'react';
import {
  isSegmentMatch,
  findSegmentIndex,
  autoSplitVideoBySegments,
  bridgeClipGaps,
} from '../utils/timelineUtils';
import {
  deleteSegment as deleteSegmentOp,
  deleteVideoClip as deleteVideoClipOp,
  deleteGap as deleteGapOp,
  splitClip as splitClipOp,
  splitSegment as splitSegmentOp,
  autoAlign as autoAlignOp,
  releaseSegmentFromManual as releaseSegmentFromManualOp,
  insertVideoAd as insertVideoAdOp,
  isGapClip,
  isAdClip,
} from '../utils/timelineOps';
import { parseTimeToSeconds, formatTimecode, formatMinSec, getSegmentAudioDuration } from '../utils/timestampUtils';
import { splitSegmentIntoNaturalSentences } from '../utils/khmerTextSplitter';
import { buildSpeakerRegistry } from '../utils/speakerUtils';
import { syncTimelineAudioApi, persistTimelineOperationApi, notifyBackendOffline, notifyBackendOnline } from '../services/api';
import { saveTimelineOperationToLocalStorage, suppressNextBackendSync, recordPendingTimelinePersist, clearPendingTimelinePersist } from '../utils/projectStorage';

/**
 * Format an array of clip numbers concisely for toast notices (e.g. "#4, #7, #12 (+3 more)")
 */
function formatClipNumberSummary(clipNumbers = [], maxShown = 8) {
  const unique = [];
  const seen = new Set();
  for (const n of clipNumbers) {
    if (n === null || n === undefined) continue;
    const key = String(n);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(n);
    }
  }
  if (unique.length === 0) return '';
  const shown = unique.slice(0, maxShown).map((n) => `#${n}`).join(', ');
  const remaining = unique.length - maxShown;
  return remaining > 0 ? `${shown} (+${remaining} more)` : shown;
}

/**
 * Build a clean, non-destructive Auto-Align summary toast reporting how many
 * clips were aligned onto VOICE 1 without trimming or cutting audio.
 */
function buildAutoAlignToastMessage(report = {}, segmentsChanged = false) {
  const totalCount = Number(report?.totalCount || 0);
  const alignedCount = Number(report?.alignedCount || 0);
  const packedFromOtherLanesCount = Number(report?.packedFromOtherLanesCount || 0);
  const packedNumbers = Array.isArray(report?.packedFromOtherLanes) ? report.packedFromOtherLanes : [];

  const parts = [];
  const review = report.untouchedClipNumbers || [];
  const timingReview = report.timingReviewClipNumbers || [];
  if (timingReview.length) {
    parts.push(`ពិនិត្យ lip-sync ${formatClipNumberSummary(timingReview, 5)} លើស 0.10s`);
  }
  if (review.length) {
    parts.push(`រក្សា timing ដើម ${review.length} ឃ្លា។ ពិនិត្យ ${formatClipNumberSummary(review, 5)}`);
  }
  if (alignedCount > 0) {
    parts.push(`Aligned ${alignedCount} clip${alignedCount === 1 ? '' : 's'} onto VOICE 1`);
  } else if (review.length) {
    parts.push('ឃ្លាផ្សេងទៀតត្រូវនឹង timing រួចហើយ');
  } else if (segmentsChanged) {
    parts.push('Aligned timeline onto VOICE 1');
  } else if (totalCount > 0) {
    parts.push(`All ${totalCount} clip${totalCount === 1 ? '' : 's'} already aligned on VOICE 1`);
  } else {
    parts.push('All clips already aligned on VOICE 1');
  }

  if (report.snappedPairs) parts.push(`${report.snappedPairs} gaps at ${report.gapSec.toFixed(2)}s`);
  if (report.refittedClipNumbers?.length) {
    parts.push(`Auto-Fit speed (${formatClipNumberSummary(report.refittedClipNumbers)})`);
  }

  if (packedFromOtherLanesCount > 0) {
    const laneList = formatClipNumberSummary(packedNumbers);
    parts.push(`${packedFromOtherLanesCount} packed from VOICE 2+ (${laneList})`);
  }

  const snappedOverhangCount = Number(report?.snappedOverhangCount || 0);
  if (snappedOverhangCount > 0) {
    const snappedNumbers = Array.isArray(report?.snappedOverhangClipNumbers) ? report.snappedOverhangClipNumbers : [];
    const snappedList = formatClipNumberSummary(snappedNumbers);
    parts.push(`${snappedOverhangCount} overhang snapped${snappedList ? ` (${snappedList})` : ''}`);
  }

  return `${review.length || timingReview.length ? '⚠️' : '✅'} Auto-Align: ${parts.join(' • ')}`;
}

/**
 * Lightweight, non-intrusive floating in-app toast for timeline feedback (e.g. split guard, auto-align summary)
 */
function showInAppToast(message, durationMs = 2800) {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('timeline:toast', { detail: { message } }));
  }
  if (typeof document === 'undefined') return;
  let toast = document.getElementById('timeline-split-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'timeline-split-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    toast.style.position = 'fixed';
    toast.style.bottom = '32px';
    toast.style.left = '50%';
    toast.style.transform = 'translateX(-50%) translateY(0)';
    toast.style.maxWidth = 'min(92vw, 760px)';
    toast.style.backgroundColor = 'rgba(24, 24, 27, 0.96)';
    toast.style.color = '#f4f4f5';
    toast.style.padding = '10px 20px';
    toast.style.borderRadius = '14px';
    toast.style.fontSize = '13.5px';
    toast.style.fontWeight = '500';
    toast.style.lineHeight = '1.4';
    toast.style.fontFamily = "'Kantumruy Pro', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
    toast.style.boxShadow = '0 12px 30px -4px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255, 255, 255, 0.15)';
    toast.style.backdropFilter = 'blur(12px)';
    toast.style.webkitBackdropFilter = 'blur(12px)';
    toast.style.zIndex = '99999';
    toast.style.display = 'flex';
    toast.style.alignItems = 'center';
    toast.style.gap = '8px';
    toast.style.pointerEvents = 'none';
    toast.style.transition = 'opacity 0.22s cubic-bezier(0.16, 1, 0.3, 1), transform 0.22s cubic-bezier(0.16, 1, 0.3, 1)';
    document.body.appendChild(toast);
  }
  const safeMessage = String(message || '');
  const leadingEmoji = safeMessage.match(/^([\uD800-\uDBFF][\uDC00-\uDFFF]|[\u2600-\u27BF]\uFE0F?|⚠️|⚡|✅|❌|✂️|ℹ️|✨)/);
  const iconText = leadingEmoji ? leadingEmoji[0] : '✂️';
  const displayMsg = leadingEmoji ? safeMessage.slice(leadingEmoji[0].length).trim() : safeMessage;
  toast.textContent = '';
  const iconEl = document.createElement('span');
  iconEl.style.fontSize = '15px';
  iconEl.style.lineHeight = '1';
  iconEl.style.flexShrink = '0';
  iconEl.textContent = iconText;
  const textEl = document.createElement('span');
  textEl.textContent = displayMsg;
  toast.appendChild(iconEl);
  toast.appendChild(textEl);
  toast.style.opacity = '1';
  toast.style.transform = 'translateX(-50%) translateY(0)';

  if (toast._timer) clearTimeout(toast._timer);
  toast._timer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(-50%) translateY(8px)';
  }, durationMs);
}

/**
 * Custom hook to handle multi-clip timeline editing operations (split, cut, bridge, re-sync)
 */
export function useClipOperations({
  videoClips,
  setVideoClips,
  setVideoClipsUpdatedAt = null,
  activeClipId,
  setActiveClipId,
  duration,
  playheadTimeRef = null,
  selectedVideo,
  videoMetadata = null,
  videoRef,
  scriptData,
  setScriptData,
  speakerRegistry,
  setSpeakerRegistry,
  audioGenerated,
  selectedSegmentId = null,
  setSelectedSegmentId,
  selectedClipKind = null,
  setSelectedClipKind = null,
  handleSeek,
  pushUndoSnapshot: pushUndoSnapshotParam,
  pushHistory,
  setFullAudioUrl,
  setFullAudioPath,
  syncAudioTimeoutRef,
  seriesId = null,
  episodeId = null,
  setAudioOutdated = null,
  onInvalidateRenderedPreview = null,
}) {
  const pendingPersistRef = useRef(null);
  const persistTimeoutRef = useRef(null);
  const currentEpKeyRef = useRef(`${seriesId}:${episodeId}`);
  const audioEditVersionRef = useRef(0);

  const flushPendingPersist = useCallback(async (forcedTarget = null, { keepalive = false } = {}) => {
    if (persistTimeoutRef.current) {
      clearTimeout(persistTimeoutRef.current);
      persistTimeoutRef.current = null;
    }
    const target = forcedTarget || pendingPersistRef.current;
    if (!target) return null;

    if (!forcedTarget || target === pendingPersistRef.current) {
      pendingPersistRef.current = null;
    }

    try {
      const persisted = await persistTimelineOperationApi({
        seriesId: target.seriesId,
        episodeId: target.episodeId,
        operation: target.operation || 'update_segments',
        segments: target.segments,
        keepalive,
      });
      clearPendingTimelinePersist(target.seriesId, target.episodeId, target.updatedAt);
      if (persisted?.updatedAt) {
        setScriptData((prev) => (prev ? { ...prev, updatedAt: Math.max(Number(prev.updatedAt || 0), persisted.updatedAt) } : prev));
      }
      return persisted;
    } catch (err) {
      console.error('[useClipOperations] Failed to persist dragged/edited segments:', err);
      showInAppToast(`⚠️ បរាជ័យក្នុងការរក្សាទុកទីតាំងសំឡេង (${err?.message || 'Backend error'}) — សូមពិនិត្យ Server!`, 4800);
      if (err?.status === 502 || /ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
        notifyBackendOffline();
      }
      if (!pendingPersistRef.current) {
        pendingPersistRef.current = target;
      }
      return null;
    }
  }, [setScriptData]);

  // Flush pending write if episode changes so previous episode's edits are never lost
  useEffect(() => {
    const nextKey = `${seriesId}:${episodeId}`;
    if (currentEpKeyRef.current !== nextKey) {
      audioEditVersionRef.current += 1;
      if (pendingPersistRef.current) {
        flushPendingPersist();
      }
      currentEpKeyRef.current = nextKey;
    }
  }, [seriesId, episodeId, flushPendingPersist]);

  // Flush on unmount and page unload/hide
  useEffect(() => {
    const onPageHide = () => {
      if (pendingPersistRef.current) {
        flushPendingPersist(null, { keepalive: true });
      }
    };
    window.addEventListener('beforeunload', onPageHide);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      window.removeEventListener('beforeunload', onPageHide);
      window.removeEventListener('pagehide', onPageHide);
      if (persistTimeoutRef.current) {
        clearTimeout(persistTimeoutRef.current);
        persistTimeoutRef.current = null;
      }
      if (pendingPersistRef.current) {
        flushPendingPersist();
      }
    };
  }, [flushPendingPersist]);

  const invalidateRendered = useCallback(() => {
    if (typeof onInvalidateRenderedPreview === 'function') {
      onInvalidateRenderedPreview();
    }
  }, [onInvalidateRenderedPreview]);
  const pushUndoSnapshot = useCallback((...args) => {
    try {
      if (typeof pushUndoSnapshotParam === 'function') {
        return pushUndoSnapshotParam(...args);
      }
      if (typeof pushHistory === 'function') {
        return pushHistory(...args);
      }
    } catch (err) {
      console.warn('[useClipOperations] pushUndoSnapshot helper failure:', err);
    }
  }, [pushUndoSnapshotParam, pushHistory]);

  const getProjectName = () => selectedVideo?.projectName || selectedVideo?.title || selectedVideo?.name || selectedVideo?.fileName || '';
  const getVideoId = () => selectedVideo?.id || selectedVideo?.videoId || '';
  const markAudioOutdated = useCallback(() => {
    audioEditVersionRef.current += 1;
    setAudioOutdated?.(true);
    return audioEditVersionRef.current;
  }, [setAudioOutdated]);
  const markMasterAudioSynced = useCallback((res, expectedVersion = audioEditVersionRef.current) => {
    if (!res?.fullAudioUrl || expectedVersion !== audioEditVersionRef.current) return false;
    setFullAudioUrl?.(`${res.fullAudioUrl.split('?')[0]}?t=${Date.now()}`);
    if (res.fullAudioPath) setFullAudioPath?.(res.fullAudioPath);
    setAudioOutdated?.(false);
    return true;
  }, [setAudioOutdated, setFullAudioPath, setFullAudioUrl]);

  // Split Clip & Segment Tool (Scissors at Playhead)
  const handleSplitClip = (splitTime, targetId = null) => {
    const totalDur = Number(
      duration ||
      videoRef?.current?.duration ||
      selectedVideo?.durationSec ||
      selectedVideo?.duration ||
      videoMetadata?.durationSec ||
      videoMetadata?.duration ||
      0
    );
    const targetTime = typeof splitTime === 'number' && !isNaN(splitTime) ? splitTime : 0;
    const roundedSplit = parseFloat(targetTime.toFixed(3));

    const segments = scriptData?.segments || [];
    const currentClips = videoClips || [];

    const isTargetingVideoClip = selectedClipKind === 'video' || Boolean(
      targetId && currentClips.some((c) => c.id === targetId)
    );

    // (a) split the selected segment only when the video track is not explicitly targeted
    let selectedSegKey = null;
    if (!isTargetingVideoClip) {
      const isSegmentExplicitlySelected = (selectedClipKind === 'voice' || selectedClipKind === 'subtitle') || (
        selectedClipKind !== 'video' && Boolean(targetId && segments.some((s, idx) => isSegmentMatch(s, targetId, idx)))
      );
      if (isSegmentExplicitlySelected) {
        const activeSegKey = targetId !== null && targetId !== undefined ? targetId : selectedSegmentId;
        if (activeSegKey !== null && activeSegKey !== undefined && segments.length > 0) {
          selectedSegKey = activeSegKey;
        }
      }
    }

    const currentState = {
      videoClips: currentClips,
      segments,
    };

    if (selectedSegKey !== null) {
      const segOpResult = splitSegmentOp(currentState, {
        segKey: selectedSegKey,
        splitTime: roundedSplit,
      });

      if (segOpResult.applied) {
        pushUndoSnapshot(currentClips, segments);
        invalidateRendered();
        const audioEditVersion = markAudioOutdated();
        const nextUpdatedAt = Math.max(Date.now(), Number(scriptData?.updatedAt || 0) + 1);
        const nextSegments = segOpResult.state.segments;
        setScriptData((prev) => (prev ? { ...prev, segments: nextSegments, updatedAt: nextUpdatedAt } : null));
        if (setSelectedSegmentId && segOpResult.newSegmentId) {
          setSelectedSegmentId(segOpResult.newSegmentId);
        }

        if (seriesId && episodeId && Array.isArray(nextSegments)) {
          suppressNextBackendSync(5000, `${seriesId}:${episodeId}`);
          setTimeout(() => {
            saveTimelineOperationToLocalStorage({
              seriesId,
              episodeId,
              operation: 'update_segments',
              segments: nextSegments,
            });
            recordPendingTimelinePersist({
              seriesId,
              episodeId,
              operation: 'update_segments',
              segments: nextSegments,
              updatedAt: nextUpdatedAt,
            });
          }, 0);

          pendingPersistRef.current = {
            seriesId,
            episodeId,
            operation: 'update_segments',
            segments: nextSegments,
            updatedAt: nextUpdatedAt,
          };

          if (persistTimeoutRef.current) clearTimeout(persistTimeoutRef.current);
          persistTimeoutRef.current = setTimeout(() => {
            flushPendingPersist();
          }, 600);
        }

        // Re-sync timeline narration audio
        if (audioGenerated && syncTimelineAudioApi) {
          if (syncAudioTimeoutRef?.current) clearTimeout(syncAudioTimeoutRef.current);
          syncTimelineAudioApi(nextSegments, getProjectName(), getVideoId(), episodeId, seriesId).then((res) => {
            markMasterAudioSynced(res, audioEditVersion);
          }).catch((err) => console.warn('Audio sync after segment split error:', err.message));
        }

        return true;
      }
      // If playhead was outside the selected segment, fall through to split the video clip under playhead per spec R4!
    }

    // (b) split the video clip under the playhead, including Gaps
    const activeVideoId = isTargetingVideoClip ? targetId : activeClipId;
    const clipDefaults = {
      name: selectedVideo?.originalFilename || selectedVideo?.fileName || 'Video 1',
      videoUrl: selectedVideo?.videoUrl || null,
      videoId: selectedVideo?.videoId || null,
    };

    const clipOpResult = splitClipOp(currentState, {
      splitTime: roundedSplit,
      activeClipId: activeVideoId,
      totalDuration: totalDur,
      clipDefaults,
    });

    if (clipOpResult.applied) {
      pushUndoSnapshot(currentClips, segments);
      invalidateRendered();
      setVideoClips(clipOpResult.state.videoClips);
      if (typeof setVideoClipsUpdatedAt === 'function') {
        setVideoClipsUpdatedAt(Date.now());
      }
      if (clipOpResult.activeClipId) {
        setActiveClipId(clipOpResult.activeClipId);
      }
      if (typeof setSelectedClipKind === 'function') {
        setSelectedClipKind('video');
      }
      return true;
    }

    // (c) Neither branch applied -> show toast with reason
    showInAppToast(clipOpResult.reason || 'គ្មាន clip នៅត្រង់ playhead ទេ — ដាក់ playhead ឲ្យនៅកណ្ដាល clip');
    return false;
  };

  // CapCut-style Auto-Split Video by Subtitles/Dialogue
  const handleAutoSplitVideo = () => {
    if (!scriptData?.segments || scriptData.segments.length === 0) {
      alert('សូមបង្កើត Script ឬបកប្រែសន្ទនាជាមុនសិន!');
      return;
    }
    const totalDur = Number(
      duration ||
      videoRef?.current?.duration ||
      selectedVideo?.duration ||
      selectedVideo?.durationSec ||
      selectedVideo?.metadata?.duration ||
      (scriptData?.segments?.length ? scriptData.segments[scriptData.segments.length - 1].endSec : 0) ||
      0
    );
    if (totalDur <= 0) return;

    const splitClips = autoSplitVideoBySegments(
      scriptData.segments,
      totalDur,
      selectedVideo?.fileName || 'Video'
    );

    if (splitClips && splitClips.length > 0) {
      pushUndoSnapshot(videoClips);
      invalidateRendered();
      setVideoClips(splitClips);
      setActiveClipId(splitClips[0]?.id || null);
    }
  };

  // Reset video track back to 1 full continuous uncut video clip
  const handleResetFullVideo = () => {
    const realVideoDur = (videoRef?.current?.duration && !isNaN(videoRef.current.duration) && videoRef.current.duration > 0) ? videoRef.current.duration : 0;
    const scriptMaxEnd = (scriptData?.segments || []).reduce((max, s) => Math.max(max, Number(s.audioEndSec) || Number(s.endSec) || (Number(s.startSec) || 0) + 3.0), 0);
    const totalDur = Math.max(realVideoDur, scriptMaxEnd, duration || 0, selectedVideo?.durationSec || selectedVideo?.duration || 0);
    if (totalDur > 0) {
      const fullClip = [
        {
          id: `clip-${Date.now()}`,
          start: 0,
          end: totalDur,
          sourceStart: 0,
          sourceEnd: totalDur,
          duration: totalDur,
          name: selectedVideo?.originalFilename || selectedVideo?.fileName || 'Full Video',
          trackId: 'video-1',
          trackRow: 0,
          videoUrl: selectedVideo?.videoUrl,
          videoId: selectedVideo?.videoId,
        },
      ];
      pushUndoSnapshot(videoClips);
      invalidateRendered();
      setVideoClips(fullClip);
      setActiveClipId(fullClip[0]?.id || null);
    }
  };

  // Bridge Subtitle/Dialogue Gaps & Video Gaps
  const handleBridgeGaps = () => {
    pushUndoSnapshot(videoClips, scriptData?.segments || []);
    invalidateRendered();

    // 1. Bridge video gaps
    if (videoClips && videoClips.length > 1) {
      const bridged = bridgeClipGaps(videoClips, 10);
      setVideoClips(bridged);
    }

    // 2. Bridge script segments
    if (scriptData?.segments && scriptData.segments.length > 1) {
      const updated = scriptData.segments.map((seg, idx, arr) => {
        if (idx < arr.length - 1) {
          const next = arr[idx + 1];
          const currEndSec = typeof seg.endSec === 'number' ? seg.endSec : parseTimeToSeconds(seg.end, 0);
          const nextStartSec = typeof next.startSec === 'number' ? next.startSec : parseTimeToSeconds(next.start, 0);
          if (nextStartSec > currEndSec && (nextStartSec - currEndSec) <= 6) {
            return {
              ...seg,
              end: next.start,
              endSec: nextStartSec,
            };
          }
        }
        return seg;
      });
      if (updated.some((segment, index) => segment !== scriptData.segments[index])) {
        markAudioOutdated();
        setScriptData((prev) => prev ? ({ ...prev, segments: updated, updatedAt: Date.now() }) : null);
      }
    }
  };

  // Preserve dialogue timing and correct only nearby or overlapping voice edges.
  const handleAutoAlignNoOverlap = useCallback(async () => {
    const currentSegments = scriptData?.segments;
    if (!Array.isArray(currentSegments) || currentSegments.length === 0) {
      return;
    }

    const totalDur = Number(
      duration ||
      videoRef?.current?.duration ||
      selectedVideo?.duration ||
      0
    );

    const currentState = {
      videoClips: videoClips || [],
      segments: currentSegments,
    };

    const opResult = autoAlignOp(currentState, { totalDuration: totalDur });

    if (!opResult.applied) {
      showInAppToast(opResult.reason || '⚠️ Auto-Align មិនអាចអនុវត្តបានទេ', 5500);
      return;
    }

    const alignedSegments = opResult.state.segments;

    // Hard guard: Auto-Align is a MOVE-ONLY transform. Segment count in == segment count out, always.
    if (!Array.isArray(alignedSegments) || alignedSegments.length !== currentSegments.length) {
      console.warn(
        `[useClipOperations] Auto-Align aborted: segment count mismatch (in: ${currentSegments.length}, out: ${alignedSegments?.length ?? 0}). Auto-Align is move-only and must never add or remove segments.`
      );
      showInAppToast('⚠️ Auto-Align រក្សាទុកឃ្លាដើម៖ ចំនួន segments មិនត្រូវផ្លាស់ប្ដូរឡើយ', 3500);
      return;
    }

    const segmentTimelineSignature = (segments = []) => segments.map((seg) => ([
      seg?._uid ?? null,
      seg?.id ?? null,
      seg?.segmentId ?? null,
      seg?.startSec ?? null,
      seg?.endSec ?? null,
      seg?.audioStartSec ?? null,
      seg?.audioEndSec ?? null,
      seg?.sourceStartSec ?? null,
      seg?.sourceEndSec ?? null,
      seg?.duration ?? null,
      seg?.audioDurationSec ?? null,
      seg?.finalAudioDuration ?? null,
      seg?.trackRow ?? null,
      seg?.trackId ?? null,
      seg?.subTrackRow ?? null,
      seg?.subTrackId ?? null,
      seg?.audioOffset ?? 0,
      Boolean(seg?.audioTrimmed || seg?.userTrimmed),
      Boolean(seg?.audioOverrun),
      seg?.overrunRatio ?? null,
      seg?.speed ?? null,
      seg?.playbackRate ?? null,
      Boolean(seg?.needsTimeStretch),
      Boolean(seg?.userShifted),
    ]));

    const segmentsChanged = JSON.stringify(segmentTimelineSignature(currentSegments)) !== JSON.stringify(segmentTimelineSignature(alignedSegments));
    const report = opResult.report || {};
    const summaryMsg = buildAutoAlignToastMessage(report, segmentsChanged);
    const toastDuration = report.untouchedCount || report.timingReviewClipNumbers?.length
      ? 6500 : (report.packedFromOtherLanesCount > 0 ? 4500 : 3200);

    // Auto-Align can normalize optional metadata even when the timeline already
    // matches. Avoid autosaving that normalization, but ALWAYS show a visible summary toast.
    if (!segmentsChanged) {
      showInAppToast(summaryMsg, toastDuration);
      return;
    }

    try {
      pushUndoSnapshot(videoClips, currentSegments);
    } catch (err) {
      console.warn('[useClipOperations] pushUndoSnapshot failed in handleAutoAlignNoOverlap:', err);
    }

    const nextScriptData = {
      ...scriptData,
      segments: alignedSegments,
      updatedAt: Date.now(),
    };
    invalidateRendered();
    const audioEditVersion = markAudioOutdated();
    setScriptData(nextScriptData);
    showInAppToast(summaryMsg, toastDuration);

    // Update master narration track on Backend
    try {
      const hasGeneratedAudio = alignedSegments.some((s) => s.audioFile || s.audioPath || s.audioUrl);
      if (segmentsChanged && (hasGeneratedAudio || audioGenerated)) {
        const syncRes = await syncTimelineAudioApi(
          alignedSegments,
          getProjectName() || 'drama_project',
          getVideoId(),
          episodeId,
          seriesId
        );
        markMasterAudioSynced(syncRes, audioEditVersion);
        notifyBackendOnline();
      }
    } catch (err) {
      console.warn('[useClipOperations] Auto-align audio sync notice:', err.message);
      if (err.status === 502 || /ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
        notifyBackendOffline();
      }
    }
  }, [
    scriptData,
    duration,
    videoRef,
    selectedVideo,
    videoClips,
    audioGenerated,
    seriesId,
    episodeId,
    pushUndoSnapshot,
    setScriptData,
    syncTimelineAudioApi,
    getProjectName,
    getVideoId,
    setFullAudioUrl,
    setFullAudioPath,
    markAudioOutdated,
    markMasterAudioSynced,
    invalidateRendered,
  ]);

  // Release a single manually-shifted segment back to Auto-Align control (does NOT auto-run Auto-Align)
  const handleReleaseSegmentToAutoAlign = useCallback(async (segKey) => {
    const currentSegments = scriptData?.segments;
    if (!Array.isArray(currentSegments) || currentSegments.length === 0) return;

    const currentState = {
      videoClips: videoClips || [],
      segments: currentSegments,
    };

    const opResult = releaseSegmentFromManualOp(currentState, { segKey });
    if (!opResult.applied) return;

    const releasedSegments = opResult.state.segments;
    const clipLabel = opResult.clipNumber !== undefined ? `#${opResult.clipNumber}` : '';

    try {
      pushUndoSnapshot(videoClips, currentSegments);
    } catch (err) {
      console.warn('[useClipOperations] pushUndoSnapshot failed in handleReleaseSegmentToAutoAlign:', err);
    }

    invalidateRendered();
    const audioEditVersion = markAudioOutdated();
    setScriptData({
      ...scriptData,
      segments: releasedSegments,
      updatedAt: Date.now(),
    });

    showInAppToast(
      `✅ បានប្រគល់ ${clipLabel} ឲ្យ Auto-Align គ្រប់គ្រងវិញ — ចុច Auto-Align ដើម្បីរៀបទីតាំង`,
      4200
    );

    // Persist flag & trackRow clear immediately to series.json
    try {
      const hasGeneratedAudio = releasedSegments.some((s) => s.audioFile || s.audioPath || s.audioUrl);
      if (hasGeneratedAudio || audioGenerated) {
        const syncRes = await syncTimelineAudioApi(
          releasedSegments,
          getProjectName() || 'drama_project',
          getVideoId(),
          episodeId,
          seriesId
        );
        markMasterAudioSynced(syncRes, audioEditVersion);
        notifyBackendOnline();
      } else if (seriesId && episodeId) {
        await persistTimelineOperationApi({
          seriesId,
          episodeId,
          operation: 'update_segments',
          segments: releasedSegments,
        });
      }
    } catch (err) {
      console.warn('[useClipOperations] Release to Auto-Align persist notice:', err.message);
      if (err.status === 502 || /ECONNREFUSED|unreachable|Failed to fetch|NetworkError/i.test(err?.message || '')) {
        notifyBackendOffline();
      }
    }
  }, [
    scriptData,
    videoClips,
    audioGenerated,
    seriesId,
    episodeId,
    pushUndoSnapshot,
    setScriptData,
    getProjectName,
    getVideoId,
    invalidateRendered,
    setFullAudioUrl,
    setFullAudioPath,
    markAudioOutdated,
    markMasterAudioSynced,
  ]);

  // Select clip and seek playhead to its start (only seek when paused / explicit user gesture, never during continuous playback)
  const handleSelectClip = (clipId, shouldSeek = true) => {
    setActiveClipId(clipId);
    const isVideoPlaying = Boolean(videoRef?.current && !videoRef.current.paused);
    const target = videoClips.find((c) => c.id === clipId);
    if (shouldSeek && !isVideoPlaying && target && handleSeek) {
      handleSeek(target.start);
    }
  };

  // Delete only the selected video clip.
  const handleDeleteClip = async (clipId = null) => {
    const targetClipId = clipId !== null && clipId !== undefined ? clipId : activeClipId;
    if (!targetClipId) return;

    const targetClip = (videoClips || []).find((c) => c.id === targetClipId);
    if (!targetClip) return;

    const currentState = {
      videoClips: videoClips || [],
      segments: scriptData?.segments || [],
    };

    const isTargetGap = isGapClip(targetClip);
    const opResult = isTargetGap
      ? deleteGapOp(currentState, { clipId: targetClipId })
      : deleteVideoClipOp(currentState, { clipId: targetClipId, totalDuration: duration });

    if (!opResult.applied) {
      if (opResult.reason) showInAppToast(opResult.reason);
      return;
    }

    pushUndoSnapshot(videoClips, scriptData?.segments || []);
    invalidateRendered();
    const updated = opResult.state.videoClips;
    const updatedSegments = opResult.state.segments;
    const deleteClipTs = Date.now();

    if (seriesId && episodeId) {
      suppressNextBackendSync(5000, `${seriesId}:${episodeId}`);
    }

    // Update UI immediately (<16ms) before running localStorage serialization
    setVideoClips(updated);
    if ((isTargetGap || isAdClip(targetClip)) && updatedSegments && setScriptData) {
      setScriptData(prev => prev ? ({
        ...prev,
        segments: updatedSegments,
        ...(opResult.state.framingKeyframes !== undefined ? { framingKeyframes: opResult.state.framingKeyframes } : {}),
        ...(opResult.state.framingOverrides !== undefined ? { framingOverrides: opResult.state.framingOverrides } : {}),
        updatedAt: deleteClipTs,
      }) : null);
    }
    if (setVideoClipsUpdatedAt) {
      setVideoClipsUpdatedAt(deleteClipTs);
    }
    setActiveClipId(updated[0]?.id || null);

    setTimeout(() => {
      saveTimelineOperationToLocalStorage({
        seriesId,
        episodeId,
        operation: 'delete',
        track: 'videoClips',
        items: updated,
        deletedItem: targetClip,
        segments: updatedSegments,
      });
    }, 0);
    try {
      await persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'delete',
        track: 'videoClips',
        items: updated,
        deletedItem: targetClip,
        segments: updatedSegments,
      });
    } catch (err) {
      console.warn('[useClipOperations] Could not immediately persist deleted video clip:', err.message);
    }
  };

  // Update Clips (Drag/Trim) with optional synchronized segments
  const handleUpdateClips = (newClips, updatedSegments = null) => {
    pushUndoSnapshot(videoClips, scriptData?.segments || []);
    invalidateRendered();
    const clipsTs = Date.now();
    setVideoClips(newClips);
    if (setVideoClipsUpdatedAt) {
      setVideoClipsUpdatedAt((prev) => Math.max(clipsTs, Number(prev || 0) + 1));
    }
    if (seriesId && episodeId && Array.isArray(newClips)) {
      const pendingKey = `${seriesId}:${episodeId}:clips`;
      saveTimelineOperationToLocalStorage({
        seriesId,
        episodeId,
        operation: 'update_video_clips',
        videoClips: newClips,
        updatedAt: clipsTs,
      });
      recordPendingTimelinePersist({
        seriesId,
        episodeId,
        pendingKey,
        operation: 'update_video_clips',
        videoClips: newClips,
        updatedAt: clipsTs,
      });
      persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'update_video_clips',
        videoClips: newClips,
        keepalive: true,
      })
        .then(() => clearPendingTimelinePersist(seriesId, episodeId, clipsTs, pendingKey))
        .catch((err) => console.warn('[useClipOperations] Could not persist updated video clips:', err?.message || err));
    }
    if (updatedSegments && updatedSegments.length) {
      handleUpdateTimelineSegments(updatedSegments, true, true);
    }
  };

  // Delete only the selected subtitle/voice segment.
  const handleDeleteSegment = async (segIdOrIdx = null) => {
    if (!scriptData?.segments) return;
    const targetKey = segIdOrIdx !== null && segIdOrIdx !== undefined ? segIdOrIdx : selectedSegmentId;
    if (targetKey === null || targetKey === undefined) return;

    const targetSegIdx = findSegmentIndex(scriptData.segments, targetKey);
    const targetSeg = targetSegIdx !== -1 ? scriptData.segments[targetSegIdx] : null;

    const segmentKey = targetSeg
      ? (targetSeg._uid || targetSeg.id || targetSeg.segmentId || targetSegIdx)
      : targetKey;

    const currentState = {
      videoClips: videoClips || [],
      segments: scriptData.segments,
    };

    const opResult = deleteSegmentOp(currentState, { segKey: segmentKey });
    if (!opResult.applied) {
      if (opResult.reason) showInAppToast(opResult.reason);
      return;
    }

    pushUndoSnapshot(videoClips, scriptData.segments);
    invalidateRendered();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('timeline:segments-changed'));
    }
    const updated = opResult.state.segments;
    const deleteUpdatedAt = Math.max(Date.now(), Number(scriptData?.updatedAt || 0) + 1);

    if (seriesId && episodeId) {
      suppressNextBackendSync(5000, `${seriesId}:${episodeId}`);
    }

    if (syncAudioTimeoutRef?.current) clearTimeout(syncAudioTimeoutRef.current);
    const audioEditVersion = markAudioOutdated();

    // Commit UI state FIRST so deleted voice clip disappears immediately (<16ms) with zero main-thread freeze
    setScriptData(prev => prev ? ({
      ...prev,
      segments: updated,
      hasScript: updated.length > 0,
      totalSegments: updated.length,
      explicitClear: updated.length === 0,
      updatedAt: deleteUpdatedAt,
    }) : null);
    if (setSelectedSegmentId) setSelectedSegmentId(null);

    // Defer localStorage serialization & speaker registry rebuild off the click paint frame
    setTimeout(() => {
      saveTimelineOperationToLocalStorage({
        seriesId,
        episodeId,
        operation: 'delete',
        track: 'segments',
        items: updated,
        deletedItem: targetSeg,
      });
      if (updated.length && setSpeakerRegistry) {
        const updatedReg = buildSpeakerRegistry(updated, speakerRegistry);
        setSpeakerRegistry(updatedReg);
      }
    }, 0);

    try {
      const persisted = await persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'delete',
        track: 'segments',
        items: updated,
        deletedItem: targetSeg,
        deletedIndex: targetSegIdx,
      });
      if (persisted?.updatedAt) {
        setScriptData((prev) => prev ? { ...prev, updatedAt: Math.max(Number(prev.updatedAt || 0), persisted.updatedAt) } : prev);
      }
    } catch (err) {
      console.warn('[useClipOperations] Could not immediately persist deleted voice segment:', err.message);
    }

    const hasAudios = Boolean(updated.some(s => s.audioFile || s.audioPath || s.audioUrl));
    if (!hasAudios) {
      if (setFullAudioUrl) setFullAudioUrl(null);
      if (setFullAudioPath) setFullAudioPath(null);
      return;
    }

    // Debounce FFmpeg master narration re-sync so deleting clips never triggers 100% CPU spikes
    // (Live preview uses per-segment WebAudioScheduler which stops deleted clips immediately)
    if (audioGenerated && hasAudios) {
      const executeDeleteSync = async () => {
        try {
          const res = await syncTimelineAudioApi(updated, getProjectName(), getVideoId(), episodeId, seriesId);
          markMasterAudioSynced(res, audioEditVersion);
        } catch (e) {
          console.warn('Debounced audio re-sync on delete error:', e.message);
        }
      };
      if (syncAudioTimeoutRef) {
        syncAudioTimeoutRef.current = setTimeout(executeDeleteSync, 1800);
      } else {
        executeDeleteSync();
      }
    }
  };

  // Update Timeline Subtitles / Audio positions (Drag/Trim)
  const handleUpdateTimelineSegments = (newSegments, skipUndo = false, immediate = false) => {
    if (!skipUndo) {
      pushUndoSnapshot(videoClips, scriptData?.segments || []);
    }
    const nextUpdatedAt = Math.max(Date.now(), Number(scriptData?.updatedAt || 0) + 1);
    const nextScriptData = scriptData
      ? { ...scriptData, segments: newSegments, updatedAt: nextUpdatedAt }
      : (newSegments?.length ? { mode: 'dialogue', genre: 'auto', segments: newSegments, updatedAt: nextUpdatedAt } : null);

    if (newSegments?.length) {
      const updatedReg = buildSpeakerRegistry(newSegments, speakerRegistry);
      if (setSpeakerRegistry) setSpeakerRegistry(updatedReg);
    }
    const audioEditVersion = markAudioOutdated();
    setScriptData(nextScriptData);

    if (seriesId && episodeId && Array.isArray(newSegments)) {
      // Suppress redundant full-series POST /api/series/:id/sync while user is actively editing this episode
      suppressNextBackendSync(5000, `${seriesId}:${episodeId}`);

      // Defer synchronous localStorage JSON serialization by 1 tick so drag drop paints immediately (<16ms)
      setTimeout(() => {
        saveTimelineOperationToLocalStorage({
          seriesId,
          episodeId,
          operation: 'update_segments',
          segments: newSegments,
        });

        // Record in persistent pending queue for crash/reload safety
        recordPendingTimelinePersist({
          seriesId,
          episodeId,
          operation: 'update_segments',
          segments: newSegments,
          updatedAt: nextUpdatedAt,
        });
      }, 0);

      // Set pending write snapshot
      pendingPersistRef.current = {
        seriesId,
        episodeId,
        operation: 'update_segments',
        segments: newSegments,
        updatedAt: nextUpdatedAt,
      };

      // Debounce persistTimelineOperationApi with 600ms trailing timer
      if (persistTimeoutRef.current) clearTimeout(persistTimeoutRef.current);
      persistTimeoutRef.current = setTimeout(() => {
        flushPendingPersist();
      }, 600);
    }
    invalidateRendered();

    const hasAudios = Boolean(newSegments?.some(s => s.audioFile || s.audioPath || s.audioUrl));
    if (!hasAudios && audioGenerated) {
      if (syncAudioTimeoutRef?.current) clearTimeout(syncAudioTimeoutRef.current);
      if (setFullAudioUrl) setFullAudioUrl(null);
      if (setFullAudioPath) setFullAudioPath(null);
      return;
    }

    // Auto re-sync master audio positions with updated timeline timestamps
    if (audioGenerated && hasAudios) {
      if (syncAudioTimeoutRef?.current) clearTimeout(syncAudioTimeoutRef.current);
      const executeSync = async () => {
        try {
          const res = await syncTimelineAudioApi(newSegments, getProjectName(), getVideoId(), episodeId, seriesId);
          markMasterAudioSynced(res, audioEditVersion);
        } catch (e) {
          console.warn('Auto re-sync timeline audio error:', e.message);
          showInAppToast(`⚠️ បរាជ័យក្នុងការ sync សំឡេង timeline (${e?.message || 'error'})`, 4000);
        }
      };

      if (syncAudioTimeoutRef) {
        // Debounce audio sync (800ms if immediate, 1800ms otherwise) so rapid successive edits don't spawn multiple FFmpeg processes
        const delay = immediate ? 800 : 1800;
        syncAudioTimeoutRef.current = setTimeout(executeSync, delay);
      } else {
        executeSync();
      }
    }
  };

  // Add a new Subtitle/Dialogue Segment at Target Time (or Playhead)
  const handleAddSegmentAtTime = (targetTime = null) => {
    const rawTime = typeof targetTime === 'number' && !isNaN(targetTime)
      ? targetTime
      : (videoRef?.current?.currentTime || 0);
    // Floor to hundredths so safeTime <= currentTime and playhead auto-follow stays locked onto the new clip
    const safeTime = Math.max(0, Math.floor(rawTime * 100) / 100);

    pushUndoSnapshot(videoClips, scriptData?.segments || []);

    const existingSegs = scriptData?.segments || [];

    // Find slot where this timestamp falls (strictly after existing segments starting <= safeTime)
    let insertIdx = existingSegs.findIndex(s => {
      const sStart = typeof s.startSec === 'number' ? s.startSec : parseTimeToSeconds(s.start, 0);
      return sStart > safeTime;
    });
    if (insertIdx === -1) insertIdx = existingSegs.length;

    // Check next segment start to prevent collision when space is tight
    let nextStart = safeTime + 3.0;
    if (insertIdx < existingSegs.length) {
      const nextSeg = existingSegs[insertIdx];
      const nextSegStart = typeof nextSeg.startSec === 'number' ? nextSeg.startSec : parseTimeToSeconds(nextSeg.start, 0);
      if (nextSegStart > safeTime) {
        nextStart = Math.min(safeTime + 3.0, Math.max(safeTime + 1.0, parseFloat((nextSegStart - 0.1).toFixed(2))));
      }
    }
    const safeEnd = parseFloat(nextStart.toFixed(2));
    const draftDur = Math.max(0.5, parseFloat((safeEnd - safeTime).toFixed(2)));

    // Resolve existing voice lane occupancy so new segment lands on the lowest free VOICE lane at [safeTime, safeEnd]
    const rowEndTimes = [0, 0];
    const occupiedOnRow = new Map();
    existingSegs.forEach((seg, idx) => {
      const sRawStart = (typeof seg.audioStartSec === 'number' && !isNaN(seg.audioStartSec))
        ? seg.audioStartSec
        : (typeof seg.startSec === 'number' && !isNaN(seg.startSec) ? seg.startSec : parseTimeToSeconds(seg.start, idx * 4));
      const sSlotStart = (typeof seg.startSec === 'number' && !isNaN(seg.startSec)) ? seg.startSec : sRawStart;
      const sSlotEnd = (typeof seg.endSec === 'number' && !isNaN(seg.endSec)) ? seg.endSec : sSlotStart + 3.0;
      const sSlotSpan = (typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec) && seg.audioEndSec > sRawStart)
        ? (seg.audioEndSec - sRawStart)
        : (sSlotEnd > sSlotStart ? (sSlotEnd - sSlotStart) : 2.5);
      const sAudioDur = getSegmentAudioDuration(seg, (typeof seg.audioDurationSec === 'number' && seg.audioDurationSec > 0) ? seg.audioDurationSec : sSlotSpan);
      const sEnd = (Boolean(seg.audioTrimmed || seg.userTrimmed) && typeof seg.audioEndSec === 'number' && !isNaN(seg.audioEndSec))
        ? seg.audioEndSec
        : (sRawStart + sAudioDur);

      let assignedRow = 0;
      if (typeof seg.trackRow === 'number' && seg.userShifted) {
        assignedRow = Math.max(0, seg.trackRow);
        rowEndTimes[assignedRow] = Math.max(rowEndTimes[assignedRow] || 0, sEnd);
      } else if (sRawStart >= (rowEndTimes[0] || 0) - 0.05) {
        rowEndTimes[0] = sEnd;
        assignedRow = 0;
      } else if (sRawStart >= (rowEndTimes[1] || 0) - 0.05) {
        rowEndTimes[1] = sEnd;
        assignedRow = 1;
      } else {
        assignedRow = (rowEndTimes[0] || 0) <= (rowEndTimes[1] || 0) ? 0 : 1;
        rowEndTimes[assignedRow] = Math.max(rowEndTimes[assignedRow] || 0, sEnd);
      }

      if (!occupiedOnRow.has(assignedRow)) occupiedOnRow.set(assignedRow, []);
      occupiedOnRow.get(assignedRow).push([sRawStart, sEnd]);
    });

    let targetRow = 0;
    while (true) {
      const spans = occupiedOnRow.get(targetRow) || [];
      const overlaps = spans.some(([sStart, sEnd]) => safeTime < (sEnd - 0.02) && safeEnd > (sStart + 0.02));
      if (!overlaps) break;
      targetRow++;
    }

    const newSegId = `seg_${Date.now()}`;
    const newSeg = {
      id: newSegId,
      startSec: safeTime,
      endSec: safeEnd,
      start: formatTimecode(safeTime),
      end: formatTimecode(safeEnd),
      audioStartSec: safeTime,
      audioEndSec: safeEnd,
      audioStart: formatTimecode(safeTime),
      audioEnd: formatTimecode(safeEnd),
      audioDurationSec: draftDur,
      speaker: scriptData?.mode === 'recap' ? 'អ្នកសម្រាយរឿង' : 'តួអង្គ',
      speakerGender: 'FEMALE',
      voiceId: 'km-KH-SreymomNeural',
      original: '',
      khmer: '',
      status: 'pending',
      ttsStatus: 'pending',
      trackRow: targetRow,
      trackId: `voice-${targetRow + 1}`,
      userAdded: true,
      userShifted: true,
      userCustomSpeed: false,
    };

    const updated = [...existingSegs];
    updated.splice(insertIdx, 0, newSeg);

    handleUpdateTimelineSegments(updated);
    if (setSelectedSegmentId) {
      setSelectedSegmentId(newSegId);
    }
    return newSeg;
  };

  // Toggle Mute / Unmute for a single video clip (Mute Original Audio)
  const handleToggleMuteVideoClip = (clipId = null) => {
    if (!videoClips || videoClips.length === 0) return;
    const targetClipId = clipId !== null && clipId !== undefined ? clipId : activeClipId;
    if (!targetClipId) return;
    pushUndoSnapshot(videoClips, scriptData?.segments || []);
    invalidateRendered();

    let nextMutedState = false;
    const updated = videoClips.map((c) => {
      if (c.id === targetClipId) {
        const nextMuted = !(c.isMuted === true || c.muted === true);
        nextMutedState = nextMuted;
        return {
          ...c,
          isMuted: nextMuted,
          muted: nextMuted,
          userMuted: nextMuted,
          autoMuted: false,
        };
      }
      return c;
    });

    const muteTs = Date.now();
    setVideoClips(updated);
    if (setVideoClipsUpdatedAt) {
      setVideoClipsUpdatedAt((prev) => Math.max(muteTs, Number(prev || 0) + 1));
    }

    if (seriesId && episodeId) {
      const pendingKey = `${seriesId}:${episodeId}:clip:${targetClipId}`;
      const clipPatch = {
        isMuted: nextMutedState,
        muted: nextMutedState,
        userMuted: nextMutedState,
        autoMuted: false,
      };
      const fallbackPayload = updated.length <= 80 ? { fallbackClips: updated } : {};
      saveTimelineOperationToLocalStorage({
        seriesId,
        episodeId,
        operation: 'update_video_clips',
        videoClips: updated,
        updatedAt: muteTs,
      });
      recordPendingTimelinePersist({
        seriesId,
        episodeId,
        pendingKey,
        operation: 'patch_video_clip',
        clipId: targetClipId,
        patch: clipPatch,
        ...fallbackPayload,
        updatedAt: muteTs,
      });
      persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'patch_video_clip',
        clipId: targetClipId,
        patch: clipPatch,
        ...fallbackPayload,
        keepalive: true,
      })
        .then((persisted) => {
          clearPendingTimelinePersist(seriesId, episodeId, muteTs, pendingKey);
          if (persisted?.videoClipsUpdatedAt && setVideoClipsUpdatedAt) {
            setVideoClipsUpdatedAt((prev) => Math.max(Number(prev || 0), persisted.videoClipsUpdatedAt));
          }
        })
        .catch((err) => {
          console.warn('[useClipOperations] Could not persist video clip mute:', err?.message || err);
        });
    }
  };

  // Toggle Mute / Unmute for a single voice segment
  const handleToggleMuteSegment = (segIdOrIdx = null) => {
    if (!scriptData?.segments || scriptData.segments.length === 0) return;
    const targetKey = segIdOrIdx !== null && segIdOrIdx !== undefined ? segIdOrIdx : selectedSegmentId;
    if (targetKey === null || targetKey === undefined) return;

    pushUndoSnapshot(videoClips, scriptData.segments);
    invalidateRendered();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('timeline:segments-changed'));
    }

    let matchedSeg = null;
    let matchedIdx = -1;
    let nextMutedState = false;
    const updated = scriptData.segments.map((seg, idx) => {
      const isTarget = isSegmentMatch(seg, targetKey, idx);
      if (isTarget) {
        const nextMuted = !(seg.muted === true || seg.isMuted === true);
        nextMutedState = nextMuted;
        matchedIdx = idx;
        matchedSeg = {
          ...seg,
          muted: nextMuted,
        };
        return matchedSeg;
      }
      return seg;
    });

    const audioEditVersion = markAudioOutdated();
    const muteSegTs = Math.max(Date.now(), Number(scriptData?.updatedAt || 0) + 1);
    setScriptData((prev) => prev ? ({ ...prev, segments: updated, updatedAt: muteSegTs }) : null);

    if (seriesId && episodeId && matchedSeg) {
      const segPendingId = matchedSeg._uid || matchedSeg.id || matchedIdx;
      const pendingKey = `${seriesId}:${episodeId}:seg:${segPendingId}`;
      saveTimelineOperationToLocalStorage({
        seriesId,
        episodeId,
        operation: 'update_segments',
        segments: updated,
        updatedAt: muteSegTs,
        invalidateMaster: true,
        audioOutdated: true,
      });
      recordPendingTimelinePersist({
        seriesId,
        episodeId,
        pendingKey,
        operation: 'patch_segment',
        segmentId: matchedSeg.id,
        segmentUid: matchedSeg._uid,
        segmentIndex: matchedIdx,
        patch: { muted: nextMutedState },
        updatedAt: muteSegTs,
      });
      persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'patch_segment',
        segmentId: matchedSeg.id,
        segmentUid: matchedSeg._uid,
        segmentIndex: matchedIdx,
        patch: { muted: nextMutedState },
        keepalive: true,
      })
        .then((persisted) => {
          clearPendingTimelinePersist(seriesId, episodeId, muteSegTs, pendingKey);
          if (persisted?.updatedAt) {
            setScriptData((prev) => (prev ? { ...prev, updatedAt: Math.max(Number(prev.updatedAt || 0), persisted.updatedAt) } : prev));
          }
        })
        .catch((err) => console.warn('[useClipOperations] Could not persist segment mute:', err?.message || err));
    }

    if (audioGenerated) {
      syncTimelineAudioApi(updated, getProjectName(), getVideoId(), episodeId, seriesId)
        .then((res) => {
          markMasterAudioSynced(res, audioEditVersion);
        })
        .catch((err) => console.warn('Failed to sync narration after mute toggle:', err));
    }
  };

  // Automatically split a long segment into natural bite-sized sentences
  const handleAutoSplitSegment = (targetId = null) => {
    const segments = scriptData?.segments || [];
    const activeSegKey = targetId !== null && targetId !== undefined ? targetId : selectedSegmentId;
    if (activeSegKey === null || activeSegKey === undefined || segments.length === 0) return;

    let targetIdx = segments.findIndex((s, idx) => isSegmentMatch(s, activeSegKey, idx));
    if (targetIdx === -1) {
      targetIdx = findSegmentIndex(segments, activeSegKey);
    }
    if (targetIdx === -1) return;

    const targetSeg = segments[targetIdx];
    const splitPieces = splitSegmentIntoNaturalSentences(targetSeg);
    if (!splitPieces || splitPieces.length <= 1) return;

    pushUndoSnapshot(videoClips, segments);
    invalidateRendered();

    const nextSegments = [...segments];
    nextSegments.splice(targetIdx, 1, ...splitPieces);
    const reindexed = nextSegments.map((item, idx) => ({
      ...item,
      id: idx + 1,
      segmentId: idx + 1,
    }));

    const audioEditVersion = markAudioOutdated();
    setScriptData((prev) => prev ? ({ ...prev, segments: reindexed, updatedAt: Date.now() }) : null);

    if (audioGenerated) {
      syncTimelineAudioApi(reindexed, getProjectName(), getVideoId(), episodeId, seriesId)
        .then((res) => {
          markMasterAudioSynced(res, audioEditVersion);
        })
        .catch((err) => console.warn('Failed to sync narration after auto-split:', err));
    }
  };

  // Insert full-screen Sponsor Video Ad with atomic ripple shift
  const handleInsertVideoAd = async (adClip, options = {}) => {
    const totalDur = Number(
      duration ||
      videoRef?.current?.duration ||
      selectedVideo?.durationSec ||
      selectedVideo?.duration ||
      videoMetadata?.durationSec ||
      videoMetadata?.duration ||
      0
    );
    const currentClips = videoClips || [];
    const currentSegs = scriptData?.segments || [];
    const insertTime = typeof options.insertTime === 'number' && Number.isFinite(options.insertTime)
      ? options.insertTime
      : (Number.isFinite(playheadTimeRef?.current)
          ? playheadTimeRef.current
          : (Number.isFinite(videoRef?.current?.currentTime) ? videoRef.current.currentTime : 0));

    const clipDefaults = {
      name: selectedVideo?.originalFilename || selectedVideo?.fileName || 'Video 1',
      videoUrl: selectedVideo?.videoUrl || null,
      videoId: selectedVideo?.videoId || null,
    };

    const opResult = insertVideoAdOp({
      videoClips: currentClips,
      segments: currentSegs,
      framingKeyframes: scriptData?.framingKeyframes,
      framingOverrides: scriptData?.framingOverrides,
    }, {
      adClip,
      insertTime,
      activeClipId,
      totalDuration: totalDur,
      placement: options.placement || 'manual',
      dedupePlacement: Boolean(options.dedupePlacement),
      clipDefaults,
    });

    if (!opResult.applied) {
      if (opResult.reason && !options.silent) {
        showInAppToast(opResult.reason);
      }
      return { applied: false, reason: opResult.reason };
    }

    pushUndoSnapshot(currentClips, currentSegs);
    invalidateRendered();

    const nextClips = opResult.state.videoClips;
    const nextSegments = opResult.state.segments;
    const localSave = saveTimelineOperationToLocalStorage({
      seriesId,
      episodeId,
      operation: 'insert-ad',
      track: 'videoClips',
      items: nextClips,
      segments: nextSegments,
    });

    setVideoClips(nextClips);
    if (localSave?.videoClipsUpdatedAt && setVideoClipsUpdatedAt) {
      setVideoClipsUpdatedAt(localSave.videoClipsUpdatedAt);
    }
    if (setScriptData) {
      setScriptData((prev) => prev ? ({
        ...prev,
        segments: nextSegments,
        ...(opResult.state.framingKeyframes !== undefined ? { framingKeyframes: opResult.state.framingKeyframes } : {}),
        ...(opResult.state.framingOverrides !== undefined ? { framingOverrides: opResult.state.framingOverrides } : {}),
        updatedAt: Date.now(),
      }) : null);
    }
    if (opResult.activeClipId) {
      setActiveClipId(opResult.activeClipId);
    }
    if (typeof setSelectedClipKind === 'function') {
      setSelectedClipKind('video');
    }

    try {
      await persistTimelineOperationApi({
        seriesId,
        episodeId,
        operation: 'insert-ad',
        track: 'videoClips',
        items: nextClips,
        segments: nextSegments,
      });
    } catch (err) {
      console.warn('[useClipOperations] Could not immediately persist inserted video ad:', err.message);
    }

    if (!options.silent) {
      showInAppToast(`✅ បានបញ្ចូល Video Ads (${Number(opResult.adDuration || 0).toFixed(1)}s) ត្រង់ ${formatMinSec(opResult.insertedAt || 0)}`);
    }
    return opResult;
  };

  return {
    handleSplitClip,
    handleInsertVideoAd,
    handleAutoSplitSegment,
    handleAutoSplitVideo,
    handleResetFullVideo,
    handleBridgeGaps,
    handleAutoAlignNoOverlap,
    handleReleaseSegmentToAutoAlign,
    handleSelectClip,
    handleDeleteClip,
    handleUpdateClips,
    handleDeleteSegment,
    handleUpdateTimelineSegments,
    handleAddSegmentAtTime,
    handleToggleMuteSegment,
    handleToggleMuteVideoClip,
    flushPendingPersist,
  };
}
