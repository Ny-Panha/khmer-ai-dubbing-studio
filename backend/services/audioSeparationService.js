/**
 * DragonDub AI - Audio Separation Service
 * Wraps Demucs Python worker to separate dialogue (vocals) and background music/sfx (no_vocals).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const ffmpegInstaller = require('@ffmpeg-installer/ffmpeg');
const { registerProcess, unregisterProcess } = require('../utils/processRegistry');
const { emitStepProgress } = require('../utils/stepProgressEvents');

function resolveFfmpegBinary() {
  try {
    const cmd = process.platform === 'win32' ? 'where ffmpeg' : 'which ffmpeg';
    const sysPath = execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim();
    if (sysPath && fs.existsSync(sysPath)) return sysPath;
  } catch (_) {}
  return ffmpegInstaller?.path || 'ffmpeg';
}

/**
 * Dynamically compute safe CPU worker count and per-worker BLAS/OMP thread count
 * while reserving OS/UI headroom cores and preventing PyTorch/OpenMP thread oversubscription
 * or RAM thrashing on Windows laptops.
 *
 * Default reserve: 2 cores on >=8-core CPUs, 1 core on 4-7-core CPUs (override via DEMUCS_CPU_RESERVE_CORES=0).
 * Default CPU jobs:
 * - Windows: 1 job (avoids ThreadPoolExecutor × Intel MKL/OpenMP deadlock & 3× RAM pressure, with smooth per-chunk progress)
 * - Non-Windows: up to 2 jobs when usableCores >= 8 and total RAM >= 12 GB, else 1 job
 * Explicit overrides: requestedJobs or DEMUCS_CPU_JOBS, and optional DEMUCS_CPU_THREADS.
 */
function computeDefaultCpuConfig(cpuCount = os.cpus().length, env = process.env, requestedJobs = undefined, runtime = {}) {
  const totalCores = Math.max(1, Number(cpuCount) || 4);
  const rawReserve = env?.DEMUCS_CPU_RESERVE_CORES;
  const defaultReserve = totalCores >= 8 ? 2 : totalCores >= 4 ? 1 : 0;
  const reserveCores = rawReserve !== undefined && rawReserve !== '' && Number.isFinite(Number(rawReserve)) && Number(rawReserve) >= 0
    ? Math.min(Math.max(0, totalCores - 1), Math.floor(Number(rawReserve)))
    : defaultReserve;
  const usableCores = Math.max(1, totalCores - reserveCores);

  const platform = String(runtime?.platform || process.platform || '').toLowerCase();
  const isWindows = platform.startsWith('win');
  const rawMemBytes = runtime?.totalMemBytes !== undefined && runtime?.totalMemBytes !== null
    ? Number(runtime.totalMemBytes)
    : os.totalmem();
  const totalMemGB = Number.isFinite(rawMemBytes) && rawMemBytes > 0 ? rawMemBytes / (1024 ** 3) : 16;
  const lowMemory = totalMemGB < 12;
  const veryLowMemory = totalMemGB < 8;

  const parsedRequested = requestedJobs !== undefined && requestedJobs !== null && Number.isFinite(Number(requestedJobs)) && Number(requestedJobs) > 0
    ? Math.floor(Number(requestedJobs))
    : null;
  const parsedEnvJobs = env?.DEMUCS_CPU_JOBS !== undefined && env.DEMUCS_CPU_JOBS !== '' && Number.isFinite(Number(env.DEMUCS_CPU_JOBS)) && Number(env.DEMUCS_CPU_JOBS) > 0
    ? Math.floor(Number(env.DEMUCS_CPU_JOBS))
    : null;
  const parsedEnvThreads = env?.DEMUCS_CPU_THREADS !== undefined && env.DEMUCS_CPU_THREADS !== '' && Number.isFinite(Number(env.DEMUCS_CPU_THREADS)) && Number(env.DEMUCS_CPU_THREADS) > 0
    ? Math.floor(Number(env.DEMUCS_CPU_THREADS))
    : null;

  const autoJobs = isWindows
    ? 1
    : ((usableCores >= 8 && !lowMemory) ? 2 : 1);
  const cpuJobs = Math.max(1, parsedRequested || parsedEnvJobs || autoJobs);
  const maxThreadsPerJob = cpuJobs > 1 ? 4 : (veryLowMemory ? 4 : 6);
  const computedThreads = Math.max(1, Math.min(maxThreadsPerJob, Math.floor(usableCores / cpuJobs)));
  const threadsPerJob = parsedEnvThreads
    ? Math.max(1, Math.min(usableCores, parsedEnvThreads))
    : computedThreads;
  return { totalCores, reserveCores, usableCores, cpuJobs, threadsPerJob };
}

const DEFAULT_DEMUCS_STALL_TIMEOUT_MS = 180000; // 3 minutes with zero stdout/stderr activity
const DEFAULT_DEMUCS_MAX_TIMEOUT_MS = 20 * 60 * 1000; // 20 minutes hard ceiling

function resolveDemucsTimeouts(options = {}, env = process.env) {
  const parsePositiveMs = (val) => {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) && num > 0 ? Math.max(100, Math.floor(num)) : null;
  };
  const stallTimeoutMs =
    parsePositiveMs(options?.stallTimeoutMs) ||
    parsePositiveMs(env?.DEMUCS_STALL_TIMEOUT_MS) ||
    DEFAULT_DEMUCS_STALL_TIMEOUT_MS;
  const sourceDurSec = Number(options?.sourceDuration);
  const scaledDefaultMaxMs = Number.isFinite(sourceDurSec) && sourceDurSec > 600
    ? Math.min(4 * 60 * 60 * 1000, Math.max(DEFAULT_DEMUCS_MAX_TIMEOUT_MS, Math.ceil(sourceDurSec * 2.5) * 1000))
    : DEFAULT_DEMUCS_MAX_TIMEOUT_MS;
  const rawMaxMs =
    parsePositiveMs(options?.maxTimeoutMs) ||
    parsePositiveMs(env?.DEMUCS_MAX_TIMEOUT_MS) ||
    scaledDefaultMaxMs;
  const maxTimeoutMs = Math.max(stallTimeoutMs, rawMaxMs);
  const checkIntervalMs = Math.min(5000, Math.max(25, Math.floor(Math.min(stallTimeoutMs, maxTimeoutMs) / 4)));
  return { stallTimeoutMs, maxTimeoutMs, checkIntervalMs };
}

function buildDemucsWorkerEnv(cpuConfig = {}, baseEnv = process.env, extraEnv = {}) {
  const threadsStr = String(Math.max(1, Number(cpuConfig?.threadsPerJob) || 1));
  return {
    ...baseEnv,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    OMP_NUM_THREADS: threadsStr,
    MKL_NUM_THREADS: threadsStr,
    OPENBLAS_NUM_THREADS: threadsStr,
    NUMEXPR_NUM_THREADS: threadsStr,
    VECLIB_MAXIMUM_THREADS: threadsStr,
    TORCH_NUM_THREADS: threadsStr,
    OMP_MAX_ACTIVE_LEVELS: '1',
    MKL_DYNAMIC: 'FALSE',
    OMP_WAIT_POLICY: 'PASSIVE',
    KMP_BLOCKTIME: '0',
    ...extraEnv,
  };
}

function appendCappedTail(existing, chunk, maxChars = 65536) {
  const combined = existing + chunk;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

function detectDemucsStageUpdate(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower.includes('[stage] extracting') || lower.includes('preparing audio')) {
    return { minPct: 2, message: 'Preparing source audio for AI separation...' };
  }
  if (lower.includes('[stage] loading') || lower.includes('loading model')) {
    return { minPct: 2, message: 'Loading AI separation model...' };
  }
  if (lower.includes('[stage] separating') || lower.includes('starting separation process') || lower.includes('separating track')) {
    return { minPct: 3, message: 'Running AI vocal separation...' };
  }
  if (lower.includes('[stage] saving') || lower.includes('saving instrumental') || lower.includes('saving vocals')) {
    return { minPct: 97, message: 'Saving separated audio stems...' };
  }
  if (lower.includes('[stage] post-processing') || lower.includes('bleed cancellation') || lower.includes('subtitle-hybrid')) {
    return { minPct: 98, message: 'Post-processing Clean BGM...' };
  }
  return null;
}

