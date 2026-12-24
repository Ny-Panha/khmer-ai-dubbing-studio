'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { v4: uuidv4 } = require('uuid');
const {
  uploadsDir,
  sanitizeProjectName,
  sanitizeEpisodeId,
  isSafeUploadPath,
} = require('../utils/pathUtils');
const {
  SUPPORTED_VOICES,
  getSupportedVoices,
  generateBatchSegmentsAudio,
  getTtsJobProgress,
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
} = require('./ttsService');
const { shouldSkipNonSpeechTts } = require('../utils/translationQuality');
const { createSynchronizedNarrationAudio } = require('./ffmpeg/ffmpegAudioMixAndDucking');
const { getMediaDuration } = require('./ffmpeg/ffmpegProbeAndFrames');
const { readPositiveIntEnv } = require('../middleware/voiceRateLimit');

const JOB_ID_RE = /^vj_[a-f0-9-]{8,64}$/i;
const CUE_ID_UNSAFE_RE = /[/\\?#%*:|"<>`\0]/;

const MALE_GENDER_ALIASES = new Set(['boy', 'male', 'm', 'ប្រុស', 'piseth']);
const FEMALE_GENDER_ALIASES = new Set(['girl', 'female', 'f', 'ស្រី', 'sreymom']);
const SUPPORTED_VOICE_MAP = new Map(SUPPORTED_VOICES.map((v) => [v.id.toLowerCase(), v]));
const ACTIVE_STATUSES = new Set(['queued', 'running']);
const TERMINAL_STATUSES = new Set(['completed', 'partial', 'failed', 'cancelled']);
const DEFAULT_SEQUENTIAL_GAP_SEC = 0.08;

function createHttpError(status, code, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  err.statusCode = status;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function getVoiceJobLimits(overrides = {}) {
  return {
    concurrency: overrides.concurrency ?? readPositiveIntEnv('VOICE_JOB_CONCURRENCY', 1, 1, 2),
    maxQueue: overrides.maxQueue ?? readPositiveIntEnv('VOICE_JOB_MAX_QUEUE', 10, 1, 100),
    maxCues: overrides.maxCues ?? readPositiveIntEnv('VOICE_JOB_MAX_CUES', 150, 1, 500),
    maxCueChars: overrides.maxCueChars ?? readPositiveIntEnv('VOICE_JOB_MAX_CUE_CHARS', 600, 50, 2000),
    maxTotalChars: overrides.maxTotalChars ?? readPositiveIntEnv('VOICE_JOB_MAX_TOTAL_CHARS', 25000, 100, 100000),
    ttlMs: overrides.ttlMs ?? readPositiveIntEnv('VOICE_JOB_TTL_MS', 30 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
    maxStored: overrides.maxStored ?? readPositiveIntEnv('VOICE_JOB_MAX_STORED', 40, 5, 200),
  };
}

function normalizeGenderAlias(rawGender) {
  if (rawGender === undefined || rawGender === null || String(rawGender).trim() === '') return null;
  const token = String(rawGender).trim().toLowerCase();
  if (MALE_GENDER_ALIASES.has(token)) return 'boy';
  if (FEMALE_GENDER_ALIASES.has(token)) return 'girl';
  return undefined;
}

function resolveCueVoice(cue, cueIndex) {
  const rawVoiceId = cue.voiceId ?? cue.khmerVoiceId ?? null;
  const rawGender = cue.gender ?? cue.voiceGender ?? cue.speakerGender ?? cue.voice ?? null;
  const parsedGender = normalizeGenderAlias(rawGender);
  if (parsedGender === undefined) {
    throw createHttpError(
      400,
      'INVALID_GENDER',
      `Cue #${cueIndex + 1} has invalid gender "${rawGender}". Allowed: boy, girl, male, female.`
    );
  }

  let resolvedVoice = null;
  if (rawVoiceId !== null && String(rawVoiceId).trim() !== '') {
    const matched = SUPPORTED_VOICE_MAP.get(String(rawVoiceId).trim().toLowerCase());
    if (!matched) {
      const allowed = SUPPORTED_VOICES.map((v) => v.id).join(', ');
      throw createHttpError(
        400,
        'INVALID_VOICE_ID',
        `Cue #${cueIndex + 1} has unsupported voiceId "${rawVoiceId}". Allowed: ${allowed}.`
      );
    }
    resolvedVoice = matched;
  }

  if (resolvedVoice && parsedGender) {
    const voiceGender = resolvedVoice.gender === 'female' ? 'girl' : 'boy';
    if (voiceGender !== parsedGender) {
      throw createHttpError(
        400,
        'VOICE_GENDER_MISMATCH',
        `Cue #${cueIndex + 1} gender "${parsedGender}" does not match voiceId "${resolvedVoice.id}" (${voiceGender}).`
      );
    }
  }

  if (resolvedVoice) {
    return {
      gender: resolvedVoice.gender === 'female' ? 'girl' : 'boy',
      speakerGender: resolvedVoice.speakerGender,
      voiceId: resolvedVoice.id,
    };
  }

  const finalGender = parsedGender || 'boy';
  const finalVoiceId = finalGender === 'girl' ? 'km-KH-SreymomNeural' : 'km-KH-PisethNeural';
  return {
    gender: finalGender,
    speakerGender: finalGender === 'girl' ? 'FEMALE' : 'MALE',
    voiceId: finalVoiceId,
  };
}

function sanitizeCueId(rawId, fallbackIndex) {
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
    return String(fallbackIndex + 1);
  }
  const str = String(rawId).trim();
  if (str.length > 64 || CUE_ID_UNSAFE_RE.test(str) || str === '.' || str === '..' || str.includes('..')) {
    throw createHttpError(400, 'INVALID_CUE_ID', `Cue #${fallbackIndex + 1} has invalid id "${str}".`);
  }
  return str;
}

function safeDownloadFilename(raw, fallback = 'audio') {
  const cleaned = String(raw || fallback)
    .replace(/[\r\n"\\/:*?<>|;\0]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 80);
  return cleaned || fallback;
}

function parseOptionalCueSpeed(rawSpeed, cueIndex) {
  if (rawSpeed === undefined || rawSpeed === null || String(rawSpeed).trim() === '') {
    return 1.0;
  }
  const lower = String(rawSpeed).trim().toLowerCase();
  if (lower === 'normal' || lower === 'default') return 1.0;
  const num = Number(rawSpeed);
  if (!Number.isFinite(num) || num < 0.5 || num > 2.0) {
    throw createHttpError(400, 'INVALID_SPEED', `Cue #${cueIndex + 1} speed must be between 0.5 and 2.0.`);
  }
  return Number(num.toFixed(2));
}

function parseOptionalTiming(cue, cueIndex) {
  const hasStart = cue.startSec !== undefined && cue.startSec !== null && cue.startSec !== '';
  const hasEnd = cue.endSec !== undefined && cue.endSec !== null && cue.endSec !== '';
  let startSec = null;
  let endSec = null;

  if (hasStart) {
    startSec = Number(cue.startSec);
    if (!Number.isFinite(startSec) || startSec < 0 || startSec > 86400) {
      throw createHttpError(400, 'INVALID_TIMING', `Cue #${cueIndex + 1} startSec must be a finite number between 0 and 86400.`);
    }
    startSec = Number(startSec.toFixed(3));
  }
  if (hasEnd) {
    endSec = Number(cue.endSec);
    if (!Number.isFinite(endSec) || endSec <= 0 || endSec > 86400) {
      throw createHttpError(400, 'INVALID_TIMING', `Cue #${cueIndex + 1} endSec must be a finite number between 0 and 86400.`);
    }
    endSec = Number(endSec.toFixed(3));
  }
  if (startSec !== null && endSec !== null && endSec <= startSec) {
    throw createHttpError(400, 'INVALID_TIMING', `Cue #${cueIndex + 1} endSec must be greater than startSec.`);
  }
  return { startSec, endSec };
}

function validateAndNormalizeVoiceJobInput(body, limits, idempotencyKeyHeader = '') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw createHttpError(400, 'INVALID_BODY', 'Request body must be a JSON object.');
  }

  const rawCues = Array.isArray(body.cues)
    ? body.cues
    : (Array.isArray(body.segments) ? body.segments : null);
  if (!rawCues || rawCues.length === 0) {
    throw createHttpError(400, 'MISSING_CUES', 'Request must include a non-empty "cues" array.');
  }
  if (rawCues.length > limits.maxCues) {
    throw createHttpError(
      400,
      'TOO_MANY_CUES',
      `Job exceeds maximum cue limit (${rawCues.length} > ${limits.maxCues}).`
    );
  }

  const seriesId = body.seriesId ? sanitizeProjectName(String(body.seriesId).slice(0, 80)) : 'jarvis_voice';
  const episodeId = body.episodeId ? sanitizeEpisodeId(String(body.episodeId).slice(0, 80)) : 'ep_1';
  const buildMaster = body.buildMaster !== false;
  const autoStretch = body.autoStretch === true;
  const rawMaxSpeed = Number(body.maxSpeed);
  const maxSpeed = Number.isFinite(rawMaxSpeed) && rawMaxSpeed >= 1.0
    ? Math.min(1.25, rawMaxSpeed)
    : 1.25;
  const rawGap = Number(body.gapSec);
  const gapSec = Number.isFinite(rawGap) && rawGap >= 0 && rawGap <= 5.0
    ? Number(rawGap.toFixed(3))
    : DEFAULT_SEQUENTIAL_GAP_SEC;

  const rawIdemKey = String(idempotencyKeyHeader || body.clientJobId || '').trim();
  if (rawIdemKey.length > 128) {
    throw createHttpError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key / clientJobId must be <= 128 characters.');
  }

  const seenIds = new Set();
  const cues = [];
  let totalChars = 0;
  let spokenCues = 0;
  let skippedCues = 0;

  for (let i = 0; i < rawCues.length; i += 1) {
    const rawCue = rawCues[i];
    if (!rawCue || typeof rawCue !== 'object' || Array.isArray(rawCue)) {
      throw createHttpError(400, 'INVALID_CUE', `Cue #${i + 1} must be an object.`);
    }

    const cueId = sanitizeCueId(rawCue.id ?? rawCue.cueId, i);
    if (seenIds.has(cueId)) {
      throw createHttpError(400, 'DUPLICATE_CUE_ID', `Duplicate cue id "${cueId}".`);
    }
    seenIds.add(cueId);

    const voice = resolveCueVoice(rawCue, i);
    const speed = parseOptionalCueSpeed(rawCue.speed, i);
    const { startSec, endSec } = parseOptionalTiming(rawCue, i);
    const deliveryType = rawCue.deliveryType === 'inner_thought' ? 'inner_thought' : 'out_loud';
    const rawText = rawCue.text ?? rawCue.khmerText ?? rawCue.khmer ?? rawCue.khmerTranslatedText ?? rawCue.textKh ?? '';
    if (typeof rawText !== 'string') {
      throw createHttpError(400, 'INVALID_CUE_TEXT', `Cue #${i + 1} text must be a string.`);
    }
    const text = rawText.trim();
    const explicitSkip = rawCue.skipTts === true || rawCue.skipTTS === true || rawCue.keepOriginal === true;
    const autoSkip = shouldSkipNonSpeechTts({
      ...rawCue,
      text,
      khmerText: text,
      khmer: text,
    });
    const isSkipped = explicitSkip || autoSkip;

    if (!isSkipped) {
      if (text.length > limits.maxCueChars) {
        throw createHttpError(
          400,
          'CUE_TEXT_TOO_LONG',
          `Cue #${i + 1} text exceeds max length (${text.length} > ${limits.maxCueChars} chars).`
        );
      }
      const cleaned = cleanTextForTts(text);
      if (!cleaned || isPlaceholderOrEmptyTtsText(text)) {
        throw createHttpError(
          400,
          'EMPTY_CUE_TEXT',
          `Cue #${i + 1} ("${cueId}") has empty or placeholder Khmer text. Set skipTts: true for non-speech cues.`
        );
      }
      totalChars += text.length;
      if (totalChars > limits.maxTotalChars) {
        throw createHttpError(
          400,
          'JOB_TEXT_TOO_LARGE',
          `Job total text exceeds limit (${totalChars} > ${limits.maxTotalChars} chars).`
        );
      }
      spokenCues += 1;
    } else {
      skippedCues += 1;
    }

    cues.push({
      id: cueId,
      index: i,
      text: isSkipped ? '' : text,
      gender: voice.gender,
      voiceGender: voice.gender === 'girl' ? 'female' : 'male',
      speakerGender: voice.speakerGender,
      voiceId: voice.voiceId,
      speed,
      startSec,
      endSec,
      deliveryType,
      skipTts: isSkipped,
      keepOriginal: isSkipped,
    });
  }

  const normalizedForHash = {
    seriesId,
    episodeId,
    buildMaster,
    autoStretch,
    maxSpeed,
    gapSec,
    cues: cues.map((c) => ({
      id: c.id,
      text: c.text,
      voiceId: c.voiceId,
      speed: c.speed,
      startSec: c.startSec,
      endSec: c.endSec,
      deliveryType: c.deliveryType,
      skipTts: c.skipTts,
    })),
  };
  const requestHash = crypto.createHash('sha256').update(JSON.stringify(normalizedForHash)).digest('hex');

  return {
    seriesId,
    episodeId,
    buildMaster,
    autoStretch,
    maxSpeed,
    gapSec,
    cues,
    spokenCues,
    skippedCues,
    totalChars,
    idempotencyKey: rawIdemKey || null,
    requestHash,
  };
}

function createVoiceJobService(deps = {}) {
  const jobsRoot = path.resolve(
    deps.jobsRoot || process.env.VOICE_JOBS_DIR || path.join(uploadsDir, '_voice_jobs')
  );
  const synthesizeBatch = deps.generateBatchSegmentsAudio || generateBatchSegmentsAudio;
  const buildMasterAudio = deps.createSynchronizedNarrationAudio || createSynchronizedNarrationAudio;
  const probeDuration = deps.getMediaDuration || getMediaDuration;
  const nowFn = deps.now || Date.now;
  const getLimits = () => getVoiceJobLimits(deps.limits);

  const jobs = new Map();
  const queue = [];
  const idempotencyIndex = new Map();
  let runningCount = 0;

  function ensureJobsRoot() {
    fs.mkdirSync(jobsRoot, { recursive: true });
  }

  function assertValidJobId(jobId) {
    const clean = String(jobId || '').trim();
    if (!JOB_ID_RE.test(clean)) {
      throw createHttpError(400, 'INVALID_JOB_ID', 'Invalid voice job ID format.');
    }
    return clean;
  }

  function getJobDir(jobId) {
    const dir = path.resolve(jobsRoot, jobId);
    if (!isSafeUploadPath(dir, jobsRoot)) {
      throw createHttpError(403, 'FORBIDDEN_PATH', 'Unsafe job directory path.');
    }
    return dir;
  }

  function getQueuePosition(jobId) {
    const idx = queue.indexOf(jobId);
    return idx >= 0 ? idx + 1 : 0;
  }

  function countActiveJobs() {
    let active = 0;
    for (const job of jobs.values()) {
      if (ACTIVE_STATUSES.has(job.status)) active += 1;
    }
    return active;
  }

  function removeJobDir(job) {
    if (!job?.jobDir) return;
    try {
      fs.rmSync(job.jobDir, { recursive: true, force: true });
    } catch (_) {}
  }

  function deleteJobRecord(jobId) {
    const job = jobs.get(jobId);
    if (!job) return false;
    jobs.delete(jobId);
    if (job.idempotencyKey && idempotencyIndex.get(job.idempotencyKey) === jobId) {
      idempotencyIndex.delete(job.idempotencyKey);
    }
    removeJobDir(job);
    return true;
  }

  function persistJobManifest(job) {
    try {
      if (!job?.jobDir || job._deleted) return;
      fs.mkdirSync(job.jobDir, { recursive: true });
      const manifestPath = path.join(job.jobDir, 'job.json');
      const tmpPath = `${manifestPath}.${process.pid}.${nowFn()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(serializeJob(job), null, 2), 'utf8');
      fs.renameSync(tmpPath, manifestPath);
    } catch (_) {}
  }

  function cleanupExpiredJobs() {
    const limits = getLimits();
    const now = nowFn();
    const finished = [];

    for (const job of Array.from(jobs.values())) {
      if (!TERMINAL_STATUSES.has(job.status)) continue;
      if (job.expiresAtMs && now >= job.expiresAtMs) {
        deleteJobRecord(job.jobId);
        continue;
      }
      finished.push(job);
    }

    if (finished.length > limits.maxStored) {
      finished.sort((a, b) => (a.completedAtMs || a.createdAtMs) - (b.completedAtMs || b.createdAtMs));
      const overflow = finished.length - limits.maxStored;
      for (let i = 0; i < overflow; i += 1) {
        deleteJobRecord(finished[i].jobId);
      }
    }
  }

  function serializeCue(job, cue) {
    const base = `/api/voice-jobs/${job.jobId}`;
    return {
      id: cue.id,
      index: cue.index,
      gender: cue.gender,
      voiceId: cue.voiceId,
      actualVoiceId: cue.actualVoiceId || null,
      status: cue.status,
      durationSec: cue.durationSec ?? 0,
      appliedSpeed: cue.appliedSpeed ?? cue.speed ?? 1.0,
      sizeBytes: cue.sizeBytes ?? 0,
      startSec: cue.startSec,
      endSec: cue.endSec,
      error: cue.error || null,
      downloadUrl: cue.status === 'ready' && cue.audioFileName
        ? `${base}/cues/${encodeURIComponent(cue.id)}`
        : null,
    };
  }

  function serializeJob(job) {
    const base = `/api/voice-jobs/${job.jobId}`;
    const total = job.cues.length;
    const liveProgress = job.status === 'running' ? getTtsJobProgress(job.jobId) : null;
    const completed = liveProgress && Number.isFinite(Number(liveProgress.completed))
      ? Math.min(total, Math.max(job.progress.completed, Math.floor(Number(liveProgress.completed))))
      : job.progress.completed;
    const percent = total > 0
      ? (TERMINAL_STATUSES.has(job.status) && job.status === 'completed'
        ? 100
        : Math.min(job.status === 'running' ? 99 : 100, Math.round((completed / total) * 100)))
      : 100;

    return {
      success: true,
      jobId: job.jobId,
      status: job.status,
      seriesId: job.seriesId,
      episodeId: job.episodeId,
      buildMaster: job.buildMaster,
      queuePosition: job.status === 'queued' ? getQueuePosition(job.jobId) : 0,
      progress: {
        completed,
        total,
        spokenTotal: job.spokenCues,
        succeeded: job.progress.succeeded,
        failed: job.progress.failed,
        skipped: job.progress.skipped,
        percent,
      },
      error: job.error || null,
      createdAt: new Date(job.createdAtMs).toISOString(),
      startedAt: job.startedAtMs ? new Date(job.startedAtMs).toISOString() : null,
      completedAt: job.completedAtMs ? new Date(job.completedAtMs).toISOString() : null,
      expiresAt: job.expiresAtMs ? new Date(job.expiresAtMs).toISOString() : null,
      master: {
        ready: Boolean(job.master?.ready),
        fileName: job.master?.fileName || null,
        contentType: job.master?.ready ? 'audio/mpeg' : null,
        sizeBytes: job.master?.sizeBytes || 0,
        durationSec: job.master?.durationSec || 0,
        error: job.master?.error || null,
        downloadUrl: job.master?.ready ? `${base}/download` : null,
      },
      pollUrl: base,
      downloadUrl: `${base}/download`,
      manifestDownloadUrl: `${base}/download?format=manifest`,
      cues: job.cues.map((c) => serializeCue(job, c)),
    };
  }

  function serializeJobSummary(job) {
    return {
      jobId: job.jobId,
      status: job.status,
      seriesId: job.seriesId,
      episodeId: job.episodeId,
      queuePosition: job.status === 'queued' ? getQueuePosition(job.jobId) : 0,
      totalCues: job.cues.length,
      spokenCues: job.spokenCues,
      succeeded: job.progress.succeeded,
      failed: job.progress.failed,
      skipped: job.progress.skipped,
      masterReady: Boolean(job.master?.ready),
      createdAt: new Date(job.createdAtMs).toISOString(),
      completedAt: job.completedAtMs ? new Date(job.completedAtMs).toISOString() : null,
    };
  }

  function buildMasterSegments(job) {
    let seqCursor = 0;
    const allHaveStart = job.cues
      .filter((c) => c.status === 'ready' && c.audioPath)
      .every((c) => typeof c.startSec === 'number' && Number.isFinite(c.startSec));

    const segments = [];
    for (const cue of job.cues) {
      if (cue.status !== 'ready' || !cue.audioPath || !fs.existsSync(cue.audioPath)) continue;
      const measuredDur = cue.durationSec > 0 ? cue.durationSec : 1.0;
      const startSec = allHaveStart ? cue.startSec : Number(seqCursor.toFixed(3));
      const endSec = allHaveStart && typeof cue.endSec === 'number' && cue.endSec > startSec
        ? cue.endSec
        : Number((startSec + measuredDur).toFixed(3));
      seqCursor = endSec + job.gapSec;

      segments.push({
        id: cue.id,
        audioPath: cue.audioPath,
        startSec,
        audioStartSec: startSec,
        endSec,
        audioEndSec: endSec,
        audioDurationSec: measuredDur,
        finalAudioDuration: measuredDur,
        audioFileDurationSec: measuredDur,
        audioOffset: 0,
        speed: 1.0,
        appliedSpeed: 1.0,
        audioFileSpeed: 1.0,
        deliveryType: cue.deliveryType,
        audioEffect: cue.deliveryType === 'inner_thought' ? 'inner_thought_reverb' : 'none',
      });
    }
    return segments;
  }

  async function executeJob(job) {
    if (job.status === 'cancelled' || job.abortController.signal.aborted) {
      job.status = 'cancelled';
      job.completedAtMs = nowFn();
      job.expiresAtMs = job.completedAtMs + getLimits().ttlMs;
      persistJobManifest(job);
      return;
    }

    job.status = 'running';
    job.startedAtMs = nowFn();
    persistJobManifest(job);

    const audioDir = path.join(job.jobDir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });

    try {
      const batchInput = job.cues.map((c) => ({
        id: c.id,
        index: c.index + 1,
        text: c.text,
        khmer: c.text,
        khmerText: c.text,
        khmerTranslatedText: c.text,
        gender: c.voiceGender,
        voiceGender: c.voiceGender,
        speakerGender: c.speakerGender,
        voiceId: c.voiceId,
        khmerVoiceId: c.voiceId,
        voiceOverride: c.voiceId,
        speed: c.speed,
        userCustomSpeed: c.speed !== 1.0,
        startSec: c.startSec ?? undefined,
        endSec: c.endSec ?? undefined,
        deliveryType: c.deliveryType,
        skipTts: c.skipTts,
        keepOriginal: c.keepOriginal,
        episodeId: job.episodeId,
        seriesId: job.seriesId,
      }));

      const generated = await synthesizeBatch(batchInput, audioDir, {
        jobKey: job.jobId,
        seriesId: job.seriesId,
        episodeId: job.episodeId,
        signal: job.abortController.signal,
        honorResolvedVoice: true,
        autoStretch: job.autoStretch,
        maxSpeed: job.maxSpeed,
        deferProgressCompletion: true,
        bypassPhraseCache: false,
        sharedCacheDir: false,
        concurrency: readPositiveIntEnv('TTS_CONCURRENCY', 2, 1, 3),
      });

      if (job.abortController.signal.aborted || job.status === 'cancelled') {
        job.status = 'cancelled';
        job.completedAtMs = nowFn();
        job.expiresAtMs = job.completedAtMs + getLimits().ttlMs;
        persistJobManifest(job);
        return;
      }

      let succeeded = 0;
      let failed = 0;
      let skipped = 0;

      for (let i = 0; i < job.cues.length; i += 1) {
        const cue = job.cues[i];
        const result = Array.isArray(generated) ? generated[i] : null;
        if (cue.skipTts || result?.ttsStatus === 'skipped_non_speech') {
          cue.status = 'skipped';
          cue.error = null;
          skipped += 1;
          continue;
        }
        const reportedVoice = result?.actualVoiceId || result?.voiceId || null;
        const voiceMatches = !reportedVoice || reportedVoice === cue.voiceId;
        const audioPath = result?.audioPath ? path.resolve(result.audioPath) : null;
        const fileSafe = Boolean(audioPath && isSafeUploadPath(audioPath, audioDir) && fs.existsSync(audioPath));
        const sizeBytes = fileSafe ? fs.statSync(audioPath).size : 0;

        if (!result || result._failed || result.voiceMismatch || result.ttsStatus === 'error' || !voiceMatches || !fileSafe || sizeBytes < 250) {
          cue.status = 'failed';
          cue.error = !voiceMatches
            ? `Voice mismatch: expected ${cue.voiceId}, got ${reportedVoice}`
            : (result?.error || 'TTS synthesis failed for cue');
          failed += 1;
          continue;
        }

        const measuredDur = Number(result.finalAudioDuration || result.audioDurationSec || result.audioDuration || 0);
        cue.status = 'ready';
        cue.actualVoiceId = reportedVoice || cue.voiceId;
        cue.audioPath = audioPath;
        cue.audioFileName = path.basename(audioPath);
        cue.durationSec = measuredDur > 0 ? Number(measuredDur.toFixed(3)) : Number((await probeDuration(audioPath)) || 0);
        cue.appliedSpeed = Number(result.appliedSpeed || cue.speed || 1.0);
        cue.sizeBytes = sizeBytes;
        cue.error = null;
        succeeded += 1;
      }

      job.progress = {
        completed: job.cues.length,
        succeeded,
        failed,
        skipped,
      };

      if (job.buildMaster && succeeded > 0) {
        const masterSegments = buildMasterSegments(job);
        if (masterSegments.length > 0) {
          const masterPath = path.join(audioDir, 'master.mp3');
          try {
            await buildMasterAudio(masterSegments, masterPath, {});
            if (fs.existsSync(masterPath) && fs.statSync(masterPath).size >= 250) {
              const masterDur = Number((await probeDuration(masterPath)) || 0);
              job.master = {
                ready: true,
                fileName: 'master.mp3',
                audioPath: masterPath,
                sizeBytes: fs.statSync(masterPath).size,
                durationSec: masterDur > 0 ? Number(masterDur.toFixed(3)) : 0,
                error: null,
              };
            } else {
              job.master = { ready: false, fileName: null, audioPath: null, sizeBytes: 0, durationSec: 0, error: 'Master audio file was empty.' };
            }
          } catch (masterErr) {
            job.master = {
              ready: false,
              fileName: null,
              audioPath: null,
              sizeBytes: 0,
              durationSec: 0,
              error: `Master merge failed: ${masterErr?.message || masterErr}`,
            };
          }
        }
      }

      if (job.spokenCues === 0) {
        job.status = 'completed';
      } else if (succeeded === 0) {
        job.status = 'failed';
        job.error = 'All spoken cues failed to synthesize.';
      } else if (failed > 0 || (job.buildMaster && !job.master?.ready)) {
        job.status = 'partial';
        job.error = failed > 0
          ? `${failed} cue(s) failed during synthesis.`
          : (job.master?.error || 'Master audio merge failed.');
      } else {
        job.status = 'completed';
        job.error = null;
      }
    } catch (err) {
      if (job.abortController.signal.aborted || err?.code === 'TTS_CANCELLED' || err?.name === 'AbortError') {
        job.status = 'cancelled';
        job.error = 'Job cancelled by client.';
      } else {
        job.status = 'failed';
        job.error = String(err?.message || 'Voice job failed');
      }
    } finally {
      job.completedAtMs = nowFn();
      job.expiresAtMs = job.completedAtMs + getLimits().ttlMs;
      persistJobManifest(job);
      cleanupExpiredJobs();
    }
  }

  function pumpQueue() {
    const { concurrency } = getLimits();
    while (runningCount < concurrency && queue.length > 0) {
      const nextJobId = queue.shift();
      const job = jobs.get(nextJobId);
      if (!job || job.status !== 'queued') continue;
      runningCount += 1;
      executeJob(job)
        .catch(() => {})
        .finally(() => {
          runningCount = Math.max(0, runningCount - 1);
          setImmediate(pumpQueue);
        });
    }
  }

  function submitJob(body, { idempotencyKey = '' } = {}) {
    ensureJobsRoot();
    cleanupExpiredJobs();
    const limits = getLimits();
    const normalized = validateAndNormalizeVoiceJobInput(body, limits, idempotencyKey);

    if (normalized.idempotencyKey) {
      const existingId = idempotencyIndex.get(normalized.idempotencyKey);
      if (existingId) {
        const existingJob = jobs.get(existingId);
        if (existingJob) {
          if (existingJob.requestHash !== normalized.requestHash) {
            throw createHttpError(
              422,
              'IDEMPOTENCY_KEY_REUSED',
              'Idempotency-Key / clientJobId was already used with a different payload.'
            );
          }
          return {
            reused: true,
            job: serializeJob(existingJob),
          };
        }
        idempotencyIndex.delete(normalized.idempotencyKey);
      }
    }

    const activeCount = countActiveJobs();
    if (activeCount >= limits.maxQueue) {
      throw createHttpError(
        429,
        'VOICE_QUEUE_FULL',
        `Voice job queue is full (${activeCount}/${limits.maxQueue}). Retry shortly.`,
        { retryAfterSec: 5 }
      );
    }

    const jobId = `vj_${uuidv4()}`;
    const jobDir = getJobDir(jobId);
    fs.mkdirSync(path.join(jobDir, 'audio'), { recursive: true });

    const createdAtMs = nowFn();
    const job = {
      jobId,
      jobDir,
      seriesId: normalized.seriesId,
      episodeId: normalized.episodeId,
      buildMaster: normalized.buildMaster,
      autoStretch: normalized.autoStretch,
      maxSpeed: normalized.maxSpeed,
      gapSec: normalized.gapSec,
      spokenCues: normalized.spokenCues,
      skippedCues: normalized.skippedCues,
      idempotencyKey: normalized.idempotencyKey,
      requestHash: normalized.requestHash,
      status: 'queued',
      error: null,
      createdAtMs,
      startedAtMs: null,
      completedAtMs: null,
      expiresAtMs: null,
      abortController: new AbortController(),
      progress: {
        completed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      },
      master: {
        ready: false,
        fileName: null,
        audioPath: null,
        sizeBytes: 0,
        durationSec: 0,
        error: null,
      },
      cues: normalized.cues.map((c) => ({
        ...c,
        status: c.skipTts ? 'skipped' : 'pending',
        actualVoiceId: null,
        audioPath: null,
        audioFileName: null,
        durationSec: 0,
        appliedSpeed: c.speed,
        sizeBytes: 0,
        error: null,
      })),
    };

    jobs.set(jobId, job);
    if (job.idempotencyKey) {
      idempotencyIndex.set(job.idempotencyKey, jobId);
    }
    queue.push(jobId);
    persistJobManifest(job);
    setImmediate(pumpQueue);

    return {
      reused: false,
      job: serializeJob(job),
    };
  }

  function getJob(jobId) {
    cleanupExpiredJobs();
    const cleanId = assertValidJobId(jobId);
    const job = jobs.get(cleanId);
    if (!job) return null;
    return serializeJob(job);
  }

  function listJobs() {
    cleanupExpiredJobs();
    const limits = getLimits();
    const all = Array.from(jobs.values())
      .sort((a, b) => b.createdAtMs - a.createdAtMs)
      .slice(0, limits.maxStored)
      .map(serializeJobSummary);
    return {
      queue: {
        running: runningCount,
        queued: queue.length,
        active: countActiveJobs(),
        concurrency: limits.concurrency,
        maxQueue: limits.maxQueue,
        maxCues: limits.maxCues,
        maxCueChars: limits.maxCueChars,
        maxTotalChars: limits.maxTotalChars,
        ttlMs: limits.ttlMs,
      },
      jobs: all,
    };
  }

  function resolveMasterDownload(jobId) {
    cleanupExpiredJobs();
    const cleanId = assertValidJobId(jobId);
    const job = jobs.get(cleanId);
    if (!job) {
      throw createHttpError(404, 'JOB_NOT_FOUND', 'Voice job not found or expired.');
    }
    if (ACTIVE_STATUSES.has(job.status)) {
      throw createHttpError(409, 'JOB_NOT_READY', 'Voice job is still processing. Poll until finished.', {
        retryAfterSec: 2,
      });
    }
    const audioDir = path.join(job.jobDir, 'audio');
    const masterPath = job.master?.audioPath ? path.resolve(job.master.audioPath) : null;
    if (!job.master?.ready || !masterPath || !isSafeUploadPath(masterPath, audioDir) || !fs.existsSync(masterPath)) {
      throw createHttpError(
        404,
        'MASTER_NOT_AVAILABLE',
        'Master narration audio is not available for this job. Use cue downloads or ?format=manifest.'
      );
    }
    return {
      filePath: masterPath,
      fileName: `${safeDownloadFilename(job.episodeId, 'ep')}_voice_master.mp3`,
      contentType: 'audio/mpeg',
    };
  }

  function resolveCueDownload(jobId, cueId) {
    cleanupExpiredJobs();
    const cleanId = assertValidJobId(jobId);
    const job = jobs.get(cleanId);
    if (!job) {
      throw createHttpError(404, 'JOB_NOT_FOUND', 'Voice job not found or expired.');
    }
    const cue = job.cues.find((c) => String(c.id) === String(cueId));
    if (!cue) {
      throw createHttpError(404, 'CUE_NOT_FOUND', `Cue "${cueId}" not found in job ${cleanId}.`);
    }
    if (cue.status === 'pending') {
      throw createHttpError(409, 'CUE_NOT_READY', 'Cue audio is not ready yet.', { retryAfterSec: 2 });
    }
    const audioDir = path.join(job.jobDir, 'audio');
    const cuePath = cue.audioPath ? path.resolve(cue.audioPath) : null;
    if (cue.status !== 'ready' || !cuePath || !isSafeUploadPath(cuePath, audioDir) || !fs.existsSync(cuePath)) {
      throw createHttpError(404, 'CUE_AUDIO_NOT_AVAILABLE', `Audio file for cue "${cueId}" is not available.`);
    }
    return {
      filePath: cuePath,
      fileName: `${safeDownloadFilename(job.episodeId, 'ep')}_cue_${safeDownloadFilename(cue.id, '1')}_${cue.gender}.mp3`,
      contentType: 'audio/mpeg',
    };
  }

  function cancelOrDeleteJob(jobId) {
    const cleanId = assertValidJobId(jobId);
    const job = jobs.get(cleanId);
    if (!job) return null;

    if (job.status === 'queued') {
      const qIdx = queue.indexOf(cleanId);
      if (qIdx >= 0) queue.splice(qIdx, 1);
      job.status = 'cancelled';
      job.error = 'Job cancelled by client.';
      job.completedAtMs = nowFn();
      job.expiresAtMs = job.completedAtMs + getLimits().ttlMs;
      job.abortController.abort();
      persistJobManifest(job);
      return { action: 'cancelled', job: serializeJob(job) };
    }

    if (job.status === 'running') {
      job.status = 'cancelled';
      job.error = 'Job cancelled by client.';
      job.abortController.abort();
      persistJobManifest(job);
      return { action: 'cancelling', job: serializeJob(job) };
    }

    job._deleted = true;
    deleteJobRecord(cleanId);
    return { action: 'deleted', jobId: cleanId };
  }

  function getVoicesCatalog() {
    const base = getSupportedVoices();
    return {
      ...base,
      genderMap: {
        boy: 'km-KH-PisethNeural',
        male: 'km-KH-PisethNeural',
        girl: 'km-KH-SreymomNeural',
        female: 'km-KH-SreymomNeural',
      },
    };
  }

  const cleanupTimer = setInterval(cleanupExpiredJobs, 5 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  function shutdown() {
    clearInterval(cleanupTimer);
    queue.length = 0;
    for (const job of jobs.values()) {
      if (ACTIVE_STATUSES.has(job.status)) {
        job.abortController.abort();
      }
    }
  }

  return {
    jobsRoot,
    getLimits,
    getVoicesCatalog,
    submitJob,
    getJob,
    listJobs,
    resolveMasterDownload,
    resolveCueDownload,
    cancelOrDeleteJob,
    cleanupExpiredJobs,
    shutdown,
  };
}

const defaultVoiceJobService = createVoiceJobService();

module.exports = {
  createVoiceJobService,
  defaultVoiceJobService,
  validateAndNormalizeVoiceJobInput,
  resolveCueVoice,
  getVoiceJobLimits,
  safeDownloadFilename,
};
