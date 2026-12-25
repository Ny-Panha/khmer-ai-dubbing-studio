import { fetchJobStatusApi } from '../../../services/api';
import { fetchInteractiveApi, fetchResilientGet } from '../../../services/api/client';
import { waitForStepProgress } from '../../../services/stepProgressStream';
import { hasEpisodeVideo, checkEpisodeHasScript } from '../geminiRouteHelpers';
import { firstTruthy } from './geminiRouteBatchHelpers';

function hasEpisodeVideoPath(ep) {
  const video = ep.video || {};
  return Boolean(firstTruthy(video.videoPath, video.videoUrl, ep.videoFile, ep.sourceVideoPath));
}

function getEpisodeSegments(ep) {
  const scriptData = ep && ep.scriptData;
  return Array.isArray(scriptData && scriptData.segments) ? scriptData.segments : [];
}

function isEpisodeAlreadyHydrated(ep, needVideo, needSegments) {
  const videoOk = !needVideo || hasEpisodeVideoPath(ep) || !hasEpisodeVideo(ep);
  const segsOk = !needSegments || getEpisodeSegments(ep).length > 0 || !checkEpisodeHasScript(ep);
  return videoOk && segsOk;
}

export async function hydrateModalEpisodeIfSummary(targetSeriesId, ep, { needVideo = false, needSegments = false } = {}) {
  if (!ep || !targetSeriesId || !ep.id) return ep;
  if (isEpisodeAlreadyHydrated(ep, needVideo, needSegments)) return ep;

  try {
    const res = await fetchResilientGet(
      `/api/series/${encodeURIComponent(targetSeriesId)}/episodes/${encodeURIComponent(ep.id)}`,
      { cache: 'no-store' }
    );
    const data = await res.json();
    if (data && data.success && data.episode) return { ...data.episode, isSummary: false };
  } catch (err) {
    console.warn('[GeminiRoute] Hydrate episode notice:', err?.message || err);
  }
  return ep;
}

export async function fetchFreshServerEpisodes(targetSeriesId) {
  if (!targetSeriesId) return [];
  try {
    const sRes = await fetchResilientGet(`/api/series/${encodeURIComponent(targetSeriesId)}?summary=1`, { cache: 'no-store' });
    const sData = await sRes.json();
    if (sData?.success && Array.isArray(sData.series?.episodes)) {
      return sData.series.episodes;
    }
  } catch (err) {
    console.warn('[GeminiRoute] Fresh server episodes notice:', err?.message || err);
  }
  return [];
}

function pickPreferredCachedSegments(ep, serverEp) {
  const localSegs = getEpisodeSegments(ep);
  const serverSegs = getEpisodeSegments(serverEp);
  const localUpdatedAt = Number((ep && ep.scriptData && ep.scriptData.updatedAt) || 0);
  const serverUpdatedAt = Number((serverEp && serverEp.scriptData && serverEp.scriptData.updatedAt) || 0);
  const useServer = serverSegs.length > 0 && (localSegs.length === 0 || serverUpdatedAt >= localUpdatedAt);
  return useServer ? serverSegs : localSegs;
}

export async function resolveEpisodeSegmentsForTts(targetSeriesId, ep, serverEp) {
  const segs = pickPreferredCachedSegments(ep, serverEp);
  if (segs.length > 0) return segs;

  try {
    const epRes = await fetchResilientGet(
      `/api/series/${encodeURIComponent(targetSeriesId)}/episodes/${encodeURIComponent(ep.id)}`,
      { cache: 'no-store' }
    );
    const epData = await epRes.json();
    const fetchedSegs = getEpisodeSegments(epData && epData.episode);
    if (fetchedSegs.length > 0) return fetchedSegs;
  } catch (err) {
    console.warn('[Batch TTS] Fetch episode segments notice:', err?.message || err);
  }
  return [];
}

export function buildTtsProgressPollFn(targetSeriesId, episodeId, totalExpectedSegs) {
  return async () => {
    try {
      const pRes = await fetchResilientGet(`/api/tts/progress?seriesId=${targetSeriesId}&episodeId=${episodeId}&total=${totalExpectedSegs}`);
      const data = await pRes.json();
      const isDone = data.isDone || data.stage === 'completed';
      const status = isDone ? 'completed' : (data.stage === 'error' ? 'error' : (data.isRunning ? 'running' : 'idle'));
      const progress = Number.isFinite(data.progress)
        ? data.progress
        : (data.total > 0 ? Math.round((data.current / data.total) * 100) : 0);
      return { ...data, status, progress };
    } catch (err) {
      console.warn('[Batch TTS] Poll progress notice:', err?.message || err);
      return null;
    }
  };
}

