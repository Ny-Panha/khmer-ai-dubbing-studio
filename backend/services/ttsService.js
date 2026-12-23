const fs = require("fs");
const path = require("path");
const os = require("os");
const https = require("https");
const { spawnSync } = require("child_process");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");
const crypto = require("crypto");
const { createTtsQueue, getConfiguredTtsConcurrency } = require("./ttsQueue");
const {
  CANONICAL_VOICE_BANK_RATE,
  CANONICAL_VOICE_BANK_PITCH,
  normalizeVoiceBankPitch,
  resolveConfiguredDirectory,
  getCachedPhrase,
  hasCachedPhraseSync,
  copyCachedPhraseToTarget,
  saveCachedPhrase,
} = require("./ttsPhraseCache");
const { runPythonEdgeTts } = require("./pythonEdgeTts");
const { createTtsTempWorkspace } = require("../utils/uploadWorkspace");
const {
  autoStretchTtsAudio,
  applyExactAudioSpeed,
  trimTtsSilence,
  getMediaDuration,
  applyInnerThoughtAudioEffect,
  DEFAULT_AUTO_STRETCH_MAX_SPEED,
  HARD_MAX_AUTO_STRETCH_SPEED,
  DEFAULT_LEAD_IN_CUSHION_SEC,
  DEFAULT_LEAD_OUT_CUSHION_SEC,
} = require("./ffmpegService");
const { parseTimeToSec } = require("../models/timestampUtils");
const { resolveInnerThoughtEffectConfig } = require("../models/segmentModel");
const { detectSpeakerGender, reconcileCharacterVoices } = require("../models/speakerRegistry");
const { shouldSkipNonSpeechTts, validateKhmerAcknowledgment, alignAcknowledgmentGenderToSegment, getSegmentChineseText } = require("../utils/translationQuality");
const { extractLeadingGenderTag } = require("../utils/subtitleParser");
const { stripPinyinDiacritics } = require("../utils/pinyinSpeakerUtils");
const { emitStepProgress } = require("../utils/stepProgressEvents");
const { parseMp3DurationFast } = require("../utils/mp3Duration");
const { uploadsDir: GLOBAL_UPLOADS_DIR } = require("../utils/pathUtils");

function markNonSpeechSkipped(segment) {
  return {
    ...segment,
    textKh: '',
    khmerTranslatedText: '',
    khmerText: '',
    khmer: '',
    skipTts: true,
    skipTTS: true,
    keepOriginal: true,
    translationStatus: 'skipped_non_speech',
    ttsStatus: 'skipped_non_speech',
    status: 'skipped_non_speech',
    audioUrl: null,
    audioPath: null,
    audioFile: null,
    audioFileName: null,
    rawAudioPath: null,
    rawAudioFile: null,
    previousAudioUrl: null,
    previousAudioPath: null,
    previousAudioFile: null,
    actualVoiceId: null,
    rawVoiceId: null,
    audioSignature: null,
    audioGenerated: false,
    audioOutdated: false,
    audioFileMissing: false,
    audioDuration: 0,
    audioDurationSec: 0,
    error: null,
    _failed: false,
    _wasNewlySynthesized: false,
  };
}

/**
 * Check if a TTS error is transient (temporary network/rate-limit issue)
 * vs permanent/fatal (bad request, invalid parameters, missing credentials)
 */
function isTransientTtsError(err) {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  const code = String(err.code || "").toUpperCase();
  const status = Number(err.statusCode || err.status || 0);

  // 429 Too Many Requests, 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  if (msg.includes("429") || msg.includes("too many requests") || msg.includes("rate limit")) return true;
  if (msg.includes("502") || msg.includes("503") || msg.includes("504")) return true;

  // Network, Socket, DNS, and Connection drops
  if (["ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EPIPE", "TTS_EMPTY_STREAM", "TTS_TIMEOUT"].includes(code)) return true;
  if (
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up") ||
    msg.includes("socket closed") ||
    msg.includes("timeout") ||
    msg.includes("network") ||
    msg.includes("stream error") ||
    msg.includes("disconnected") ||
    msg.includes("connection reset") ||
    msg.includes("connection closed before audio") ||
    msg.includes("close code 1006") ||
    msg.includes("(1006)")
  ) {
    return true;
  }

  return false;
}

/**
 * Pick transient error from an attempt's layer failures so optional CLI absence (ENOENT)
 * never masks an upstream transient error (e.g. HTTP 429/503/504/timeout).
 */
function pickAttemptRetryError(attemptErrors = []) {
  const valid = (attemptErrors || []).filter(Boolean);
  const transient = valid.find((err) => isTransientTtsError(err));
  if (transient) return transient;
  return valid.find((err) => err.code !== "ENOENT") || valid[valid.length - 1] || null;
}

/**
 * Exponential backoff with random jitter to prevent thundering herd on Edge TTS
 */
function sleepWithJitter(attempt, baseMs = 600) {
  const exp = Math.min(attempt, 4);
  const delay = Math.round(baseMs * Math.pow(2, exp));
  const jitter = Math.floor(Math.random() * 400); // 0-400ms jitter
  return new Promise((resolve) => setTimeout(resolve, delay + jitter));
}

/**
 * Validate that a generated TTS audio file exists, has sufficient byte size,
 * and has a valid duration from MP3 frames or the ffprobe fallback.
 */
async function validateTtsAudioFile(filePath, timing = null) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`TTS audio file does not exist: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 250) {
    throw new Error(`TTS audio file is too small (${stat.size} bytes < 250 bytes): ${filePath}`);
  }
  const fastDuration = parseMp3DurationFast(filePath);
  let duration = fastDuration;
  if (fastDuration === null || fastDuration < 0.10) {
    const probeStart = Date.now();
    duration = await getMediaDuration(filePath);
    if (timing) timing.ffprobeMs += Date.now() - probeStart;
  }
  if (!duration || duration < 0.10) {
    throw new Error(`TTS audio duration is invalid or too short (${duration || 0}s < 0.10s): ${filePath}`);
  }
  return { size: stat.size, duration };
}

/**
 * Compute unique content signature for segment speech synthesis (Smart TTS Cache v2)
 * Based on normalized spoken Khmer text, voice ID, and pitch.
 * Speed/rate is intentionally excluded so changing playback speed never triggers TTS re-generation.
 */
function computeSegmentAudioSignature(text, voiceId, _speed = 'normal', pitch = 0) {
  const clean = cleanTextForTts(text || '');
  const pitchStr = String(pitch ?? 0);
  const voiceStr = String(voiceId || 'km-KH-PisethNeural');
  return crypto.createHash('sha256')
    .update(`${clean}__${voiceStr}__base1x__${pitchStr}`)
    .digest('hex')
    .substring(0, 16);
}

/**
 * Shared Content-Hash TTS Cache (Cross-Segment & Cross-Episode)
 * Stores provenance-verified, already-trimmed 1.0x speech keyed by sha256(text + voiceId + pitch + rate)
 * so repeated phrases ("បាទ", "ចាស", "អត់ទេ", etc.) hit 0ms and skip both Edge TTS and FFmpeg trim.
 */
function computeSharedTrimmedCacheHash(text, voiceId, pitch = "+0Hz", rate = "+0%") {
  const clean = cleanTextForTts(text || "");
  return crypto
    .createHash("sha256")
    .update(`${clean}__${String(voiceId || "km-KH-PisethNeural")}__${String(pitch || "+0Hz")}__${String(rate || "+0%")}__trimmed_v1`)
    .digest("hex")
    .slice(0, 24);
}

function resolveSharedTtsCacheDir(episodeUploadsDir, options = {}) {
  if (options.sharedCacheDir === false || options.sharedCacheDir === null) return null;
  if (typeof options.sharedCacheDir === "string" && options.sharedCacheDir.trim()) {
    return path.resolve(options.sharedCacheDir.trim());
  }
  const resolvedEp = path.resolve(episodeUploadsDir || GLOBAL_UPLOADS_DIR);
  const resolvedGlobal = path.resolve(GLOBAL_UPLOADS_DIR);
  const normEp = process.platform === "win32" ? resolvedEp.toLowerCase() : resolvedEp;
  const normGlobal = process.platform === "win32" ? resolvedGlobal.toLowerCase() : resolvedGlobal;
  if (normEp === normGlobal || normEp.startsWith(normGlobal + path.sep)) {
    return path.join(resolvedGlobal, "_tts_shared_cache");
  }
  return path.join(resolvedEp, "_tts_shared_cache");
}

function getSharedTrimmedCachePath(sharedCacheDir, text, voiceId, pitch = "+0Hz", rate = "+0%") {
  if (!sharedCacheDir) return null;
  const hash = computeSharedTrimmedCacheHash(text, voiceId, pitch, rate);
  return path.join(sharedCacheDir, `${String(voiceId || "km-KH-PisethNeural")}_${hash}.mp3`);
}

function readSharedTrimmedTtsCache({ text, voiceId, pitch = "+0Hz", rate = "+0%", sharedCacheDir }) {
  const targetPath = getSharedTrimmedCachePath(sharedCacheDir, text, voiceId, pitch, rate);
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { hit: false, filePath: null, meta: null };
  }
  const expected = {
    voiceId,
    textHash: computeTextSha256(text || ""),
    pitch: String(pitch || "+0Hz"),
    rate: String(rate || "+0%"),
    originalSpeed: 1.0,
    speedCacheMode: "raw",
    deliveryType: "out_loud",
    effectConfigKey: "clean",
  };
  const check = verifyAudioFileProvenance(targetPath, expected, { uploadsDir: sharedCacheDir });
  if (!check.valid) {
    invalidateContaminatedCacheFile(targetPath, `shared_cache:${check.reason}`);
    return { hit: false, filePath: null, meta: null };
  }
  return { hit: true, filePath: targetPath, meta: check.meta };
}

function writeSharedTrimmedTtsCache({
  sourcePath,
  text,
  voiceId,
  actualVoiceId,
  pitch = "+0Hz",
  rate = "+0%",
  audioDurationSec = null,
  sharedCacheDir,
}) {
  if (!sharedCacheDir || !sourcePath || !fs.existsSync(sourcePath)) return null;
  if (actualVoiceId && actualVoiceId !== voiceId) return null;
  try {
    const stat = fs.statSync(sourcePath);
    if (!stat || stat.size < 250) return null;
    if (!fs.existsSync(sharedCacheDir)) {
      fs.mkdirSync(sharedCacheDir, { recursive: true });
    }
    const targetPath = getSharedTrimmedCachePath(sharedCacheDir, text, voiceId, pitch, rate);
    const tmpAudio = `${targetPath}.tmp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    fs.copyFileSync(sourcePath, tmpAudio);
    atomicCommitFile(tmpAudio, targetPath);
    writeAudioProvenance(targetPath, {
      voiceId,
      actualVoiceId: actualVoiceId || voiceId,
      rawVoiceId: actualVoiceId || voiceId,
      text,
      textHash: computeTextSha256(text || ""),
      pitch: String(pitch || "+0Hz"),
      rate: String(rate || "+0%"),
      originalSpeed: 1.0,
      appliedSpeed: 1.0,
      speedCacheMode: "raw",
      deliveryType: "out_loud",
      audioEffect: "none",
      effectConfigKey: "clean",
      audioDurationSec: typeof audioDurationSec === "number" && audioDurationSec > 0 ? audioDurationSec : null,
    });
    return targetPath;
  } catch (_) {
    return null;
  }
}

const VOICE_BANK_MIRROR_CONCURRENCY = 4;
const PENDING_MIRRORS_FILENAME = ".pending-mirrors.json";
const pendingVoiceBankMirrors = new Map();
const voiceBankMirrorQueue = [];
let voiceBankMirrorActiveCount = 0;
let voiceBankMirrorWakeTimer = null;
let activeInteractiveSegmentRequests = 0;
const pendingMirrorPersistTimers = new Map();

function getOppositeVoiceId(voiceId) {
  if (voiceId === "km-KH-PisethNeural") return "km-KH-SreymomNeural";
  if (voiceId === "km-KH-SreymomNeural") return "km-KH-PisethNeural";
  return null;
}

function getPendingMirrorsFilePath(bankDir) {
  const dir = resolveConfiguredDirectory(bankDir ? { bankDir } : {});
  return path.join(dir, PENDING_MIRRORS_FILENAME);
}

function shouldPersistPendingMirrors(options = {}) {
  if (options.persistPending === false) return false;
  if (options.voiceBankDir) return true;
  return !(process.env.NODE_ENV === "test" || process.env.NODE_TEST_CONTEXT);
}

async function flushPendingMirrorsToDisk(bankDir = null) {
  const targetDir = resolveConfiguredDirectory(bankDir ? { bankDir } : {});
  const filePath = path.join(targetDir, PENDING_MIRRORS_FILENAME);
  const items = [];
  for (const job of pendingVoiceBankMirrors.values()) {
    const jobDir = resolveConfiguredDirectory(job.options?.voiceBankDir ? { bankDir: job.options.voiceBankDir } : {});
    if (jobDir !== targetDir) continue;
    items.push({
      text: job.text,
      sourceVoiceId: job.sourceVoiceId,
      oppositeVoice: job.oppositeVoice,
      rate: job.rate,
      pitch: job.pitch,
    });
  }
  try {
    await fs.promises.mkdir(targetDir, { recursive: true });
    if (items.length === 0) {
      await fs.promises.unlink(filePath).catch((err) => {
        if (err.code !== "ENOENT") throw err;
      });
      return;
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify({ updatedAt: new Date().toISOString(), items }, null, 2), "utf8");
    await fs.promises.rename(tmpPath, filePath);
  } catch (error) {
    console.warn(`[VoiceBank] Could not persist pending mirrors: ${error.message}`);
  }
}

function schedulePersistPendingMirrors(options = {}) {
  if (!shouldPersistPendingMirrors(options)) return;
  const targetDir = resolveConfiguredDirectory(options.voiceBankDir ? { bankDir: options.voiceBankDir } : {});
  if (pendingMirrorPersistTimers.has(targetDir)) return;
  const timer = setTimeout(() => {
    pendingMirrorPersistTimers.delete(targetDir);
    flushPendingMirrorsToDisk(targetDir).catch(() => {});
  }, 150);
  if (typeof timer.unref === "function") timer.unref();
  pendingMirrorPersistTimers.set(targetDir, timer);
}

async function resumePersistedVoiceBankMirrors({ bankDir = null } = {}) {
  const filePath = getPendingMirrorsFilePath(bankDir);
  let parsed = null;
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error.code === "ENOENT") return { resumed: 0, skipped: 0 };
    console.warn(`[VoiceBank] Could not read persisted mirrors: ${error.message}`);
    return { resumed: 0, skipped: 0 };
  }
  const items = Array.isArray(parsed?.items) ? parsed.items : [];
  let resumed = 0;
  let skipped = 0;
  const bankOptions = bankDir ? { bankDir } : {};
  for (const item of items) {
    if (!item?.text || !item?.oppositeVoice) continue;
    const sourceVoiceId = item.sourceVoiceId || getOppositeVoiceId(item.oppositeVoice);
    if (!sourceVoiceId) continue;
    const canonicalPitch = normalizeVoiceBankPitch(item.pitch);
    const alreadyCached = await getCachedPhrase(item.text, item.oppositeVoice, CANONICAL_VOICE_BANK_RATE, canonicalPitch, bankOptions);
    if (alreadyCached) {
      skipped += 1;
      continue;
    }
    resumed += 1;
    queueVoiceBankMirror(item.text, sourceVoiceId, canonicalPitch, {
      ...(bankDir ? { voiceBankDir: bankDir } : {}),
    }).catch((err) => {
      console.warn(`[VoiceBank] resumed mirror failed (${item.oppositeVoice}): ${err.message}`);
    });
  }
  if (resumed > 0) {
    console.log(`[VoiceBank] ♻️ Resumed ${resumed} persisted mirror(s) across ${VOICE_BANK_MIRROR_CONCURRENCY} parallel workers (skipped ${skipped} already cached)`);
  } else if (items.length > 0) {
    await flushPendingMirrorsToDisk(bankDir);
  }
  return { resumed, skipped };
}