function terminateWorkerProcessTree(proc) {
  if (!proc) return false;
  const pid = Number(proc.pid);
  try {
    if (process.platform === 'win32' && Number.isFinite(pid) && pid > 0) {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      if (typeof killer.unref === 'function') killer.unref();
    }
    if (typeof proc.kill === 'function') {
      proc.kill(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Resolve separation speed/quality preset into concrete engine + Demucs/FFmpeg parameters.
 * Presets:
 * - 'turbo' (default): audio-separator BS-RoFormer/MDX-Net when available, with Demucs fallback and subtitle-interval restoration
 * - 'studio': Max-quality Demucs (htdemucs, overlap=0.25, shifts=1, multi-core)
 * - 'ffmpeg_fast': Instant (~3-5s) stereo-bass-preserved center-vocal suppression via FFmpeg
 */
function resolveSeparationPresetConfig(preset = 'turbo', options = {}, env = process.env) {
  const rawPreset = String(preset || options?.separationPreset || 'turbo').trim().toLowerCase();
  const separationPreset = ['turbo', 'studio', 'ffmpeg_fast', 'fight_sfx'].includes(rawPreset) ? rawPreset : 'turbo';
  const cpuConfig = computeDefaultCpuConfig(os.cpus().length, env, options?.jobs);
  const resolveSuppression = (defaultValue) => (
    options?.suppressResiduals === undefined || options?.suppressResiduals === null
      ? defaultValue
      : options.suppressResiduals !== false
  );

  if (separationPreset === 'fight_sfx') {
    const model = options?.model || 'htdemucs';
    return {
      separationPreset: 'fight_sfx',
      engine: 'demucs',
      model,
      cacheModelKey: `${model}_fight_sfx`,
      sfxOnly: true,
      suppressResiduals: resolveSuppression(true),
      overlap: options?.overlap !== undefined && options?.overlap !== null ? Number(options.overlap) : 0.1,
      shifts: options?.shifts !== undefined && options?.shifts !== null ? Number(options.shifts) : 0,
      segment: options?.segment !== undefined && options?.segment !== null ? Number(options.segment) : undefined,
      jobs: cpuConfig.cpuJobs,
      threadsPerJob: cpuConfig.threadsPerJob,
      usableCores: cpuConfig.usableCores,
      totalCores: cpuConfig.totalCores,
    };
  }

  if (separationPreset === 'ffmpeg_fast') {
    return {
      separationPreset: 'ffmpeg_fast',
      engine: 'ffmpeg_fast',
      model: 'ffmpeg_fast',
      cacheModelKey: 'ffmpeg_fast',
      suppressResiduals: false,
      overlap: null,
      shifts: null,
      segment: null,
      jobs: cpuConfig.cpuJobs,
      threadsPerJob: cpuConfig.threadsPerJob,
      usableCores: cpuConfig.usableCores,
      totalCores: cpuConfig.totalCores,
    };
  }

  if (separationPreset === 'studio') {
    const model = options?.model || 'htdemucs';
    return {
      separationPreset: 'studio',
      engine: 'demucs',
      model,
      cacheModelKey: `${model}_studio`,
      suppressResiduals: resolveSuppression(true),
      overlap: options?.overlap !== undefined && options?.overlap !== null ? Number(options.overlap) : 0.25,
      shifts: options?.shifts !== undefined && options?.shifts !== null ? Number(options.shifts) : 1,
      segment: options?.segment !== undefined && options?.segment !== null ? Number(options.segment) : undefined,
      jobs: cpuConfig.cpuJobs,
      threadsPerJob: cpuConfig.threadsPerJob,
      usableCores: cpuConfig.usableCores,
      totalCores: cpuConfig.totalCores,
    };
  }

  const model = options?.model || 'htdemucs';

  return {
    separationPreset: 'turbo',
    engine: 'demucs',
    model,
    cacheModelKey: `${model}_subtitle_hybrid_v3`,
    suppressResiduals: resolveSuppression(false),
    overlap: options?.overlap !== undefined && options?.overlap !== null ? Number(options.overlap) : 0.1,
    shifts: options?.shifts !== undefined && options?.shifts !== null ? Number(options.shifts) : 0,
    segment: options?.segment !== undefined && options?.segment !== null ? Number(options.segment) : 7,
    jobs: cpuConfig.cpuJobs,
    threadsPerJob: cpuConfig.threadsPerJob,
    usableCores: cpuConfig.usableCores,
    totalCores: cpuConfig.totalCores,
  };
}

function probeMediaDuration(filePath) {
  const { getMediaDuration } = require('./ffmpegService');
  return getMediaDuration(filePath);
}

async function probeAudioStreamDuration(filePath) {
  try {
    const { getMediaInfo, getMediaDuration } = require('./ffmpegService');
    const info = await getMediaInfo(filePath);
    const streams = Array.isArray(info?.streams) ? info.streams : [];
    const aStream = streams.find((s) => s.codec_type === 'audio');
    const aDur = Number(aStream?.duration);
    if (Number.isFinite(aDur) && aDur > 0.5) {
      return aDur;
    }
    const fmtDur = Number(info?.format?.duration);
    const aStart = Number(aStream?.start_time);
    if (Number.isFinite(fmtDur) && fmtDur > 0.5) {
      if (Number.isFinite(aStart) && aStart > 0.1 && fmtDur > aStart + 0.5) {
        return fmtDur - aStart;
      }
      return fmtDur;
    }
    return await getMediaDuration(filePath);
  } catch (_) {
    return probeMediaDuration(filePath);
  }
}

const activeSeparationJobs = new Map();
const activeSeparationProgress = new Map();
const separationQueue = [];
// cleanKey (lowercased video basename) -> { jobId, seriesId, episodeId, mediaBase } for exact job attribution
const separationJobScope = new Map();
let lastProgressMismatchKey = '';

function setSeparationProgress(cleanKey, progress) {
  activeSeparationProgress.set(cleanKey, progress);
  const scope = separationJobScope.get(cleanKey) || {};
  emitStepProgress({
    seriesId: scope.seriesId || progress?.seriesId,
    episodeId: scope.episodeId || progress?.episodeId,
    step: 'demucs',
    status: progress?.status || 'running',
    progress: progress?.progress,
    message: progress?.message,
    jobId: progress?.jobId || scope.jobId,
  });
}

function scheduleUnrefTimeout(fn, delayMs) {
  const timer = setTimeout(fn, delayMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  return timer;
}

function safeDecodeSeparationUri(val) {
  try {
    return typeof val === 'string' && val.includes('%') ? decodeURIComponent(val) : val;
  } catch (_) {
    return val;
  }
}

function normalizeSeparationKey(mediaRef) {
  if (!mediaRef) return '';
  return path.basename(String(mediaRef).split('?')[0].split('#')[0]).toLowerCase();
}

function deriveSeparationScope(mediaRef) {
  const raw = safeDecodeSeparationUri(String(mediaRef || ''));
  const epMatch = raw.match(/projects[/\\]([^/\\]+)[/\\]episodes[/\\]([^/\\]+)/);
  const projMatch = raw.match(/projects[/\\]([^/\\]+)(?:[/\\]|$)/);
  return {
    seriesId: (epMatch && epMatch[1]) || (projMatch && projMatch[1]) || null,
    episodeId: (epMatch && epMatch[2]) || null,
    mediaBase: raw ? path.basename(raw.split('?')[0].split('#')[0]) : null,
  };
}

function getScopedSeparationKey(mediaRef, scope = {}) {
  const mediaKey = normalizeSeparationKey(mediaRef);
  if (!mediaKey) return '';
  const derivedScope = deriveSeparationScope(mediaRef);
  const seriesId = scope.seriesId || derivedScope.seriesId;
  const episodeId = scope.episodeId || derivedScope.episodeId;
  if (seriesId && episodeId) {
    return `${seriesId}::${episodeId}::${mediaKey}`;
  }
  if (seriesId) {
    return `${seriesId}::${mediaKey}`;
  }
  return mediaKey;
}

function findSeparationKey(identifier, scope = {}) {
  for (const [key, jobScope] of separationJobScope.entries()) {
    if (jobScope?.jobId === identifier) return key;
  }
  const scopedKey = getScopedSeparationKey(identifier, scope);
  if (scopedKey && separationJobScope.has(scopedKey)) return scopedKey;
  const hasScope = Boolean(scope.seriesId || scope.episodeId || deriveSeparationScope(identifier).seriesId || deriveSeparationScope(identifier).episodeId);
  const mediaKey = normalizeSeparationKey(identifier);
  return !hasScope && mediaKey && separationJobScope.has(mediaKey) ? mediaKey : null;
}

function getSeparationJobScope(cleanKey) {
  if (!cleanKey) return null;
  return separationJobScope.get(cleanKey) || null;
}

function findSeparationJobScope(identifier) {
  const cleanKey = findSeparationKey(identifier);
  return cleanKey ? getSeparationJobScope(cleanKey) : null;
}

function formatSeparationLog(event, jobScope = null, extra = {}) {
  return `[AudioSeparation] ${event} ${JSON.stringify({
    jobId: (jobScope && jobScope.jobId) || null,
    seriesId: (jobScope && jobScope.seriesId) || null,
    episodeId: (jobScope && jobScope.episodeId) || null,
    media: (jobScope && jobScope.mediaBase) || null,
    ...extra,
  })}`;
}

function logSeparationProgressMismatch(mismatchKey, jobScope, extra = {}) {
  if (mismatchKey === lastProgressMismatchKey) return;
  lastProgressMismatchKey = mismatchKey;
  console.log(formatSeparationLog('⚠️ progress-mismatch', jobScope, extra));
}

function updateSeparationProgressResult(mediaRef, patch = {}) {
  const cleanKey = getScopedSeparationKey(mediaRef, {
    seriesId: patch.seriesId,
    episodeId: patch.episodeId,
  }) || normalizeSeparationKey(mediaRef);
  if (!cleanKey) return;
  const existing = activeSeparationProgress.get(cleanKey) || {};
  setSeparationProgress(cleanKey, {
    ...existing,
    ...patch,
    status: 'completed',
    progress: 100,
  });
}

function getSeparationProgress(mediaRef, scope = {}) {
  const requestedSeriesId = scope && scope.seriesId ? String(scope.seriesId) : null;
  const requestedEpisodeId = scope && scope.episodeId ? String(scope.episodeId) : null;
  const requestedPreset = scope && scope.separationPreset ? String(scope.separationPreset) : null;
  const requestedJobId = scope && scope.jobId ? String(scope.jobId) : null;
  const progressMatchesRequest = (progress, cleanKey) => {
    if (!progress) return false;
    const jobScope = getSeparationJobScope(cleanKey);
    const activePreset = progress.separationPreset || jobScope?.separationPreset || null;
    const activeJobId = progress.jobId || jobScope?.jobId || null;
    if (requestedPreset && activePreset && activePreset !== requestedPreset) return false;
    if (requestedJobId && activeJobId && activeJobId !== requestedJobId) return false;
    return true;
  };
  const scopeMatches = (cleanKey) => {
    const jobScope = getSeparationJobScope(cleanKey);
    if (!jobScope) return true;
    if (requestedSeriesId && jobScope.seriesId && jobScope.seriesId !== requestedSeriesId) return false;
    if (requestedEpisodeId && jobScope.episodeId && jobScope.episodeId !== requestedEpisodeId) return false;
    return true;
  };
  const withJobScope = (cleanKey, progress) => {
    const jobScope = getSeparationJobScope(cleanKey);
    return jobScope ? { ...progress, ...jobScope } : progress;
  };

  const cleanBase = normalizeSeparationKey(mediaRef);
  if (cleanBase) {
    const scopedKey = getScopedSeparationKey(mediaRef, {
      seriesId: requestedSeriesId,
      episodeId: requestedEpisodeId,
    });
    const cleanKey = activeSeparationProgress.has(scopedKey)
      ? scopedKey
      : (!requestedSeriesId && !requestedEpisodeId && activeSeparationProgress.has(cleanBase))
        ? cleanBase
        : (activeSeparationProgress.has(cleanBase) && scopeMatches(cleanBase) ? cleanBase : null);
    const exact = cleanKey ? activeSeparationProgress.get(cleanKey) : null;
    if (!exact) {
      const activeKey = normalizeSeparationKey(currentDemucsMedia);
      if (activeKey && activeKey !== cleanBase) {
        logSeparationProgressMismatch(`media:${cleanBase}->${activeKey}`, getSeparationJobScope(activeKey), {
          requestedMedia: cleanBase,
          reason: 'media-not-the-active-job',
        });
      }
      return null;
    }
    if (!scopeMatches(cleanKey) || !progressMatchesRequest(exact, cleanKey)) {
      logSeparationProgressMismatch(`scope:${requestedSeriesId}:${requestedEpisodeId}->${cleanKey}`, getSeparationJobScope(cleanKey), {
        requestedSeriesId,
        requestedEpisodeId,
        requestedPreset,
        requestedJobId,
        reason: 'active-job-in-other-scope-or-preset',
      });
      return null;
    }
    lastProgressMismatchKey = '';
    return withJobScope(cleanKey, exact);
  }

  // Global view (no mediaRef): keeps the modal auto-reconnect "any active" behavior, optionally narrowed to a series/episode/preset/jobId.
  if (activeSeparationProgress.size > 0) {
    const entries = Array.from(activeSeparationProgress.entries()).filter(([key, val]) => scopeMatches(key) && progressMatchesRequest(val, key));
    if (entries.length === 0) {
      if (requestedSeriesId || requestedEpisodeId) {
        logSeparationProgressMismatch(`active-scope:${requestedSeriesId}:${requestedEpisodeId}`, getSeparationJobScope(normalizeSeparationKey(currentDemucsMedia)), {
          requestedSeriesId,
          requestedEpisodeId,
          reason: 'active-job-in-other-scope',
        });
      }
      return null;
    }
    for (const [key, val] of entries) {
      if (val && val.status === 'separating') {
        lastProgressMismatchKey = '';
        return withJobScope(key, val);
      }
    }
    for (const [key, val] of entries) {
      if (val && val.status === 'completed') {
        lastProgressMismatchKey = '';
        return withJobScope(key, val);
      }
    }
    const [key, val] = entries[entries.length - 1];
    lastProgressMismatchKey = '';
    return withJobScope(key, val);
  }
  return null;
}

function isSeparationBusy() {
  return Boolean(isDemucsRunning);
}

function getSeparationQueueLength() {
  return separationQueue.length;
}

function getCurrentSeparationMedia() {
  return currentDemucsMedia;
}

/**
 * Fast content fingerprint for media files (head + tail + size).
 * Prevents cache misses when identical media is copied or imported into different episodes.
 */
function getFileContentFingerprint(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const fd = fs.openSync(filePath, 'r');
    const sampleSize = Math.min(stat.size, 64 * 1024);
    const bufHead = Buffer.alloc(sampleSize);
    fs.readSync(fd, bufHead, 0, sampleSize, 0);

    let bufTail = Buffer.alloc(0);
    if (stat.size > 128 * 1024) {
      bufTail = Buffer.alloc(sampleSize);
      fs.readSync(fd, bufTail, 0, sampleSize, stat.size - sampleSize);
    }
    fs.closeSync(fd);

    return crypto.createHash('md5')
      .update(String(stat.size))
      .update(bufHead)
      .update(bufTail)
      .digest('hex');
  } catch (_err) {
    const normalizedPath = path.resolve(String(filePath || '')).replace(/\\/g, '/').toLowerCase();
    return 'fallback_' + crypto.createHash('md5').update(normalizedPath).digest('hex');
  }
}

/**
 * Compute unique cache key for separated audio
 */
/**
 * Resolve a Python interpreter portably (no machine-specific paths).
 * Order: PYTHON_BIN env -> project/backend .venv -> per-user Python installs (Windows) -> PATH (python / python3).
 * If Demucs is not installed in the resolved interpreter, separateAudio() falls back to the FFmpeg path as before.
 */
function resolvePythonBinary(env = process.env, platform = process.platform) {
  if (env.PYTHON_BIN && fs.existsSync(env.PYTHON_BIN)) {
    return env.PYTHON_BIN;
  }

  const isWin = platform === 'win32';
  const venvRel = isWin ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  const candidatePaths = [
    path.join(__dirname, '..', '..', '.venv', venvRel),
    path.join(__dirname, '..', '.venv', venvRel),
  ];

  if (isWin && env.LOCALAPPDATA) {
    // Keep historical preference (3.11 / 3.10 first): Demucs + torch wheels are most commonly installed there.
    for (const ver of ['Python311', 'Python310', 'Python312', 'Python313']) {
      candidatePaths.push(path.join(env.LOCALAPPDATA, 'Programs', 'Python', ver, 'python.exe'));
    }
  }
  if (isWin && env.USERPROFILE) {
    for (const ver of ['Python311', 'Python310', 'Python312', 'Python313']) {
      candidatePaths.push(path.join(env.USERPROFILE, 'AppData', 'Local', 'Programs', 'Python', ver, 'python.exe'));
    }
  }

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }
  return isWin ? 'python' : 'python3';
}

function getSeparationCacheDir(audioPath, model = 'htdemucs', options = {}) {
  const modelKey = String(model || '').toLowerCase();
  const preset = String(options?.separationPreset || '').trim().toLowerCase();
  const defaultSuppressResiduals = preset
    ? preset === 'studio' || preset === 'fight_sfx'
    : modelKey.includes('fight_sfx') || modelKey.endsWith('_studio');
  const suppressResiduals = options?.suppressResiduals === undefined || options?.suppressResiduals === null
    ? defaultSuppressResiduals
    : options.suppressResiduals !== false;
  const isFightSfxModel = String(model || '').toLowerCase().includes('fight_sfx');
  // Isolate Fight SFX v3 (4-stem HPSS + non-speech SFX rescue) from legacy broken drums-only Fight SFX caches,
  // and isolate suppressResiduals=false from suppressResiduals=true so configs never collide.
  const version = isFightSfxModel
    ? (suppressResiduals ? 'v3_fight_sfx_hpss' : 'v3_fight_sfx_hpss_nosup')
    : (suppressResiduals ? 'v2_suppressed' : 'v2_nosup');
  const seriesScope = options?.seriesId || deriveSeparationScope(audioPath).seriesId || null;
  const normalizedSeriesScope = seriesScope
    ? safeDecodeSeparationUri(String(seriesScope)).trim().toLowerCase()
    : null;
  try {
    const stat = fs.statSync(audioPath);

    // 1. Check content-fingerprint hash (series-scoped whenever seriesId or /projects/<series>/ is present)
    const fingerprint = getFileContentFingerprint(audioPath);
    const scopePrefix = normalizedSeriesScope ? `${normalizedSeriesScope}::` : '';
    const fpHash = crypto.createHash('md5')
      .update(`${scopePrefix}${fingerprint}_${model}_${version}`)
      .digest('hex');
    const fpDir = path.join(__dirname, '../uploads/cache/separation', fpHash);
    if (fs.existsSync(path.join(fpDir, 'no_vocals.wav'))) {
      return fpDir;
    }

    // 2. Check legacy mtime-based cache directory ONLY when not cross-series isolated
    if (!normalizedSeriesScope) {
      const legacyHash = crypto.createHash('md5')
        .update(`${stat.size}_${Math.floor(stat.mtimeMs)}_${model}_${version}`)
        .digest('hex');
      const legacyDir = path.join(__dirname, '../uploads/cache/separation', legacyHash);
      if (fs.existsSync(path.join(legacyDir, 'no_vocals.wav'))) {
        return legacyDir;
      }
    }

    // Default to content fingerprint directory
    return fpDir;
  } catch (_err) {
    const resolvedPath = path.resolve(audioPath).replace(/\\/g, '/').toLowerCase();
    const scopePrefix = normalizedSeriesScope ? `${normalizedSeriesScope}::` : '';
    const hash = crypto.createHash('md5').update(`${scopePrefix}${resolvedPath}_${model}_${version}`).digest('hex');
    return path.join(__dirname, '../uploads/cache/separation', hash);
  }
}

/**
 * Find any existing valid Clean BGM separation cache directory for the requested mode.
 * Strict isolation guarantee:
 * - Fight SFX (`fight_sfx` / `htdemucs_fight_sfx`) NEVER reuses Demucs Turbo/Studio/FFmpeg caches.
 * - Demucs Turbo / Studio / default NEVER reuses Fight SFX (`htdemucs_fight_sfx`) caches.
 */
function findAnyCachedSeparationDir(audioPath, preferredPreset = null, options = {}) {
  const normalizedPreferred = preferredPreset ? String(preferredPreset).trim().toLowerCase() : null;
  const strict = Boolean(options?.strict && normalizedPreferred);
  const preferredConfig = resolveSeparationPresetConfig(normalizedPreferred || 'turbo', options);
  const requestedSuppression = preferredConfig.suppressResiduals;
  if (strict || normalizedPreferred === 'fight_sfx' || normalizedPreferred === 'turbo' || !normalizedPreferred) {
    const cfg = resolveSeparationPresetConfig(normalizedPreferred || 'turbo', options);
    return {
      cacheDir: getSeparationCacheDir(audioPath, cfg.cacheModelKey, {
        ...options,
        suppressResiduals: cfg.suppressResiduals,
      }),
      modelKey: cfg.cacheModelKey,
      separationPreset: cfg.separationPreset,
    };
  }
  const candidates = [];
  if (normalizedPreferred) {
    const cfg = resolveSeparationPresetConfig(normalizedPreferred, options);
    candidates.push(cfg.cacheModelKey);
  } else {
    candidates.push(resolveSeparationPresetConfig('turbo', options).cacheModelKey);
  }
  // Never include 'htdemucs_fight_sfx' in non-fight_sfx fallback candidates
  for (const key of ['htdemucs', 'mdx_extra', 'htdemucs_studio', 'mdx_extra_q', 'ffmpeg_fast']) {
    if (!candidates.includes(key)) candidates.push(key);
  }
  for (const modelKey of candidates) {
    const candidateSuppression = modelKey === preferredConfig.cacheModelKey
      ? requestedSuppression
      : (options?.suppressResiduals === undefined || options?.suppressResiduals === null
        ? (modelKey.toLowerCase().includes('fight_sfx') || modelKey.toLowerCase().endsWith('_studio'))
        : options.suppressResiduals !== false);
    if (candidateSuppression !== requestedSuppression) continue;
    const dir = getSeparationCacheDir(audioPath, modelKey, {
      ...options,
      suppressResiduals: requestedSuppression,
    });
    if (fs.existsSync(path.join(dir, 'no_vocals.wav'))) {
      const presetForKey = modelKey === 'ffmpeg_fast'
        ? 'ffmpeg_fast'
        : (modelKey === 'htdemucs_studio' ? 'studio' : 'turbo');
      return { cacheDir: dir, modelKey, separationPreset: presetForKey };
    }
  }
  const fallbackKey = candidates[0] || 'htdemucs';
  const fallbackPreset = normalizedPreferred ? resolveSeparationPresetConfig(normalizedPreferred, options).separationPreset : 'turbo';
  return {
    cacheDir: getSeparationCacheDir(audioPath, fallbackKey, {
      ...options,
      suppressResiduals: requestedSuppression,
    }),
    modelKey: fallbackKey,
    separationPreset: fallbackPreset,
  };
}

async function probeDecodedAudioDuration(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
    const result = await new Promise((resolve) => {
      const proc = spawn(
        ffmpegBin,
        ['-v', 'info', '-i', filePath, '-map', '0:a:0', '-vn', '-ar', '44100', '-ac', '2', '-acodec', 'pcm_s16le', '-f', 'null', '-'],
        { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
      );
      let stderr = '';
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 32768) stderr = stderr.slice(-32768);
      });
      proc.on('error', () => resolve(null));
      proc.on('close', (code) => {
        if (code !== 0) return resolve(null);
        // Parse actual decoded PCM byte count from FFmpeg summary: `audio:10165KiB` or `audio:10408960B`
        const kibMatch = stderr.match(/audio:\s*(\d+(?:\.\d+)?)KiB/i);
        if (kibMatch) {
          const bytes = Number(kibMatch[1]) * 1024;
          const sec = bytes / (44100 * 2 * 2);
          return resolve(Number.isFinite(sec) && sec > 0.1 ? sec : null);
        }
        const bMatch = stderr.match(/audio:\s*(\d+)B\b/i);
        if (bMatch) {
          const bytes = Number(bMatch[1]);
          const sec = bytes / (44100 * 2 * 2);
          return resolve(Number.isFinite(sec) && sec > 0.1 ? sec : null);
        }
        return resolve(null);
      });
    });
    return result;
  } catch (_) {
    return null;
  }
}