export function buildDemucsProgressPollFn(videoRef, targetSeriesId, episodeId) {
  return async () => {
    try {
      const url = `/api/audio/separation-progress?videoPath=${encodeURIComponent(videoRef)}&seriesId=${encodeURIComponent(targetSeriesId)}&episodeId=${encodeURIComponent(episodeId)}`;
      const dpRes = await fetchResilientGet(url);
      if (!dpRes.ok) return null;
      return await dpRes.json();
    } catch (err) {
      console.warn('[Batch Demucs] Poll progress notice:', err?.message || err);
      return null;
    }
  };
}

export async function pollRepairJobSnapshots(trackedRepairJobIds, activeJobs) {
  const snapshots = [];
  for (const jid of trackedRepairJobIds) {
    const fromShared = activeJobs.find((j) => String(j.jobId || j.id) === String(jid));
    if (fromShared) {
      snapshots.push(fromShared);
      continue;
    }
    try {
      const st = await fetchJobStatusApi(jid);
      if (st?.success && st.status) {
        snapshots.push({
          jobId: jid,
          status: st.status,
          progress: st.progress,
          stageMessage: st.message,
          config: st.config,
          repairStats: st.repairStats,
          finalResult: st.finalResult,
          error: st.error,
        });
      }
    } catch (err) {
      console.warn('[Repair Poll] Status fetch notice:', err?.message || err);
    }
  }
  return snapshots;
}

function getEpisodeVideoBasename(ep) {
  const raw = firstTruthy(ep?.video?.videoPath, ep?.video?.videoUrl, ep?.videoFile, ep?.sourceVideoPath) || '';
  return String(raw).toLowerCase().split(/[/\\]/).pop().split('?')[0];
}

function toNonEmptyIdString(value) {
  return value != null && value !== '' ? String(value) : '';
}

function findEpisodeByActiveMedia(episodes, activeMedia) {
  const actMedia = String(activeMedia || '').toLowerCase();
  if (!actMedia) return null;
  return episodes.find((ep) => {
    const base = getEpisodeVideoBasename(ep);
    return Boolean(base) && actMedia === base;
  }) || null;
}

export function matchActiveDemucsEpisode(pData, episodes, targetSeriesId) {
  const isSeparating = Boolean(pData && pData.success && pData.status === 'separating');
  if (!isSeparating || !Array.isArray(episodes) || !targetSeriesId) return null;

  const responseSeriesId = toNonEmptyIdString(pData.seriesId);
  if (responseSeriesId && responseSeriesId !== String(targetSeriesId)) return null;

  const responseEpisodeId = toNonEmptyIdString(pData.episodeId);
  if (responseSeriesId && responseEpisodeId) {
    return episodes.find((ep) => String(ep.id) === responseEpisodeId) || null;
  }
  return findEpisodeByActiveMedia(episodes, pData.activeMedia);
}

function isProductionJobId(jobId) {
  return typeof jobId === 'string' && !jobId.startsWith('runner-');
}

function extractDirectEpisodeId(targetOrJob) {
  if (targetOrJob.episodeId) return targetOrJob.episodeId;
  return targetOrJob.id && !targetOrJob.jobId ? targetOrJob.id : null;
}

export function resolveKillTranslateTarget(targetOrJob, defaultSeriesId, jobsByEpisodeId) {
  if (!targetOrJob) {
    return { targetJobId: null, targetEpisodeId: null, targetSeriesId: defaultSeriesId, unresolved: false };
  }
  let targetJobId = isProductionJobId(targetOrJob.jobId) ? targetOrJob.jobId : null;
  const targetEpisodeId = extractDirectEpisodeId(targetOrJob);
  let targetSeriesId = targetOrJob.seriesId || defaultSeriesId;

  if (!targetJobId && targetEpisodeId && jobsByEpisodeId.has(targetEpisodeId)) {
    const matched = jobsByEpisodeId.get(targetEpisodeId);
    if (matched && isProductionJobId(matched.jobId)) {
      targetJobId = matched.jobId;
      targetSeriesId = matched.seriesId || targetSeriesId;
    }
  }
  return { targetJobId, targetEpisodeId, targetSeriesId, unresolved: !targetJobId && !targetEpisodeId };
}

export function buildDemucsDeltaStats(prevStats, dpData, dPct) {
  const mergedLogs = [...((prevStats && prevStats.logs) || [])];
  const message = dpData.message || `⏳ Demucs Progress: ${dPct}%`;
  if (!mergedLogs.some((log) => log.progress === dPct && log.message === message)) {
    mergedLogs.push({ time: new Date().toLocaleTimeString(), progress: dPct, message });
  }
  return {
    percent: dPct,
    isDone: dpData.status === 'completed' || dPct >= 100,
    message,
    model: dpData.model || 'htdemucs',
    logs: mergedLogs.slice(-60),
  };
}

export function resolveEpisodeVideoRef(ep, fallback = '') {
  const video = (ep && ep.video) || {};
  return firstTruthy(video.videoPath, video.videoUrl, ep && ep.videoFile, ep && ep.sourceVideoPath) || fallback;
}