async function synthesizeVoiceBankMirror({ text, oppositeVoice, pitch, mirrorKey, options }) {
  const bankOptions = options.voiceBankDir ? { bankDir: options.voiceBankDir } : {};
  const canonicalRate = CANONICAL_VOICE_BANK_RATE;
  const canonicalPitch = normalizeVoiceBankPitch(pitch);
  if (await getCachedPhrase(text, oppositeVoice, canonicalRate, canonicalPitch, bankOptions)) return null;
  const tempPath = path.join(os.tmpdir(), `tts_voice_bank_mirror_${mirrorKey}_${process.pid}.mp3`);
  try {
    await synthesizeWithEdgeNeural(text, oppositeVoice, tempPath, canonicalRate, canonicalPitch, {
      batch: true,
      interactive: false,
    });
    await trimTtsSilence(tempPath, {
      leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC,
      leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC,
      microFadeMs: 8,
    });
    const baseDurationSec = await getMediaDuration(tempPath);
    const savedPath = await saveCachedPhrase({
      sourcePath: tempPath,
      text,
      voiceId: oppositeVoice,
      rate: canonicalRate,
      pitch: canonicalPitch,
      baseDurationSec,
      ...bankOptions,
    });
    if (savedPath && canonicalPitch !== CANONICAL_VOICE_BANK_PITCH) {
      await saveCachedPhrase({
        sourcePath: tempPath,
        text,
        voiceId: oppositeVoice,
        rate: canonicalRate,
        pitch: CANONICAL_VOICE_BANK_PITCH,
        baseDurationSec,
        ...bankOptions,
      }).catch(() => null);
    }
    return savedPath;
  } finally {
    await fs.promises.unlink(tempPath).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

function scheduleVoiceBankMirrorDrain(delayMs = 0) {
  if (voiceBankMirrorWakeTimer || !voiceBankMirrorQueue.length) return;
  voiceBankMirrorWakeTimer = setTimeout(() => {
    voiceBankMirrorWakeTimer = null;
    drainVoiceBankMirrorQueue();
  }, delayMs);
  if (typeof voiceBankMirrorWakeTimer.unref === "function") voiceBankMirrorWakeTimer.unref();
}

function drainVoiceBankMirrorQueue() {
  if (!voiceBankMirrorQueue.length) {
    return;
  }
  // Never steal Edge TTS provider slots while Step 2 batch episodes are actively generating.
  // Mirroring automatically resumes as soon as all active batch jobs finish or stop.
  if (activeTtsJobs.size > 0) {
    scheduleVoiceBankMirrorDrain(1000);
    return;
  }
  // Pause background mirroring 100% while user is doing an interactive single-clip voice switch in Studio
  // so interactive voice switches get full Edge-TTS priority and never compete with queued mirrors.
  const interactiveBusy = activeInteractiveSegmentRequests > 0 || edgeQueue.hasInteractiveWork();
  if (interactiveBusy) {
    scheduleVoiceBankMirrorDrain(250);
    return;
  }

  while (voiceBankMirrorActiveCount < VOICE_BANK_MIRROR_CONCURRENCY && voiceBankMirrorQueue.length > 0) {
    const job = voiceBankMirrorQueue.shift();
    voiceBankMirrorActiveCount += 1;
    synthesizeVoiceBankMirror(job).then(job.resolve, job.reject).finally(() => {
      pendingVoiceBankMirrors.delete(job.mirrorKey);
      voiceBankMirrorActiveCount = Math.max(0, voiceBankMirrorActiveCount - 1);
      schedulePersistPendingMirrors(job.options);
      setImmediate(drainVoiceBankMirrorQueue);
    });
  }
}

function queueVoiceBankMirror(text, voiceId, pitch = CANONICAL_VOICE_BANK_PITCH, options = {}) {
  const oppositeVoice = getOppositeVoiceId(voiceId);
  if (!oppositeVoice) return Promise.resolve(null);

  const canonicalRate = CANONICAL_VOICE_BANK_RATE;
  const canonicalPitch = normalizeVoiceBankPitch(pitch);
  const mirrorKey = `${computeSharedTrimmedCacheHash(text, oppositeVoice, canonicalPitch, canonicalRate)}`;
  const existing = pendingVoiceBankMirrors.get(mirrorKey);
  if (existing) return existing.promise;

  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  const job = {
    text,
    sourceVoiceId: voiceId,
    oppositeVoice,
    rate: canonicalRate,
    pitch: canonicalPitch,
    mirrorKey,
    options,
    resolve,
    reject,
    promise,
  };
  pendingVoiceBankMirrors.set(mirrorKey, job);
  if (options.front === true) {
    voiceBankMirrorQueue.unshift(job);
  } else {
    voiceBankMirrorQueue.push(job);
  }
  schedulePersistPendingMirrors(options);
  setImmediate(drainVoiceBankMirrorQueue);
  return promise;
}

/**
 * Promotes an episode's unmirrored opposite-voice cues to the front of `voiceBankMirrorQueue`
 * (and optionally enqueues any missing ones) so the episode currently open in Studio Editor
 * finishes mirroring first instead of waiting behind thousands of queued batch mirrors.
 */
function prioritizeEpisodeVoiceBankMirrors(segments = [], { bankDir = null, enqueueMissing = true } = {}) {
  const safeSegments = Array.isArray(segments) ? segments : [];
  if (!safeSegments.length) return { promoted: 0, enqueued: 0, alreadyCached: 0, total: 0 };
  if (!bankDir && !isVoiceBankAutoMirrorEnabled()) {
    return { promoted: 0, enqueued: 0, alreadyCached: 0, total: 0 };
  }

  const bankOptions = bankDir ? { bankDir } : {};
  const seenKeys = new Set();
  const orderedTargetKeys = [];
  const missingSpecs = [];
  let alreadyCached = 0;

  for (const seg of safeSegments) {
    if (!seg || shouldSkipNonSpeechTts(seg)) continue;
    if (!shouldAutoMirrorSegment(seg)) continue;
    const rawText = String(seg.khmerText || seg.khmerTranslatedText || seg.khmer || seg.textKh || seg.text || "").trim();
    if (!rawText) continue;
    const textToSpeak = cleanTextForTts(rawText);
    if (!textToSpeak || isPlaceholderOrEmptyTtsText(textToSpeak)) continue;
    const voiceId = seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice || "km-KH-PisethNeural";
    const oppositeVoice = getOppositeVoiceId(voiceId);
    if (!oppositeVoice) continue;
    const canonicalPitch = normalizeVoiceBankPitch(seg.voicePitch || seg.pitch || CANONICAL_VOICE_BANK_PITCH);
    const mirrorKey = `${computeSharedTrimmedCacheHash(textToSpeak, oppositeVoice, canonicalPitch, CANONICAL_VOICE_BANK_RATE)}`;
    if (seenKeys.has(mirrorKey)) continue;
    seenKeys.add(mirrorKey);

    const hit =
      hasCachedPhraseSync(textToSpeak, oppositeVoice, CANONICAL_VOICE_BANK_RATE, canonicalPitch, bankOptions) ||
      (canonicalPitch !== CANONICAL_VOICE_BANK_PITCH &&
        hasCachedPhraseSync(textToSpeak, oppositeVoice, CANONICAL_VOICE_BANK_RATE, CANONICAL_VOICE_BANK_PITCH, bankOptions));
    if (hit) {
      alreadyCached += 1;
      continue;
    }

    orderedTargetKeys.push(mirrorKey);
    if (enqueueMissing && !pendingVoiceBankMirrors.has(mirrorKey)) {
      missingSpecs.push({ textToSpeak, voiceId, canonicalPitch, mirrorKey });
    }
  }

  let promoted = 0;
  if (orderedTargetKeys.length > 0 && voiceBankMirrorQueue.length > 1) {
    const keySet = new Set(orderedTargetKeys);
    const byKey = new Map();
    const remaining = [];
    for (const job of voiceBankMirrorQueue) {
      if (keySet.has(job.mirrorKey) && !byKey.has(job.mirrorKey)) {
        byKey.set(job.mirrorKey, job);
      } else {
        remaining.push(job);
      }
    }
    const frontJobs = [];
    for (const k of orderedTargetKeys) {
      const matched = byKey.get(k);
      if (matched) frontJobs.push(matched);
    }
    if (frontJobs.length > 0) {
      voiceBankMirrorQueue.length = 0;
      voiceBankMirrorQueue.push(...frontJobs, ...remaining);
      promoted = frontJobs.length;
    }
  }

  let enqueued = 0;
  for (let i = missingSpecs.length - 1; i >= 0; i -= 1) {
    const spec = missingSpecs[i];
    if (pendingVoiceBankMirrors.has(spec.mirrorKey)) continue;
    enqueued += 1;
    queueVoiceBankMirror(spec.textToSpeak, spec.voiceId, spec.canonicalPitch, {
      ...(bankDir ? { voiceBankDir: bankDir } : {}),
      front: true,
    }).catch((err) => {
      const opp = getOppositeVoiceId(spec.voiceId);
      console.warn(`[VoiceBank] prioritized mirror failed (${opp}): ${err.message}`);
    });
  }

  if (promoted > 0) {
    schedulePersistPendingMirrors(bankDir ? { voiceBankDir: bankDir } : {});
    setImmediate(drainVoiceBankMirrorQueue);
  }

  return {
    promoted,
    enqueued,
    alreadyCached,
    total: seenKeys.size,
  };
}

function isVoiceBankAutoMirrorEnabled(env = process.env) {
  if (env.NODE_ENV === "test" || env.NODE_TEST_CONTEXT) return false;
  return String(env.TTS_VOICE_BANK_MIRROR_BOTH ?? "true").trim().toLowerCase() !== "false";
}

/**
 * Smart Mirror Policy:
 * - High/medium-confidence CSV or SRT gender-tagged cues already have verified gender -> run 1 voice only (skip opposite mirror).
 * - Low-confidence / mixed / unverified CSV or SRT cues -> mirror opposite voice in background for instant <50ms switching.
 * - Non-CSV/SRT cues (standard AI/OCR pipeline) keep normal auto-mirror behavior.
 */
function shouldAutoMirrorSegment(segment = null) {
  if (!segment || typeof segment !== "object") return true;
  const src = String(segment.voiceAssignmentSource || segment.speakerSource || "").trim().toLowerCase();
  const isExplicitGenderImport = src === "csv_gender_import" || src === "srt_gender_tag";
  if (!isExplicitGenderImport) return true;

  const confLevel = String(segment.csvConfidenceLevel || "").trim().toLowerCase();
  return Boolean(
    confLevel === "low" ||
    segment.hasMultipleSpeakers === true ||
    segment.unverifiedSpeaker === true ||
    segment.speakerStatus === "review_needed"
  );
}

function scheduleVoiceBankMirror(text, voiceId, pitch, options = {}) {
  if (!isVoiceBankAutoMirrorEnabled()) return;
  if (options.segment && !shouldAutoMirrorSegment(options.segment)) return;
  queueVoiceBankMirror(text, voiceId, pitch, options).catch((error) => {
    const oppositeVoice = getOppositeVoiceId(voiceId);
    console.warn(`[VoiceBank] mirror failed (${oppositeVoice}): ${error.message}`);
  });
}

function getVoiceBankMirrorQueueStats() {
  return {
    concurrency: VOICE_BANK_MIRROR_CONCURRENCY,
    active: voiceBankMirrorActiveCount,
    queued: voiceBankMirrorQueue.length,
    pendingTotal: pendingVoiceBankMirrors.size,
  };
}

function getEpisodeVoiceBankMirrorStatus(segments = [], { bankDir = null } = {}) {
  const safeSegments = Array.isArray(segments) ? segments : [];
  const bankOptions = bankDir ? { bankDir } : {};
  const seenKeys = new Set();
  let total = 0;
  let mirrored = 0;
  let pending = 0;

  for (const seg of safeSegments) {
    if (!seg || shouldSkipNonSpeechTts(seg)) continue;
    if (!shouldAutoMirrorSegment(seg)) continue;
    const rawText = String(seg.khmerText || seg.khmerTranslatedText || seg.khmer || seg.textKh || seg.text || "").trim();
    if (!rawText) continue;
    const textToSpeak = cleanTextForTts(rawText);
    if (!textToSpeak || isPlaceholderOrEmptyTtsText(textToSpeak)) continue;
    const voiceId = seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice || "km-KH-PisethNeural";
    const oppositeVoice = getOppositeVoiceId(voiceId);
    if (!oppositeVoice) continue;
    const canonicalPitch = normalizeVoiceBankPitch(seg.voicePitch || seg.pitch || CANONICAL_VOICE_BANK_PITCH);
    const dedupKey = `${textToSpeak}|${oppositeVoice}|${canonicalPitch}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    total += 1;

    const hit =
      hasCachedPhraseSync(textToSpeak, oppositeVoice, CANONICAL_VOICE_BANK_RATE, canonicalPitch, bankOptions) ||
      (canonicalPitch !== CANONICAL_VOICE_BANK_PITCH &&
        hasCachedPhraseSync(textToSpeak, oppositeVoice, CANONICAL_VOICE_BANK_RATE, CANONICAL_VOICE_BANK_PITCH, bankOptions));
    if (hit) {
      mirrored += 1;
    } else {
      const mirrorKey = `${computeSharedTrimmedCacheHash(textToSpeak, oppositeVoice, canonicalPitch, CANONICAL_VOICE_BANK_RATE)}`;
      if (pendingVoiceBankMirrors.has(mirrorKey)) pending += 1;
    }
  }

  return {
    mirrored,
    total,
    pending,
    inFlight: voiceBankMirrorActiveCount,
    queueSize: voiceBankMirrorQueue.length,
    ready: total > 0 && mirrored >= total,
  };
}

async function diagnoseVoiceBankMiss(text, voiceId, canonicalPitch, bankOptions) {
  const mirrorKey = `${computeSharedTrimmedCacheHash(text, voiceId, canonicalPitch, CANONICAL_VOICE_BANK_RATE)}`;
  if (pendingVoiceBankMirrors.has(mirrorKey)) {
    return "not mirrored yet (mirror in queue)";
  }
  const altPitches = [CANONICAL_VOICE_BANK_PITCH, "+2Hz", "-2Hz", "+4Hz", "-4Hz"].filter((p) => p !== canonicalPitch);
  for (const altPitch of altPitches) {
    if (await getCachedPhrase(text, voiceId, CANONICAL_VOICE_BANK_RATE, altPitch, bankOptions)) {
      return `key mismatch (found pitch=${altPitch}, requested pitch=${canonicalPitch})`;
    }
  }
  const oppositeVoice = getOppositeVoiceId(voiceId);
  if (oppositeVoice) {
    const oppFound =
      (await getCachedPhrase(text, oppositeVoice, CANONICAL_VOICE_BANK_RATE, canonicalPitch, bankOptions)) ||
      (await getCachedPhrase(text, oppositeVoice, CANONICAL_VOICE_BANK_RATE, CANONICAL_VOICE_BANK_PITCH, bankOptions));
    if (oppFound) {
      return `not mirrored yet (${oppositeVoice} cached, ${voiceId} missing)`;
    }
  }
  return "not in voice bank";
}

async function restoreVoiceBankPhrase({
  text,
  voiceId,
  pitch,
  textHash,
  targetPath,
  measureDuration,
  options = {},
}) {
  const startedAt = Date.now();
  const bankOptions = options.voiceBankDir ? { bankDir: options.voiceBankDir } : {};
  const canonicalPitch = normalizeVoiceBankPitch(pitch);
  let matchedPitch = canonicalPitch;
  let usedPitchFallback = false;
  let bankAudioPath = await getCachedPhrase(text, voiceId, CANONICAL_VOICE_BANK_RATE, canonicalPitch, bankOptions);
  if (!bankAudioPath && canonicalPitch !== CANONICAL_VOICE_BANK_PITCH) {
    bankAudioPath = await getCachedPhrase(text, voiceId, CANONICAL_VOICE_BANK_RATE, CANONICAL_VOICE_BANK_PITCH, bankOptions);
    if (bankAudioPath) {
      matchedPitch = CANONICAL_VOICE_BANK_PITCH;
      usedPitchFallback = true;
    }
  }
  if (!bankAudioPath) {
    const missReason = await diagnoseVoiceBankMiss(text, voiceId, canonicalPitch, bankOptions);
    console.log(`[VoiceBank] MISS (${missReason} | voice=${voiceId}, rate=${CANONICAL_VOICE_BANK_RATE}, pitch=${canonicalPitch})`);
    return null;
  }

  await copyCachedPhraseToTarget(bankAudioPath, targetPath);
  let bankMetadata = {};
  try {
    bankMetadata = JSON.parse(await fs.promises.readFile(bankAudioPath.replace(/\.mp3$/i, ".json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  const baseDurationSec = Number(bankMetadata.baseDurationSec) > 0
    ? Number(bankMetadata.baseDurationSec)
    : await measureDuration(targetPath);
  writeAudioProvenance(targetPath, {
    voiceId,
    actualVoiceId: voiceId,
    rawVoiceId: voiceId,
    text,
    textHash,
    pitch: canonicalPitch,
    rate: "+0%",
    originalSpeed: 1.0,
    appliedSpeed: 1.0,
    speedCacheMode: "raw",
    deliveryType: "out_loud",
    audioEffect: "none",
    effectConfigKey: "clean",
    audioDurationSec: baseDurationSec,
  });
  return { elapsedMs: Date.now() - startedAt, matchedPitch, usedPitchFallback };
}

const PROVENANCE_VERSION = 2;
const KNOWN_VOICE_IDS = ["km-KH-PisethNeural", "km-KH-SreymomNeural", "google-km-standard"];

function computeTextSha256(text = "") {
  return crypto.createHash("sha256").update(cleanTextForTts(text || "")).digest("hex");
}

const fileSha256Cache = new Map();
const MAX_FILE_SHA256_CACHE = 2000;

function computeFileSha256(filePath) {
  try {
    const stat = fs.statSync(filePath);
    const cacheKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    const cached = fileSha256Cache.get(cacheKey);
    if (cached) return cached;
    const data = fs.readFileSync(filePath);
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    if (fileSha256Cache.size >= MAX_FILE_SHA256_CACHE) {
      const oldestKey = fileSha256Cache.keys().next().value;
      if (oldestKey !== undefined) fileSha256Cache.delete(oldestKey);
    }
    fileSha256Cache.set(cacheKey, digest);
    return digest;
  } catch (_statErr) {
    const data = fs.readFileSync(filePath);
    return crypto.createHash("sha256").update(data).digest("hex");
  }
}

function buildEffectConfigKey(deliveryType = "out_loud", audioEffect = "none", effectConfig = null) {
  if (deliveryType !== "inner_thought") return "clean";
  const eff = audioEffect || "inner_thought_reverb";
  const cfg = resolveInnerThoughtEffectConfig(effectConfig);
  return `${eff}_v2_${cfg.inGain}_${cfg.outGain}_${cfg.delays}_${cfg.decays}`;
}

function getProvenanceSidecarPath(audioFilePath) {
  return String(audioFilePath || "").replace(/\.[^.]+$/, ".json");
}

function hasDifferentVoiceInFilename(filePath, targetVoiceId) {
  if (!filePath || !targetVoiceId) return false;
  const base = path.basename(String(filePath));
  for (const knownVoice of KNOWN_VOICE_IDS) {
    if (knownVoice !== targetVoiceId && base.includes(knownVoice)) {
      return true;
    }
  }
  return false;
}

function invalidateContaminatedCacheFile(filePath, reason = "") {
  if (!filePath) return;
  cleanupTempFile(filePath);
  cleanupTempFile(getProvenanceSidecarPath(filePath));
  if (reason) {
    console.warn(`[TTSService] 🧹 Invalidated unverified/contaminated cache entry (${reason}): ${path.basename(filePath)}`);
  }
}

function writeAudioProvenance(audioFilePath, meta = {}) {
  if (!audioFilePath || !fs.existsSync(audioFilePath)) return null;
  const sidecarPath = getProvenanceSidecarPath(audioFilePath);
  const contentSha256 = computeFileSha256(audioFilePath);
  const payload = {
    provenanceVersion: PROVENANCE_VERSION,
    voiceId: meta.voiceId,
    actualVoiceId: meta.actualVoiceId || meta.voiceId,
    rawVoiceId: meta.rawVoiceId || meta.actualVoiceId || meta.voiceId,
    textHash: meta.textHash || computeTextSha256(meta.text || ""),
    text: cleanTextForTts(meta.text || ""),
    pitch: String(meta.pitch || "+0Hz"),
    rate: String(meta.rate || "+0%"),
    originalSpeed: Number(meta.originalSpeed ?? 1.0),
    appliedSpeed: Number(meta.appliedSpeed ?? 1.0),
    speedCacheMode: String(meta.speedCacheMode || "raw"),
    deliveryType: String(meta.deliveryType || "out_loud"),
    audioEffect: String(meta.audioEffect || "none"),
    effectConfigKey: String(meta.effectConfigKey || buildEffectConfigKey(meta.deliveryType, meta.audioEffect, meta.effectConfig)),
    audioSignature: meta.audioSignature || null,
    audioDurationSec: typeof meta.audioDurationSec === "number" ? meta.audioDurationSec : null,
    ...(typeof meta.naturalAudioDuration === "number" && Number.isFinite(meta.naturalAudioDuration) ? { naturalAudioDuration: meta.naturalAudioDuration } : {}),
    ...(typeof meta.availableSlotDuration === "number" && Number.isFinite(meta.availableSlotDuration) ? { availableSlotDuration: meta.availableSlotDuration } : {}),
    ...(typeof meta.maxAutoSpeed === "number" && Number.isFinite(meta.maxAutoSpeed) ? { maxAutoSpeed: meta.maxAutoSpeed } : {}),
    contentSha256,
    timestamp: Date.now(),
  };
  const tmpSidecar = `${sidecarPath}.tmp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmpSidecar, JSON.stringify(payload, null, 2), "utf8");
  atomicCommitFile(tmpSidecar, sidecarPath);
  return payload;
}

function verifyAudioFileProvenance(filePath, expected = {}, options = {}) {
  if (!filePath || typeof filePath !== "string") {
    return { valid: false, reason: "missing_path" };
  }
  const resolved = path.resolve(filePath);
  if (options.uploadsDir) {
    const resolvedBase = path.resolve(options.uploadsDir);
    if (!resolved.startsWith(resolvedBase + path.sep) && resolved !== resolvedBase) {
      return { valid: false, reason: "outside_uploads_dir" };
    }
  }
  if (!fs.existsSync(resolved)) {
    return { valid: false, reason: "file_missing" };
  }
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (_) {
    return { valid: false, reason: "stat_failed" };
  }
  if (!stat || stat.size < 250) {
    return { valid: false, reason: "file_too_small" };
  }
  if (expected.voiceId && hasDifferentVoiceInFilename(resolved, expected.voiceId)) {
    return { valid: false, reason: "filename_voice_mismatch" };
  }

  const sidecarPath = getProvenanceSidecarPath(resolved);
  if (!fs.existsSync(sidecarPath)) {
    return { valid: false, reason: "missing_provenance_sidecar", isLegacy: true };
  }

  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
  } catch (_) {
    return { valid: false, reason: "corrupt_provenance_sidecar", isLegacy: true };
  }

  if (!meta || Number(meta.provenanceVersion || 0) < PROVENANCE_VERSION) {
    return { valid: false, reason: "legacy_provenance_version", isLegacy: true, meta };
  }
  if (expected.voiceId) {
    if (meta.voiceId !== expected.voiceId || meta.actualVoiceId !== expected.voiceId) {
      return { valid: false, reason: "voice_id_mismatch", meta };
    }
  }
  if (expected.textHash && meta.textHash !== expected.textHash) {
    return { valid: false, reason: "text_hash_mismatch", meta };
  }
  if (expected.pitch !== undefined && String(meta.pitch || "+0Hz") !== String(expected.pitch || "+0Hz")) {
    return { valid: false, reason: "pitch_mismatch", meta };
  }

  if (expected.requireUnscaledBase) {
    if (
      Math.abs(Number(meta.originalSpeed ?? 0) - 1.0) > 0.005 ||
      Math.abs(Number(meta.appliedSpeed ?? 0) - 1.0) > 0.005 ||
      String(meta.rate || "+0%") !== "+0%" ||
      meta.deliveryType !== "out_loud" ||
      meta.effectConfigKey !== "clean"
    ) {
      return { valid: false, reason: "not_unscaled_clean_base", meta };
    }
  } else {
    if (expected.deliveryType && meta.deliveryType !== expected.deliveryType) {
      return { valid: false, reason: "delivery_type_mismatch", meta };
    }
    if (expected.effectConfigKey && meta.effectConfigKey !== expected.effectConfigKey) {
      return { valid: false, reason: "effect_config_mismatch", meta };
    }
    if (expected.rate && String(meta.rate || "+0%") !== String(expected.rate || "+0%")) {
      return { valid: false, reason: "rate_mismatch", meta };
    }
    if (expected.speedCacheMode && meta.speedCacheMode !== expected.speedCacheMode) {
      return { valid: false, reason: "speed_mode_mismatch", meta };
    }
    if (expected.speedCacheMode === "fit" && Number(meta.appliedSpeed || 1.0) > HARD_MAX_AUTO_STRETCH_SPEED + 0.005) {
      return { valid: false, reason: "legacy_excessive_auto_tempo", meta };
    }
    if (expected.originalSpeed !== undefined) {
      const metaOrig = Number(meta.originalSpeed ?? 1.0);
      const expOrig = Number(expected.originalSpeed ?? 1.0);
      if (!Number.isFinite(metaOrig) || !Number.isFinite(expOrig) || Math.abs(metaOrig - expOrig) > 0.01) {
        return { valid: false, reason: "original_speed_mismatch", meta };
      }
    }
  }

  try {
    const actualSha = computeFileSha256(resolved);
    if (!meta.contentSha256 || meta.contentSha256 !== actualSha) {
      return { valid: false, reason: "content_sha256_mismatch", meta };
    }
  } catch (_) {
    return { valid: false, reason: "hash_read_failed", meta };
  }

  return { valid: true, meta };
}

const MASTER_AUDIO_MIX_VERSION = "v2_clamp";

function formatMasterSigSec(val) {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(3) : "";
}

/**
 * Compute unique content signature for the master narration track (Master Audio Content Signature).
 * Strictly incorporates segment IDs, ordering, audio files, startSec, end/clamp boundaries,
 * trim flags, offsets, speeds, delivery style, and individual audio signatures.
 * If any clip is shifted, clamped, trimmed, reordered, offset, or regenerated, this signature
 * changes, preventing stale master narration reuse.
 */
function computeMasterAudioSignature(syncSegments = []) {
  if (!Array.isArray(syncSegments) || syncSegments.length === 0) return null;
  const canonicalEntries = syncSegments.map((s, idx) => {
    const segId = String(s.id ?? s.index ?? idx);
    const fileName = s.audioPath ? path.basename(s.audioPath) : (s.audioFile ? path.basename(s.audioFile) : '');
    const startSec = (typeof s.audioStartSec === "number" && !isNaN(s.audioStartSec))
      ? s.audioStartSec.toFixed(3)
      : ((typeof s.startSec === "number" && !isNaN(s.startSec))
        ? s.startSec.toFixed(3)
        : (typeof s.start === "number" ? s.start.toFixed(3) : '0.000'));
    const endSec = formatMasterSigSec(s.endSec);
    const renderedEnd = formatMasterSigSec(s.renderedEnd);
    const audioEndSec = formatMasterSigSec(s.audioEndSec);
    const durSec = formatMasterSigSec(s.finalAudioDuration ?? s.audioDurationSec ?? s.audioDuration);
    const trimFlags = `${s.audioTrimmed ? 1 : 0}${s.userTrimmed ? 1 : 0}`;
    const trimEnd = formatMasterSigSec(s.audioTrimEndSec ?? s.trimEnd);
    const offset = (typeof s.audioOffset === "number" && !isNaN(s.audioOffset)) ? s.audioOffset.toFixed(3) : "0.000";
    const speedToken = Number.isFinite(Number(s.speed ?? s.appliedSpeed))
      ? Number(s.speed ?? s.appliedSpeed).toFixed(2)
      : "1.00";
    const fileSpeedToken = Number.isFinite(Number(s.audioFileSpeed))
      ? Number(s.audioFileSpeed).toFixed(2)
      : "1.00";
    const sig = s.audioSignature || '';
    const deliveryToken = (s.deliveryType === "inner_thought" || s.audioEffect === "inner_thought_reverb")
      ? `thought:${s.audioEffect || "inner_thought_reverb"}:${JSON.stringify(s.effectConfig || null)}`
      : "loud";
    return `${MASTER_AUDIO_MIX_VERSION}:${segId}:${fileName}:${startSec}:${endSec}:${renderedEnd}:${audioEndSec}:${durSec}:${trimFlags}:${trimEnd}:${offset}:${speedToken}/${fileSpeedToken}:${sig}:${deliveryToken}`;
  });
  return crypto.createHash('sha256')
    .update(canonicalEntries.join('\n'))
    .digest('hex')
    .substring(0, 32);
}

/**
 * Helper to safely atomically commit a temporary file to destination path
 */
function atomicCommitFile(tempPath, targetPath) {
  try {
    if (fs.existsSync(targetPath)) {
      try { fs.unlinkSync(targetPath); } catch (_) { }
    }
    fs.renameSync(tempPath, targetPath);
  } catch (_err) {
    // Cross-device link fallback or Windows file locking (EBUSY/EPERM) fallback
    fs.copyFileSync(tempPath, targetPath);
    try { fs.unlinkSync(tempPath); } catch (_) { }
  }
}

/**
 * Clean up temporary file safely
 */
function cleanupTempFile(tempPath) {
  if (tempPath && fs.existsSync(tempPath)) {
    try {
      fs.unlinkSync(tempPath);
    } catch (_) { }
  }
}

/**
 * បញ្ជីសំឡេងខ្មែរទាំងអស់ដែលគាំទ្រក្នុង Khmer AI Dubbing Studio
 */
const SUPPORTED_VOICES = [
  {
    id: "km-KH-PisethNeural",
    name: "Microsoft Edge — ប្រុស (ពិសិដ្ឋ)",
    displayName: "Microsoft Edge — ប្រុស (ពិសិដ្ឋ)",
    gender: "male",
    speakerGender: "MALE",
    provider: "edge",
    providerName: "Microsoft Edge TTS (Neural)",
    isDefault: true,
    description: "សំឡេងបុរសខ្មែរ ម៉ឺងម៉ាត់ ច្បាស់ សមស្របសម្រាប់តួប្រុស និងការសម្រាយរឿង",
  },
  {
    id: "km-KH-SreymomNeural",
    name: "Microsoft Edge — ស្រី (ស្រីមុំ)",
    displayName: "Microsoft Edge — ស្រី (ស្រីមុំ)",
    gender: "female",
    speakerGender: "FEMALE",
    provider: "edge",
    providerName: "Microsoft Edge TTS (Neural)",
    isDefault: false,
    description: "សំឡេងស្ត្រីខ្មែរ ស្រទន់ ពិរោះបែបកុនភាគ សមស្របសម្រាប់តួស្រី",
  },
  {
    id: "google-km-standard",
    name: "Google Khmer Standard",
    displayName: "Google Translate — ស្រី (Standard)",
    gender: "female",
    speakerGender: "FEMALE",
    provider: "google",
    providerName: "Google Translate TTS",
    isDefault: false,
    description: "សំឡេងស្ត្រីស្តង់ដាររបស់ Google Translate (សម្រាប់ Fallback)",
  },
];

function getSupportedVoices() {
  return {
    provider: "edge-tts",
    providerName: "Microsoft Edge Neural TTS",
    voices: SUPPORTED_VOICES,
    defaultVoice: "km-KH-PisethNeural",
  };
}

function validateVoiceId(voiceId) {
  if (!voiceId || String(voiceId).toLowerCase() === "km") return "km-KH-PisethNeural";
  const found = SUPPORTED_VOICES.find((v) => v.id.toLowerCase() === String(voiceId).toLowerCase());
  return found ? found.id : "km-KH-PisethNeural";
}

/**
 * ជ្រើសរើស Voice ID ស្វ័យប្រវត្តិតាមភេទ ឬឈ្មោះតួអង្គ
 */
function resolveKhmerVoice(requestedVoice, gender = "male") {
  if (requestedVoice) {
    const found = SUPPORTED_VOICES.find(
      (v) => v.id.toLowerCase() === String(requestedVoice).toLowerCase()
    );
    if (found) return found.id;
  }
  const normGender = String(gender || "").toLowerCase();
  return normGender === "female" || normGender === "girl"
    ? "km-KH-SreymomNeural"
    : "km-KH-PisethNeural";
}

const KHMER_WORD_SEGMENTER = (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function")
  ? new Intl.Segmenter("km", { granularity: "word" })
  : null;

const KHMER_MULTI_WORD_REPEAT_PHRASES = [
  "មិនអីទេ", "អត់អីទេ",
  "បានហើយ", "ដឹងហើយ", "យល់ហើយ", "ទៅហើយ", "មកហើយ", "ចប់ហើយ", "គ្រប់ហើយ", "ល្មមហើយ",
  "ឈប់សិន", "ចាំសិន", "ចាំបន្តិច", "ទៅមុន", "មកនេះ",
  "មួយកន្លែង", "មួយជំហាន", "មួយម៉ាត់", "មួយពាក្យ", "មួយគ្រាប់",
  "មួយថ្ងៃ", "មួយយប់", "មួយខែ", "មួយឆ្នាំ", "មួយដង", "មួយលើក", "មួយពេល",
];

// High-frequency plural/reduplicated nouns & pronouns that ICU may fuse with a preceding verb/modifier
// (e.g. "មើលកូនៗ" -> ICU segments "មើលកូន" as one compound; repeating only "កូន" gives "មើលកូនកូន").
const KHMER_REDUPLICATION_COMPOUND_SUFFIXES = [
  "ម្នាក់", "ក្មេង", "កូន", "ប្អូន", "ស្រី", "ប្រុស", "បង",
];

/**
 * TTS-only expansion of the Khmer repetition sign "ៗ" (លេខទោ / U+17D7).
 * Microsoft Edge Khmer Neural TTS ignores "ៗ" completely (e.g. "មកៗ" is spoken once as "មក").
 * Expanding "មកៗ" -> "មកមក" (only for TTS, never mutating stored subtitles) ensures Edge TTS
 * pronounces the repeated word/phrase twice cleanly and naturally.
 */
function expandKhmerRepetitionSign(text = "") {
  if (!text || typeof text !== "string" || !text.includes("ៗ")) return String(text || "");

  let out = "";
  let cursor = 0;

  while (cursor < text.length) {
    const idx = text.indexOf("ៗ", cursor);
    if (idx === -1) {
      out += text.slice(cursor);
      break;
    }

    out += text.slice(cursor, idx);
    const trimmedOut = out.replace(/[ \t]+$/, "");
    let repeatUnit = "";
    let joinWithSpace = false;

    // 1. Known multi-word Khmer clause/phrase reduplications (e.g. "បានហើយៗ" -> "បានហើយ បានហើយ")
    for (const phrase of KHMER_MULTI_WORD_REPEAT_PHRASES) {
      if (trimmedOut.endsWith(phrase)) {
        repeatUnit = phrase;
        joinWithSpace = true;
        break;
      }
    }

    // 2. Single-word reduplication using ICU Khmer word segmentation on the contiguous Khmer run
    if (!repeatUnit) {
      const khRunMatch = trimmedOut.match(/([\u1780-\u17D3\u17DD]+)$/);
      if (khRunMatch) {
        const khRun = khRunMatch[1];
        if (KHMER_WORD_SEGMENTER) {
          const parts = [];
          for (const seg of KHMER_WORD_SEGMENTER.segment(khRun)) {
            if (seg.segment) parts.push(seg.segment);
          }
          repeatUnit = parts.length > 0 ? parts[parts.length - 1] : khRun;
          for (const suffix of KHMER_REDUPLICATION_COMPOUND_SUFFIXES) {
            if (repeatUnit.length > suffix.length && repeatUnit.endsWith(suffix)) {
              repeatUnit = suffix;
              break;
            }
          }
        } else {
          // Fallback if Intl.Segmenter is unavailable: repeat trailing Khmer syllable/cluster
          const sylMatch = khRun.match(/([\u1780-\u17B3](?:\u17D2[\u1780-\u17B3])*[\u17B4-\u17D3\u17DD]*(?:[\u1780-\u17B3][\u17B4-\u17D3\u17DD]*)?)$/);
          repeatUnit = sylMatch ? sylMatch[1] : khRun;
        }
      }
    }

    let endIdx = idx + 1;
    while (endIdx < text.length && text[endIdx] === "ៗ") endIdx += 1;
    const repeatCount = Math.min(2, endIdx - idx);

    if (repeatUnit) {
      for (let r = 0; r < repeatCount; r += 1) {
        out += joinWithSpace ? ` ${repeatUnit}` : repeatUnit;
      }
    }

    cursor = endIdx;
  }

  return out;
}

/**
 * ធ្វើ Normalization លើសូរអក្សរឡាតាំងដែល AI Edge TTS ច្រើនបញ្ចេញសូរខុស
 * ឧ. "កម្រិត A" -> "កម្រិត អា" (ជំនួសសូរអង់គ្លេស /eɪ/ "អេ" ដែលស្តាប់ទៅច្រឡំនឹង "អេស/S")
 */
function normalizePhoneticsForTts(text = "") {
  if (!text || typeof text !== "string") return "";

  let result = expandKhmerRepetitionSign(text);

  // TTS-only pronunciation repair for final question particle "ឬ".
  // Do not change the stored subtitle, internal alternatives, or non-question text.
  // Prefer a natural confirmation ending for known phrases; use a phonetic
  // spelling for other final particles so the original question intent survives.
  const finalQuestion = result.match(/^(.*?)[ \t]*ឬ([ \t]*[?？]+[ \t]*[»”"']?[ \t]*)$/su);
  if (finalQuestion) {
    const stem = finalQuestion[1].trimEnd();
    const punctuation = finalQuestion[2];
    if (stem && !stem.includes('ឬ') && /[\u1780-\u17B3]/u.test(stem)) {
      if (stem.endsWith('មែន')) {
        result = stem + 'ទេ' + punctuation;
      } else if (/(?:ពិត|អ៊ីចឹង|អញ្ចឹង)$/u.test(stem) ||
        (/(?:មិន|អត់|ពុំ)[^។!?？\n]*ទេ$/u.test(stem))) {
        result = stem + 'មែនទេ' + punctuation;
      } else {
        result = stem + 'រឺ' + punctuation;
      }
    }
  }

  // 1. Specific Rank / Grade / Level patterns: កម្រិត A, ថ្នាក់ A, លំដាប់ A, Rank A, Level A, Class A
  result = result.replace(
    /(កម្រិត|កំរិត|ថ្នាក់|លំដាប់|ចំណាត់ថ្នាក់|Rank|rank|Level|level|Class|class)\s*A(?=[\s\u1780-\u17FF.,!?+«»"“”'()]|$)/g,
    "$1 អា"
  );

  // 2. Standalone uppercase letter 'A' when isolated or adjacent to Khmer characters
  // Avoid modifying words like AI, API, ASR, Apple, Auto, BGM, etc.
  result = result.replace(
    /(^|[\s\u1780-\u17FF(«"“'—–-])A(?=[\s\u1780-\u17FF.,!?);:»”'—–\-+]|$)/g,
    "$1អា"
  );

  return result;
}

/**
 * សម្អាតអត្ថបទខ្មែរមុនពេលបញ្ជូនទៅ TTS
 * - រក្សាពាក្យ English Brand/Tech និងឈ្មោះ Pinyin ឱ្យ TTS អានផ្ទាល់
 * - បំបាត់សញ្ញាសំឡេង Pinyin (Lín Chuān -> Lin Chuan) ដោយមិនប៉ះអក្សរខ្មែរ
 * - ដកឃ្លា ១ ចន្លោះរវាងអក្សរខ្មែរ និងអក្សរឡាតាំង (ឧ. បន្ថែមWeChatខ្ញុំ -> បន្ថែម WeChat ខ្ញុំ)
 */
function cleanTextForTts(text = "") {
  const withoutGenderTag = extractLeadingGenderTag(String(text)).text;
  const phoneticallyNormalized = normalizePhoneticsForTts(withoutGenderTag);
  return stripPinyinDiacritics(phoneticallyNormalized)
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]+/g, "")
    .replace(/([A-Za-z])([\u1780-\u17D3\u17DD\u17E0-\u17E9])/g, "$1 $2")
    .replace(/([\u1780-\u17D3\u17DD\u17E0-\u17E9])([A-Za-z])/g, "$1 $2")
    .replace(/[*_~`#<>[\]{}|\\]/g, " ")
    .replace(/^[\s\-–—….:,;!?«»"“”'()]+/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Check whether text is empty or an untranslated pipeline placeholder (e.g. literal "សន្ទនា")
 */
function isPlaceholderOrEmptyTtsText(text = "") {
  const cleaned = cleanTextForTts(text);
  if (!cleaned) return true;
  return cleaned === "សន្ទនា";
}

/**
 * Convert a requested speed (numeric multiplier e.g. 1.5, 0.75; preset "normal"/"slow"/"fast";
 * or Edge rate "+50%"/"-25%") into an Edge TTS prosody rate string (e.g. "+50%", "-25%", "+0%").
 * Never silently treats invalid non-empty inputs as default "+0%"; returns { valid: false, reason }.
 */
function speedToEdgeRate(requestedSpeed) {
  if (requestedSpeed === undefined || requestedSpeed === null || requestedSpeed === "") {
    return { provided: false, valid: true, rate: "+0%", numericSpeed: 1.0, isCustomNonDefault: false, requested: requestedSpeed };
  }

  if (typeof requestedSpeed === "string") {
    const trimmed = requestedSpeed.trim();
    if (!trimmed) {
      return { provided: false, valid: true, rate: "+0%", numericSpeed: 1.0, isCustomNonDefault: false, requested: requestedSpeed };
    }
    const lower = trimmed.toLowerCase();
    if (lower === "normal" || lower === "default") {
      return { provided: true, valid: true, rate: "+0%", numericSpeed: 1.0, isCustomNonDefault: false, requested: requestedSpeed };
    }
    if (lower === "slow") {
      return { provided: true, valid: true, rate: "-25%", numericSpeed: 0.75, isCustomNonDefault: true, requested: requestedSpeed };
    }
    if (lower === "fast") {
      return { provided: true, valid: true, rate: "+25%", numericSpeed: 1.25, isCustomNonDefault: true, requested: requestedSpeed };
    }

    const pctMatch = trimmed.match(/^([+-]?\d+(?:\.\d+)?)%$/);
    if (pctMatch) {
      const pctRaw = Number(pctMatch[1]);
      if (!Number.isFinite(pctRaw) || pctRaw <= -100 || pctRaw > 300) {
        return { provided: true, valid: false, rate: null, numericSpeed: null, isCustomNonDefault: false, requested: requestedSpeed, reason: "percentage_out_of_range" };
      }
      const pct = Math.round(pctRaw);
      const rate = pct === 0 ? "+0%" : (pct > 0 ? `+${pct}%` : `${pct}%`);
      const numericSpeed = parseFloat((1 + pct / 100).toFixed(4));
      return { provided: true, valid: true, rate, numericSpeed, isCustomNonDefault: pct !== 0, requested: requestedSpeed };
    }

    const numMatch = trimmed.match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*x?$/i);
    if (numMatch) {
      const s = Number(numMatch[1]);
      if (!Number.isFinite(s) || s <= 0 || s > 4.0) {
        return { provided: true, valid: false, rate: null, numericSpeed: null, isCustomNonDefault: false, requested: requestedSpeed, reason: "numeric_out_of_range" };
      }
      const pct = s >= 1 ? Math.round((s - 1) * 100) : -Math.round((1 - s) * 100);
      const rate = pct === 0 ? "+0%" : (pct > 0 ? `+${pct}%` : `${pct}%`);
      return { provided: true, valid: true, rate, numericSpeed: s, isCustomNonDefault: pct !== 0, requested: requestedSpeed };
    }

    return { provided: true, valid: false, rate: null, numericSpeed: null, isCustomNonDefault: false, requested: requestedSpeed, reason: "unparseable_speed_string" };
  }

  if (typeof requestedSpeed === "number") {
    if (!Number.isFinite(requestedSpeed) || requestedSpeed <= 0 || requestedSpeed > 4.0) {
      return { provided: true, valid: false, rate: null, numericSpeed: null, isCustomNonDefault: false, requested: requestedSpeed, reason: "numeric_out_of_range" };
    }
    const pct = requestedSpeed >= 1
      ? Math.round((requestedSpeed - 1) * 100)
      : -Math.round((1 - requestedSpeed) * 100);
    const rate = pct === 0 ? "+0%" : (pct > 0 ? `+${pct}%` : `${pct}%`);
    return { provided: true, valid: true, rate, numericSpeed: requestedSpeed, isCustomNonDefault: pct !== 0, requested: requestedSpeed };
  }

  return { provided: true, valid: false, rate: null, numericSpeed: null, isCustomNonDefault: false, requested: requestedSpeed, reason: "unsupported_speed_type" };
}

/**
 * Resolve effective speed, Edge rate, and explicit user-speed flag from options + segment payload.
 * Precedence: explicit options.rate > explicit options.speed > segment.speed > segment.rate.
 */
function resolveSegmentSpeed(segment = {}, options = {}) {
  const hasOptRate = options.rate !== undefined && options.rate !== null && options.rate !== "";
  const hasOptSpeed = options.speed !== undefined && options.speed !== null && options.speed !== "";
  const segSpeedRaw = (segment && segment.speed !== undefined && segment.speed !== null && segment.speed !== "")
    ? segment.speed
    : (segment && segment.rate !== undefined && segment.rate !== null && segment.rate !== "" ? segment.rate : undefined);

  const chosenRaw = hasOptRate ? options.rate : (hasOptSpeed ? options.speed : segSpeedRaw);
  const parsed = speedToEdgeRate(chosenRaw);

  if (parsed.provided && !parsed.valid && !options._suppressInvalidSpeedLog) {
    console.warn(`[TTS] ⚠️ Segment #${segment?.id ?? "N/A"} requested speed ${JSON.stringify(parsed.requested)} cannot be applied (${parsed.reason}) — synthesis rate will remain unmodified (+0%) instead of requested speed`);
  }

  const effectiveRate = parsed.valid ? parsed.rate : "+0%";
  const explicitUserFlag = options.userCustomSpeed !== undefined
    ? Boolean(options.userCustomSpeed)
    : Boolean(segment?.userCustomSpeed);
  const hasExplicitUserSpeed = Boolean(explicitUserFlag || parsed.isCustomNonDefault);

  return {
    ...parsed,
    rate: effectiveRate,
    hasExplicitUserSpeed,
    speedApplyFailed: Boolean(parsed.provided && !parsed.valid),
  };
}

let cachedEdgeTtsCliAvailable = null;
let edgeTtsRateLimitCooldownUntil = 0;
let msEdgeRateLimitCooldownUntil = 0;
let msEdgeConsecutiveFailures = 0;
let edgeRateLimitStreak = 0;
const EDGE_QUEUE_DYNAMIC_MAX_CAP = 6;
let currentBatchEpisodeConcurrencyTarget = 0;

function computeDesiredEdgeProviderSlots(episodeConcurrency = 0, activeJobsCount = 0) {
  const baseDefault = getConfiguredTtsConcurrency();
  const effectiveEps = Math.max(
    Number(episodeConcurrency) || 0,
    Number(activeJobsCount) || 0
  );
  if (effectiveEps <= 1) return baseDefault;
  // Proportional safe slots for WARP/Edge TTS: 2 EP -> 3, 3 EP -> 4, 4 EP -> 5, 6 EP -> 6
  const desired = effectiveEps >= 6 ? 6 : (effectiveEps + 1);
  return Math.max(baseDefault, Math.min(EDGE_QUEUE_DYNAMIC_MAX_CAP, desired));
}

const edgeQueue = createTtsQueue({
  concurrency: getConfiguredTtsConcurrency(),
  maxCap: EDGE_QUEUE_DYNAMIC_MAX_CAP,
  maxPending: 64,
  interactiveWaitMs: 7000,
  isNetworkError: err => err?.code !== 'TTS_BUSY' && err?.code !== 'TTS_CANCELLED' && isTransientTtsError(err),
  getCooldownError: () => edgeTtsRateLimitCooldownUntil > Date.now() ? createEdgeCooldownError() : null,
  onTiming: ({ interactive, queueMs, providerMs, retryCount, active, limit, maxConcurrency }) => console.log(`[TTS timing] ${interactive ? 'single' : 'batch'} queue=${queueMs}ms provider=${providerMs}ms retry=${retryCount} active=${active} limit=${limit}/${maxConcurrency}`),
});

function syncEdgeQueueConcurrency() {
  const targetSlots = activeTtsJobs.size > 0
    ? computeDesiredEdgeProviderSlots(currentBatchEpisodeConcurrencyTarget, activeTtsJobs.size)
    : getConfiguredTtsConcurrency();
  return edgeQueue.setConcurrency(targetSlots);
}

function setBatchEpisodeConcurrencyTarget(episodeConcurrency) {
  const parsed = Number(episodeConcurrency);
  if (Number.isFinite(parsed) && parsed > 0) {
    currentBatchEpisodeConcurrencyTarget = Math.max(1, Math.min(6, Math.floor(parsed)));
  }
  return syncEdgeQueueConcurrency();
}

function isEdgeTtsCliAvailable() {
  if (cachedEdgeTtsCliAvailable !== null) {
    return cachedEdgeTtsCliAvailable;
  }
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const probe = spawnSync(cmd, ["edge-tts"], { windowsHide: true, stdio: "ignore", timeout: 2000 });
    cachedEdgeTtsCliAvailable = Boolean(probe && probe.status === 0);
  } catch (_) {
    cachedEdgeTtsCliAvailable = false;
  }
  if (!cachedEdgeTtsCliAvailable) {
    console.log("[TTSService] ℹ️ Optional 'edge-tts' Python CLI not installed on PATH — skipping CLI fallback layer to avoid ENOENT spawns.");
  }
  return cachedEdgeTtsCliAvailable;
}

function getAvailableTtsProviders() {
  return {
    nodeEdgeTts: false,
    msEdgeTts: Boolean(MsEdgeTTS),
    edgeTtsCli: isEdgeTtsCliAvailable(),
    googleFallback: true,
  };
}

function isRateLimit429Error(err) {
  if (!err) return false;
  const status = Number(err.status || err.statusCode || err.code || 0);
  if (status === 429) return true;
  const msg = String(err.message || err || "").toLowerCase();
  return msg.includes("429") || msg.includes("too many requests") || msg.includes("rate limit") || msg.includes("throttl");
}

/**
 * 1. បង្កើតសំឡេងតាមរយៈ Microsoft Edge Neural TTS
 * ស្រទាប់ទី 1 (Primary): Fast Node WebSocket (msedge-tts, ~0.5-1.0s, zero Python startup, 3.5s interactive timeout)
 * ស្រទាប់ទី 2 (Fallback / 1 Quick Retry): Persistent Python edge-tts worker / CLI (speech.platform.bing.com + Sec-MS-GEC v2 + MUID)
 * Both single and batch use one bounded provider path; Google is explicit only.
 */
// Requests share a bounded provider path. Use a private temporary file so a
// timed-out stream cannot publish or replace a valid cached clip.
async function synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch, options = {}) {
  if (options.signal?.aborted) {
    throw Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' });
  }
  const defaultBudgetMs = options.batch === true ? 6000 : 5000;
  const maxBudgetMs = options.batch === true ? 11000 : 7000;
  const budgetMs = Math.max(100, Math.min(maxBudgetMs, Number(options.interactiveBudgetMs) || defaultBudgetMs));
  const tts = new MsEdgeTTS({ connectionTimeoutMs: budgetMs, synthesisTimeoutMs: budgetMs });
  const { tempPath, cleanup } = createTtsTempWorkspace(outputPath);
  let audioStream, writeStream, timer, expired = false;
  let abortHandler = null;
  const close = () => {
    // Attach no-op error listeners before destroying so late stream errors never become uncaught.
    try { audioStream?.on?.('error', () => {}); audioStream?.destroy?.(); } catch (_) {}
    try { writeStream?.on?.('error', () => {}); writeStream?.destroy?.(); } catch (_) {}
    try { tts.close?.(); } catch (_) {}
  };
  try {
    const workPromise = (async () => {
      await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
      if (expired) { close(); return; }
      ({ audioStream } = tts.toStream(text, { rate: rate || '+0%', pitch: pitch || '+0Hz' }));
      await new Promise((resolve, reject) => {
        writeStream = fs.createWriteStream(tempPath);
        writeStream.once('finish', resolve);
        writeStream.once('error', reject);
        audioStream.once('error', reject);
        audioStream.pipe(writeStream);
      });
      if (!expired) await validateTtsAudioFile(tempPath, options._timing);
    })();
    // Prevent unhandledRejection when timeout wins Promise.race and close() aborts in-flight streams.
    workPromise.catch(() => {});
    const waits = [
      workPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          const err = new Error('TTS provider timed out — retry this clip');
          err.code = 'TTS_TIMEOUT';
          reject(err);
          close();
        }, budgetMs);
      })
    ];
    if (options.signal) {
      waits.push(new Promise((_, reject) => {
        abortHandler = () => {
          expired = true;
          close();
          reject(Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' }));
        };
        options.signal.addEventListener('abort', abortHandler, { once: true });
        if (options.signal.aborted) abortHandler();
      }));
    }
    await Promise.race(waits);
    if (expired) throw Object.assign(new Error('TTS provider timed out'), { code: 'TTS_TIMEOUT' });
    atomicCommitFile(tempPath, outputPath);
    if (options._synthesisMeta) options._synthesisMeta.actualVoiceId = voiceId;
    return outputPath;
  } finally {
    clearTimeout(timer);
    if (abortHandler) options.signal?.removeEventListener('abort', abortHandler);
    close();
    // On Windows the file handle may close asynchronously after destroy().
    if (writeStream && !writeStream.closed) writeStream.once('close', cleanup);
    else cleanup();
  }
}

// All Edge clients share the upstream rate limit. Never try another Edge
// transport on the same host immediately after a 429. Honor Retry-After when available.
function parseEdgeRetryAfterMs(err, now = Date.now()) {
  const headers = err?.response?.headers || err?.headers;
  const raw = headers?.get?.('retry-after') ?? headers?.['retry-after'] ?? headers?.['Retry-After'];
  const seconds = raw == null || raw === '' ? NaN : Number(raw);
  const date = Number.isFinite(seconds) ? NaN : Date.parse(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}
function createEdgeCooldownError(now = Date.now()) {
  const retryAfterSec = Math.max(1, Math.ceil((edgeTtsRateLimitCooldownUntil - now) / 1000));
  return Object.assign(new Error('Edge TTS rate limited'), { code: 'TTS_RATE_LIMIT', status: 429, retryAfterSec });
}
function registerEdgeRateLimit(err, now = Date.now()) {
  const headerDelayMs = parseEdgeRetryAfterMs(err, now);
  // Concurrent 429 responses belong to one pressure event; don't multiply the
  // fallback delay per worker. A new rejection after cooldown escalates it.
  if (edgeTtsRateLimitCooldownUntil <= now) edgeRateLimitStreak = Math.min(edgeRateLimitStreak + 1, 4);
  const fallbackMs = Math.min(60000, 10000 * 2 ** (edgeRateLimitStreak - 1));
  const delay = headerDelayMs !== null
    ? headerDelayMs
    : (edgeTtsRateLimitCooldownUntil > now ? edgeTtsRateLimitCooldownUntil - now : fallbackMs);
  edgeTtsRateLimitCooldownUntil = Math.max(edgeTtsRateLimitCooldownUntil, now + Math.max(1000, delay));
  return createEdgeCooldownError(now);
}
function normalizeEdgeError(err) {
  if (err?.code === 'TTS_RATE_LIMIT') return err;
  if (isRateLimit429Error(err)) return registerEdgeRateLimit(err);
  const message = String(err?.message || err || '');
  if (err?.code === 'TTS_TIMEOUT' || /timed?\s*out|timeout|ETIMEDOUT/i.test(message)) {
    return Object.assign(new Error('Edge TTS connection or synthesis timed out'), { code: 'TTS_TIMEOUT', status: 504 });
  }
  return err instanceof Error ? err : new Error(message);
}

// Primary: Fast Node WebSocket (msedge-tts on api.msedgeservices.com, 3.5s interactive timeout, zero Python startup).
// Fallback (1 quick retry): Persistent Python edge-tts worker / CLI (speech.platform.bing.com + Sec-MS-GEC v2 + MUID).
// If api.msedgeservices.com returns 429, park msedge-tts for its cooldown and immediately rescue via Python
// (different upstream endpoint). Only enter global cooldown when Python also returns 429 or is unavailable.
async function synthesizeInteractivePreferred(text, voiceId, outputPath, rate, pitch, options = {}) {
  if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
  const isBatch = options.batch === true;
  const primaryBudgetMs = Number(options.interactiveBudgetMs) || (options.interactive === true || isBatch ? 3500 : 5000);
  const fallbackTimeoutMs = 7000;
  const hasPythonFallback = isEdgeTtsCliAvailable();

  // In Batch mode, go straight to the warm Persistent Python edge-tts worker (consistent ~1.0s/clip,
  // avoids Node WebSocket 3.5-12s TTS_TIMEOUT stalls under 9 concurrent workers).
  // Keep Node WebSocket first for single interactive clicks (unless in cooldown).
  if ((isBatch || msEdgeRateLimitCooldownUntil > Date.now()) && hasPythonFallback) {
    try {
      return await synthesizeEditedTextWithPython(text, voiceId, outputPath, rate, pitch, {
        ...options,
        pythonMaxAttempts: isBatch ? 1 : 2,
        pythonPerAttemptMs: fallbackTimeoutMs,
        pythonBudgetMs: isBatch ? fallbackTimeoutMs + 1000 : 8000,
      });
    } catch (pyErr) {
      const normalizedPy = normalizeEdgeError(pyErr);
      // Bing Speech (Python) occasionally drops specific Khmer phrases with close-code 1006;
      // if it is NOT a 429 and not cancelled, try one cross-host rescue via Node WebSocket.
      if (
        normalizedPy.code === 'TTS_EMPTY_STREAM' &&
        !options.signal?.aborted &&
        edgeTtsRateLimitCooldownUntil <= Date.now() &&
        msEdgeRateLimitCooldownUntil <= Date.now()
      ) {
        try {
          return await synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch, {
            ...options,
            interactiveBudgetMs: primaryBudgetMs,
          });
        } catch (_) {}
      }
      throw normalizedPy;
    }
  }

  try {
    const res = await synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch, {
      ...options,
      interactiveBudgetMs: primaryBudgetMs,
    });
    msEdgeConsecutiveFailures = 0;
    return res;
  } catch (err) {
    const is429 = err?.code === 'TTS_RATE_LIMIT' || isRateLimit429Error(err);
    if (is429) {
      if (!hasPythonFallback) {
        throw registerEdgeRateLimit(err);
      }
      const now = Date.now();
      msEdgeConsecutiveFailures = 0;
      const cooldownMs = Math.max(15000, parseEdgeRetryAfterMs(err, now) ?? 15000);
      msEdgeRateLimitCooldownUntil = Math.max(msEdgeRateLimitCooldownUntil, now + cooldownMs);
      if (options.signal?.aborted) throw normalizeEdgeError(err);
      try {
        return await synthesizeEditedTextWithPython(text, voiceId, outputPath, rate, pitch, {
          ...options,
          pythonMaxAttempts: 1,
          pythonPerAttemptMs: fallbackTimeoutMs,
          pythonBudgetMs: fallbackTimeoutMs + 1000,
        });
      } catch (pyErr) {
        throw normalizeEdgeError(pyErr);
      }
    }

    const normalized = normalizeEdgeError(err);
    if (options.signal?.aborted || !isTransientTtsError(normalized)) {
      throw normalized;
    }
    if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();

    // Circuit-breaker: park Node WebSocket after two consecutive timeouts or empty streams.
    const isCircuitBreakerFailure = normalized.code === 'TTS_TIMEOUT' || normalized.code === 'TTS_EMPTY_STREAM';
    if (isCircuitBreakerFailure) {
      msEdgeConsecutiveFailures += 1;
      if (hasPythonFallback && msEdgeConsecutiveFailures >= 2) {
        msEdgeRateLimitCooldownUntil = Math.max(msEdgeRateLimitCooldownUntil, Date.now() + 15000);
      }
    } else {
      msEdgeConsecutiveFailures = 0;
    }

    // 1 quick fallback/retry: prefer persistent Python worker/CLI (different host), else 1 quick Node WS retry
    if (hasPythonFallback) {
      console.warn?.(`[TTS] Node WebSocket failed (${normalized.code || normalized.message}) — falling back to Python edge-tts (${fallbackTimeoutMs}ms)...`);
      try {
        return await synthesizeEditedTextWithPython(text, voiceId, outputPath, rate, pitch, {
          ...options,
          pythonMaxAttempts: 1,
          pythonPerAttemptMs: fallbackTimeoutMs,
          pythonBudgetMs: fallbackTimeoutMs + 1000,
        });
      } catch (fallbackError) {
        throw normalizeEdgeError(fallbackError);
      }
    }
    if (!isBatch) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (options.signal?.aborted || edgeTtsRateLimitCooldownUntil > Date.now()) throw normalized;
      try {
        return await synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch, {
          ...options,
          interactiveBudgetMs: primaryBudgetMs,
        });
      } catch (retryError) {
        throw normalizeEdgeError(retryError);
      }
    }
    throw normalized;
  }
}

// Python edge-tts transport with bounded retries for transient Microsoft
// Edge Khmer stalls (close-code 1006 / TTS_EMPTY_STREAM / TTS_TIMEOUT).
// Interactive single-clip defaults to 5000ms per attempt with 1 quick retry (max 2 attempts).
// Never retries confirmed 429 rate limits or missing CLI.
async function synthesizeEditedTextWithPython(text, voiceId, outputPath, rate, pitch, options = {}) {
  if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
  const { tempPath, cleanup } = createTtsTempWorkspace(outputPath);
  const isBatch = options.batch === true;
  const perAttemptCapMs = Number(options.pythonPerAttemptMs) || 7000;
  const maxAttempts = Number(options.pythonMaxAttempts) || (isBatch ? 3 : 2);
  const totalBudgetMs = Number(options.pythonBudgetMs) || 8000;
  const startedAt = Date.now();
  try {
    let attemptText = text;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
      const remainingMs = totalBudgetMs - (Date.now() - startedAt);
      const attemptTimeoutMs = attempt === 1
        ? Math.min(perAttemptCapMs, Math.max(3000, remainingMs))
        : Math.min(perAttemptCapMs, Math.max(2500, remainingMs));
      try {
        await runPythonEdgeTts({
          text: attemptText,
          voiceId,
          outputPath: tempPath,
          rate,
          pitch,
          timeoutMs: attemptTimeoutMs,
          signal: options.signal,
        });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = String(err?.code || '').toUpperCase();
        const msg = String(err?.message || err || '').toLowerCase();
        const is429 = Number(err?.status || err?.statusCode) === 429 || code === 'TTS_RATE_LIMIT' || /\b429\b|too many requests|rate limit/i.test(msg);
        const isRetryable = !is429 && code !== 'TTS_PYTHON_MISSING' && (
          code === 'TTS_EMPTY_STREAM' ||
          code === 'TTS_TIMEOUT' ||
          code === 'ECONNRESET' ||
          code === 'ETIMEDOUT' ||
          code === 'EPIPE' ||
          /connection closed before audio|close code 1006|timed?\s*out|econnreset|epipe|broken pipe|worker exited|socket|disconnected/i.test(msg)
        );
        const backoffMs = attempt === 1 ? 200 : 400;
        const leftAfterBackoff = totalBudgetMs - (Date.now() - startedAt) - backoffMs;
        if (!isRetryable || attempt >= maxAttempts || leftAfterBackoff < 3000 || options.signal?.aborted) {
          throw err;
        }
        // On 1006 for short unpunctuated Khmer phrases, also append Khmer sentence stop (។).
        if (code === 'TTS_EMPTY_STREAM' && !/[។!?？.,]$/u.test(attemptText)) {
          attemptText = attemptText + '។';
        }
        console.warn?.(`[TTS] Python edge-tts attempt ${attempt}/${maxAttempts} failed (${code || err.message}) — retrying in ${backoffMs}ms...`);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }
    if (lastErr) throw lastErr;
    if (options.signal?.aborted) {
      throw Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' });
    }
    await validateTtsAudioFile(tempPath, options._timing);
    if (options.signal?.aborted) {
      throw Object.assign(new Error('TTS request cancelled'), { code: 'TTS_CANCELLED' });
    }
    atomicCommitFile(tempPath, outputPath);
    if (options._synthesisMeta) options._synthesisMeta.actualVoiceId = voiceId;
    console.log('[TTS] Python edge-tts: ' + voiceId);
    return outputPath;
  } catch (err) {
    throw normalizeEdgeError(err);
  } finally {
    cleanup();
  }
}

const EDGE_RATE_LIMIT_EPISODE_PAUSE_MS = 30000;

function isRateLimitOr503Error(err) {
  if (!err) return false;
  if (isRateLimit429Error(err)) return true;
  const status = Number(err.status || err.statusCode || 0);
  const code = String(err.code || "").toUpperCase();
  if (status === 503 || code === "TTS_BUSY" || code === "TTS_RATE_LIMIT") return true;
  const msg = String(err.message || err || "").toLowerCase();
  return /\b503\b|service unavailable|too many requests|rate limit/i.test(msg);
}

function getRateLimitOr503Status(err) {
  if (isRateLimit429Error(err) || String(err?.code || "").toUpperCase() === "TTS_RATE_LIMIT") return 429;
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 429 || status === 503) return status;
  return 503;
}