/**
 * Validate Demucs separated stems for existence, size (>=100KB), decodability, and non-zero duration
 */
function validateDemucsStems(vocalsPath, noVocalsPath, sourceDuration = null, options = {}) {
  const MIN_STEM_SIZE = 100 * 1024; // 100 KB

  // Polymorphic support: when called synchronously with 1 argument (targetDir)
  if (!noVocalsPath || typeof noVocalsPath !== 'string') {
    const dir = vocalsPath;
    const vFile = path.join(dir, 'vocals.wav');
    const nvFile = path.join(dir, 'no_vocals.wav');
    if (!fs.existsSync(vFile) || !fs.existsSync(nvFile)) {
      return false;
    }
    try {
      const vSize = fs.statSync(vFile).size;
      const nvSize = fs.statSync(nvFile).size;
      return vSize >= MIN_STEM_SIZE && nvSize >= MIN_STEM_SIZE;
    } catch (_) {
      return false;
    }
  }

  return (async () => {
    if (!fs.existsSync(vocalsPath) || !fs.existsSync(noVocalsPath)) {
      return { valid: false, reason: 'STEMS_NOT_FOUND' };
    }
    const vStat = fs.statSync(vocalsPath);
    const nvStat = fs.statSync(noVocalsPath);
    if (vStat.size < MIN_STEM_SIZE || nvStat.size < MIN_STEM_SIZE) {
      return { valid: false, reason: 'STEMS_TOO_SMALL', vocalsSizeBytes: vStat.size, noVocalsSizeBytes: nvStat.size };
    }

    try {
      const vDur = await probeMediaDuration(vocalsPath);
      const nvDur = await probeMediaDuration(noVocalsPath);

      if (typeof vDur !== 'number' || typeof nvDur !== 'number' || vDur <= 0.1 || nvDur <= 0.1) {
        return { valid: false, reason: 'STEMS_ZERO_OR_INVALID_DURATION', vDur, nvDur };
      }

      if (typeof sourceDuration === 'number' && sourceDuration > 0.5) {
        const tolerance = Math.max(2.0, sourceDuration * 0.015); // 2.0s min, up to 1.5% for long videos with audio start_time offset
        const mismatchHeader = Math.abs(vDur - sourceDuration) > tolerance || Math.abs(nvDur - sourceDuration) > tolerance;
        if (mismatchHeader) {
          // If stems agree with each other, verify against actual decoded PCM audio stream duration
          // (handles HE-AACv2 / VFR MP4s whose container header duration differs from decoded audio samples).
          const stemsMatchEachOther = Math.abs(vDur - nvDur) <= 0.5;
          let decodedAudioDuration = typeof options?.decodedAudioDuration === 'number' && options.decodedAudioDuration > 0.5
            ? options.decodedAudioDuration
            : null;
          if (!decodedAudioDuration && stemsMatchEachOther && options?.sourceAudioPath && fs.existsSync(options.sourceAudioPath)) {
            decodedAudioDuration = await probeDecodedAudioDuration(options.sourceAudioPath);
          }
          const decodedTolerance = decodedAudioDuration ? Math.max(2.0, decodedAudioDuration * 0.015) : 0;
          const matchesDecoded = Boolean(
            stemsMatchEachOther &&
            decodedAudioDuration &&
            Math.abs(vDur - decodedAudioDuration) <= decodedTolerance &&
            Math.abs(nvDur - decodedAudioDuration) <= decodedTolerance
          );
          if (!matchesDecoded) {
            return {
              valid: false,
              reason: 'STEMS_DURATION_MISMATCH_SOURCE',
              vDur,
              nvDur,
              sourceDuration,
              ...(decodedAudioDuration ? { decodedAudioDuration } : {}),
              diffV: Math.abs(vDur - sourceDuration),
              diffNV: Math.abs(nvDur - sourceDuration),
            };
          }
        }
      }

      return {
        valid: true,
        vocalsPath,
        noVocalsPath,
        vocalsDuration: vDur,
        noVocalsDuration: nvDur,
        vocalsSizeBytes: vStat.size,
        noVocalsSizeBytes: nvStat.size,
      };
    } catch (err) {
      return { valid: false, reason: 'STEMS_DECODE_ERROR', error: err.message };
    }
  })();
}