export async function postDemucsSeparateRequest({ videoRef, targetSeriesId, episodeId, separationPreset, cleanBgmMode = 'smart', force, cancellationRef }) {
  try {
    const res = await fetchInteractiveApi('/api/audio/separate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoPath: videoRef,
        seriesId: targetSeriesId,
        episodeId,
        separationPreset,
        cleanBgmMode,
        force: Boolean(force),
        ...(force ? { forceDemucs: true } : {}),
      }),
    });
    if (cancellationRef.current) return { sepResult: null, postErrorMsg: null, cancelled: true };
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) return { sepResult: data, postErrorMsg: null, cancelled: false };
    if (res.status === 409 || data.busy) {
      console.log(`[Batch Demucs] Demucs job already active on backend for ${episodeId} (409 Conflict / busy). Attaching to active progress...`);
      return { sepResult: null, postErrorMsg: null, cancelled: false };
    }
    const postErrorMsg = res.status !== 502 ? (data.error || 'Server error') : null;
    return { sepResult: null, postErrorMsg, cancelled: false };
  } catch (postNetErr) {
    const isTransient = postNetErr?.name === 'TypeError' || /failed to fetch|network|reset|empty/i.test(postNetErr?.message || '');
    return { sepResult: null, postErrorMsg: isTransient ? null : (postNetErr.message || 'Network error'), cancelled: false };
  }
}

async function checkFinalSeparationStatus({ videoRef, targetSeriesId, episodeId, separationPreset = null, cleanBgmMode = null }) {
  const stRes = await fetchInteractiveApi('/api/audio/separation-status', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      videoPath: videoRef,
      seriesId: targetSeriesId,
      episodeId,
      ...(separationPreset ? { separationPreset } : {}),
      ...(cleanBgmMode ? { cleanBgmMode } : {}),
    }),
  });
  const stData = await stRes.json().catch(() => ({}));
  if (stRes.ok && stData.success && stData.available && stData.noVocalsUrl) {
    return {
      sepResult: {
        success: true,
        noVocalsUrl: stData.noVocalsUrl,
        noVocalsPath: stData.noVocalsPath,
        cleanBgmMode: stData.cleanBgmMode ?? null,
        selectiveApplied: Boolean(stData.selectiveApplied),
        hasPureFullStem: stData.hasPureFullStem,
        isLegacyStem: Boolean(stData.isLegacyStem),
        legacyStemWarning: stData.legacyStemWarning || null,
      },
      postErrorMsg: null,
    };
  }
  return { sepResult: null, postErrorMsg: 'Connection lost during separation' };
}

export async function waitForDemucsRecovery({
  videoRef,
  targetSeriesId,
  episodeId,
  separationPreset = null,
  cleanBgmMode = null,
  demucsStartedAt,
  pollDemucsProgress,
  waitController,
  latestProgressBox,
  cancellationRef,
}) {
  const expectsSelective = cleanBgmMode === 'smart' && separationPreset !== 'fight_sfx';
  let consecutiveErrors = 0;
  let selectiveWaitTicks = 0;
  while (!cancellationRef.current) {
    try {
      const dpData =
        latestProgressBox.current ||
        (await waitForStepProgress({
          step: 'demucs',
          seriesId: targetSeriesId,
          episodeId,
          timeoutMs: 5000,
          poll: pollDemucsProgress,
          minUpdatedAt: demucsStartedAt,
          signal: waitController.signal,
        }));
      latestProgressBox.current = null;
      if (cancellationRef.current) return { sepResult: null, postErrorMsg: null };
      if (!dpData) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 12) return { sepResult: null, postErrorMsg: 'Connection lost during separation' };
        continue;
      }
      consecutiveErrors = 0;
      if (dpData.status === 'completed' || dpData.status === 'idle') {
        const finalCheck = await checkFinalSeparationStatus({
          videoRef,
          targetSeriesId,
          episodeId,
          separationPreset,
          cleanBgmMode,
        });
        const isSelectiveReady = Boolean(
          finalCheck.sepResult &&
          finalCheck.sepResult.cleanBgmMode === 'smart' &&
          finalCheck.sepResult.selectiveApplied === true &&
          String(finalCheck.sepResult.noVocalsUrl || '').includes('selective_clean_bgm.wav')
        );
        if (expectsSelective && !isSelectiveReady) {
          selectiveWaitTicks += 1;
          if (selectiveWaitTicks >= 60) {
            return { sepResult: null, postErrorMsg: 'Smart selective Clean BGM post-process timed out' };
          }
          await new Promise((r) => setTimeout(r, 500));
          continue;
        }
        return finalCheck;
      }
      if (dpData.status === 'error') {
        return { sepResult: null, postErrorMsg: dpData.message || 'Demucs failed on server' };
      }
    } catch (pollErr) {
      consecutiveErrors += 1;
      console.warn('[Batch Demucs] Recovery poll notice:', pollErr?.message || pollErr);
      if (consecutiveErrors >= 12) return { sepResult: null, postErrorMsg: 'Connection lost during separation' };
    }
  }
  return { sepResult: null, postErrorMsg: null };
}