function sleepAbortable(ms, signal) {
  const waitMs = Math.max(0, Number(ms) || 0);
  if (waitMs <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, waitMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function synthesizeWithEdgeNeural(text, voiceId, outputPath, rate = "+0%", pitch = "+0Hz", options = {}) {
  const cleanText = cleanTextForTts(text);
  if (!cleanText) throw new Error("អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ (Empty text)!");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const isBatch = options.batch === true;
  const batchMaxTurns = isBatch ? 4 : 1;
  let turnText = cleanText;
  for (let turn = 1; turn <= batchMaxTurns; turn++) {
    try {
      return await edgeQueue.run(async ({ holdUntil } = {}) => {
        const started = Date.now();
        const providerOptions = {
          ...options,
          holdUntil,
          ...(isBatch ? { pythonMaxAttempts: 1, pythonBudgetMs: 8000 } : { interactiveBudgetMs: Number(options.interactiveBudgetMs) || 5000 }),
        };
        const result = await synthesizeInteractivePreferred(turnText, voiceId, outputPath, rate, pitch, providerOptions);
        if (edgeTtsRateLimitCooldownUntil <= started) edgeRateLimitStreak = 0;
        return result;
      }, { interactive: !isBatch, signal: options.signal });
    } catch (err) {
      const code = String(err?.code || "").toUpperCase();
      const is429Or503 = isRateLimitOr503Error(err);
      if (isBatch && is429Or503) {
        const status = getRateLimitOr503Status(err);
        try {
          options.onRateLimit?.({ status, err, pauseMs: EDGE_RATE_LIMIT_EPISODE_PAUSE_MS });
        } catch (_) {}
      }
      const canRetryRateLimit = isBatch && !options.outerRateLimitRetry && is429Or503 && turn < batchMaxTurns && !options.signal?.aborted;
      const canYieldRetry = isBatch && !is429Or503 && turn < batchMaxTurns && !options.signal?.aborted &&
        (code === "TTS_EMPTY_STREAM" || code === "TTS_TIMEOUT" || code === "ECONNRESET" || code === "ETIMEDOUT");
      if (!canRetryRateLimit && !canYieldRetry) throw err;
      if (canRetryRateLimit) {
        const retryAfterMs = Math.max(0, Number(err?.retryAfterSec || 0) * 1000);
        const cooldownRemainingMs = Math.max(0, edgeTtsRateLimitCooldownUntil - Date.now());
        const expBackoffMs = Math.min(30000, 1500 * (2 ** (turn - 1))) + Math.floor(Math.random() * 400);
        const waitMs = Math.min(35000, Math.max(expBackoffMs, retryAfterMs, cooldownRemainingMs));
        console.warn(`[TTS] Edge TTS ${getRateLimitOr503Status(err)} on cue — backing off ${Math.round(waitMs / 1000)}s (turn ${turn}/${batchMaxTurns - 1})...`);
        const ok = await sleepAbortable(waitMs, options.signal);
        if (!ok) throw Object.assign(new Error("TTS request cancelled"), { code: "TTS_CANCELLED" });
        continue;
      }
      if (code === "TTS_EMPTY_STREAM") {
        if (!/[។!?？.,]$/u.test(turnText)) {
          turnText = turnText + "។";
        } else if (turn >= 2 && /។+$/u.test(turnText)) {
          const stripped = turnText.replace(/។+$/u, "").trim();
          if (stripped) turnText = stripped;
        }
      }
      const ok = await sleepAbortable(turn === 1 ? 350 : 750, options.signal);
      if (!ok) throw Object.assign(new Error("TTS request cancelled"), { code: "TTS_CANCELLED" });
    }
  }
}

/**
 * Split Khmer/multilingual text into safe chunks for Google Translate TTS so
 * percent-encoded UTF-8 URL length (Khmer = 9 chars/codepoint) never triggers HTTP 400/414
 * and Khmer consonant+coeng+vowel clusters are never torn apart.
 */
function segmentKhmerGraphemes(text = "") {
  if (!text) return [];
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const seg = new Intl.Segmenter("km", { granularity: "grapheme" });
    return Array.from(seg.segment(text), (s) => s.segment);
  }
  const chars = Array.from(text);
  const clusters = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0);
    const isDependent = (cp >= 0x17B6 && cp <= 0x17D3) || cp === 0x17DD;
    const prevEndsWithCoeng = clusters.length > 0 && clusters[clusters.length - 1].endsWith("\u17D2");
    if ((isDependent || prevEndsWithCoeng) && clusters.length > 0) {
      clusters[clusters.length - 1] += ch;
    } else {
      clusters.push(ch);
    }
  }
  return clusters;
}