/**
 * Separate audio into vocals.wav and no_vocals.wav using local Demucs
 * @param {Object} options
 * @param {string} options.audioPath - Source audio/video path
 * @param {string} [options.outputDir] - Target directory for separated stems
 * @param {string} [options.model='htdemucs'] - Demucs model
 * @param {string} [options.device='auto'] - cpu or cuda
 * @param {string} [options.jobId] - Optional job ID for cancellation tracking
 * @param {Function} [options.onProgress] - Optional progress callback
 * @returns {Promise<Object>}
 */
let isDemucsRunning = false;
let currentDemucsMedia = null;
let pendingStartupCleanupPromise = null;

function finishDemucsWorkerAndProcessQueue() {
  isDemucsRunning = false;
  currentDemucsMedia = null;

  while (separationQueue.length > 0) {
    const nextJob = separationQueue.shift();
    separationQueue.forEach((job, idx) => {
      const p = activeSeparationProgress.get(job.cleanKey);
      if (p && p.status === 'queued') {
        p.queuePosition = idx + 1;
        p.message = `រង់ចាំក្នុងជួរ (Queued: លេខរៀងទី ${idx + 1})...`;
      }
    });

    // Check if dequeued job already has valid cache on disk (e.g. earlier identical run)
    const cachedVocals = path.join(nextJob.targetDir, 'vocals.wav');
    const cachedNoVocals = path.join(nextJob.targetDir, 'no_vocals.wav');
    const nextPreset = resolveSeparationPresetConfig(nextJob.options?.separationPreset, nextJob.options);
    if (!nextJob.options?.force && fs.existsSync(cachedVocals) && fs.existsSync(cachedNoVocals)) {
      const vSize = fs.statSync(cachedVocals).size;
      const nvSize = fs.statSync(cachedNoVocals).size;
      if (vSize >= 100 * 1024 && nvSize >= 100 * 1024) {
        console.log(formatSeparationLog('✅ separation-completed', getSeparationJobScope(nextJob.cleanKey), {
          preset: nextPreset.separationPreset,
          isCached: true,
        }));
        setSeparationProgress(nextJob.cleanKey, {
          progress: 100,
          status: 'completed',
          message: 'Clean BGM រួចរាល់ 100%',
          model: nextPreset.model,
          separationPreset: nextPreset.separationPreset,
          noVocalsPath: cachedNoVocals,
        });
        nextJob.resolve({
          status: 'success',
          isCached: true,
          model: nextPreset.model,
          separationPreset: nextPreset.separationPreset,
          vocalsPath: cachedVocals,
          noVocalsPath: cachedNoVocals,
          vocalsSizeBytes: vSize,
          noVocalsSizeBytes: nvSize,
        });
        continue; // Advance to next in queue without blocking
      }
    }

    isDemucsRunning = true;
    currentDemucsMedia = path.basename(nextJob.options.audioPath);
    console.log(formatSeparationLog('▶️ separation-start', getSeparationJobScope(nextJob.cleanKey), {
      preset: nextPreset.separationPreset,
    }));
    executeDemucsWorker(nextJob.options, nextJob.targetDir, nextJob.cleanKey)
      .then(nextJob.resolve, nextJob.reject);
    break;
  }
}

/**
 * Instant (~3-5s) Clean BGM via FFmpeg stereo-bass-preserved center-vocal suppression.
 * Attenuates center-panned Chinese dialogue while keeping full stereo bass (<160Hz) and wide BGM intact.
 * Produces validated vocals.wav + no_vocals.wav in a single fast FFmpeg pass.
 */