function splitTextForGoogleTts(text = "", { maxRawChars = 180, maxEncodedLen = 450 } = {}) {
  const cleaned = cleanTextForTts(text);
  if (!cleaned) return [];
  const fits = (str) => str.length <= maxRawChars && encodeURIComponent(str).length <= maxEncodedLen;
  if (fits(cleaned)) return [cleaned];

  const chunks = [];
  const pushGraphemes = (run) => {
    const graphemes = segmentKhmerGraphemes(run);
    let cur = "";
    for (const g of graphemes) {
      const cand = cur + g;
      if (cur && !fits(cand)) {
        if (cur.trim()) chunks.push(cur.trim());
        cur = g;
      } else {
        cur = cand;
      }
    }
    if (cur.trim()) chunks.push(cur.trim());
  };

  const pushPiece = (piece) => {
    const trimmed = piece.trim();
    if (!trimmed) return;
    if (fits(trimmed)) {
      if (chunks.length > 0) {
        const joined = `${chunks[chunks.length - 1]} ${trimmed}`;
        if (fits(joined)) {
          chunks[chunks.length - 1] = joined;
          return;
        }
      }
      chunks.push(trimmed);
      return;
    }
    const words = trimmed.split(/[\s\u200B]+/).filter(Boolean);
    if (words.length > 1) {
      let cur = "";
      for (const word of words) {
        if (!fits(word)) {
          if (cur) { chunks.push(cur); cur = ""; }
          pushGraphemes(word);
          continue;
        }
        const cand = cur ? `${cur} ${word}` : word;
        if (fits(cand)) {
          cur = cand;
        } else {
          if (cur) chunks.push(cur);
          cur = word;
        }
      }
      if (cur) chunks.push(cur);
      return;
    }
    pushGraphemes(trimmed);
  };

  const clauses = cleaned.match(/[^។!?？.,;:\n]+[។!?？.,;:\n]*/gu) || [cleaned];
  for (const clause of clauses) {
    pushPiece(clause);
  }
  return chunks.filter(Boolean);
}

async function fetchGoogleTtsChunk(chunkText, { timeoutMs = 12000 } = {}) {
  const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunkText)}&tl=km&client=tw-ob`;
  let request, response, timer;
  try {
    const deadline = Object.assign(new Error("Google TTS request timed out"), { code: "TTS_TIMEOUT" });
    timer = setTimeout(() => {
      request?.destroy(deadline);
      response?.destroy(deadline);
    }, timeoutMs);
    response = await new Promise((resolve, reject) => {
      request = https.get(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      }, resolve);
      request.once("error", reject);
    });
    if (response.statusCode !== 200) {
      const status = response.statusCode;
      response.destroy();
      const err = new Error(`Google TTS HTTP Status ${status}`);
      err.status = status;
      if (status === 429) err.code = "TTS_RATE_LIMIT";
      throw err;
    }
    const contentType = String(response.headers?.["content-type"] || "").toLowerCase();
    if (contentType && !/(audio|mpeg|octet-stream)/i.test(contentType)) {
      response.destroy();
      const err = new Error(`Google TTS returned non-audio content-type: ${contentType}`);
      err.code = "TTS_INVALID_CONTENT_TYPE";
      throw err;
    }
    const parts = [];
    await new Promise((resolve, reject) => {
      response.on("data", (d) => parts.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
      response.once("end", resolve);
      response.once("error", reject);
    });
    const buf = Buffer.concat(parts);
    if (!buf.length) {
      throw Object.assign(new Error("Google TTS returned empty audio body"), { code: "TTS_EMPTY_STREAM" });
    }
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 2. បង្កើតសំឡេងតាមរយៈ Google Translate TTS Khmer (Fallback)
 */
async function synthesizeWithGoogleFallback(text, outputPath, options = {}) {
  const chunks = splitTextForGoogleTts(text, {
    maxRawChars: options.maxRawChars || 180,
    maxEncodedLen: options.maxEncodedLen || 450,
  });
  if (chunks.length === 0) throw new Error("អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ (Empty text)!");
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const { tempPath, cleanup } = createTtsTempWorkspace(outputPath);
  const fetchChunk = typeof options._fetchChunkFn === "function" ? options._fetchChunkFn : fetchGoogleTtsChunk;
  const validateAudio = typeof options._validateAudioFn === "function" ? options._validateAudioFn : validateTtsAudioFile;
  const chunkDelayMs = Number.isFinite(Number(options.chunkDelayMs)) ? Number(options.chunkDelayMs) : 120;
  try {
    const buffers = [];
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0 && chunkDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, chunkDelayMs));
      }
      const chunkBuf = await fetchChunk(chunks[i], { timeoutMs: options.timeoutMs || 12000 });
      buffers.push(chunkBuf);
    }
    fs.writeFileSync(tempPath, Buffer.concat(buffers));
    await validateAudio(tempPath);
    atomicCommitFile(tempPath, outputPath);
    if (options._synthesisMeta) options._synthesisMeta.actualVoiceId = "google-km-standard";
    return outputPath;
  } finally {
    cleanup();
  }
}

function resolvePriorSegmentAudioPath(segment = {}, uploadsDir = "") {
  if (!segment) return null;
  const safeUploadsDir = typeof uploadsDir === "string" && uploadsDir.trim() ? uploadsDir.trim() : null;
  const resolvedBase = safeUploadsDir ? path.resolve(safeUploadsDir) : null;
  const candidates = [];
  if (segment.audioPath && typeof segment.audioPath === "string") {
    candidates.push(segment.audioPath);
  }
  if (segment.audioFile && typeof segment.audioFile === "string") {
    if (safeUploadsDir) candidates.push(path.join(safeUploadsDir, path.basename(segment.audioFile)));
    else candidates.push(segment.audioFile);
  }
  if (segment.audioUrl && typeof segment.audioUrl === "string") {
    const cleanUrl = segment.audioUrl.split("?")[0];
    if (cleanUrl) {
      if (safeUploadsDir) candidates.push(path.join(safeUploadsDir, path.basename(cleanUrl)));
      else candidates.push(cleanUrl);
    }
  }
  for (const cand of candidates) {
    try {
      const resolved = path.resolve(cand);
      const insideDir = resolvedBase ? (resolved.startsWith(resolvedBase + path.sep) || resolved === resolvedBase) : true;
      if (insideDir && fs.existsSync(resolved) && fs.statSync(resolved).size > 200) {
        return resolved;
      }
    } catch (_) {}
  }
  return null;
}

/**
 * 3. បង្កើតសំឡេងសម្រាប់ឃ្លាមួយ (Single Segment) រួមជាមួយ Auto Time-Stretch (atempo)
 */
function hasUnresolvedCharacterVoiceConflict(segment, options = {}) {
  return Boolean(segment?.characterVoiceConflict && !options.forceVoice && !segment.userOverridden && !segment.manualCharacterOverridden && !segment.voiceOverride && segment.voiceAssignmentSource !== 'manual');
}

async function generateSingleSegmentAudioInternal(segment, uploadsDir, options = {}) {
  if (shouldSkipNonSpeechTts(segment)) return markNonSpeechSkipped(segment);
  if (hasUnresolvedCharacterVoiceConflict(segment, options)) {
    const err = new Error('Character voice conflict: verify the speaker or select the voice manually before re-TTS');
    err.code = 'CHARACTER_VOICE_CONFLICT';
    throw err;
  }
  const { autoStretch = true, maxSpeed = DEFAULT_AUTO_STRETCH_MAX_SPEED, pitch = "+0Hz" } = options;
  const timing = options._timing && typeof options._timing === "object" ? options._timing : null;
  const measureDuration = async (filePath) => {
    const t0 = Date.now();
    const dur = await getMediaDuration(filePath);
    if (timing) timing.ffprobeMs += Date.now() - t0;
    return dur;
  };
  const safeMaxAutoSpeed = Math.min(
    HARD_MAX_AUTO_STRETCH_SPEED,
    Math.max(1.0, Number(maxSpeed) || DEFAULT_AUTO_STRETCH_MAX_SPEED)
  );

  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const speedInfo = resolveSegmentSpeed(segment, options);
  const rate = speedInfo.rate;
  const hasExplicitUserSpeed = speedInfo.hasExplicitUserSpeed;
  // Strictly guarantee zero double speed-up: Edge TTS ALWAYS synthesizes at "+0%" and FFmpeg atempo runs at most once.
  const edgeSynthRate = "+0%";
  const effectiveAutoStretch = Boolean(autoStretch) && !hasExplicitUserSpeed && edgeSynthRate === "+0%";

  let rawText = segment.khmer || segment.khmerText || segment.khmerTranslatedText || segment.text || "";
  let acknowledgment = validateKhmerAcknowledgment(rawText, getSegmentChineseText(segment), segment);
  if (!acknowledgment.valid && acknowledgment.code === "ACKNOWLEDGMENT_GENDER_MISMATCH" && (options.voiceSwitch || options.forceVoice)) {
    if (alignAcknowledgmentGenderToSegment(segment)) {
      rawText = segment.khmer || segment.khmerText || segment.khmerTranslatedText || segment.text || "";
      acknowledgment = validateKhmerAcknowledgment(rawText, getSegmentChineseText(segment), segment);
    }
  }
  if (!acknowledgment.valid) {
    const err = new Error(acknowledgment.reason);
    err.code = acknowledgment.code;
    throw err;
  }
  const textToSpeak = cleanTextForTts(rawText);
  if (!textToSpeak || isPlaceholderOrEmptyTtsText(rawText)) {
    throw new Error(
      textToSpeak === "សន្ទនា"
        ? "អត្ថបទ \"សន្ទនា\" ជាពាក្យជំនួសទទេ (Empty text / Untranslated placeholder)!"
        : "អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ (Empty text)!"
    );
  }
  const normalizeKnownGender = (g) => {
    const v = String(g || "").trim().toLowerCase();
    if (v === "female" || v === "f" || v === "ស្រី" || v === "girl" || v === "woman") return "female";
    if (v === "male" || v === "m" || v === "ប្រុស" || v === "boy" || v === "man") return "male";
    return "";
  };
  const speakerKeyName = String(segment.speaker || segment.speakerName || "").trim();
  const isGenericSpk = !speakerKeyName || speakerKeyName === "តួអង្គ" || speakerKeyName.toLowerCase() === "speaker";
  const spkReg = options.speakerRegistry || segment.speakerRegistry || {};
  const regEntry =
    (segment.speakerId && spkReg[segment.speakerId]) ||
    (!isGenericSpk && spkReg[speakerKeyName]) ||
    Object.values(spkReg).find((r) => r && (
      (r.speakerId && (r.speakerId === segment.speakerId || r.id === segment.speakerId)) ||
      (!isGenericSpk && (r.speakerName === speakerKeyName || r.name === speakerKeyName))
    )) ||
    null;
  const mapVoice = options.speakerMap
    ? ((segment.speakerId && options.speakerMap[segment.speakerId]) || (!isGenericSpk && options.speakerMap[speakerKeyName]) || null)
    : null;
  const registryVoice = regEntry?.voiceId || regEntry?.khmerVoiceId || mapVoice || null;
  const regIsManual = Boolean(regEntry?.userOverridden) || regEntry?.voiceAssignmentSource === "manual";
  const isExplicitSegmentManual = Boolean(
    segment.genderSource === "manual" ||
    segment.userOverridden ||
    segment.voiceAssignmentSource === "manual" ||
    segment.voiceOverride ||
    segment.manualCharacterOverridden
  );
  const isManualSegment = isExplicitSegmentManual || regIsManual;
  const isPitchScanGender = Boolean(
    segment.genderSource === "auto" ||
    segment.voiceAssignmentSource === "pitch_scan" ||
    segment.genderDetectionSource === "pitch_scan"
  );

  const hasVerifiedStep1 = Boolean(
    segment.speakerStatus === "verified" ||
    segment.speakerVerified === true ||
    segment.voiceAssignmentSource === "srt_gender_tag" ||
    segment.voiceAssignmentSource === "csv_gender_import" ||
    segment.voiceAssignmentSource === "pitch_scan" ||
    segment.voiceAssignmentSource === "multimodal_verified" ||
    segment.voiceAssignmentSource === "series_glossary"
  );
  const knownSegGender = regIsManual && !isExplicitSegmentManual
    ? (normalizeKnownGender(regEntry?.voiceGender || regEntry?.gender) || normalizeKnownGender(segment.gender) || normalizeKnownGender(segment.voiceGender))
    : (
        normalizeKnownGender(segment.gender) ||
        normalizeKnownGender(segment.voiceGender) ||
        normalizeKnownGender(segment.speakerGender) ||
        normalizeKnownGender(regEntry?.voiceGender || regEntry?.gender) ||
        (hasVerifiedStep1 ? "" : normalizeKnownGender(detectSpeakerGender(speakerKeyName, "", "")))
      );

  const segGender = knownSegGender || "unknown";
  let rawAssignedVoice;
  if ((options.forceVoice || options.honorResolvedVoice) && options.voiceId) {
    rawAssignedVoice = options.voiceId;
  } else if (isExplicitSegmentManual) {
    const manualGenderVoice = knownSegGender === "female"
      ? "km-KH-SreymomNeural"
      : (knownSegGender === "male" ? "km-KH-PisethNeural" : null);
    rawAssignedVoice = segment.voiceOverride || manualGenderVoice || segment.khmerVoiceId || segment.voiceId || segment.voice || registryVoice || options.voiceId;
  } else if (regIsManual && registryVoice) {
    rawAssignedVoice = registryVoice;
  } else if (isPitchScanGender && (knownSegGender === "female" || knownSegGender === "male")) {
    rawAssignedVoice = knownSegGender === "female" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
  } else if (segment.characterVoiceLocked || segment.characterVoiceConflict) {
    // A stale name-keyed speakerMap must not override the identity-scoped decision.
    rawAssignedVoice = segment.khmerVoiceId || segment.voiceId || segment.voice || registryVoice || options.voiceId;
  } else if (isManualSegment) {
    rawAssignedVoice = segment.voiceOverride || segment.khmerVoiceId || segment.voiceId || segment.voice || registryVoice || options.voiceId;
  } else if (registryVoice) {
    rawAssignedVoice = registryVoice;
  } else if (knownSegGender === "female" || knownSegGender === "male") {
    rawAssignedVoice = knownSegGender === "female" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
  } else {
    rawAssignedVoice = segment.khmerVoiceId || segment.voice || segment.voiceId || options.voiceId;
  }
  const voiceId = resolveKhmerVoice(rawAssignedVoice, segGender);

  console.log(`[TTS] Segment #${segment.id || 'N/A'} synthesis params: voice=${voiceId}, rate=${rate}, requestedSpeed=${speedInfo.requested ?? 'default'}, userCustomSpeed=${hasExplicitUserSpeed}, autoStretch=${effectiveAutoStretch}`);

  const cleanId = String(segment.id || Date.now()).replace(/[^a-zA-Z0-9_-]/g, "_");
  const epPrefix = options.episodeId ? `ep_${String(options.episodeId).replace(/[^a-zA-Z0-9_-]/g, "_")}_` : (segment.episodeId ? `ep_${String(segment.episodeId).replace(/[^a-zA-Z0-9_-]/g, "_")}_` : "");

  // Inner-Thought & Audio Effect Metadata
  const deliveryType = options.deliveryType || segment.deliveryType || "out_loud";
  const isThought = deliveryType === "inner_thought";
  const audioEffect = isThought
    ? (options.audioEffect || (segment.deliveryType === "inner_thought" ? segment.audioEffect : null) || "inner_thought_reverb")
    : "none";
  const effectConfig = isThought
    ? resolveInnerThoughtEffectConfig(options.effectConfig || segment.effectConfig)
    : null;
  const deliveryOverride = Boolean(options.deliveryOverride !== undefined ? options.deliveryOverride : segment.deliveryOverride);

  // Compute exact cache key & provenance incorporating text, voiceId, pitch, deliveryType, effectConfig, rate, and speed mode
  const pitchStr = String(pitch || "+0Hz");
  const textHash = computeTextSha256(textToSpeak);
  const requestedOrigSpeed = Number(speedInfo.numericSpeed ?? 1.0);
  const effectConfigKey = buildEffectConfigKey(deliveryType, audioEffect, effectConfig);
  const effectKey = effectConfigKey;
  const speedCacheMode = hasExplicitUserSpeed ? "custom" : (effectiveAutoStretch ? "fit" : "raw");
  const resolvedSpeedValueForSig = (sInfo, seg) => (
    (sInfo.valid && sInfo.provided)
      ? (typeof sInfo.requested === "string" && sInfo.requested.trim().toLowerCase() === "normal"
        ? "normal"
        : (sInfo.numericSpeed ?? 1.0))
      : (seg.speed ?? "normal")
  );
  const resolvedSpeedValue = resolvedSpeedValueForSig(speedInfo, segment);
  const pitchCacheTag = pitchStr !== "+0Hz" ? `__${pitchStr}` : "";
  const cacheKey = `${textToSpeak}__${voiceId}__${deliveryType}__${effectKey}__${rate}__${speedCacheMode}__lt1${pitchCacheTag}`;
  const cacheHash = crypto.createHash("md5").update(cacheKey).digest("hex").substring(0, 8);
  const legacyRateHash = crypto.createHash("md5").update(`${textToSpeak}__${voiceId}__${deliveryType}__${effectKey}__${rate}__${speedCacheMode}`).digest("hex").substring(0, 8);
  const legacyBaseHash = crypto.createHash("md5").update(`${textToSpeak}__${voiceId}__${deliveryType}__${effectKey}`).digest("hex").substring(0, 8);
  const typeTag = isThought ? "thought" : "voice";
  let fileName = `${epPrefix}seg_${cleanId}_${voiceId}_${typeTag}_${cacheHash}.mp3`;
  let outputPath = path.join(uploadsDir, fileName);

  const rawStartSec = Number(segment.startSeconds ?? segment.startSec ?? parseTimeToSec(segment.start, 0));
  const preserveTrimFields = options.preserveTrim === true || (!options.forceRegen && options.preserveTrim !== false);
  const preservedShiftedStart = resolvePreservedAudioStart(segment, preserveTrimFields, rawStartSec, options.voiceSwitch === true);
  const startSec = rawStartSec;
  const endSec = Number(segment.endSeconds ?? segment.endSec ?? parseTimeToSec(segment.end, startSec + 2.5));

  // Explicit Three-Duration Model:
  // 1. sourceSpeechDuration: original dialogue timing reference for lip-sync evaluation (immutable reference)
  const sourceSpeechDuration = (typeof segment.sourceSpeechDuration === 'number' && segment.sourceSpeechDuration > 0)
    ? segment.sourceSpeechDuration
    : (typeof segment.sourceEndSec === 'number' && typeof segment.sourceStartSec === 'number' && segment.sourceEndSec > segment.sourceStartSec)
      ? parseFloat((segment.sourceEndSec - segment.sourceStartSec).toFixed(2))
      : parseFloat((endSec - startSec).toFixed(2));

  // 2. availableSlotDuration: hard non-overlap boundary clamped strictly to the clip's own script slot [startSec, endSec]
  const ownSlotDuration = (Number.isFinite(endSec) && Number.isFinite(startSec) && endSec > startSec)
    ? parseFloat((endSec - startSec).toFixed(3))
    : null;
  const rawAvailableSlotDuration = (typeof segment.availableSlotDuration === 'number' && segment.availableSlotDuration > 0)
    ? segment.availableSlotDuration
    : (typeof segment.slotDuration === 'number' && segment.slotDuration > 0)
      ? segment.slotDuration
      : (typeof options.targetDurationSec === 'number' && options.targetDurationSec > 0 ? options.targetDurationSec : sourceSpeechDuration);
  const availableSlotDuration = (ownSlotDuration !== null && ownSlotDuration > 0)
    ? Math.min(rawAvailableSlotDuration, ownSlotDuration)
    : rawAvailableSlotDuration;

  const targetDuration = availableSlotDuration;

  let finalDuration = targetDuration;
  let originalDuration = targetDuration;
  let naturalSpeechDuration = targetDuration;
  let appliedSpeed = hasExplicitUserSpeed ? (speedInfo.numericSpeed || 1.0) : 1.0;
  let usedCache = false;
  let actualVoiceId = voiceId;
  let voiceMatchesRequested = true;
  let cacheProvMeta = null;

  // Never trust segment.rawAudioPath without verifying matching voiceId, textHash, pitch, and unscaled 1.0x provenance
  const rawPathProv = (
    segment.rawAudioPath &&
    (!segment.rawVoiceId || segment.rawVoiceId === voiceId)
  )
    ? verifyAudioFileProvenance(
        segment.rawAudioPath,
        { voiceId, textHash, pitch: pitchStr, requireUnscaledBase: true },
        { uploadsDir }
      )
    : { valid: false, reason: "no_or_mismatch_raw_voice" };
  let rawFilePath = rawPathProv.valid ? path.resolve(segment.rawAudioPath) : null;
  let rawFileName = rawFilePath ? path.basename(rawFilePath) : null;