async function executeFfmpegFastSeparation(options, targetDir, cleanKey, presetConfig) {
  const {
    audioPath,
    jobId = `sep_ff_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    onProgress = null,
  } = options;

  const startTime = Date.now();
  let sourceDuration = null;
  if (audioPath && fs.existsSync(audioPath)) {
    try { sourceDuration = await probeAudioStreamDuration(audioPath); } catch (_) {}
  }
  if ((!sourceDuration || sourceDuration <= 0) && typeof options.sourceDuration === 'number' && options.sourceDuration > 0) {
    sourceDuration = options.sourceDuration;
  }

  return new Promise((resolve, reject) => {
    const initialLogs = [
      {
        time: new Date().toLocaleTimeString(),
        progress: 5,
        message: '💻 Local · ⚡ Starting FFmpeg Instant Clean BGM (Center-Vocal Cut + Stereo Bass Preservation)...',
      },
    ];
    setSeparationProgress(cleanKey, {
      progress: 5,
      status: 'separating',
      executionTarget: 'local',
      message: '💻 Local · ⚡ FFmpeg Instant Clean BGM (5s)...',
      model: 'ffmpeg_fast',
      separationPreset: 'ffmpeg_fast',
      logs: initialLogs,
    });

    if (onProgress) {
      onProgress({ phase: 'starting', progress: 5, message: '💻 Local · ⚡ Launching FFmpeg Instant Clean BGM...' });
    }

    const ffmpegBin = resolveFfmpegBinary();
    const tmpSuffix = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const tmpNoVocals = path.join(targetDir, `.tmp_no_vocals_${tmpSuffix}.wav`);
    const tmpVocals = path.join(targetDir, `.tmp_vocals_${tmpSuffix}.wav`);
    const destNoVocals = path.join(targetDir, 'no_vocals.wav');
    const destVocals = path.join(targetDir, 'vocals.wav');

    // Center-channel vocal attenuation + bandpass music preservation blended with original stereo bass (< 160Hz)
    const filterComplex = [
      '[0:a]aformat=sample_rates=44100:channel_layouts=stereo,asplit=3[s_side][s_bass][s_voc]',
      '[s_side]pan=stereo|c0=c0-0.65*c1|c1=c1-0.65*c0,highpass=f=45,lowpass=f=14000[bgm_side]',
      '[s_bass]highpass=f=35,lowpass=f=160,volume=0.65[bgm_bass]',
      '[bgm_side][bgm_bass]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[no_vocals]',
      '[s_voc]pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0+0.5*c1,highpass=f=180,lowpass=f=4500[vocals]',
    ].join(';');

    const args = [
      '-hide_banner',
      '-y',
      '-i', audioPath,
      '-vn',
      '-filter_complex', filterComplex,
      '-map', '[no_vocals]',
      '-c:a', 'pcm_s16le',
      '-ar', '44100',
      '-ac', '2',
      tmpNoVocals,
      '-map', '[vocals]',
      '-c:a', 'pcm_s16le',
      '-ar', '44100',
      '-ac', '2',
      tmpVocals,
    ];

    console.log(`[AudioSeparation] ⚡ Launching FFmpeg Instant Clean BGM for: ${path.basename(audioPath)} (Preset: ffmpeg_fast)`);

    let child;
    try {
      child = spawn(ffmpegBin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (spawnErr) {
      finishDemucsWorkerAndProcessQueue();
      return reject(spawnErr);
    }

    let workerFinished = false;
    const completeWorkerOnce = () => {
      if (workerFinished) return;
      workerFinished = true;
      unregisterProcess(child);
      activeSeparationJobs.delete(jobId);
      activeSeparationJobs.delete(cleanKey);
      finishDemucsWorkerAndProcessQueue();
    };
    child.__completeWorker = completeWorkerOnce;

    registerProcess(child, { type: 'demucs', jobId, label: cleanKey });
    activeSeparationJobs.set(jobId, child);
    activeSeparationJobs.set(cleanKey, child);

    let stderrData = '';
    if (child.stdout) {
      child.stdout.on('data', () => {});
    }
    child.stderr.on('data', (d) => {
      const chunk = d.toString('utf8');
      stderrData = appendCappedTail(stderrData, chunk, 65536);
      const timeMatch = chunk.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (timeMatch && sourceDuration && sourceDuration > 0.5) {
        const curSec = parseInt(timeMatch[1], 10) * 3600 + parseInt(timeMatch[2], 10) * 60 + parseFloat(timeMatch[3]);
        const pct = Math.min(98, Math.max(10, Math.round((curSec / sourceDuration) * 100)));
        const existing = activeSeparationProgress.get(cleanKey);
        const curLogs = Array.isArray(existing?.logs) ? [...existing.logs] : [];
        const lastLog = curLogs[curLogs.length - 1];
        if (!lastLog || lastLog.progress !== pct) {
          curLogs.push({
            time: new Date().toLocaleTimeString(),
            progress: pct,
            message: `💻 Local · ⚡ FFmpeg Instant BGM: ${pct}%`,
          });
        }
        setSeparationProgress(cleanKey, {
          progress: pct,
          status: 'separating',
          executionTarget: 'local',
          message: `💻 Local · ⚡ FFmpeg Instant BGM: ${pct}%`,
          model: 'ffmpeg_fast',
          separationPreset: 'ffmpeg_fast',
          logs: curLogs.slice(-60),
        });
        if (onProgress) onProgress({ phase: 'separating', progress: pct, message: `💻 Local · FFmpeg Instant BGM: ${pct}%` });
      }
    });

    const cleanupTemps = () => {
      try { if (fs.existsSync(tmpNoVocals)) fs.unlinkSync(tmpNoVocals); } catch (_) {}
      try { if (fs.existsSync(tmpVocals)) fs.unlinkSync(tmpVocals); } catch (_) {}
    };

    const atomicSwap = (src, dest) => {
      try {
        if (fs.existsSync(dest)) {
          try { fs.unlinkSync(dest); } catch (_) {}
        }
        fs.renameSync(src, dest);
      } catch (_) {
        fs.copyFileSync(src, dest);
        try { fs.unlinkSync(src); } catch (_) {}
      }
    };

    child.on('error', (err) => {
      cleanupTemps();
      setSeparationProgress(cleanKey, {
        progress: 0,
        status: 'error',
        error: err.message,
        message: err.message,
        model: 'ffmpeg_fast',
        separationPreset: 'ffmpeg_fast',
      });
      scheduleUnrefTimeout(() => {
        if (activeSeparationProgress.get(cleanKey)?.status === 'error') {
          activeSeparationProgress.delete(cleanKey);
        }
      }, 60000);
      completeWorkerOnce();
      reject(err);
    });

    child.on('close', async (code) => {
      completeWorkerOnce();
      if (code !== 0) {
        cleanupTemps();
        const tailLines = stderrData.trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' ');
        const errMsg = `FFmpeg Instant Clean BGM exited with code ${code}${tailLines ? `: ${tailLines}` : ''}`;
        setSeparationProgress(cleanKey, {
          progress: 0,
          status: 'error',
          error: errMsg,
          message: errMsg,
          model: 'ffmpeg_fast',
          separationPreset: 'ffmpeg_fast',
        });
        scheduleUnrefTimeout(() => {
          if (activeSeparationProgress.get(cleanKey)?.status === 'error') {
            activeSeparationProgress.delete(cleanKey);
          }
        }, 60000);
        return reject(new Error(errMsg));
      }

      try {
        atomicSwap(tmpNoVocals, destNoVocals);
        atomicSwap(tmpVocals, destVocals);

        const validation = await validateDemucsStems(destVocals, destNoVocals, sourceDuration, { sourceAudioPath: audioPath });
        if (!validation.valid) {
          try { if (fs.existsSync(destVocals)) fs.unlinkSync(destVocals); } catch (_) {}
          try { if (fs.existsSync(destNoVocals)) fs.unlinkSync(destNoVocals); } catch (_) {}
          const stemErr = `FFmpeg Instant Clean BGM stems failed validation: ${validation.reason}`;
          setSeparationProgress(cleanKey, {
            progress: 0,
            status: 'error',
            error: stemErr,
            message: stemErr,
            model: 'ffmpeg_fast',
            separationPreset: 'ffmpeg_fast',
          });
          return reject(new Error(stemErr));
        }

        const processingTimeSec = Number(((Date.now() - startTime) / 1000).toFixed(2));
        const existing = activeSeparationProgress.get(cleanKey);
        const curLogs = Array.isArray(existing?.logs) ? [...existing.logs] : [];
        curLogs.push({
          time: new Date().toLocaleTimeString(),
          progress: 100,
          message: `🎉 FFmpeg Instant Clean BGM 100% Complete in ${processingTimeSec}s!`,
        });
        try {
          fs.copyFileSync(destNoVocals, path.join(targetDir, 'no_vocals_full.wav'));
        } catch (_) {}
        try {
          fs.writeFileSync(path.join(targetDir, 'provenance.json'), JSON.stringify({
            jobId,
            separationPreset: 'ffmpeg_fast',
            cacheModelKey: presetConfig.cacheModelKey,
            updatedAt: Date.now(),
          }));
        } catch (_) {}
        setSeparationProgress(cleanKey, {
          progress: 100,
          status: 'completed',
          message: `⚡ FFmpeg Instant BGM រួចរាល់ (${processingTimeSec}s)`,
          model: 'ffmpeg_fast',
          separationPreset: 'ffmpeg_fast',
          cacheModelKey: presetConfig.cacheModelKey,
          jobId,
          noVocalsPath: destNoVocals,
          processingTimeSec,
          logs: curLogs.slice(-60),
        });
        scheduleUnrefTimeout(() => activeSeparationProgress.delete(cleanKey), 300000);
        console.log(formatSeparationLog('✅ separation-completed', getSeparationJobScope(cleanKey), {
          preset: 'ffmpeg_fast',
          processingTimeSec,
          isCached: false,
        }));

        resolve({
          status: 'success',
          model: 'ffmpeg_fast',
          separationPreset: 'ffmpeg_fast',
          cacheModelKey: presetConfig.cacheModelKey,
          jobId,
          device: 'cpu',
          jobs: presetConfig.jobs,
          processingTimeSec,
          durationSec: sourceDuration ? Number(sourceDuration.toFixed(2)) : validation.noVocalsDuration,
          vocalsPath: destVocals,
          noVocalsPath: destNoVocals,
          vocalsSizeBytes: validation.vocalsSizeBytes,
          noVocalsSizeBytes: validation.noVocalsSizeBytes,
          vocalsDuration: validation.vocalsDuration,
          noVocalsDuration: validation.noVocalsDuration,
          isCached: false,
        });
      } catch (err) {
        cleanupTemps();
        setSeparationProgress(cleanKey, {
          progress: 0,
          status: 'error',
          error: err.message,
          message: err.message,
          model: 'ffmpeg_fast',
          separationPreset: 'ffmpeg_fast',
        });
        reject(err);
      }
    });
  });
}

function getDemucsModelPassCount(model = 'htdemucs') {
  const m = String(model || '').trim().toLowerCase();
  // BagOfModels ensembles emit a separate 0%->100% tqdm bar per sub-model
  if (m === 'mdx_extra' || m === 'mdx_extra_q' || m === 'mdx' || m === 'mdx_q' || m === 'htdemucs_ft') {
    return 4;
  }
  return 1;
}

function createDemucsProgressTracker(model = 'htdemucs') {
  const totalPasses = getDemucsModelPassCount(model);
  let currentPass = 1;
  let lastRawPct = 0;
  let maxCombinedPct = 1;

  return function update(rawPctInput) {
    const rawPct = Math.min(100, Math.max(0, Number(rawPctInput) || 0));
    if (totalPasses > 1 && lastRawPct >= 75 && rawPct <= 25 && currentPass < totalPasses) {
      currentPass += 1;
    }
    lastRawPct = rawPct;
    const rawCombined = totalPasses > 1
      ? Math.min(96, Math.max(1, Math.round((((currentPass - 1) + rawPct / 100) / totalPasses) * 96)))
      : Math.min(98, Math.max(1, Math.round(rawPct * 0.98)));
    const pct = Math.max(maxCombinedPct, rawCombined);
    maxCombinedPct = pct;
    return {
      pct,
      currentPass,
      totalPasses,
      rawPct,
    };
  };
}

function executeDemucsWorker(options, targetDir, cleanKey) {
  const presetConfig = resolveSeparationPresetConfig(options.separationPreset, options);
  if (presetConfig.engine === 'ffmpeg_fast') {
    return executeFfmpegFastSeparation(options, targetDir, cleanKey, presetConfig);
  }

  return new Promise((resolve, reject) => {
    const {
      audioPath,
      device = 'auto',
      jobId = `sep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      onProgress = null,
    } = options;
    const model = presetConfig.model;
    const separationPreset = presetConfig.separationPreset;
    const presetLabel = separationPreset === 'studio'
      ? 'Studio Quality'
      : (separationPreset === 'fight_sfx' ? 'Fight SFX Only' : 'Clean BGM Turbo');

    const initialLogs = [
      {
        time: new Date().toLocaleTimeString(),
        progress: 1,
        message: `💻 Local · 🎧 Starting ${presetLabel} separation (Model: ${model}, CPU: ${presetConfig.jobs} ${presetConfig.jobs === 1 ? 'job' : 'jobs'} × ${presetConfig.threadsPerJob} threads)...`,
      },
    ];
    setSeparationProgress(cleanKey, {
      progress: 1,
      status: 'separating',
      executionTarget: 'local',
      message: `💻 Local · Starting ${presetLabel} separation...`,
      model,
      separationPreset,
      logs: initialLogs,
    });

    const workerScript = options.workerScript || path.join(__dirname, '../workers/demucs_worker.py');
    if (!fs.existsSync(workerScript)) {
      finishDemucsWorkerAndProcessQueue();
      return reject(new Error(`Demucs worker script not found at ${workerScript}`));
    }

    const pythonBin = options.pythonBin || resolvePythonBinary();
    const usePythonUnbufferedFlag = options.usePythonUnbufferedFlag !== undefined
      ? Boolean(options.usePythonUnbufferedFlag)
      : /python/i.test(path.basename(pythonBin));
    const args = [
      ...(usePythonUnbufferedFlag ? ['-u'] : []),
      workerScript,
      '--audio', audioPath,
      '--output_dir', targetDir,
      '--model', model,
      '--device', device,
    ];
    if (separationPreset === 'turbo') {
      args.push('--separator-backend', 'auto', '--subtitle-hybrid');
      let intervalsJsonPath = null;
      try {
        if (Array.isArray(options.speechIntervals)) {
          if (options.speechIntervals.length > 0) {
            intervalsJsonPath = path.join(targetDir, 'subtitle_intervals.json');
            fs.writeFileSync(intervalsJsonPath, JSON.stringify({ intervals: options.speechIntervals }), 'utf8');
          }
        } else {
          intervalsJsonPath = resolveEpisodeSpeechIntervalsJson(audioPath, options);
        }
      } catch (intervalWriteError) {
        finishDemucsWorkerAndProcessQueue();
        reject(new Error(`Could not prepare subtitle speech intervals: ${intervalWriteError.message}`));
        return;
      }
      if (intervalsJsonPath) {
        args.push('--subtitle-intervals-json', intervalsJsonPath);
      }
    }
    const isFightSfx = Boolean(presetConfig.sfxOnly || options.sfxOnly);
    if (isFightSfx) args.push('--sfx_only');
    if (options.shifts !== undefined && options.shifts !== null) {
      args.push('--shifts', String(options.shifts));
    } else if (presetConfig.shifts !== undefined && presetConfig.shifts !== null) {
      args.push('--shifts', String(presetConfig.shifts));
    }
    if (options.overlap !== undefined && options.overlap !== null) {
      args.push('--overlap', String(options.overlap));
    } else if (presetConfig.overlap !== undefined && presetConfig.overlap !== null) {
      args.push('--overlap', String(presetConfig.overlap));
    }
    if (options.segment !== undefined && options.segment !== null) {
      args.push('--segment', String(options.segment));
    } else if (presetConfig.segment !== undefined && presetConfig.segment !== null) {
      args.push('--segment', String(presetConfig.segment));
    }
    const cpuJobs = options.jobs !== undefined && options.jobs !== null
      ? String(options.jobs)
      : String(presetConfig.jobs);
    args.push('--jobs', cpuJobs);
    if (presetConfig.suppressResiduals) {
      args.push('--suppress_residuals');
    } else {
      args.push('--no-suppress-residuals');
    }

    const effectiveCpuConfig = computeDefaultCpuConfig(
      presetConfig.totalCores,
      process.env,
      options.jobs !== undefined && options.jobs !== null ? options.jobs : presetConfig.jobs
    );
    const effectiveJobs = effectiveCpuConfig.cpuJobs;
    const effectiveThreadsPerJob = effectiveCpuConfig.threadsPerJob;
    const usedCores = effectiveJobs * effectiveThreadsPerJob;
    const timeouts = resolveDemucsTimeouts(options, process.env);

    const optSummary = [
      `Preset: ${separationPreset}`,
      `Residual suppression: ${presetConfig.suppressResiduals ? 'on' : 'off'}`,
      `Shifts: ${presetConfig.shifts}`,
      `Overlap: ${presetConfig.overlap}`,
      presetConfig.segment !== undefined ? `Segment: ${presetConfig.segment}` : null,
      `Jobs: ${effectiveJobs} × ${effectiveThreadsPerJob}T (${usedCores}/${presetConfig.totalCores} cores, BelowNormal)`,
      `Watchdog: ${Math.round(timeouts.stallTimeoutMs / 1000)}s stall / ${Math.round(timeouts.maxTimeoutMs / 1000)}s max`,
    ].filter(Boolean).join(', ');

    console.log(`[AudioSeparation] 🎧 Launching ${presetLabel} separation for: ${path.basename(audioPath)} (Model: ${model}, Device: ${device}, ${optSummary})`);
    if (onProgress) onProgress({ phase: 'starting', progress: 5, message: `Launching ${presetLabel} AI...` });

    const spawnEnv = buildDemucsWorkerEnv(
      { threadsPerJob: effectiveThreadsPerJob },
      process.env,
      { DEMUCS_STALL_TIMEOUT_MS: String(timeouts.stallTimeoutMs) }
    );

    let child;
    try {
      child = spawn(pythonBin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: spawnEnv,
      });
      // Lower OS scheduling priority so Windows DWM & Browser scrolling remain 60fps smooth
      // while Demucs still uses full background CPU speed when idle.
      try {
        if (child?.pid && typeof os.setPriority === 'function' && os.constants?.priority?.PRIORITY_BELOW_NORMAL !== undefined) {
          os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        }
      } catch (_) {}
    } catch (spawnErr) {
      finishDemucsWorkerAndProcessQueue();
      return reject(spawnErr);
    }

    let settled = false;
    let workerFinished = false;
    let watchdogTimer = null;
    const clearWatchdog = () => {
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    };
    const completeWorkerOnce = () => {
      clearWatchdog();
      if (workerFinished) return;
      workerFinished = true;
      unregisterProcess(child);
      activeSeparationJobs.delete(jobId);
      activeSeparationJobs.delete(cleanKey);
      finishDemucsWorkerAndProcessQueue();
    };
    child.__completeWorker = completeWorkerOnce;

    registerProcess(child, { type: 'demucs', jobId, label: cleanKey });
    activeSeparationJobs.set(jobId, child);
    activeSeparationJobs.set(cleanKey, child);

    let stdoutData = '';
    let stderrData = '';
    let stderrLineBuffer = '';
    const startedAt = Date.now();
    let lastOutputAt = startedAt;
    let lastReportedPct = 1;
    let lastStderrLine = '';
    const trackDemucsProgress = createDemucsProgressTracker(model);

    const recordProgressUpdate = (pct, message, logEntryText) => {
      const clampedPct = Math.max(lastReportedPct, Math.min(99, Number(pct) || 1));
      lastReportedPct = clampedPct;
      const existing = activeSeparationProgress.get(cleanKey);
      const curLogs = Array.isArray(existing?.logs) ? [...existing.logs] : [];
      const lastLog = curLogs[curLogs.length - 1];
      if (!lastLog || lastLog.progress !== clampedPct || lastLog.message !== logEntryText) {
        curLogs.push({
          time: new Date().toLocaleTimeString(),
          progress: clampedPct,
          message: logEntryText,
        });
      }
      setSeparationProgress(cleanKey, {
        progress: clampedPct,
        status: 'separating',
        executionTarget: 'local',
        message,
        model,
        separationPreset,
        jobId,
        logs: curLogs.slice(-60),
      });
      if (onProgress) {
        onProgress({ phase: 'separating', progress: clampedPct, message });
      }
      return clampedPct;
    };

    const handleStderrSegment = (segmentText) => {
      const trimmed = String(segmentText || '').trim();
      if (!trimmed) return;
      if (
        !trimmed.startsWith('|') &&
        !trimmed.includes('%|') &&
        !trimmed.includes('█') &&
        !trimmed.includes('seconds/s') &&
        !trimmed.includes('s/it') &&
        !trimmed.includes('it/s')
      ) {
        lastStderrLine = trimmed.slice(0, 240);
      }
      if (trimmed.toLowerCase().includes('audio-separator') || trimmed.includes('pip install')) {
        console.warn(`[AudioSeparation] ${trimmed}`);
      }
      if (trimmed.includes('%')) {
        const matches = [...trimmed.matchAll(/(\d+)%/g)];
        const match = matches.length > 0 ? matches[matches.length - 1] : null;
        if (match) {
          const { pct, currentPass, totalPasses } = trackDemucsProgress(parseInt(match[1], 10));
          const monotonicPct = Math.max(lastReportedPct, pct);
          const passSuffix = totalPasses > 1 ? ` (Model ${currentPass}/${totalPasses})` : '';
          recordProgressUpdate(
            monotonicPct,
            `💻 Local · Demucs Separation: ${monotonicPct}%${passSuffix}`,
            `⏳ 💻 Local · Demucs Progress: ${monotonicPct}%${passSuffix}`
          );
          console.log(`[AudioSeparation] ⏳ 💻 Local · Demucs Progress: ${monotonicPct}%${passSuffix}`);
          return;
        }
      }
      const stage = detectDemucsStageUpdate(trimmed);
      if (stage) {
        const nextPct = Math.max(lastReportedPct, stage.minPct);
        recordProgressUpdate(nextPct, `💻 Local · ${stage.message}`, `⏳ 💻 Local · ${stage.message}`);
      }
    };

    if (child.stdout) {
      child.stdout.on('data', (d) => {
        lastOutputAt = Date.now();
        stdoutData = appendCappedTail(stdoutData, d.toString('utf8'), 262144);
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (d) => {
        lastOutputAt = Date.now();
        const chunk = d.toString('utf8');
        stderrData = appendCappedTail(stderrData, chunk, 65536);
        stderrLineBuffer += chunk;
        const parts = stderrLineBuffer.split(/[\r\n]+/);
        stderrLineBuffer = parts.pop() || '';
        for (const part of parts) {
          handleStderrSegment(part);
        }
        // tqdm often writes a carriage-return frame without trailing newline; parse complete % tokens immediately
        if (stderrLineBuffer.includes('%') && /\d+%/.test(stderrLineBuffer)) {
          handleStderrSegment(stderrLineBuffer);
          stderrLineBuffer = '';
        } else if (stderrLineBuffer.length > 4096) {
          handleStderrSegment(stderrLineBuffer);
          stderrLineBuffer = '';
        }
      });
    }

    const triggerWatchdogTimeout = (isMaxTimeout, elapsedMs) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      terminateWorkerProcessTree(child);
      const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
      const baseReason = isMaxTimeout
        ? `Demucs worker exceeded max runtime (${elapsedSec}s) at ${lastReportedPct}%`
        : `Demucs worker stalled with no output for ${elapsedSec}s at ${lastReportedPct}%`;
      const detailSuffix = lastStderrLine ? ` — last log: ${lastStderrLine}` : '';
      const errMsg = `${baseReason} (model: ${model}, CPU: ${effectiveJobs} × ${effectiveThreadsPerJob}T)${detailSuffix}`;
      const existing = activeSeparationProgress.get(cleanKey);
      const curLogs = Array.isArray(existing?.logs) ? [...existing.logs] : [];
      curLogs.push({
        time: new Date().toLocaleTimeString(),
        progress: lastReportedPct,
        message: `⏱️ ${errMsg}`,
      });
      console.error(`[AudioSeparation] ⏱️ ${errMsg}`);
      setSeparationProgress(cleanKey, {
        progress: lastReportedPct,
        status: 'error',
        error: errMsg,
        message: errMsg,
        model,
        separationPreset,
        jobId,
        logs: curLogs.slice(-60),
      });
      scheduleUnrefTimeout(() => {
        if (activeSeparationProgress.get(cleanKey)?.status === 'error') {
          activeSeparationProgress.delete(cleanKey);
        }
      }, 60000);
      completeWorkerOnce();
      const timeoutErr = new Error(errMsg);
      timeoutErr.code = isMaxTimeout ? 'DEMUCS_MAX_TIMEOUT' : 'DEMUCS_STALL_TIMEOUT';
      timeoutErr.timedOut = true;
      timeoutErr.lastProgressPct = lastReportedPct;
      reject(timeoutErr);
    };

    watchdogTimer = setInterval(() => {
      if (settled || workerFinished) {
        clearWatchdog();
        return;
      }
      const now = Date.now();
      const silentMs = now - lastOutputAt;
      const totalMs = now - startedAt;
      if (silentMs >= timeouts.stallTimeoutMs) {
        triggerWatchdogTimeout(false, silentMs);
      } else if (totalMs >= timeouts.maxTimeoutMs) {
        triggerWatchdogTimeout(true, totalMs);
      }
    }, timeouts.checkIntervalMs);
    if (typeof watchdogTimer.unref === 'function') {
      watchdogTimer.unref();
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearWatchdog();
      setSeparationProgress(cleanKey, {
        progress: 0,
        status: 'error',
        error: err.message,
        message: err.message,
        model,
        separationPreset,
        jobId,
      });
      scheduleUnrefTimeout(() => {
        if (activeSeparationProgress.get(cleanKey)?.status === 'error') {
          activeSeparationProgress.delete(cleanKey);
        }
      }, 60000);
      completeWorkerOnce();
      reject(err);
    });

    child.on('close', async (code) => {
      if (settled) {
        completeWorkerOnce();
        return;
      }
      settled = true;
      if (stderrLineBuffer.trim()) {
        handleStderrSegment(stderrLineBuffer);
        stderrLineBuffer = '';
      }
      completeWorkerOnce();
      if (code !== 0) {
        let cleanDetail = '';
        if (stdoutData) {
          try {
            const parsed = JSON.parse(stdoutData.trim());
            if (parsed.message) cleanDetail = parsed.message;
          } catch (_) {
            const lines = stdoutData.trim().split('\n').filter(l => l.trim() && !l.includes('%|') && !l.includes('seconds/s'));
            if (lines.length > 0) cleanDetail = lines[lines.length - 1];
          }
        }
        if (!cleanDetail && stderrData) {
          const lines = stderrData.trim().split('\n').filter(l => l.trim() && !l.includes('%|') && !l.includes('seconds/s'));
          cleanDetail = lines.slice(-4).join(' ');
        }
        const errMsg = `Demucs worker exited with code ${code}${cleanDetail ? `: ${cleanDetail}` : ''}`;
        setSeparationProgress(cleanKey, {
          progress: 0,
          status: 'error',
          error: errMsg,
          message: errMsg,
          model,
          separationPreset,
          jobId,
        });
        scheduleUnrefTimeout(() => {
          if (activeSeparationProgress.get(cleanKey)?.status === 'error') {
            activeSeparationProgress.delete(cleanKey);
          }
        }, 60000);
        return reject(new Error(errMsg));
      }

      try {
        const lines = stdoutData.trim().split('\n');
        const lastLine = lines[lines.length - 1];
        const parsed = JSON.parse(lastLine);

        if (parsed.status === 'success') {
          let sourceDuration = null;
          if (audioPath && fs.existsSync(audioPath)) {
            try { sourceDuration = await probeAudioStreamDuration(audioPath); } catch (_) {}
          }
          if ((!sourceDuration || sourceDuration <= 0) && typeof options.sourceDuration === 'number' && options.sourceDuration > 0) {
            sourceDuration = options.sourceDuration;
          }

          const validation = await validateDemucsStems(parsed.vocalsPath, parsed.noVocalsPath, sourceDuration, { sourceAudioPath: audioPath });
          if (!validation.valid) {
            console.error(`[AudioSeparation] ❌ Generated stems failed validation: ${validation.reason}`);
            try { if (fs.existsSync(parsed.vocalsPath)) fs.unlinkSync(parsed.vocalsPath); } catch (_) {}
            try { if (fs.existsSync(parsed.noVocalsPath)) fs.unlinkSync(parsed.noVocalsPath); } catch (_) {}
            try {
              const staleProv = path.join(targetDir, 'provenance.json');
              if (fs.existsSync(staleProv)) fs.unlinkSync(staleProv);
            } catch (_) {}
            const stemErr = `Demucs separated stems failed validation: ${validation.reason}`;
            setSeparationProgress(cleanKey, {
              progress: 0,
              status: 'error',
              error: stemErr,
              message: stemErr,
              model,
            });
            return reject(new Error(stemErr));
          }

          const existing = activeSeparationProgress.get(cleanKey);
          const curLogs = Array.isArray(existing?.logs) ? [...existing.logs] : [];
          curLogs.push({
            time: new Date().toLocaleTimeString(),
            progress: 100,
            message: '🎉 💻 Local · Demucs Separation 100% Complete (Clean BGM Ready)',
          });
          try {
            fs.writeFileSync(path.join(targetDir, 'provenance.json'), JSON.stringify({
              jobId,
              engine: 'local',
              separationPreset,
              cacheModelKey: presetConfig.cacheModelKey,
              suppressResiduals: presetConfig.suppressResiduals,
              separatorBackend: parsed.separatorBackend || 'demucs',
              device: parsed.device || 'cpu',
              audioProcessingVersion: parsed.audioProcessingVersion,
              updatedAt: Date.now(),
            }));
          } catch (_) {}
          setSeparationProgress(cleanKey, {
            progress: 100,
            status: 'completed',
            executionTarget: 'local',
            message: '💻 Local · Clean BGM រួចរាល់ 100%',
            model,
            separationPreset,
            cacheModelKey: presetConfig.cacheModelKey,
            jobId,
            noVocalsPath: parsed.noVocalsPath,
            processingTimeSec: parsed.processingTimeSec,
            logs: curLogs.slice(-60),
          });
          scheduleUnrefTimeout(() => activeSeparationProgress.delete(cleanKey), 300000);
          console.log(formatSeparationLog('✅ separation-completed', getSeparationJobScope(cleanKey), {
            preset: separationPreset,
            model,
            processingTimeSec: parsed.processingTimeSec,
            isCached: false,
          }));
          resolve({
            ...parsed,
            engine: 'local',
            separationPreset,
            cacheModelKey: presetConfig.cacheModelKey,
            jobId,
            vocalsDuration: validation.vocalsDuration,
            noVocalsDuration: validation.noVocalsDuration,
            isCached: false,
          });
        } else {
          const msg = parsed.message || 'Demucs returned non-success status';
          setSeparationProgress(cleanKey, {
            progress: 0,
            status: 'error',
            error: msg,
            message: msg,
            model,
            separationPreset,
          });
          reject(new Error(msg));
        }
      } catch (parseErr) {
        const msg = `Failed to parse Demucs output: ${parseErr.message}. Output was: ${stdoutData.substring(0, 200)}`;
        setSeparationProgress(cleanKey, {
          progress: 0,
          status: 'error',
          error: msg,
          message: msg,
          model,
          separationPreset,
        });
        reject(new Error(msg));
      }
    });
  });
}