function isCachedOutputSlotCompatible(meta, {
  speedCacheMode,
  availableSlotDuration,
  safeMaxAutoSpeed,
  sourceSpeechDuration,
}) {
  if (speedCacheMode !== "fit") return true;
  if (!meta || typeof meta !== "object") return false;
  if (Number.isFinite(Number(meta.availableSlotDuration)) && Number(meta.availableSlotDuration) > 0) {
    if (Math.abs(Number(meta.availableSlotDuration) - availableSlotDuration) > 0.05) return false;
    if (Number.isFinite(Number(meta.maxAutoSpeed)) && Number(meta.maxAutoSpeed) > 0) {
      if (Math.abs(Number(meta.maxAutoSpeed) - safeMaxAutoSpeed) > 0.02) return false;
    }
    return true;
  }
  const recordedApplied = Number(meta.appliedSpeed ?? 1.0);
  const natDur = Number(meta.naturalAudioDuration || 0) || (
    Number(meta.audioDurationSec || 0) > 0 && recordedApplied > 0
      ? Number(meta.audioDurationSec) * recordedApplied
      : 0
  );
  if (!(natDur > 0)) return false;
  const safeSlotTarget = Math.max(0.20, parseFloat((availableSlotDuration - 0.100).toFixed(3)));
  const ratio = natDur / safeSlotTarget;
  if (
    ratio <= 1.02 &&
    natDur >= 0.80 &&
    sourceSpeechDuration >= 0.80 &&
    natDur < sourceSpeechDuration * 0.50 &&
    sourceSpeechDuration <= availableSlotDuration
  ) {
    return false;
  }
  const expectedSpeed = ratio > 1.02 ? Math.min(safeMaxAutoSpeed, ratio) : 1.0;
  return Math.abs(recordedApplied - expectedSpeed) <= 0.03;
}

  // 1. Check if an exact provenance-verified cached version of this audio already exists
  let cacheCandidatePath = null;
  let localCacheInvalidated = false;
  const outputProvExpected = {
    voiceId,
    textHash,
    pitch: pitchStr,
    rate,
    originalSpeed: requestedOrigSpeed,
    speedCacheMode,
    deliveryType,
    effectConfigKey,
  };
  const allowBatchRedoOutputCache = Boolean(
    options.batch === true &&
    options.forceRegen === true &&
    options.bypassPhraseCache !== true
  );
  if ((!options.forceRegen || allowBatchRedoOutputCache) && fs.existsSync(outputPath)) {
    const outProv = verifyAudioFileProvenance(outputPath, outputProvExpected, { uploadsDir });
    if (outProv.valid) {
      if (!options.forceRegen || isCachedOutputSlotCompatible(outProv.meta, {
        speedCacheMode,
        availableSlotDuration,
        safeMaxAutoSpeed,
        sourceSpeechDuration,
      })) {
        cacheCandidatePath = outputPath;
        cacheProvMeta = outProv.meta;
      }
    } else {
      invalidateContaminatedCacheFile(outputPath, outProv.reason);
      localCacheInvalidated = true;
    }
  }
  if (!cacheCandidatePath && !options.forceRegen &&
    !segment.audioOutdated &&
    segment.ttsStatus !== "pending" &&
    segment.ttsStatus !== "error" &&
    segment.ttsStatus !== "voice_mismatch" &&
    segment.ttsStatus !== "generating" &&
    (!segment.ttsRate || segment.ttsRate === rate)
  ) {
    const existingPrior = resolvePriorSegmentAudioPath(segment, uploadsDir);
    if (existingPrior) {
      const priorBase = path.basename(existingPrior);
      if (priorBase.includes(legacyRateHash) || priorBase.includes(legacyBaseHash)) {
        const priorProv = verifyAudioFileProvenance(existingPrior, outputProvExpected, { uploadsDir });
        if (priorProv.valid) {
          cacheCandidatePath = existingPrior;
          cacheProvMeta = priorProv.meta;
        }
      }
    }
  }

  if (cacheCandidatePath) {
    try {
      const cachedDur = (typeof cacheProvMeta?.audioDurationSec === "number" && cacheProvMeta.audioDurationSec > 0)
        ? cacheProvMeta.audioDurationSec
        : (await measureDuration(cacheCandidatePath));
      if (cachedDur && cachedDur > 0) {
        outputPath = cacheCandidatePath;
        fileName = path.basename(cacheCandidatePath);
        finalDuration = cachedDur;
        originalDuration = cachedDur;
        appliedSpeed = Number(cacheProvMeta?.appliedSpeed ?? appliedSpeed);
        naturalSpeechDuration = (typeof cacheProvMeta?.naturalAudioDuration === "number" && cacheProvMeta.naturalAudioDuration > 0 && (appliedSpeed <= 1.001 || cacheProvMeta.naturalAudioDuration > cachedDur * 1.01))
          ? cacheProvMeta.naturalAudioDuration
          : parseFloat((cachedDur * (appliedSpeed > 0 ? appliedSpeed : 1.0)).toFixed(3));
        actualVoiceId = cacheProvMeta?.actualVoiceId || voiceId;
        voiceMatchesRequested = actualVoiceId === voiceId;
        usedCache = true;
        if (timing) timing.cacheHit = true;
        console.log(`[TTSService] ⚡ Reusing provenance-verified cached audio for segment #${segment.id || 'N/A'} (${deliveryType}, voice=${actualVoiceId}, rate=${rate}): ${fileName}`);
      }
    } catch (_) { }
  }

  // 2. If not cached, synthesize and apply appropriate effect
  const natural1xHash = crypto.createHash("md5").update(`${textToSpeak}__${voiceId}__natural1x${pitchCacheTag}`).digest("hex").substring(0, 8);
  const natural1xFileName = `${epPrefix}seg_${cleanId}_${voiceId}_base1x_${natural1xHash}.mp3`;
  const natural1xPath = path.join(uploadsDir, natural1xFileName);
  const natural1xExpected = { voiceId, textHash, pitch: pitchStr, requireUnscaledBase: true };

  // Validate existing natural1xPath against strict provenance; invalidate if contaminated/legacy
  let voiceBankBaseHit = false;
  let hasVerifiedNatural1x = false;
  if (fs.existsSync(natural1xPath)) {
    const natCheck = verifyAudioFileProvenance(natural1xPath, natural1xExpected, { uploadsDir });
    if (!natCheck.valid) {
      invalidateContaminatedCacheFile(natural1xPath, `base1x:${natCheck.reason}`);
      localCacheInvalidated = true;
    } else {
      hasVerifiedNatural1x = true;
    }
  }

  const isManualSingleRegen = Boolean(
    options.forceRegen === true &&
    options.batch !== true &&
    options.voiceSwitch !== true
  );

  if (
    !usedCache &&
    !localCacheInvalidated &&
    !isManualSingleRegen &&
    (!hasVerifiedNatural1x || options.forceRegen === true) &&
    options.bypassPhraseCache !== true &&
    (voiceId === "km-KH-PisethNeural" || voiceId === "km-KH-SreymomNeural")
  ) {
    try {
      const restored = await restoreVoiceBankPhrase({
        text: textToSpeak,
        voiceId,
        pitch: pitchStr,
        textHash,
        targetPath: natural1xPath,
        measureDuration,
        options,
      });
      if (restored) {
        voiceBankBaseHit = true;
        if (shouldAutoMirrorSegment(segment)) {
          scheduleVoiceBankMirror(textToSpeak, voiceId, pitchStr, { ...options, segment });
        }
        if (timing) {
          timing.voiceBankHit = true;
          timing.voiceBankHitMs = restored.elapsedMs;
          timing.cacheHit = true;
        }
        console.log(`[VoiceBank] HIT (${restored.elapsedMs}ms | voice=${voiceId}, rate=+0%, pitch=${restored.matchedPitch || pitchStr}${restored.usedPitchFallback ? ", fallback=+0Hz" : ""})`);
      }
    } catch (error) {
      invalidateContaminatedCacheFile(natural1xPath, "voice_bank_restore_failed");
      console.warn(`[VoiceBank] lookup/copy failed; continuing with synthesis (${error.message})`);
    }
  }

  if (!usedCache) {
    // Pre-populate natural1xPath ONLY from provenance-verified 1.0x clean speech of the EXACT same voiceId/text/pitch
    if (!fs.existsSync(natural1xPath)) {
      let verifiedSource1x = null;
      let verifiedSourceDur = null;
      if (rawFilePath && rawPathProv.valid) {
        verifiedSource1x = rawFilePath;
        verifiedSourceDur = rawPathProv.meta?.audioDurationSec ?? null;
      } else {
        const clean1xHash = crypto.createHash("md5").update(`${textToSpeak}__${voiceId}__out_loud__clean__+0%__raw__lt1${pitchCacheTag}`).digest("hex").substring(0, 8);
        const clean1xCandidate = path.join(uploadsDir, `${epPrefix}seg_${cleanId}_${voiceId}_voice_${clean1xHash}.mp3`);
        if (fs.existsSync(clean1xCandidate)) {
          const cleanCheck = verifyAudioFileProvenance(clean1xCandidate, natural1xExpected, { uploadsDir });
          if (cleanCheck.valid) {
            verifiedSource1x = clean1xCandidate;
            verifiedSourceDur = cleanCheck.meta?.audioDurationSec ?? null;
          } else {
            invalidateContaminatedCacheFile(clean1xCandidate, `clean1x:${cleanCheck.reason}`);
          }
        }
      }
      if (verifiedSource1x) {
        try {
          fs.copyFileSync(verifiedSource1x, natural1xPath);
          writeAudioProvenance(natural1xPath, {
            voiceId,
            actualVoiceId: voiceId,
            rawVoiceId: voiceId,
            text: textToSpeak,
            textHash,
            pitch: pitchStr,
            rate: "+0%",
            originalSpeed: 1.0,
            appliedSpeed: 1.0,
            speedCacheMode: "raw",
            deliveryType: "out_loud",
            audioEffect: "none",
            effectConfigKey: "clean",
            audioDurationSec: verifiedSourceDur,
          });
        } catch (_) {
          invalidateContaminatedCacheFile(natural1xPath);
        }
      }
    }

    if (isThought) {
      // Step A: Ensure valid clean speech base exists
      const rawHash = crypto.createHash("md5").update(`${textToSpeak}__${voiceId}__raw__${rate}__${speedCacheMode}__lt1${pitchCacheTag}`).digest("hex").substring(0, 8);
      rawFileName = `${epPrefix}seg_${cleanId}_${voiceId}_raw_${rawHash}.mp3`;
      rawFilePath = path.join(uploadsDir, rawFileName);

      // Deterministic clean out_loud file name for this exact text and voice
      const cleanCacheKey = `${textToSpeak}__${voiceId}__out_loud__clean__${rate}__${speedCacheMode}__lt1${pitchCacheTag}`;
      const cleanHash = crypto.createHash("md5").update(cleanCacheKey).digest("hex").substring(0, 8);
      const cleanVoiceFileName = `${epPrefix}seg_${cleanId}_${voiceId}_voice_${cleanHash}.mp3`;
      const cleanVoiceFilePath = path.join(uploadsDir, cleanVoiceFileName);

      // Invalidate any unverified/legacy rawFilePath before checking reuse
      if (fs.existsSync(rawFilePath)) {
        const rawCheck = verifyAudioFileProvenance(rawFilePath, natural1xExpected, { uploadsDir });
        if (!rawCheck.valid) {
          invalidateContaminatedCacheFile(rawFilePath, `thought_raw:${rawCheck.reason}`);
        }
      }

      // Re-use existing verified 1.0x clean speech audio of the SAME voiceId if available on disk
      let hasVerifiedThoughtBase = Boolean(
        !options.forceRegen &&
        fs.existsSync(rawFilePath) &&
        verifyAudioFileProvenance(rawFilePath, natural1xExpected, { uploadsDir }).valid
      );

      if ((!options.forceRegen || voiceBankBaseHit) && !hasVerifiedThoughtBase) {
        const natCheck = fs.existsSync(natural1xPath)
          ? verifyAudioFileProvenance(natural1xPath, natural1xExpected, { uploadsDir })
          : { valid: false };
        if (natCheck.valid) {
          try {
            fs.copyFileSync(natural1xPath, rawFilePath);
            writeAudioProvenance(rawFilePath, { ...natCheck.meta, voiceId, actualVoiceId: voiceId, rawVoiceId: voiceId });
            hasVerifiedThoughtBase = true;
            console.log(`[TTSService] ⚡ Reused verified natural 1.0x base audio for thought effect: ${natural1xFileName}`);
          } catch (_) {}
        } else if (fs.existsSync(cleanVoiceFilePath)) {
          const cleanCheck = verifyAudioFileProvenance(cleanVoiceFilePath, natural1xExpected, { uploadsDir });
          if (cleanCheck.valid) {
            try {
              fs.copyFileSync(cleanVoiceFilePath, rawFilePath);
              writeAudioProvenance(rawFilePath, { ...cleanCheck.meta, voiceId, actualVoiceId: voiceId, rawVoiceId: voiceId });
              hasVerifiedThoughtBase = true;
              console.log(`[TTSService] ⚡ Reused verified clean voice audio as raw base for thought effect: ${cleanVoiceFileName}`);
            } catch (_) {}
          }
        } else if (rawPathProv.valid && segment.rawAudioPath) {
          try {
            fs.copyFileSync(segment.rawAudioPath, rawFilePath);
            writeAudioProvenance(rawFilePath, { ...rawPathProv.meta, voiceId, actualVoiceId: voiceId, rawVoiceId: voiceId });
            hasVerifiedThoughtBase = true;
            console.log(`[TTSService] ⚡ Reused verified segment.rawAudioPath as raw base for thought effect`);
          } catch (_) {}
        } else {
          const sharedCacheDir = resolveSharedTtsCacheDir(uploadsDir, options);
          const sharedHit = readSharedTrimmedTtsCache({
            text: textToSpeak,
            voiceId,
            pitch: pitchStr,
            rate: "+0%",
            sharedCacheDir,
          });
          if (sharedHit.hit) {
            try {
              fs.copyFileSync(sharedHit.filePath, rawFilePath);
              writeAudioProvenance(rawFilePath, { ...sharedHit.meta, voiceId, actualVoiceId: voiceId, rawVoiceId: voiceId });
              hasVerifiedThoughtBase = true;
              if (timing) timing.sharedCacheHit = true;
              console.log(`[TTSService] ⚡ Shared TTS cache HIT (thought base, 0ms) for segment #${segment.id || 'N/A'}`);
            } catch (_) {}
          }
        }
      }

      if ((options.forceRegen && !voiceBankBaseHit) || !hasVerifiedThoughtBase) {
        // Always synthesize natural 1.0x speech (+0%) so exact speed is applied once via FFmpeg atempo (zero stacking/prosody drift)
        const synthMeta = {};
        const ttsStartMs = Date.now();
        const probeBeforeTts = timing ? timing.ffprobeMs : 0;
        try {
          if (voiceId === "google-km-standard") {
            await synthesizeWithGoogleFallback(textToSpeak, rawFilePath, { _synthesisMeta: synthMeta, _timing: timing });
            actualVoiceId = "google-km-standard";
          } else {
            // Never silently substitute a different neural voice.
            await synthesizeWithEdgeNeural(textToSpeak, voiceId, rawFilePath, "+0%", pitchStr, {
              requestedSpeed: speedInfo.requested,
              interactive: options.interactive === true,
              batch: options.batch === true,
              outerRateLimitRetry: options.outerRateLimitRetry === true,
              onRateLimit: options.onRateLimit,
              signal: options.signal,
              _synthesisMeta: synthMeta,
              _timing: timing,
            });
            actualVoiceId = synthMeta.actualVoiceId || voiceId;
          }
        } finally {
          if (timing) {
            const probeDelta = timing.ffprobeMs - probeBeforeTts;
            timing.ttsMs += Math.max(0, Date.now() - ttsStartMs - probeDelta);
          }
        }
        voiceMatchesRequested = actualVoiceId === voiceId;

        // Strip Edge TTS ~200ms leading & ~800ms trailing dead silence immediately after synthesis (45ms lead-in cushion protects Khmer aspirated consonants)
        let thoughtTrimSucceeded = true;
        if (fs.existsSync(rawFilePath)) {
          const trimStartMs = Date.now();
          try {
            await trimTtsSilence(rawFilePath, { leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC, leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC, microFadeMs: 8 });
          } catch (trimErr) {
            thoughtTrimSucceeded = false;
            console.warn(`[TTSService] ⚠️ trimTtsSilence warning (thought raw): ${trimErr.message}`);
          } finally {
            if (timing) timing.trimMs = (timing.trimMs || 0) + (Date.now() - trimStartMs);
          }
        }

        const natThoughtDur = fs.existsSync(rawFilePath) ? (await measureDuration(rawFilePath)) : null;
        if (voiceMatchesRequested && fs.existsSync(rawFilePath) && fs.statSync(rawFilePath).size >= 250) {
          writeSharedTrimmedTtsCache({
            sourcePath: rawFilePath,
            text: textToSpeak,
            voiceId,
            actualVoiceId,
            pitch: pitchStr,
            rate: "+0%",
            audioDurationSec: natThoughtDur || null,
            sharedCacheDir: resolveSharedTtsCacheDir(uploadsDir, options),
          });
          if (thoughtTrimSucceeded) {
            try {
              const allowAutoMirror = shouldAutoMirrorSegment(segment);
              const bankPath = await saveCachedPhrase({
                sourcePath: rawFilePath,
                text: textToSpeak,
                voiceId,
                rate: "+0%",
                pitch: pitchStr,
                baseDurationSec: natThoughtDur,
                overwrite: isManualSingleRegen,
                ...(allowAutoMirror ? {} : { skipAutoMirror: true }),
                ...(options.voiceBankDir ? { bankDir: options.voiceBankDir } : {}),
              });
              if (bankPath && allowAutoMirror) scheduleVoiceBankMirror(textToSpeak, voiceId, pitchStr, { ...options, segment });
            } catch (error) {
              console.warn(`[VoiceBank] save failed; continuing without persistent cache (${error.message})`);
            }
          }
          try {
            fs.copyFileSync(rawFilePath, natural1xPath);
            writeAudioProvenance(natural1xPath, {
              voiceId,
              actualVoiceId,
              rawVoiceId: actualVoiceId,
              text: textToSpeak,
              textHash,
              pitch: pitchStr,
              rate: "+0%",
              originalSpeed: 1.0,
              appliedSpeed: 1.0,
              speedCacheMode: "raw",
              deliveryType: "out_loud",
              audioEffect: "none",
              effectConfigKey: "clean",
              audioDurationSec: natThoughtDur,
            });
          } catch (_) {}
        }
      }

      if (hasExplicitUserSpeed && fs.existsSync(rawFilePath)) {
        const exactTargetSpeed = Number(speedInfo.numericSpeed || 1.0);
        if (Math.abs(exactTargetSpeed - 1.0) > 0.001) {
          const exactRes = await applyExactAudioSpeed(rawFilePath, exactTargetSpeed);
          appliedSpeed = exactRes.appliedSpeed;
        } else {
          appliedSpeed = 1.0;
        }
        console.log(`[TTS] Segment #${segment.id || 'N/A'} (inner_thought) explicit user speed (ttsRate=+0%, requestedRate=${rate}, atempo=${appliedSpeed}x) — skipped slot autoStretch`);
      } else if (effectiveAutoStretch && fs.existsSync(rawFilePath)) {
        try {
          const stretchRes = await autoStretchTtsAudio({
            inputAudioPath: rawFilePath,
            targetDuration: targetDuration,
            maxSpeed: safeMaxAutoSpeed,
            minSpeed: 0.90,
            leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC,
            leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC,
            microFadeMs: 8,
          });
          if (stretchRes?.appliedSpeed) appliedSpeed = stretchRes.appliedSpeed;
        } catch (_) { }
      }

      // Step B: Apply configurable subtle FFmpeg aecho effect to separate output file
      const effectRes = await applyInnerThoughtAudioEffect({
        inputAudioPath: rawFilePath,
        outputPath: outputPath,
        effectConfig: effectConfig,
      });

      finalDuration = effectRes.duration;
      originalDuration = finalDuration;
      naturalSpeechDuration = (fs.existsSync(natural1xPath) ? await measureDuration(natural1xPath) : null)
        || (fs.existsSync(rawFilePath) ? await measureDuration(rawFilePath) : null)
        || finalDuration;
      if (voiceMatchesRequested && fs.existsSync(outputPath)) {
        writeAudioProvenance(outputPath, {
          voiceId,
          actualVoiceId,
          rawVoiceId: actualVoiceId,
          text: textToSpeak,
          textHash,
          pitch: pitchStr,
          rate,
          originalSpeed: requestedOrigSpeed,
          appliedSpeed,
          speedCacheMode,
          deliveryType,
          audioEffect,
          effectConfigKey,
          effectConfig,
          audioSignature: computeSegmentAudioSignature(textToSpeak, voiceId, resolvedSpeedValueForSig(speedInfo, segment), pitchStr),
          audioDurationSec: finalDuration,
          naturalAudioDuration: naturalSpeechDuration,
          availableSlotDuration: Number(availableSlotDuration.toFixed(3)),
          maxAutoSpeed: Number(safeMaxAutoSpeed.toFixed(3)),
        });
      } else if (!voiceMatchesRequested) {
        invalidateContaminatedCacheFile(outputPath, `voice_mismatch_requested_${voiceId}_got_${actualVoiceId}`);
        invalidateContaminatedCacheFile(rawFilePath);
      }
      rawFilePath = (voiceMatchesRequested && fs.existsSync(natural1xPath)) ? natural1xPath : null;
      rawFileName = rawFilePath ? path.basename(rawFilePath) : null;
    } else {
      // Normal spoken dialogue — check if clean 1.0x speech already exists in provenance-verified natural1xPath
      let reusedNatural1x = false;
      let measuredNaturalDur = null;
      let combinedStretchRes = null;
      if (!options.forceRegen || voiceBankBaseHit) {
        const natCheck = fs.existsSync(natural1xPath)
          ? verifyAudioFileProvenance(natural1xPath, natural1xExpected, { uploadsDir })
          : { valid: false };
        if (natCheck.valid) {
          try {
            fs.copyFileSync(natural1xPath, outputPath);
            reusedNatural1x = true;
            if (typeof natCheck.meta?.audioDurationSec === "number" && natCheck.meta.audioDurationSec > 0) {
              measuredNaturalDur = natCheck.meta.audioDurationSec;
            }
            actualVoiceId = natCheck.meta.actualVoiceId || voiceId;
            voiceMatchesRequested = actualVoiceId === voiceId;
            console.log(`[TTSService] ⚡ Reused verified natural 1.0x base speech for segment #${segment.id} (${fileName})`);
          } catch (_) {}
        } else if (rawPathProv.valid && segment.rawAudioPath) {
          try {
            fs.copyFileSync(segment.rawAudioPath, outputPath);
            reusedNatural1x = true;
            actualVoiceId = rawPathProv.meta.actualVoiceId || voiceId;
            voiceMatchesRequested = actualVoiceId === voiceId;
            console.log(`[TTSService] ⚡ Reused verified segment.rawAudioPath for out_loud dialogue`);
          } catch (_) {}
        } else {
          const sharedCacheDir = resolveSharedTtsCacheDir(uploadsDir, options);
          const sharedHit = readSharedTrimmedTtsCache({
            text: textToSpeak,
            voiceId,
            pitch: pitchStr,
            rate: "+0%",
            sharedCacheDir,
          });
          if (sharedHit.hit) {
            try {
              fs.copyFileSync(sharedHit.filePath, outputPath);
              fs.copyFileSync(sharedHit.filePath, natural1xPath);
              writeAudioProvenance(natural1xPath, {
                ...sharedHit.meta,
                voiceId,
                actualVoiceId: sharedHit.meta.actualVoiceId || voiceId,
                rawVoiceId: sharedHit.meta.actualVoiceId || voiceId,
              });
              reusedNatural1x = true;
              if (typeof sharedHit.meta?.audioDurationSec === "number" && sharedHit.meta.audioDurationSec > 0) {
                measuredNaturalDur = sharedHit.meta.audioDurationSec;
              }
              actualVoiceId = sharedHit.meta.actualVoiceId || voiceId;
              voiceMatchesRequested = actualVoiceId === voiceId;
              if (timing) timing.sharedCacheHit = true;
              console.log(`[TTSService] ⚡ Shared TTS cache HIT (0ms, skipped Edge TTS + trim) for segment #${segment.id || 'N/A'}`);
            } catch (_) {}
          }
        }
      }

      if (!reusedNatural1x) {
        // Synthesize natural 1.0x speech (+0%) via Edge TTS
        const synthMeta = {};
        const ttsStartMs = Date.now();
        const probeBeforeTts = timing ? timing.ffprobeMs : 0;
        try {
          if (voiceId === "google-km-standard") {
            await synthesizeWithGoogleFallback(textToSpeak, outputPath, { _synthesisMeta: synthMeta, _timing: timing });
            actualVoiceId = "google-km-standard";
          } else {
            // Never silently substitute a different neural voice.
            await synthesizeWithEdgeNeural(textToSpeak, voiceId, outputPath, "+0%", pitchStr, {
              requestedSpeed: speedInfo.requested,
              interactive: options.interactive === true,
              batch: options.batch === true,
              outerRateLimitRetry: options.outerRateLimitRetry === true,
              onRateLimit: options.onRateLimit,
              signal: options.signal,
              _synthesisMeta: synthMeta,
              _timing: timing,
            });
            actualVoiceId = synthMeta.actualVoiceId || voiceId;
          }
        } finally {
          if (timing) {
            const probeDelta = timing.ffprobeMs - probeBeforeTts;
            timing.ttsMs += Math.max(0, Date.now() - ttsStartMs - probeDelta);
          }
        }
        voiceMatchesRequested = actualVoiceId === voiceId;

        // Verify generated audio file existence and non-zero size
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 200) {
          if (fs.existsSync(outputPath)) {
            try { fs.unlinkSync(outputPath); } catch (_) { }
          }
          throw new Error(`TTS audio file is missing or invalid (<200 bytes) for segment #${segment.id || 'unknown'}`);
        }

        // Always trim Edge TTS dead ~200ms leading & ~800ms trailing padding before duration measurement / slot fit (45ms cushion protects Khmer aspirated consonants)
        // When autoStretch is enabled (no explicit user speed), run combined single-pass trim + atempo in ONE FFmpeg process (saves 1 FFmpeg spawn per overflowing clip!)
        const canCombineStretch = Boolean(voiceMatchesRequested && effectiveAutoStretch && !hasExplicitUserSpeed);
        const combinedSafeSlotTarget = canCombineStretch
          ? Math.max(0.20, parseFloat((availableSlotDuration - 0.100).toFixed(3)))
          : 0;
        let trimSucceeded = true;
        const trimStartMs = Date.now();
        try {
          const trimRes = await trimTtsSilence(outputPath, {
            leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC,
            leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC,
            microFadeMs: 8,
            ...(canCombineStretch
              ? {
                  natural1xOutPath: natural1xPath,
                  autoStretchTargetSec: combinedSafeSlotTarget,
                  autoStretchMaxSpeed: safeMaxAutoSpeed,
                }
              : {}),
          });
          if (trimRes?.combinedStretchApplied) {
            combinedStretchRes = trimRes;
          }
        } catch (trimErr) {
          trimSucceeded = false;
          console.warn(`[TTSService] ⚠️ trimTtsSilence warning: ${trimErr.message}`);
        } finally {
          if (timing) timing.trimMs = (timing.trimMs || 0) + (Date.now() - trimStartMs);
        }

        const natSourceForCache = combinedStretchRes && fs.existsSync(natural1xPath) ? natural1xPath : outputPath;
        const natOutDur = combinedStretchRes?.naturalDuration || (await measureDuration(natSourceForCache));
        if (natOutDur && natOutDur > 0) measuredNaturalDur = natOutDur;
        // Save a clean copy of trimmed 1.0x natural speech as immutable natural1xPath + shared content-hash cache ONLY when voice matches requested voiceId
        if (voiceMatchesRequested && fs.existsSync(natSourceForCache)) {
          writeSharedTrimmedTtsCache({
            sourcePath: natSourceForCache,
            text: textToSpeak,
            voiceId,
            actualVoiceId,
            pitch: pitchStr,
            rate: "+0%",
            audioDurationSec: natOutDur || null,
            sharedCacheDir: resolveSharedTtsCacheDir(uploadsDir, options),
          });
          if (trimSucceeded) {
            try {
              const allowAutoMirror = shouldAutoMirrorSegment(segment);
              const bankPath = await saveCachedPhrase({
                sourcePath: natSourceForCache,
                text: textToSpeak,
                voiceId,
                rate: "+0%",
                pitch: pitchStr,
                baseDurationSec: natOutDur,
                overwrite: isManualSingleRegen,
                ...(allowAutoMirror ? {} : { skipAutoMirror: true }),
                ...(options.voiceBankDir ? { bankDir: options.voiceBankDir } : {}),
              });
              if (bankPath && allowAutoMirror) scheduleVoiceBankMirror(textToSpeak, voiceId, pitchStr, { ...options, segment });
            } catch (error) {
              console.warn(`[VoiceBank] save failed; continuing without persistent cache (${error.message})`);
            }
          }
          try {
            if (natSourceForCache !== natural1xPath) {
              fs.copyFileSync(natSourceForCache, natural1xPath);
            }
            writeAudioProvenance(natural1xPath, {
              voiceId,
              actualVoiceId,
              rawVoiceId: actualVoiceId,
              text: textToSpeak,
              textHash,
              pitch: pitchStr,
              rate: "+0%",
              originalSpeed: 1.0,
              appliedSpeed: 1.0,
              speedCacheMode: "raw",
              deliveryType: "out_loud",
              audioEffect: "none",
              effectConfigKey: "clean",
              audioDurationSec: natOutDur || null,
            });
          } catch (_) {}
        }
      }

      if (!voiceMatchesRequested) {
        invalidateContaminatedCacheFile(outputPath, `voice_mismatch_requested_${voiceId}_got_${actualVoiceId}`);
      }

      // outputPath now contains unscaled 1.0x natural speech; apply exact user speed or autoStretch
      const naturalDuration = voiceMatchesRequested
        ? (measuredNaturalDur || (await measureDuration(outputPath)) || targetDuration)
        : 0;
      naturalSpeechDuration = naturalDuration;
      originalDuration = naturalDuration;
      finalDuration = naturalDuration;

      if (voiceMatchesRequested && hasExplicitUserSpeed && fs.existsSync(outputPath)) {
        // Explicit User Speed: ALWAYS apply FFmpeg atempo ONCE on natural 1.0x speech (never stacks!)
        const exactTargetSpeed = Number(speedInfo.numericSpeed || 1.0);
        if (Math.abs(exactTargetSpeed - 1.0) > 0.001) {
          const exactRes = await applyExactAudioSpeed(outputPath, exactTargetSpeed);
          finalDuration = exactRes.finalDuration;
          originalDuration = exactRes.finalDuration;
          appliedSpeed = exactRes.appliedSpeed;
        } else {
          finalDuration = naturalDuration;
          originalDuration = naturalDuration;
          appliedSpeed = 1.0;
        }
        console.log(`[TTS] Segment #${segment.id || 'N/A'} explicit user speed (natural=${naturalDuration.toFixed(3)}s -> final=${finalDuration.toFixed(3)}s, atempo=${appliedSpeed}x)`);
      } else if (voiceMatchesRequested && combinedStretchRes) {
        finalDuration = combinedStretchRes.finalDuration;
        originalDuration = combinedStretchRes.finalDuration;
        appliedSpeed = combinedStretchRes.appliedSpeed;
      } else if (voiceMatchesRequested && effectiveAutoStretch && fs.existsSync(outputPath)) {
        const MIN_COLLISION_SAFETY_MARGIN_SEC = 0.100;
        const safeSlotTarget = Math.max(0.20, parseFloat((availableSlotDuration - MIN_COLLISION_SAFETY_MARGIN_SEC).toFixed(3)));

        const ratio = naturalDuration / safeSlotTarget;
        // Strictly cap automatic tempo at <= 1.20x (default 1.18x) to prevent metallic distortion on 24kHz Edge TTS MP3
        const maxAllowedStretchSpeed = safeMaxAutoSpeed;
        const shouldStretch = ratio > 1.02;
        const targetSpeed = Math.min(maxAllowedStretchSpeed, ratio);

        if (shouldStretch) {
          const stretchStartMs = Date.now();
          try {
            const stretchResult = await autoStretchTtsAudio({
              inputAudioPath: outputPath,
              targetDuration: safeSlotTarget,
              maxSpeed: targetSpeed,
              minSpeed: 1.0,
              leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC,
              leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC,
              microFadeMs: 8,
              allowSlowdown: false,
              isPreTrimmed: true,
              currentDuration: naturalDuration,
            });
            finalDuration = stretchResult.finalDuration;
            originalDuration = stretchResult.finalDuration;
            appliedSpeed = stretchResult.appliedSpeed;
          } catch (stretchErr) {
            console.warn(`[TTSService] ⚠️ autoStretchTtsAudio error (${stretchErr.message}), keeping original audio duration`);
          } finally {
            if (timing) timing.autoStretchMs = (timing.autoStretchMs || 0) + (Date.now() - stretchStartMs);
          }
        } else if (
          naturalDuration >= 0.80 &&
          sourceSpeechDuration >= 0.80 &&
          naturalDuration < sourceSpeechDuration * 0.50 &&
          sourceSpeechDuration <= availableSlotDuration
        ) {
          try {
            const stretchResult = await autoStretchTtsAudio({
              inputAudioPath: outputPath,
              targetDuration: sourceSpeechDuration,
              maxSpeed: 1.0,
              minSpeed: 0.92,
              leadInCushionSec: DEFAULT_LEAD_IN_CUSHION_SEC,
              leadOutCushionSec: DEFAULT_LEAD_OUT_CUSHION_SEC,
              microFadeMs: 8,
              allowSlowdown: true,
              isPreTrimmed: true,
              currentDuration: naturalDuration,
            });
            finalDuration = stretchResult.finalDuration;
            originalDuration = stretchResult.finalDuration;
            appliedSpeed = stretchResult.appliedSpeed;
          } catch (_) { }
        } else {
          finalDuration = naturalDuration;
          originalDuration = naturalDuration;
          appliedSpeed = 1.0;
        }
      } else if (voiceMatchesRequested) {
        finalDuration = naturalDuration;
        originalDuration = naturalDuration;
        appliedSpeed = 1.0;
      }

      if (voiceMatchesRequested && fs.existsSync(outputPath)) {
        writeAudioProvenance(outputPath, {
          voiceId,
          actualVoiceId,
          rawVoiceId: actualVoiceId,
          text: textToSpeak,
          textHash,
          pitch: pitchStr,
          rate,
          originalSpeed: requestedOrigSpeed,
          appliedSpeed,
          speedCacheMode,
          deliveryType,
          audioEffect,
          effectConfigKey,
          effectConfig,
          audioSignature: computeSegmentAudioSignature(textToSpeak, voiceId, resolvedSpeedValueForSig(speedInfo, segment), pitchStr),
          audioDurationSec: finalDuration,
          naturalAudioDuration: naturalSpeechDuration,
          availableSlotDuration: Number(availableSlotDuration.toFixed(3)),
          maxAutoSpeed: Number(safeMaxAutoSpeed.toFixed(3)),
        });
      }

      rawFilePath = (voiceMatchesRequested && fs.existsSync(natural1xPath)) ? natural1xPath : null;
      rawFileName = rawFilePath ? path.basename(rawFilePath) : null;
    }

    // Verify final output audio when requested voice succeeded
    if (voiceMatchesRequested && (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 200)) {
      throw new Error(`Audio generation failed to produce valid audio file for segment #${segment.id || 'unknown'}`);
    }
  }

  // Preserve prior audio file until new file has succeeded; never delete raw base audio, split-shared files, or unrelated segments
  const priorAudioPath = options.preservePriorAudioOnDisk ? null : resolvePriorSegmentAudioPath(segment, uploadsDir);
  if (priorAudioPath) {
    const resolvedPrior = path.resolve(priorAudioPath);
    const resolvedUploadsDir = path.resolve(uploadsDir);
    const resolvedOut = path.resolve(outputPath);
    const resolvedRaw = rawFilePath ? path.resolve(rawFilePath) : null;
    const isSharedWithOtherSegment = Boolean(options.sharedAudioPaths && options.sharedAudioPaths.has(resolvedPrior));
    if (
      path.dirname(resolvedPrior) === resolvedUploadsDir &&
      resolvedPrior !== resolvedOut &&
      resolvedPrior !== resolvedRaw &&
      !isSharedWithOtherSegment &&
      !segment.audioOffset
    ) {
      try {
        const baseName = path.basename(resolvedPrior);
        const expectedPrefix = `${epPrefix}seg_${cleanId}_`;
        const isOtherVoiceVariant = (
          (baseName.includes("Piseth") && !voiceId.includes("Piseth")) ||
          (baseName.includes("Sreymom") && !voiceId.includes("Sreymom"))
        );
        const isOtherDeliveryVariant = (
          (baseName.includes("_voice_") && isThought) ||
          (baseName.includes("_thought_") && !isThought)
        );
        let isVerifiedSpeedVariant = false;
        if (
          !options.forceRegen &&
          ((baseName.includes("_voice_") && !isThought) || (baseName.includes("_thought_") && isThought))
        ) {
          try {
            const priorSidecarPath = resolvedPrior.replace(/\.[^.]+$/, ".json");
            if (fs.existsSync(priorSidecarPath)) {
              const priorMeta = JSON.parse(fs.readFileSync(priorSidecarPath, "utf8"));
              if (
                priorMeta &&
                Number(priorMeta.provenanceVersion || 0) >= PROVENANCE_VERSION &&
                priorMeta.textHash === textHash &&
                priorMeta.voiceId === voiceId &&
                (priorMeta.actualVoiceId || priorMeta.voiceId) === voiceId &&
                (priorMeta.deliveryType || "out_loud") === deliveryType &&
                (priorMeta.effectConfigKey || "clean") === effectConfigKey &&
                String(priorMeta.pitch || "+0Hz") === String(pitchStr || "+0Hz")
              ) {
                isVerifiedSpeedVariant = true;
              }
            }
          } catch (_) { }
        }
        const isBase1xFile = baseName.includes("_base1x_");
        if (
          (baseName.startsWith(expectedPrefix) || (!epPrefix && baseName.startsWith(`seg_${cleanId}_`))) &&
          !baseName.includes(cacheHash) &&
          !baseName.includes("_raw_") &&
          !isBase1xFile &&
          !isOtherVoiceVariant &&
          !isOtherDeliveryVariant &&
          !isVerifiedSpeedVariant
        ) {
          fs.unlinkSync(resolvedPrior);
          const staleSidecarPath = resolvedPrior.replace(/\.[^.]+$/, ".json");
          if (fs.existsSync(staleSidecarPath)) {
            try { fs.unlinkSync(staleSidecarPath); } catch (_) { }
          }
        }
      } catch (_) { }
    }
  }

  const isFemale = voiceId.includes("Sreymom");
  const uploadsRoot = path.resolve(GLOBAL_UPLOADS_DIR);
  const relPath = path.relative(uploadsRoot, outputPath).replace(/\\/g, "/");
  const cacheBustTime = Date.now();
  const calculatedAudioUrl = voiceMatchesRequested ? `/uploads/${relPath}?t=${cacheBustTime}` : null;

  if (voiceMatchesRequested) {
    console.log(`[TTSService] 🎙️ Verified valid audio for segment #${segment.id || 'N/A'} [${deliveryType}]:`, {
      file: fileName,
      sizeBytes: fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0,
      durationSec: finalDuration,
      rate,
      appliedSpeed,
      userCustomSpeed: hasExplicitUserSpeed,
      effect: audioEffect,
      voiceId,
      actualVoiceId,
      audioUrl: calculatedAudioUrl,
    });
  } else {
    console.error(`[TTSService] ❌ Voice mismatch for segment #${segment.id || 'N/A'}: requested=${voiceId}, actual=${actualVoiceId}`);
  }

  const incomingGender = segment.gender || segment.voiceGender;
  const isUncertain = String(incomingGender || "").toLowerCase() === "uncertain";
  const isUnknown = isUncertain || incomingGender === "unknown" || incomingGender === "UNKNOWN";
  const resolvedGender = (!knownSegGender && !(options.forceVoice && options.voiceId) && isUnknown)
    ? (isUncertain ? "uncertain" : "unknown")
    : (isFemale ? "female" : "male");
  const finalConfidence = isUnknown
    ? (typeof segment.genderConfidence === "number" ? segment.genderConfidence : null)
    : (typeof segment.genderConfidence === "number" ? segment.genderConfidence : 1.0);
  const resolvedKhmer = segment.khmer || segment.khmerText || segment.khmerTranslatedText || textToSpeak;

  const existingVariants = (segment.voiceAudioVariants && typeof segment.voiceAudioVariants === "object")
    ? { ...segment.voiceAudioVariants }
    : {};
  const otherVoice = voiceId.includes("Piseth") ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
  const updatedVariants = {
    ...existingVariants,
    ...(voiceMatchesRequested && calculatedAudioUrl ? {
      [voiceId]: {
        voiceId: voiceId,
        actualVoiceId: actualVoiceId,
        audioUrl: calculatedAudioUrl,
        audioFile: fileName,
        audioPath: outputPath,
        audioDurationSec: finalDuration,
        speed: resolvedSpeedValue,
        pitch: pitchStr,
        deliveryType,
        audioEffect,
        effectConfig: isThought ? effectConfig : null,
        effectConfigKey,
        text: resolvedKhmer,
        textHash,
        provenanceVerified: true,
        timestamp: Date.now(),
      },
    } : {}),
  };

  // Share a single non-blocking directory listing for optional peer variant discovery
  let cachedDirEntries = null;
  const getAudioDirEntriesAsync = async () => {
    if (cachedDirEntries !== null) return cachedDirEntries;
    if (!uploadsDir) {
      cachedDirEntries = [];
      return cachedDirEntries;
    }
    try {
      cachedDirEntries = await fs.promises.readdir(uploadsDir);
    } catch (_err) {
      cachedDirEntries = [];
    }
    return cachedDirEntries;
  };

  // Auto-discover the other voice variant ONLY if its provenance sidecar passes strict verification
  if (!updatedVariants[otherVoice]?.provenanceVerified && uploadsDir) {
    try {
      const prefix = `${epPrefix}seg_${cleanId}_${otherVoice}_`;
      const files = await getAudioDirEntriesAsync();
      for (const match of files) {
        if (!match.startsWith(prefix) || !match.endsWith(".mp3") || match.includes("_raw_") || match.includes("_base1x_")) continue;
        const otherPath = path.join(uploadsDir, match);
        const otherProv = verifyAudioFileProvenance(
          otherPath,
          {
            voiceId: otherVoice,
            textHash,
            pitch: pitchStr,
            rate,
            originalSpeed: requestedOrigSpeed,
            speedCacheMode,
            deliveryType,
            effectConfigKey,
          },
          { uploadsDir }
        );
        if (otherProv.valid) {
          const otherRel = path.relative(uploadsRoot, otherPath).replace(/\\/g, "/");
          updatedVariants[otherVoice] = {
            voiceId: otherVoice,
            actualVoiceId: otherProv.meta.actualVoiceId || otherVoice,
            audioUrl: `/uploads/${otherRel}`,
            audioFile: match,
            audioPath: otherPath,
            audioDurationSec: otherProv.meta.audioDurationSec || null,
            speed: resolvedSpeedValue,
            pitch: pitchStr,
            deliveryType,
            audioEffect,
            effectConfig: isThought ? effectConfig : null,
            effectConfigKey,
            text: resolvedKhmer,
            textHash,
            provenanceVerified: true,
            timestamp: Date.now(),
          };
          break;
        }
      }
    } catch (_err) {
      // Non-fatal optional variant discovery warning
    }
  }

  // Delivery Variants Cache (Normal out_loud ↔ Inner Thought with reverb)
  const existingDeliveryVariants = (segment.deliveryVariants && typeof segment.deliveryVariants === "object")
    ? { ...segment.deliveryVariants }
    : {};
  const otherDelivery = isThought ? "out_loud" : "inner_thought";
  const updatedDeliveryVariants = {
    ...existingDeliveryVariants,
    ...(voiceMatchesRequested && calculatedAudioUrl ? {
      [deliveryType]: {
        deliveryType,
        audioEffect,
        effectConfig: isThought ? effectConfig : null,
        effectConfigKey,
        audioUrl: calculatedAudioUrl,
        audioFile: fileName,
        audioPath: outputPath,
        audioDurationSec: finalDuration,
        voiceId,
        actualVoiceId,
        speed: resolvedSpeedValue,
        pitch: pitchStr,
        text: resolvedKhmer,
        textHash,
        provenanceVerified: true,
        timestamp: Date.now(),
      },
    } : {}),
  };

  // Auto-discover the other delivery variant ONLY if its provenance sidecar passes strict verification
  if (!updatedDeliveryVariants[otherDelivery]?.provenanceVerified && uploadsDir) {
    try {
      const otherTag = isThought ? "voice" : "thought";
      const otherEffect = otherDelivery === "inner_thought" ? "inner_thought_reverb" : "none";
      const otherEffectKey = buildEffectConfigKey(otherDelivery, otherEffect, otherDelivery === "inner_thought" ? effectConfig : null);
      const prefix = `${epPrefix}seg_${cleanId}_${voiceId}_${otherTag}_`;
      const files = await getAudioDirEntriesAsync();
      for (const match of files) {
        if (!match.startsWith(prefix) || !match.endsWith(".mp3") || match.includes("_raw_") || match.includes("_base1x_")) continue;
        const otherPath = path.join(uploadsDir, match);
        const otherProv = verifyAudioFileProvenance(
          otherPath,
          {
            voiceId,
            textHash,
            pitch: pitchStr,
            rate,
            originalSpeed: requestedOrigSpeed,
            speedCacheMode,
            deliveryType: otherDelivery,
            effectConfigKey: otherEffectKey,
          },
          { uploadsDir }
        );
        if (otherProv.valid) {
          const otherRel = path.relative(uploadsRoot, otherPath).replace(/\\/g, "/");
          const otherDur = otherProv.meta.audioDurationSec || (await measureDuration(otherPath)) || finalDuration;
          updatedDeliveryVariants[otherDelivery] = {
            deliveryType: otherDelivery,
            audioEffect: otherEffect,
            effectConfig: otherDelivery === "inner_thought" ? resolveInnerThoughtEffectConfig(effectConfig) : null,
            effectConfigKey: otherEffectKey,
            audioUrl: `/uploads/${otherRel}?t=${cacheBustTime}`,
            audioFile: match,
            audioPath: otherPath,
            audioDurationSec: otherDur,
            voiceId,
            actualVoiceId,
            speed: resolvedSpeedValue,
            pitch: pitchStr,
            text: resolvedKhmer,
            textHash,
            provenanceVerified: true,
            timestamp: Date.now(),
          };
          break;
        }
      }
    } catch (_err) {
      // Non-fatal optional delivery variant discovery warning
    }
  }

  // A fresh/standalone MP3 synthesized or loaded for this segment's own text always starts at 0.0s of its own file.
  // Never inherit a stale split/left-trim audioOffset or stale parent audioFileDurationSec onto a standalone file.
  const preservedOffset = 0;
  const requestedRightTrimDur = (
    preserveTrimFields &&
    Boolean(segment.audioTrimmed || segment.userTrimmed) &&
    Number(segment.audioOffset || 0) <= 0.001 &&
    typeof segment.audioEndSec === "number" &&
    Number.isFinite(segment.audioEndSec) &&
    segment.audioEndSec > preservedShiftedStart + 0.05
  )
    ? parseFloat((segment.audioEndSec - preservedShiftedStart).toFixed(3))
    : null;
  const hasExplicitShorterRightTrim = Boolean(
    options.preserveRightTrim === true &&
    requestedRightTrimDur !== null &&
    requestedRightTrimDur < finalDuration - 0.02
  );
  const preservedTrimmed = hasExplicitShorterRightTrim;
  const preservedEndSec = hasExplicitShorterRightTrim
    ? segment.audioEndSec
    : parseFloat((preservedShiftedStart + finalDuration).toFixed(2));

  return {
    ...segment,
    id: segment.segmentId || segment.id,
    segmentId: segment.segmentId || segment.id,
    sourceStartSec: typeof segment.sourceStartSec === "number" ? segment.sourceStartSec : startSec,
    sourceEndSec: typeof segment.sourceEndSec === "number" ? segment.sourceEndSec : endSec,
    originalChineseText: segment.originalChineseText || segment.original || segment.originalText || "",
    originalText: segment.originalChineseText || segment.original || segment.originalText || "",
    original: segment.originalChineseText || segment.original || segment.originalText || "",
    khmerTranslatedText: resolvedKhmer,
    khmerText: resolvedKhmer,
    khmer: resolvedKhmer,
    voice: voiceId,
    voiceId: voiceId,
    khmerVoiceId: voiceId,
    actualVoiceId,
    rawVoiceId: voiceMatchesRequested ? actualVoiceId : null,
    voiceMismatch: !voiceMatchesRequested,
    pitch: pitchStr,
    textHash,
    gender: resolvedGender,
    speakerGender: resolvedGender.toUpperCase(),
    voiceGender: resolvedGender,
    speakerId: segment.speakerId || null,
    speakerName: segment.speakerName || segment.speaker || "តួអង្គ",
    voiceAssignmentSource: (options.forceVoice && options.voiceId) ? "manual" : (segment.voiceAssignmentSource || "automatic"),
    genderConfidence: finalConfidence,
    deliveryType,
    deliveryOverride,
    deliveryConfidence: typeof segment.deliveryConfidence === "number" ? segment.deliveryConfidence : 1.0,
    deliveryReviewNeeded: false,
    audioEffect,
    effectConfig: isThought ? effectConfig : null,
    effectConfigKey,
    rawAudioPath: voiceMatchesRequested ? rawFilePath : null,
    rawAudioFile: voiceMatchesRequested ? rawFileName : null,
    audioFileName: voiceMatchesRequested ? fileName : null,
    audioFile: voiceMatchesRequested ? fileName : null,
    audioPath: voiceMatchesRequested ? outputPath : null,
    audioUrl: calculatedAudioUrl,
    naturalAudioDuration: naturalSpeechDuration,
    baseAudioDurationSec: Number.isFinite(Number(naturalSpeechDuration)) && Number(naturalSpeechDuration) > 0
      ? Number(naturalSpeechDuration)
      : segment.baseAudioDurationSec,
    originalAudioDuration: originalDuration,
    rawAudioDur: finalDuration,
    sourceSpeechDuration: sourceSpeechDuration,
    availableSlotDuration: availableSlotDuration,
    finalAudioDuration: finalDuration,
    audioDuration: finalDuration,
    audioDurationSec: finalDuration,
    audioFileDurationSec: finalDuration,
    audioStartSec: preservedShiftedStart,
    audioEndSec: preservedEndSec,
    speed: resolvedSpeedValue,
    userCustomSpeed: hasExplicitUserSpeed,
    ttsRate: rate,
    appliedSpeed: appliedSpeed,
    audioFileSpeed: appliedSpeed,
    autoStretch: effectiveAutoStretch,
    autoFitted: effectiveAutoStretch && appliedSpeed > 1.001,
    autoStretched: effectiveAutoStretch && appliedSpeed > 1.001,
    ...(speedInfo.speedApplyFailed ? { speedWarning: `unapplied:${speedInfo.requested}` } : {}),
    audioOffset: preservedOffset,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: undefined,
    audioTrimEndSec: undefined,
    userShifted: preserveTrimFields ? Boolean(segment.userShifted) : false,
    safetyMarginSec: parseFloat((availableSlotDuration - finalDuration).toFixed(3)),
    overlapPreventionStatus: (availableSlotDuration - finalDuration) >= 0.080 ? "SAFE" : ((availableSlotDuration - finalDuration) >= 0 ? "MARGIN_WARNING" : "COLLISION"),
    overlapRisk: (availableSlotDuration - finalDuration) >= 0.080 ? "SAFE" : "HIGH",
    lipSyncOffsetSec: parseFloat((finalDuration - sourceSpeechDuration).toFixed(3)),
    lipSyncStatus: Math.abs(finalDuration - sourceSpeechDuration) <= 0.150 ? "EXACT_MATCH" : (Math.abs(finalDuration - sourceSpeechDuration) <= 0.500 ? "ACCEPTABLE_PACING" : "LIP_SYNC_MISMATCH"),
    syncWarning: (availableSlotDuration - finalDuration) < 0 ? "exceeds_slot_at_max_tempo" : ((availableSlotDuration - finalDuration) < 0.080 ? "safety_margin_under_80ms" : null),
    overflowSec: finalDuration > availableSlotDuration ? parseFloat((finalDuration - availableSlotDuration).toFixed(3)) : 0,
    audioGenerated: Boolean(voiceMatchesRequested && calculatedAudioUrl),
    audioOutdated: !voiceMatchesRequested,
    audioSignature: computeSegmentAudioSignature(resolvedKhmer, voiceId, resolvedSpeedValue, pitchStr),
    ttsStatus: voiceMatchesRequested ? "ready" : "voice_mismatch",
    status: voiceMatchesRequested ? "audio_ready" : "tts_voice_mismatch",
    ...(voiceMatchesRequested
      ? { error: null, _failed: false }
      : { error: `Requested voice ${voiceId} fell back to mismatched voice ${actualVoiceId}`, _failed: true }),
    voiceAudioVariants: updatedVariants,
    deliveryVariants: updatedDeliveryVariants,
    _wasNewlySynthesized: voiceMatchesRequested && !usedCache && !voiceBankBaseHit,
    _rebuiltOutputFile: Boolean(voiceMatchesRequested && !usedCache),
    _provenanceVerified: Boolean(voiceMatchesRequested),
  };
}

async function generateSingleSegmentAudio(segment, uploadsDir, options = {}) {
  const isInteractiveRequest = options.batch !== true;
  if (isInteractiveRequest) activeInteractiveSegmentRequests++;
  try {
    return await generateSingleSegmentAudioInternal(segment, uploadsDir, options);
  } finally {
    if (isInteractiveRequest) {
      activeInteractiveSegmentRequests--;
      if (voiceBankMirrorWakeTimer) {
        clearTimeout(voiceBankMirrorWakeTimer);
        voiceBankMirrorWakeTimer = null;
      }
      setImmediate(drainVoiceBankMirrorQueue);
    }
  }
}

const activeTtsJobs = new Map();

function publishTtsProgress(jobState, status = 'running') {
  if (!jobState?.seriesId || !jobState?.episodeId) return;
  const stage = jobState.stage || 'synthesizing';
  const now = Date.now();
  const pauseUntil = Number(jobState.rateLimitPauseUntil || 0);
  const rateLimited = pauseUntil > now;
  emitStepProgress({
    seriesId: jobState.seriesId,
    episodeId: jobState.episodeId,
    step: 'tts',
    status,
    stage,
    current: jobState.completed,
    total: jobState.total,
    progress: stage === 'syncing'
      ? 98
      : (jobState.total > 0 ? Math.min(99, Math.round((jobState.completed / jobState.total) * 100)) : 0),
    message: stage === 'syncing' ? 'Master audio sync' : 'Generating voice',
    ...(rateLimited ? {
      rateLimited: true,
      rateLimitStatus: jobState.rateLimitStatus || 429,
      rateLimitPauseUntil: pauseUntil,
    } : {}),
  });
}

function getTtsJobProgress(seriesId = '', episodeId = '') {
  const s = seriesId ? String(seriesId).trim() : '';
  const e = episodeId ? String(episodeId).trim() : '';
  const exactKey = e ? `${s}:${e}` : (s || 'default');
  const direct = activeTtsJobs.get(exactKey);
  if (direct) return direct;
  if (e) {
    for (const state of activeTtsJobs.values()) {
      if (state.episodeId === e && (!s || state.seriesId === s)) {
        return state;
      }
    }
  }
  return null;
}

function cancelTtsJob(targetKey = null) {
  let count = 0;
  console.log(`[TTSService] 🛑 Kill TTS command received for: ${targetKey}`);
  if (targetKey === 'all') {
    for (const [_key, state] of activeTtsJobs.entries()) {
      state.aborted = true;
      try { state.controller?.abort(); } catch (_) {}
      count++;
    }
    activeTtsJobs.clear();
  } else if (targetKey) {
    for (const [key, state] of activeTtsJobs.entries()) {
      if (key === targetKey || key.startsWith(`${targetKey}:`)) {
        state.aborted = true;
        try { state.controller?.abort(); } catch (_) {}
        activeTtsJobs.delete(key);
        count++;
      }
    }
  }
  if (activeTtsJobs.size === 0) {
    currentBatchEpisodeConcurrencyTarget = 0;
    syncEdgeQueueConcurrency();
    if (voiceBankMirrorQueue.length > 0) {
      scheduleVoiceBankMirrorDrain(300);
    }
  }
  return { cancelled: true, count };
}

/**
 * 4. បង្កើតសំឡេងសម្រាប់គ្រប់ឃ្លាទាំងអស់ (Batch Parallel Generation, Concurrency = 5 default)
 */