async function separateAudio(options = {}) {
  if (pendingStartupCleanupPromise) {
    try { await pendingStartupCleanupPromise; } catch (_) {}
  }
  const { audioPath } = options;
  if (!audioPath || !fs.existsSync(audioPath)) {
    throw new Error(`Input audio file not found: ${audioPath}`);
  }

  const presetConfig = resolveSeparationPresetConfig(options.separationPreset, options);
  const model = presetConfig.model;
  const separationPreset = presetConfig.separationPreset;
  const force = Boolean(options.force);
  const targetDir = options.outputDir || getSeparationCacheDir(audioPath, presetConfig.cacheModelKey, {
    suppressResiduals: presetConfig.suppressResiduals,
    seriesId: options.seriesId || deriveSeparationScope(audioPath).seriesId,
  });
  os_mkdir_p(targetDir);
  if (force) {
    for (const staleFile of [
      'vocals.wav',
      'no_vocals.wav',
      'no_vocals_full.wav',
      'selective_clean_bgm.wav',
      'selective_clean_bgm.meta.json',
      'provenance.json',
      '.sfx_rescued_v1',
      '.sfx_rescued_v2',
      '.sfx_rescued_v3',
      '.sfx_rescued_v4',
    ]) {
      try {
        const mp = path.join(targetDir, staleFile);
        if (fs.existsSync(mp)) fs.unlinkSync(mp);
      } catch (_) {}
    }
  }

  const cachedVocals = path.join(targetDir, 'vocals.wav');
  const cachedNoVocals = path.join(targetDir, 'no_vocals.wav');
  const derivedScope = deriveSeparationScope(audioPath);
  const cleanKey = getScopedSeparationKey(audioPath, options);
  const jobId = options.jobId || `sep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const jobScope = {
    jobId,
    ...derivedScope,
    seriesId: options.seriesId || derivedScope.seriesId,
    episodeId: options.episodeId || derivedScope.episodeId,
    separationPreset,
  };
  jobScope.mediaBase = derivedScope.mediaBase;
  separationJobScope.set(cleanKey, jobScope);
  const existingProg = activeSeparationProgress.get(cleanKey);
  if (force || (existingProg && existingProg.separationPreset && existingProg.separationPreset !== separationPreset)) {
    setSeparationProgress(cleanKey, {
      progress: 1,
      status: 'starting',
      message: `Starting ${separationPreset} separation...`,
      model,
      separationPreset,
      jobId,
      noVocalsPath: null,
      noVocalsUrl: null,
      selectiveApplied: false,
      isDone: false,
      isFailed: false,
      logs: [],
    });
  }
  console.log(formatSeparationLog('▶️ separation-request', jobScope, { preset: separationPreset, force }));

  // 1. Instant Cache Hit Check (Strict validation: both stems must exist, be decodable & duration > 0.1s)
  if (!force && fs.existsSync(cachedVocals) && fs.existsSync(cachedNoVocals)) {
    let sourceDuration = null;
    if (audioPath && fs.existsSync(audioPath)) {
      try { sourceDuration = await probeAudioStreamDuration(audioPath); } catch (_) {}
    }
    if ((!sourceDuration || sourceDuration <= 0) && typeof options.sourceDuration === 'number' && options.sourceDuration > 0) {
      sourceDuration = options.sourceDuration;
    }

    const validation = await validateDemucsStems(cachedVocals, cachedNoVocals, sourceDuration, { sourceAudioPath: audioPath });
    if (validation.valid) {
      const upgraded = presetConfig.sfxOnly
        ? await ensureCachedStemSfxRescued(cachedNoVocals, { sfxOnly: true })
        : false;
      const finalNvSize = upgraded && fs.existsSync(cachedNoVocals)
        ? fs.statSync(cachedNoVocals).size
        : validation.noVocalsSizeBytes;
      console.log(formatSeparationLog('✅ separation-completed', jobScope, { preset: separationPreset, isCached: true, sfxUpgraded: upgraded }));
      setSeparationProgress(cleanKey, {
        progress: 100,
        status: 'completed',
        message: 'Clean BGM រួចរាល់ 100%',
        model,
        separationPreset,
        cacheModelKey: presetConfig.cacheModelKey,
        jobId,
        noVocalsPath: cachedNoVocals,
      });
      return {
        status: 'success',
        isCached: true,
        model,
        separationPreset,
        cacheModelKey: presetConfig.cacheModelKey,
        jobId,
        vocalsPath: cachedVocals,
        noVocalsPath: cachedNoVocals,
        vocalsSizeBytes: validation.vocalsSizeBytes,
        noVocalsSizeBytes: finalNvSize,
        vocalsDuration: validation.vocalsDuration,
        noVocalsDuration: validation.noVocalsDuration,
      };
    } else {
      console.warn(`[AudioSeparation] ⚠️ Cached stems failed validation (${validation.reason}), discarding corrupt cache...`);
      try { if (fs.existsSync(cachedVocals)) fs.unlinkSync(cachedVocals); } catch (_) {}
      try { if (fs.existsSync(cachedNoVocals)) fs.unlinkSync(cachedNoVocals); } catch (_) {}
      try {
        const staleProv = path.join(targetDir, 'provenance.json');
        if (fs.existsSync(staleProv)) fs.unlinkSync(staleProv);
      } catch (_) {}
    }
  }

  let resolvedSourceDuration = typeof options.sourceDuration === 'number' && options.sourceDuration > 0
    ? options.sourceDuration
    : null;
  if (!resolvedSourceDuration && audioPath && fs.existsSync(audioPath)) {
    try {
      if (fs.statSync(audioPath).size > 200 * 1024 * 1024) {
        resolvedSourceDuration = await probeAudioStreamDuration(audioPath);
      }
    } catch (_) {}
  }

  const workerOptions = {
    ...options,
    jobId,
    ...(resolvedSourceDuration ? { sourceDuration: resolvedSourceDuration } : {}),
  };

  // 2. Safe Queue when another Demucs separation is active (prevents 409 BUSY crashes)
  if (isDemucsRunning) {
    return new Promise((resolve, reject) => {
      separationQueue.push({
        options: workerOptions,
        targetDir,
        cleanKey,
        resolve,
        reject,
        enqueuedAt: Date.now(),
      });
      setSeparationProgress(cleanKey, {
        progress: 0,
        status: 'queued',
        message: `រង់ចាំក្នុងជួរ (Queued: លេខរៀងទី ${separationQueue.length})...`,
        queuePosition: separationQueue.length,
        model,
        separationPreset,
      });
      console.log(formatSeparationLog('⏳ separation-queued', jobScope, {
        preset: separationPreset,
        queuePosition: separationQueue.length,
      }));
    });
  }

  isDemucsRunning = true;
  currentDemucsMedia = path.basename(audioPath);
  console.log(formatSeparationLog('▶️ separation-start', jobScope, { preset: separationPreset }));

  return executeDemucsWorker(workerOptions, targetDir, cleanKey);
}

function killAllDemucsSystemProcesses() {
  let killed = 0;
  if (process.platform === 'win32') {
    try {
      const { execSync } = require('child_process');
      execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = \'python.exe\'\\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like \'*demucs*\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"', { stdio: 'ignore' });
      killed++;
    } catch (_) {}
  }
  return killed;
}

/**
 * Non-blocking startup cleanup for orphaned Python Demucs workers.
 * Avoids stalling Express app.listen() for 1-3s on Windows while guaranteeing
 * any subsequent separateAudio() call awaits completion before spawning new workers.
 */
function killAllDemucsSystemProcessesAsync() {
  if (process.platform !== 'win32') {
    return Promise.resolve(0);
  }
  const p = new Promise((resolve) => {
    try {
      const child = spawn(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name = 'python.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*demucs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
        ],
        { windowsHide: true, stdio: 'ignore' }
      );
      if (typeof child.unref === 'function') child.unref();
      let settled = false;
      const done = (count) => {
        if (settled) return;
        settled = true;
        resolve(count);
      };
      child.once('close', () => done(1));
      child.once('error', () => done(0));
      scheduleUnrefTimeout(() => done(0), 5000);
    } catch (_) {
      resolve(0);
    }
  });
  pendingStartupCleanupPromise = p.finally(() => {
    if (pendingStartupCleanupPromise === p) {
      pendingStartupCleanupPromise = null;
    }
  });
  return pendingStartupCleanupPromise;
}

function killSeparationJob(identifier, scope = {}) {
  let killed = 0;

  // Never treat a missing/empty identifier as "kill all": require an exact target or the explicit literal 'all'.
  if (!identifier) {
    console.log(formatSeparationLog('🛑 separation-kill-rejected', null, { reason: 'missing-identifier' }));
    return { success: false, killed: 0, error: 'Missing separation kill identifier' };
  }
  const scopedSeriesId = scope.seriesId || deriveSeparationScope(identifier).seriesId;
  const scopedEpisodeId = scope.episodeId || deriveSeparationScope(identifier).episodeId;
  const hasScopedTarget = Boolean(scopedSeriesId || scopedEpisodeId);
  const targetClean = identifier === 'all'
    ? 'all'
    : (findSeparationKey(identifier, { seriesId: scopedSeriesId, episodeId: scopedEpisodeId }) ||
      getScopedSeparationKey(identifier, { seriesId: scopedSeriesId, episodeId: scopedEpisodeId }));
  const targetBase = normalizeSeparationKey(identifier);
  const killTarget = identifier === 'all' ? 'all' : targetClean;

  const terminateProcess = (proc) => {
    if (!proc) return;
    if (typeof proc.abort === 'function') {
      try {
        proc.abort();
        killed++;
      } catch (_) {}
      return;
    }
    if (!proc.pid) return;
    try {
      if (process.platform === 'win32') {
        const { execSync } = require('child_process');
        execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore' });
      } else {
        proc.kill('SIGKILL');
      }
      killed++;
    } catch (_) {}
  };

  if (identifier === 'all') {
    // 1. Drain & cancel all queued jobs
    while (separationQueue.length > 0) {
      const qJob = separationQueue.shift();
      const cancelErr = new Error('Demucs separation aborted by user');
      cancelErr.name = 'AbortError';
      qJob.reject(cancelErr);
      setSeparationProgress(qJob.cleanKey, { status: 'cancelled', progress: 0, message: 'បានលុបចោល' });
    }

    // 2. Terminate all active jobs
    const seenPids = new Set();
    const seenHandles = new Set();
    for (const [, proc] of activeSeparationJobs.entries()) {
      if (proc && typeof proc.abort === 'function' && !seenHandles.has(proc)) {
        seenHandles.add(proc);
        terminateProcess(proc);
      } else if (proc && proc.pid && !seenPids.has(proc.pid)) {
        seenPids.add(proc.pid);
        terminateProcess(proc);
      }
    }
    activeSeparationJobs.clear();
    activeSeparationProgress.clear();
    separationJobScope.clear();
    // System-wide sweep on Windows to eliminate orphaned/detached Python demucs workers
    killAllDemucsSystemProcesses();

    isDemucsRunning = false;
    currentDemucsMedia = null;
  } else {
    // 1. Check if job is in the waiting queue first (Scoped Queue Cancellation - Exact Match Only)
    const qIdx = separationQueue.findIndex(j =>
      j.cleanKey === targetClean ||
      j.options?.jobId === identifier ||
      (!hasScopedTarget && (j.cleanKey === targetBase || j.options?.audioPath === identifier))
    );
    if (qIdx !== -1) {
      const removed = separationQueue.splice(qIdx, 1)[0];
      const cancelErr = new Error('Demucs separation cancelled by user');
      cancelErr.name = 'AbortError';
      removed.reject(cancelErr);
      setSeparationProgress(removed.cleanKey, { status: 'cancelled', progress: 0, message: 'បានលុបចោល' });
      // Update remaining queue positions
      separationQueue.forEach((job, idx) => {
        const p = activeSeparationProgress.get(job.cleanKey);
        if (p && p.status === 'queued') {
          p.queuePosition = idx + 1;
          p.message = `រង់ចាំក្នុងជួរ (Queued: លេខរៀងទី ${idx + 1})...`;
        }
      });
      console.log(formatSeparationLog('🛑 separation-kill', getSeparationJobScope(removed.cleanKey), {
        target: killTarget,
        killed: 0,
        cancelledFromQueue: true,
      }));
      return { success: true, killed: 0, cancelledFromQueue: true };
    }

    // 2. If it's the currently running job, terminate only this specific process
    const proc = activeSeparationJobs.get(identifier) ||
      activeSeparationJobs.get(targetClean) ||
      (!hasScopedTarget ? activeSeparationJobs.get(targetBase) : null);
    if (proc) {
      terminateProcess(proc);
      // Let proc's 'close' event trigger completeWorkerOnce() so OS process exits before advancing queue
      const safetyTimer = setTimeout(() => {
        if (typeof proc.__completeWorker === 'function') {
          proc.__completeWorker();
        }
      }, 2500);
      proc.once('close', () => {
        clearTimeout(safetyTimer);
      });
      activeSeparationJobs.delete(identifier);
      activeSeparationJobs.delete(targetClean);
    }
    activeSeparationProgress.delete(identifier);
    activeSeparationProgress.delete(targetClean);
  }

  const killLogScope = identifier === 'all'
    ? null
    : (getSeparationJobScope(targetClean) || findSeparationJobScope(identifier) || deriveSeparationScope(identifier));
  console.log(formatSeparationLog('🛑 separation-kill', killLogScope, { target: killTarget, killed }));
  return { success: true, killed };
}

function os_mkdir_p(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const sfxRescueInFlight = new Map();

function resolveEpisodeSpeechIntervalsJson(audioPath, options = {}) {
  if (options.speechIntervalsJson && typeof options.speechIntervalsJson === 'string' && fs.existsSync(options.speechIntervalsJson)) {
    return options.speechIntervalsJson;
  }
  if (!audioPath || typeof audioPath !== 'string') return null;
  let dir = path.dirname(path.resolve(audioPath));
  for (let i = 0; i < 4; i++) {
    const cuesPath = path.join(dir, 'verified_chinese_cues.json');
    if (fs.existsSync(cuesPath)) {
      return cuesPath;
    }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Upgrade an existing cached Demucs separation stem (`no_vocals.wav`) once on disk
 * to rescue non-speech fighting/action SFX misclassified into `vocals.wav` (~0.8s).
 * Writes `.sfx_rescued_v1` inside the cache directory so subsequent calls are O(1) stat checks.
 */
async function ensureCachedStemSfxRescued(noVocalsPath, options = {}) {
  if (!noVocalsPath || typeof noVocalsPath !== 'string') return false;
  const resolvedNv = path.resolve(noVocalsPath);
  if (path.basename(resolvedNv).toLowerCase() !== 'no_vocals.wav' || !fs.existsSync(resolvedNv)) {
    return false;
  }
  const cacheDir = path.dirname(resolvedNv);
  const vocalsPath = path.join(cacheDir, 'vocals.wav');
  const markerPath = path.join(cacheDir, '.sfx_rescued_v4');
  // Fight SFX stems are rescued once; ordinary Turbo stems use the clean Nov 25 output unchanged.
  if (!fs.existsSync(vocalsPath) || fs.existsSync(markerPath)) {
    return false;
  }
  // Scope automatic in-place upgrade strictly to Demucs separation cache directories (skip ffmpeg_fast)
  const normDir = cacheDir.replace(/\\/g, '/').toLowerCase();
  if (!normDir.includes('/cache/separation/') || normDir.endsWith('_ffmpeg_fast') || path.basename(normDir) === 'ffmpeg_fast') {
    return false;
  }
  if (sfxRescueInFlight.has(resolvedNv)) {
    return sfxRescueInFlight.get(resolvedNv);
  }

  const workerScript = path.join(__dirname, '../workers/demucs_worker.py');
  if (!fs.existsSync(workerScript)) return false;

  const isFightSfx = Boolean(options.sfxOnly) || normDir.endsWith('_htdemucs_fight_sfx') || path.basename(normDir) === 'htdemucs_fight_sfx';
  if (!isFightSfx) return false;
  const pythonBin = resolvePythonBinary();

  const task = new Promise((resolve) => {
    const args = ['-u', workerScript, '--audio', resolvedNv, '--output_dir', cacheDir, '--rescue_only'];
    if (isFightSfx) args.push('--sfx_only');
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(pythonBin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildDemucsWorkerEnv(computeDefaultCpuConfig()),
      });
      const timer = setTimeout(() => {
        terminateWorkerProcessTree(child);
        finish(false);
      }, 60000);
      if (typeof timer.unref === 'function') timer.unref();
      let stdout = '';
      let stderr = '';
      if (child.stdout) {
        child.stdout.on('data', (d) => { stdout = appendCappedTail(stdout, d.toString('utf8'), 32768); });
      }
      if (child.stderr) {
        child.stderr.on('data', (d) => { stderr = appendCappedTail(stderr, d.toString('utf8'), 32768); });
      }
      child.on('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && fs.existsSync(markerPath)) {
          console.log(`[AudioSeparation] ⚔️ Rescued non-speech fighting/action SFX in cached stem: ${cacheDir}`);
          finish(true);
        } else {
          const detail = (stdout || stderr).slice(-200);
          if (detail) console.warn(`[AudioSeparation] ⚠️ SFX rescue exit=${code}: ${detail}`);
          finish(false);
        }
      });
    } catch (_) {
      finish(false);
    }
  }).finally(() => {
    sfxRescueInFlight.delete(resolvedNv);
  });

  sfxRescueInFlight.set(resolvedNv, task);
  return task;
}

// Ensure any active separation workers are killed on server shutdown or nodemon restart
const cleanupActiveSeparations = () => {
  if (activeSeparationJobs.size > 0 || isDemucsRunning) {
    try { killSeparationJob('all'); } catch (_) {}
  }
};
process.on('exit', cleanupActiveSeparations);
process.on('SIGINT', cleanupActiveSeparations);
process.on('SIGTERM', cleanupActiveSeparations);

module.exports = {
  separateAudio,
  probeAudioStreamDuration,
  probeDecodedAudioDuration,
  validateDemucsStems,
  killSeparationJob,
  killAllDemucsSystemProcesses,
  killAllDemucsSystemProcessesAsync,
  getSeparationCacheDir,
  findAnyCachedSeparationDir,
  getSeparationProgress,
  updateSeparationProgressResult,
  getScopedSeparationKey,
  isSeparationBusy,
  getSeparationQueueLength,
  getCurrentSeparationMedia,
  resolvePythonBinary,
  computeDefaultCpuConfig,
  buildDemucsWorkerEnv,
  resolveDemucsTimeouts,
  detectDemucsStageUpdate,
  resolveSeparationPresetConfig,
  getDemucsModelPassCount,
  createDemucsProgressTracker,
  ensureCachedStemSfxRescued,
};