async function generateBatchSegmentsAudio(segments = [], uploadsDir, options = {}) {
  if (!options.honorResolvedVoice) segments = reconcileCharacterVoices(segments, options.seriesSpeakerMap || {}).segments;
  const { autoStretch = true, maxSpeed = DEFAULT_AUTO_STRETCH_MAX_SPEED } = options;
  const results = new Array(segments.length);

  const hasBatchRate = options.rate !== undefined && options.rate !== null && options.rate !== "";
  const hasBatchSpeed = options.speed !== undefined && options.speed !== null && options.speed !== "";
  const batchSpeedRaw = hasBatchRate ? options.rate : (hasBatchSpeed ? options.speed : undefined);
  const batchSpeedInfo = speedToEdgeRate(batchSpeedRaw);
  if (batchSpeedInfo.provided && !batchSpeedInfo.valid) {
    console.warn(`[TTS] ⚠️ Batch requested speed ${JSON.stringify(batchSpeedInfo.requested)} cannot be applied (${batchSpeedInfo.reason}) — segments without valid per-segment speed will remain at +0%`);
  }
  const batchExplicitUserSpeed = Boolean(options.userCustomSpeed) || batchSpeedInfo.isCustomNonDefault;

  // Detect any audio files shared across split clips so regenerating one segment never unlinks a sibling's file
  const pathRefCounts = new Map();
  for (const s of segments) {
    const resolvedPrior = resolvePriorSegmentAudioPath(s, uploadsDir);
    if (resolvedPrior) {
      pathRefCounts.set(resolvedPrior, (pathRefCounts.get(resolvedPrior) || 0) + 1);
    }
  }
  const sharedAudioPaths = new Set(
    Array.from(pathRefCounts.entries())
      .filter(([, count]) => count > 1)
      .map(([p]) => p)
  );

  const jobKey = options.jobKey || (options.episodeId ? `${options.seriesId || ''}:${options.episodeId}` : 'default');
  const jobController = new AbortController();
  const onExternalAbort = () => {
    jobState.aborted = true;
    try { jobController.abort(); } catch (_) {}
  };
  const jobState = {
    aborted: Boolean(options.signal?.aborted),
    controller: jobController,
    seriesId: options.seriesId || null,
    episodeId: options.episodeId || null,
    total: segments.length,
    completed: 0,
    skippedEmpty: 0,
    skippedNonSpeech: 0,
    failed: 0,
    lastFile: null,
    stage: 'synthesizing',
    startedAt: Date.now(),
    rateLimitedAt: 0,
    rateLimitStatus: null,
    rateLimitPauseUntil: 0,
  };
  const markJobRateLimited = (status = 429, pauseMs = EDGE_RATE_LIMIT_EPISODE_PAUSE_MS) => {
    const now = Date.now();
    jobState.rateLimitedAt = now;
    jobState.rateLimitStatus = status;
    jobState.rateLimitPauseUntil = Math.max(jobState.rateLimitPauseUntil || 0, now + Math.max(1000, Number(pauseMs) || EDGE_RATE_LIMIT_EPISODE_PAUSE_MS));
    publishTtsProgress(jobState);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      jobController.abort();
    } else {
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  activeTtsJobs.set(jobKey, jobState);
  if (Number.isFinite(Number(options.episodeConcurrency)) && Number(options.episodeConcurrency) > 0) {
    currentBatchEpisodeConcurrencyTarget = Math.max(1, Math.min(6, Math.floor(Number(options.episodeConcurrency))));
  }
  syncEdgeQueueConcurrency();
  publishTtsProgress(jobState);

  // Fast pre-filter: empty/placeholder text handled immediately in 0ms
  const pendingIndices = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (shouldSkipNonSpeechTts(seg)) {
      results[i] = markNonSpeechSkipped(seg);
      jobState.skippedNonSpeech++;
      jobState.completed++;
      continue;
    }
    if (hasUnresolvedCharacterVoiceConflict(seg, options)) {
      results[i] = { ...seg, audioOutdated: true, ttsStatus: 'error', status: 'tts_error', error: 'Character voice conflict: verify speaker before re-TTS', _failed: true, _wasNewlySynthesized: false };
      jobState.failed++;
      jobState.completed++;
      continue;
    }
    const text = seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || "";
    const acknowledgment = validateKhmerAcknowledgment(text, getSegmentChineseText(seg), seg);
    if (!acknowledgment.valid) {
      results[i] = { ...seg, audioOutdated: true, ttsStatus: "error", status: "tts_error", error: acknowledgment.reason, _failed: true, _wasNewlySynthesized: false };
      jobState.failed++;
      jobState.completed++;
      continue;
    }
    const cleanedTextToSpeak = cleanTextForTts(text);
    if (!cleanedTextToSpeak || isPlaceholderOrEmptyTtsText(text)) {
      results[i] = {
        ...seg,
        audioUrl: null,
        audioPath: null,
        audioFile: null,
        audioGenerated: false,
        audioDuration: 0,
        audioDurationSec: 0,
        ttsStatus: "empty_text",
        _wasNewlySynthesized: false,
      };
      jobState.skippedEmpty++;
      jobState.completed++;
    } else {
      pendingIndices.push(i);
    }
  }
  publishTtsProgress(jobState);

  // Keep 1 provider slot reserved for interactive UI clicks (voice switch / edit regen)
  // whenever maxConcurrency > 1, and cap per-episode worker fanout at 2 when multiple
  // episodes run concurrently so all active episodes progress smoothly in parallel.
  const userRequestedConcurrency = Number(options.concurrency);
  const queueMax = edgeQueue.stats().maxConcurrency;
  const maxBatchSlots = queueMax > 1 ? Math.max(1, queueMax - 1) : 1;
  const multiEpPerEpisodeCap = Math.max(activeTtsJobs.size, currentBatchEpisodeConcurrencyTarget) > 1 ? 2 : maxBatchSlots;
  const baseConcurrency = Math.min(
    maxBatchSlots,
    multiEpPerEpisodeCap,
    Number.isFinite(userRequestedConcurrency) && userRequestedConcurrency > 0
      ? Math.max(1, Math.min(12, Math.floor(userRequestedConcurrency)))
      : maxBatchSlots
  );
  // The shared queue owns all upstream concurrency/backoff. Workers may still
  // perform cache lookup and local audio processing in parallel.

  console.log(
    `[TTSService] 🎙️ ចាប់ផ្តើមបង្កើតសំឡេងខ្មែរចំនួន ${segments.length} ឃ្លា (${pendingIndices.length} pending, Concurrency: ${baseConcurrency}, Job: ${jobKey}, BatchRate: ${batchSpeedInfo.valid ? batchSpeedInfo.rate : 'INVALID'})...`
  );
  const startTime = Date.now();

  let nextPendingIndex = 0;
  const perSegOptionsByIdx = new Map();

  async function worker() {
    while (nextPendingIndex < pendingIndices.length) {
      if (jobState.aborted || options.signal?.aborted) {
        console.log(`[TTSService] 🛑 TTS Generation stopped/killed for ${jobKey}`);
        break;
      }

      const currentQueuePos = nextPendingIndex++;
      if (currentQueuePos >= pendingIndices.length) break;
      const idx = pendingIndices[currentQueuePos];
      const seg = segments[idx];

      const text = seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || "";
      const cleanedTextToSpeak = cleanTextForTts(text);

      let perSegOptions = null;
      try {
        const generateFn = options.generateSingleFn || generateSingleSegmentAudio;

        const segHasUserFlag = Boolean(seg.userCustomSpeed);
        const hasSegSpeed = seg.speed !== undefined && seg.speed !== null && seg.speed !== "";
        const hasSegRate = seg.rate !== undefined && seg.rate !== null && seg.rate !== "";
        const segOwnRaw = hasSegSpeed ? seg.speed : (hasSegRate ? seg.rate : undefined);
        const segOwnInfo = speedToEdgeRate(segOwnRaw);
        const segHasOwnCustomSpeed = segHasUserFlag || segOwnInfo.isCustomNonDefault || Boolean(segOwnInfo.provided && !segOwnInfo.valid);

        let perSegOptionsInner;
        if (segHasOwnCustomSpeed) {
          if (segOwnInfo.provided && !segOwnInfo.valid) {
            console.warn(`[TTS] ⚠️ Batch Segment #${seg.id || idx + 1} requested speed ${JSON.stringify(segOwnInfo.requested)} cannot be applied (${segOwnInfo.reason})`);
          }
          perSegOptionsInner = {
            ...options,
            autoStretch: false,
            maxSpeed,
            rate: segOwnInfo.valid ? segOwnInfo.rate : undefined,
            speed: segOwnRaw !== undefined ? segOwnRaw : (segHasUserFlag ? 1.0 : seg.speed),
            userCustomSpeed: true,
            _suppressInvalidSpeedLog: true,
            sharedAudioPaths,
          };
        } else if (batchExplicitUserSpeed || (batchSpeedInfo.provided && !batchSpeedInfo.valid)) {
          perSegOptionsInner = {
            ...options,
            autoStretch: batchExplicitUserSpeed ? false : autoStretch,
            maxSpeed,
            rate: batchSpeedInfo.valid ? batchSpeedInfo.rate : undefined,
            speed: batchSpeedRaw,
            userCustomSpeed: batchExplicitUserSpeed,
            _suppressInvalidSpeedLog: batchSpeedInfo.provided && !batchSpeedInfo.valid,
            sharedAudioPaths,
          };
        } else {
          perSegOptionsInner = {
            ...options,
            autoStretch,
            maxSpeed,
            rate: "+0%",
            speed: segOwnRaw !== undefined ? segOwnRaw : "normal",
            userCustomSpeed: false,
            sharedAudioPaths,
          };
        }
        if (options.honorResolvedVoice) {
          perSegOptionsInner.voiceId = seg.voiceOverride || seg.voiceId || seg.khmerVoiceId || seg.voice || options.voiceId;
        }
        perSegOptions = perSegOptionsInner;
        perSegOptionsByIdx.set(idx, perSegOptions);

        const segTiming = options._batchTiming ? { trimMs: 0, autoStretchMs: 0, sharedCacheHit: false } : null;
        const maxCueRateLimitRetries = Number.isFinite(Number(options.maxCueRateLimitRetries))
          ? Math.max(0, Math.floor(Number(options.maxCueRateLimitRetries)))
          : 3;
        const rateLimitBackoffBaseMs = Number.isFinite(Number(options.rateLimitBackoffBaseMs))
          ? Math.max(0, Number(options.rateLimitBackoffBaseMs))
          : 1500;
        let cueResult = null;
        for (let cueAttempt = 0; cueAttempt <= maxCueRateLimitRetries; cueAttempt++) {
          try {
            cueResult = await generateFn(seg, uploadsDir, {
              ...perSegOptions,
              signal: jobController.signal,
              batch: true,
              outerRateLimitRetry: true,
              onRateLimit: ({ status, pauseMs } = {}) => {
                markJobRateLimited(status || 429, pauseMs || EDGE_RATE_LIMIT_EPISODE_PAUSE_MS);
                try { options.onRateLimit?.({ status: status || 429, pauseMs: pauseMs || EDGE_RATE_LIMIT_EPISODE_PAUSE_MS, segmentId: seg.id || idx + 1 }); } catch (_) {}
              },
              ...(segTiming ? { _timing: segTiming } : {}),
            });
            break;
          } catch (cueErr) {
            if (jobState.aborted || jobController.signal.aborted || cueErr?.code === "TTS_CANCELLED" || cueErr?.name === "AbortError") {
              throw cueErr;
            }
            if (isRateLimitOr503Error(cueErr)) {
              const status = getRateLimitOr503Status(cueErr);
              markJobRateLimited(status, EDGE_RATE_LIMIT_EPISODE_PAUSE_MS);
              try { options.onRateLimit?.({ status, pauseMs: EDGE_RATE_LIMIT_EPISODE_PAUSE_MS, segmentId: seg.id || idx + 1 }); } catch (_) {}
              if (cueAttempt < maxCueRateLimitRetries) {
                const retryAfterMs = Number.isFinite(Number(options.rateLimitBackoffBaseMs))
                  ? 0
                  : Math.max(0, Number(cueErr?.retryAfterSec || 0) * 1000);
                const cooldownMs = Number.isFinite(Number(options.rateLimitBackoffBaseMs))
                  ? 0
                  : Math.max(0, edgeTtsRateLimitCooldownUntil - Date.now());
                const expMs = rateLimitBackoffBaseMs * (2 ** cueAttempt);
                const waitMs = Math.min(35000, Math.max(expMs, retryAfterMs, cooldownMs));
                console.warn(`[TTSService] ⏳ Edge TTS ${status} on Seg #${seg.id || idx + 1} — retrying cue (${cueAttempt + 1}/${maxCueRateLimitRetries}) in ${waitMs}ms...`);
                const ok = await sleepAbortable(waitMs, jobController.signal);
                if (!ok) throw Object.assign(new Error("TTS request cancelled"), { code: "TTS_CANCELLED" });
                continue;
              }
            }
            throw cueErr;
          }
        }
        results[idx] = cueResult;
        if (options._batchTiming && segTiming) {
          options._batchTiming.trimMs += segTiming.trimMs || 0;
          options._batchTiming.autoStretchMs += segTiming.autoStretchMs || 0;
          if (segTiming.sharedCacheHit) options._batchTiming.sharedCacheHits += 1;
        }
        jobState.completed++;
        publishTtsProgress(jobState);
        if (results[idx]?.audioFileName) {
          jobState.lastFile = results[idx].audioFileName;
        }

        const wasNewlySynth = Boolean(results[idx]?._wasNewlySynthesized);
        if (wasNewlySynth) {
          await new Promise((resolve) => setTimeout(resolve, 35));
        }

        const completedCount = jobState.completed;
        const pct = Math.round((completedCount / segments.length) * 100);
        console.log(`[TTSService] 🎙️ [${completedCount}/${segments.length}] (${pct}%) Seg #${seg.id || idx + 1}: "${cleanedTextToSpeak.substring(0, 30)}..." [${results[idx]?.voiceId || 'Neural'}, rate=${perSegOptions.rate || '+0%'}, fit=${perSegOptions.autoStretch}${wasNewlySynth ? '' : ' (cached)'}]`);
      } catch (err) {
        if (jobState.aborted || jobController.signal.aborted || err?.code === "TTS_CANCELLED" || err?.name === "AbortError") {
          break;
        }
        const is429 = isRateLimit429Error(err);

        const isEmptyErr = err.message && (err.message.includes("Empty text") || err.message.includes("ទទេ"));
        if (isEmptyErr) {
          console.warn(`[TTSService] ⚠️ រំលងឃ្លា #${seg.id || idx + 1} (គ្មានអត្ថបទខ្មែរ)`);
          jobState.skippedEmpty++;
        } else {
          console.error(`[TTSService] ❌ បរាជ័យឃ្លា #${seg.id || idx + 1}:`, err.message);
          jobState.failed++;
          // Pause after error before next attempt (longer on 429)
          if (!is429) await new Promise((resolve) => setTimeout(resolve, 300));
        }
        jobState.completed++;
        publishTtsProgress(jobState);
        results[idx] = {
          ...seg,
          audioUrl: null,
          audioPath: null,
          audioFile: null,
          audioGenerated: false,
          audioDuration: 0,
          audioDurationSec: 0,
          ttsStatus: isEmptyErr ? "empty_text" : "error",
          status: isEmptyErr ? "empty_text" : "tts_error",
          error: isEmptyErr ? null : err.message,
          _wasNewlySynthesized: false,
          _failed: !isEmptyErr,
        };
      }
    }
  }

  try {
    const workerCount = Math.min(baseConcurrency, pendingIndices.length);
    if (workerCount > 0) {
      const workers = Array.from({ length: workerCount }, (_, i) => worker(i));
      await Promise.all(workers);
    }

    // Sequential low-pressure rescue pass for isolated transient network/1006/429/503 drops
    const transientFailedIndices = !options.generateSingleFn && !jobState.aborted && !options.signal?.aborted
      ? pendingIndices.filter((i) => (
          results[i]?._failed &&
          /1006|429|503|TTS_EMPTY_STREAM|TTS_TIMEOUT|TTS_RATE_LIMIT|TTS_BUSY|rate limit|service unavailable|timed out|ECONNRESET|ETIMEDOUT|connection closed/i.test(String(results[i]?.error || ""))
        ))
      : [];
    if (transientFailedIndices.length > 0 && transientFailedIndices.length <= 15) {
      if (edgeTtsRateLimitCooldownUntil > Date.now()) {
        const cooldownWaitMs = Math.min(35000, edgeTtsRateLimitCooldownUntil - Date.now() + 250);
        console.warn(`[TTSService] ⏸️ Waiting ${Math.round(cooldownWaitMs / 1000)}s for Edge TTS cooldown before rescuing ${transientFailedIndices.length} failed cue(s)...`);
        await sleepAbortable(cooldownWaitMs, jobController.signal);
      }
      if (!jobState.aborted && !options.signal?.aborted) {
        console.warn(`[TTSService] 🔁 Sequential rescue pass (concurrency=1) for ${transientFailedIndices.length} transient/429/503 failed segment(s)...`);
        for (const idx of transientFailedIndices) {
          if (jobState.aborted || options.signal?.aborted) break;
          if (edgeTtsRateLimitCooldownUntil > Date.now()) {
            const extraWait = Math.min(35000, edgeTtsRateLimitCooldownUntil - Date.now() + 250);
            const okWait = await sleepAbortable(extraWait, jobController.signal);
            if (!okWait) break;
          }
          const okDelay = await sleepAbortable(750, jobController.signal);
          if (!okDelay || jobState.aborted || options.signal?.aborted) break;
          const seg = segments[idx];
          const savedOpts = perSegOptionsByIdx.get(idx) || { ...options, sharedAudioPaths };
          try {
            const recovered = await generateSingleSegmentAudio(seg, uploadsDir, {
              ...savedOpts,
              signal: jobController.signal,
              batch: true,
              forceRegen: true,
              onRateLimit: ({ status, pauseMs } = {}) => markJobRateLimited(status || 429, pauseMs || EDGE_RATE_LIMIT_EPISODE_PAUSE_MS),
            });
            results[idx] = recovered;
            jobState.failed = Math.max(0, jobState.failed - 1);
            console.log(`[TTSService] ✅ Sequential rescue recovered Seg #${seg.id || idx + 1}`);
          } catch (rescueErr) {
            results[idx] = { ...results[idx], error: rescueErr.message };
            console.warn(`[TTSService] ⚠️ Sequential rescue still failed Seg #${seg.id || idx + 1}: ${rescueErr.message}`);
          }
        }
      }
    }
  } finally {
    if (options.signal) {
      try { options.signal.removeEventListener('abort', onExternalAbort); } catch (_) {}
    }
    if (activeTtsJobs.get(jobKey) === jobState) {
      activeTtsJobs.delete(jobKey);
    }
    if (activeTtsJobs.size === 0) {
      currentBatchEpisodeConcurrencyTarget = 0;
      syncEdgeQueueConcurrency();
      if (voiceBankMirrorQueue.length > 0) {
        scheduleVoiceBankMirrorDrain(300);
      }
    } else {
      syncEdgeQueueConcurrency();
    }
  }

  // Never leave undefined holes when aborted/cancelled early — preserve untouched input segments
  for (let i = 0; i < segments.length; i++) {
    if (!results[i]) results[i] = { ...segments[i] };
  }

  const succeededCount = results.filter((r) => r && r.audioUrl && r.ttsStatus !== "error" && r.ttsStatus !== "voice_mismatch").length;
  const failedCount = results.filter((r) => r && (r.error || r._failed || r.ttsStatus === "error" || r.ttsStatus === "voice_mismatch")).length;
  const newlySynthesizedCount = results.filter((r) => r && r._wasNewlySynthesized).length;
  const reusedCount = results.filter((r) => r && r.audioGenerated && !r._wasNewlySynthesized).length;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const isComplete = failedCount === 0 && jobState.skippedEmpty === 0;
  if (!options.deferProgressCompletion) {
    publishTtsProgress(jobState, jobState.aborted ? 'cancelled' : (failedCount > 0 ? 'error' : 'completed'));
  }

  results.telemetry = {
    status: failedCount > 0 ? "incomplete" : "completed",
    isComplete,
    totalDurationMs: Date.now() - startTime,
    totalSegments: segments.length,
    pendingSegments: pendingIndices.length,
    succeededCount,
    failedCount,
    newlySynthesizedCount,
    reusedCount,
    skippedEmptyCount: jobState.skippedEmpty,
    skippedNonSpeechCount: jobState.skippedNonSpeech,
    activeConcurrency: Math.min(baseConcurrency, edgeQueue.stats().limit),
    configuredConcurrency: baseConcurrency,
    availableProviders: getAvailableTtsProviders(),
    rateLimitDetected: Boolean(jobState.rateLimitedAt > 0),
    rateLimitStatus: jobState.rateLimitStatus || null,
    rateLimitPauseUntil: jobState.rateLimitPauseUntil || 0,
  };

  if (failedCount > 0) {
    console.warn(
      `[TTSService] ⚠️ បង្កើតសំឡេងមិនពេញលេញក្នុង ${elapsed}s (បង្កើតថ្មី: ${newlySynthesizedCount}, ប្រើឡើងវិញ: ${reusedCount}, ជោគជ័យ: ${succeededCount}/${segments.length}, បរាជ័យ: ${failedCount}) — review_needed!`
    );
  } else {
    console.log(
      `[TTSService] ✅ បង្កើតសំឡេងទាំង ${segments.length} ឃ្លារួចរាល់ក្នុង ${elapsed}s (បង្កើតថ្មី: ${newlySynthesizedCount}, ប្រើឡើងវិញ: ${reusedCount}, ជោគជ័យ: ${succeededCount}, បរាជ័យ: ${failedCount})!`
    );
  }

  return results;
}

/**
 * 5. បង្កើតសំឡេងខ្លីសម្រាប់ Preview Voice
 */
async function generateVoicePreview(voiceId = "km-KH-PisethNeural", customText = "", uploadsDir) {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const resolvedVoice = resolveKhmerVoice(voiceId);
  const sampleText =
    customText ||
    (resolvedVoice.includes("Sreymom")
      ? "សួស្តី! នាងខ្ញុំឈ្មោះស្រីមុំ ជាសំឡេងបញ្ចូលកុនភាគខ្មែរដោយស្វ័យប្រវត្តិ។"
      : "សួស្តី! ខ្ញុំបាទឈ្មោះពិសិដ្ឋ ជាសំឡេងសម្រាយរឿង និងបញ្ចូលសំឡេងកុនភាគខ្មែរ។");

  const previewDir = path.join(uploadsDir, 'cache', 'tts-previews');
  fs.mkdirSync(previewDir, { recursive: true });
  const previewHash = crypto.createHash('sha256').update(sampleText).digest('hex').slice(0, 16);
  const previewFileName = `preview_${resolvedVoice}_${previewHash}.mp3`;
  const previewPath = path.join(previewDir, previewFileName);

  if (!fs.existsSync(previewPath)) {
    if (resolvedVoice === "google-km-standard") {
      await synthesizeWithGoogleFallback(sampleText, previewPath);
    } else {
      await synthesizeWithEdgeNeural(sampleText, resolvedVoice, previewPath);
    }
  }

  return {
    voiceId: resolvedVoice,
    audioUrl: `/uploads/cache/tts-previews/${previewFileName}`,
    audioPath: previewPath,
  };
}

/**
 * Fast read-only provenance cache check for single-segment voice switching.
 * Returns true if the exact requested voice/text/speed/effect MP3 already exists on disk
 * with valid v2 provenance so routes can avoid redundant pre-TTS series.json writes.
 */
function hasProvenanceVerifiedSegmentCache(segment, uploadsDir, options = {}) {
  try {
    if (!segment || !uploadsDir || options.forceRegen) return false;
    const rawText = segment.khmer || segment.khmerText || segment.khmerTranslatedText || segment.text || "";
    const textToSpeak = cleanTextForTts(rawText);
    if (!textToSpeak || isPlaceholderOrEmptyTtsText(rawText)) return false;

    const speedInfo = resolveSegmentSpeed(segment, options);
    const rate = speedInfo.rate;
    const hasExplicitUserSpeed = speedInfo.hasExplicitUserSpeed;
    const effectiveAutoStretch = Boolean(options.autoStretch ?? true) && !hasExplicitUserSpeed;
    const voiceId = resolveKhmerVoice(options.voiceId || segment.voiceId || segment.khmerVoiceId || segment.voice, segment.voiceGender || segment.gender || "male");
    const cleanId = String(segment.id || "").replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!cleanId) return false;
    const epRaw = options.episodeId || segment.episodeId || "";
    const epPrefix = epRaw ? `ep_${String(epRaw).replace(/[^a-zA-Z0-9_-]/g, "_")}_` : "";
    const deliveryType = options.deliveryType || segment.deliveryType || "out_loud";
    const isThought = deliveryType === "inner_thought";
    const audioEffect = isThought
      ? (options.audioEffect || (segment.deliveryType === "inner_thought" ? segment.audioEffect : null) || "inner_thought_reverb")
      : "none";
    const effectConfig = isThought
      ? resolveInnerThoughtEffectConfig(options.effectConfig || segment.effectConfig)
      : null;
    const pitchStr = String(options.pitch || "+0Hz");
    const pitchCacheTag = pitchStr !== "+0Hz" ? `__${pitchStr}` : "";
    const effectConfigKey = buildEffectConfigKey(deliveryType, audioEffect, effectConfig);
    const speedCacheMode = hasExplicitUserSpeed ? "custom" : (effectiveAutoStretch ? "fit" : "raw");
    const cacheKey = `${textToSpeak}__${voiceId}__${deliveryType}__${effectConfigKey}__${rate}__${speedCacheMode}__lt1${pitchCacheTag}`;
    const cacheHash = crypto.createHash("md5").update(cacheKey).digest("hex").substring(0, 8);
    const typeTag = isThought ? "thought" : "voice";
    const outputPath = path.join(uploadsDir, `${epPrefix}seg_${cleanId}_${voiceId}_${typeTag}_${cacheHash}.mp3`);
    if (!fs.existsSync(outputPath)) return false;

    const prov = verifyAudioFileProvenance(
      outputPath,
      {
        voiceId,
        textHash: computeTextSha256(textToSpeak),
        pitch: pitchStr,
        rate,
        originalSpeed: Number(speedInfo.numericSpeed ?? 1.0),
        speedCacheMode,
        deliveryType,
        effectConfigKey,
      },
      { uploadsDir }
    );
    return Boolean(prov.valid);
  } catch (_) {
    return false;
  }
}

/**
 * Backward compatibility aliases
 */
async function generateSingleSegmentSpeech(segment, outputDir, options = {}) {
  return await generateSingleSegmentAudio(segment, outputDir, options);
}

function resolvePreservedAudioStart(segment, preserveTrimFields, rawStartSec, isVoiceSwitch = false) {
  const isAutoFitPosition = !segment.userCustomSpeed && (
    segment.autoFitted ||
    segment.autoStretched ||
    Number(segment.appliedSpeed || segment.audioFileSpeed || 1) > 1.001
  );
  const shouldPreserve = preserveTrimFields &&
    (isVoiceSwitch || segment.userShifted || segment.audioTrimmed || segment.userTrimmed || isAutoFitPosition);
  return shouldPreserve &&
    typeof segment.audioStartSec === "number" &&
    Number.isFinite(segment.audioStartSec)
    ? segment.audioStartSec
    : rawStartSec;
}

module.exports = {
  markNonSpeechSkipped,
  hasUnresolvedCharacterVoiceConflict,
  SUPPORTED_VOICES,
  getSupportedVoices,
  validateVoiceId,
  resolveKhmerVoice,
  expandKhmerRepetitionSign,
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
  speedToEdgeRate,
  resolveSegmentSpeed,
  isTransientTtsError,
  isRateLimit429Error,
  isRateLimitOr503Error,
  isEdgeTtsCliAvailable,
  getAvailableTtsProviders,
  pickAttemptRetryError,
  sleepWithJitter,
  validateTtsAudioFile,
  parseMp3DurationFast,
  computeSegmentAudioSignature,
  computeSharedTrimmedCacheHash,
  resolveSharedTtsCacheDir,
  readSharedTrimmedTtsCache,
  writeSharedTrimmedTtsCache,
  computeMasterAudioSignature,
  PROVENANCE_VERSION,
  computeTextSha256,
  buildEffectConfigKey,
  writeAudioProvenance,
  verifyAudioFileProvenance,
  hasProvenanceVerifiedSegmentCache,
  atomicCommitFile,
  cleanupTempFile,
  synthesizeWithEdgeNeural,
  VOICE_BANK_MIRROR_CONCURRENCY,
  shouldAutoMirrorSegment,
  queueVoiceBankMirror,
  prioritizeEpisodeVoiceBankMirrors,
  resumePersistedVoiceBankMirrors,
  getEpisodeVoiceBankMirrorStatus,
  getVoiceBankMirrorQueueStats,
  computeDesiredEdgeProviderSlots,
  setBatchEpisodeConcurrencyTarget,
  isVoiceBankAutoMirrorEnabled,
  synthesizeInteractiveEdge,
  synthesizeInteractivePreferred,
  normalizeEdgeError,
  splitTextForGoogleTts,
  synthesizeWithGoogleFallback,
  generateSingleSegmentAudio,
  generateBatchSegmentsAudio,
  getTtsJobProgress,
  resolvePriorSegmentAudioPath,
  cancelTtsJob,
  generateVoicePreview,
  generateSingleSegmentSpeech,
  resolvePreservedAudioStart,
};
