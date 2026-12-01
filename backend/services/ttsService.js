const fs = require("fs");
const path = require("path");
const https = require("https");
const { spawn, spawnSync } = require("child_process");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");
const crypto = require("crypto");
const { autoStretchTtsAudio, applyExactAudioSpeed, trimTtsSilence, getMediaDuration, applyInnerThoughtAudioEffect } = require("./ffmpegService");
const { parseTimeToSec } = require("../models/timestampUtils");
const { detectSpeakerGender, reconcileCharacterVoices } = require("../models/speakerRegistry");
const { shouldSkipNonSpeechTts, validateKhmerAcknowledgment, getSegmentChineseText, getNonSpeechLabel } = require("../utils/translationQuality");

function markNonSpeechSkipped(segment) {
  const label = getNonSpeechLabel(getSegmentChineseText(segment) || segment.spokenAudioText);
  return { ...segment, ...(label ? { khmerTranslatedText: label, khmerText: label, khmer: label, translationStatus: "translated" } : {}), skipTTS: true, ttsStatus: "skipped_non_speech", status: "skipped_non_speech", audioUrl: null, audioPath: null, audioFile: null, audioFileName: null, rawAudioPath: null, rawAudioFile: null, previousAudioUrl: null, previousAudioPath: null, previousAudioFile: null, actualVoiceId: null, rawVoiceId: null, audioSignature: null, audioGenerated: false, audioOutdated: false, audioFileMissing: false, audioDuration: 0, audioDurationSec: 0, error: null, _failed: false, _wasNewlySynthesized: false };
}

/**
 * Check if a TTS error is transient (temporary network/rate-limit issue)
 * vs permanent/fatal (bad request, invalid parameters, missing credentials)
 */
function isTransientTtsError(err) {
  if (!err) return false;
  const msg = (err.message || String(err)).toLowerCase();
  const code = (err.code || "").toUpperCase();
  const status = Number(err.statusCode || err.status || 0);

  // 429 Too Many Requests, 502 Bad Gateway, 503 Service Unavailable, 504 Gateway Timeout
  if (status === 429 || status === 502 || status === 503 || status === 504) return true;
  if (msg.includes("429") || msg.includes("too many requests") || msg.includes("rate limit")) return true;
  if (msg.includes("502") || msg.includes("503") || msg.includes("504")) return true;

  // Network, Socket, DNS, and Connection drops
  if (["ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EPIPE"].includes(code)) return true;
  if (
    msg.includes("etimedout") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up") ||
    msg.includes("socket closed") ||
    msg.includes("timeout") ||
    msg.includes("network") ||
    msg.includes("stream error") ||
    msg.includes("disconnected") ||
    msg.includes("connection reset")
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
 * and contains decodable audio via FFprobe
 */
async function validateTtsAudioFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`TTS audio file does not exist: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  if (stat.size < 250) {
    throw new Error(`TTS audio file is too small (${stat.size} bytes < 250 bytes): ${filePath}`);
  }
  const duration = await getMediaDuration(filePath);
  if (!duration || duration < 0.10) {
    throw new Error(`TTS audio duration is invalid or too short (${duration || 0}s < 0.10s): ${filePath}`);
  }
  return { size: stat.size, duration };
}

/**
 * Compute unique content signature for segment speech synthesis (Smart TTS Cache v2)
 * Based on normalized spoken Khmer text, voice ID, speed/rate, and pitch.
 * Changes to any of these parameters invalidate the signature, ensuring fresh synthesis.
 */
function computeSegmentAudioSignature(text, voiceId, speed = 'normal', pitch = 0) {
  const clean = cleanTextForTts(text || '');
  const speedStr = String(speed ?? 'normal');
  const pitchStr = String(pitch ?? 0);
  const voiceStr = String(voiceId || 'km-KH-PisethNeural');
  return crypto.createHash('sha256')
    .update(`${clean}__${voiceStr}__${speedStr}__${pitchStr}`)
    .digest('hex')
    .substring(0, 16);
}

const PROVENANCE_VERSION = 2;
const KNOWN_VOICE_IDS = ["km-KH-PisethNeural", "km-KH-SreymomNeural", "google-km-standard"];

function computeTextSha256(text = "") {
  return crypto.createHash("sha256").update(cleanTextForTts(text || "")).digest("hex");
}

function computeFileSha256(filePath) {
  const data = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(data).digest("hex");
}

function buildEffectConfigKey(deliveryType = "out_loud", audioEffect = "none", effectConfig = null) {
  if (deliveryType !== "inner_thought") return "clean";
  const eff = audioEffect || "inner_thought_reverb";
  const cfg = effectConfig && typeof effectConfig === "object" ? effectConfig : {};
  const inGain = cfg.inGain ?? 0.85;
  const outGain = cfg.outGain ?? 0.75;
  const delays = cfg.delays || "40|90";
  const decays = cfg.decays || "0.3|0.15";
  return `${eff}_${inGain}_${outGain}_${delays}_${decays}`;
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

/**
 * Compute unique content signature for the master narration track (Master Audio Content Signature).
 * Strictly incorporates segment IDs, ordering, audio files, startSec, audioOffset, and individual audio signatures.
 * If any clip is shifted on the timeline, reordered, offset, or regenerated, this signature changes,
 * preventing stale master narration reuse.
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
    const offset = (typeof s.audioOffset === "number" && !isNaN(s.audioOffset)) ? s.audioOffset.toFixed(3) : "0.000";
    const sig = s.audioSignature || '';
    return `${segId}:${fileName}:${startSec}:${offset}:${sig}`;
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
      fs.unlinkSync(targetPath);
    }
    fs.renameSync(tempPath, targetPath);
  } catch (err) {
    // Cross-device link fallback or Windows file locking fallback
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

/**
 * ធ្វើ Normalization លើសូរអក្សរឡាតាំងដែល AI Edge TTS ច្រើនបញ្ចេញសូរខុស
 * ឧ. "កម្រិត A" -> "កម្រិត អា" (ជំនួសសូរអង់គ្លេស /eɪ/ "អេ" ដែលស្តាប់ទៅច្រឡំនឹង "អេស/S")
 */
function normalizePhoneticsForTts(text = "") {
  if (!text || typeof text !== "string") return "";

  let result = text;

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
    /(^|[\s\u1780-\u17FF(«"“'—–\-])A(?=[\s\u1780-\u17FF.,!?);:»”'—–\-+]|$)/g,
    "$1អា"
  );

  return result;
}

/**
 * សម្អាតអត្ថបទខ្មែរមុនពេលបញ្ជូនទៅ TTS
 */
function cleanTextForTts(text = "") {
  const phoneticallyNormalized = normalizePhoneticsForTts(String(text));
  return phoneticallyNormalized
    .normalize("NFC")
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

const { EdgeTTS } = require("node-edge-tts");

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
let interactiveEdgeActive = false;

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
    nodeEdgeTts: Boolean(EdgeTTS),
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
 * ស្រទាប់ទី 1: node-edge-tts (verified & stable)
 * ស្រទាប់ទី 2: msedge-tts stream
 * ស្រទាប់ទី 3: edge-tts CLI (only if installed on PATH — probed once)
 * ស្រទាប់ទី 4: Google Translate TTS Fallback
 */
// Interactive requests have a short synthesis budget. The existing batch
// fallback/retry policy remains untouched. Use a private temporary file so a
// timed-out stream cannot publish or replace a valid cached clip.
async function synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch, options = {}) {
  const budgetMs = Math.max(100, Math.min(11000, Number(options.interactiveBudgetMs) || 11000));
  const tempPath = path.join(path.dirname(outputPath), '.tmp_interactive_' + crypto.randomBytes(12).toString('hex') + '.mp3');
  const tts = new MsEdgeTTS();
  let audioStream, writeStream, timer, expired = false;
  const close = () => {
    try { audioStream?.destroy?.(); } catch (_) {}
    try { writeStream?.destroy?.(); } catch (_) {}
    try { tts.close?.(); } catch (_) {}
  };
  try {
    await Promise.race([
      (async () => {
        await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
        if (expired) { close(); return; }
        ({ audioStream } = tts.toStream(text, { rate, pitch }));
        await new Promise((resolve, reject) => {
          writeStream = fs.createWriteStream(tempPath);
          writeStream.once('finish', resolve);
          writeStream.once('error', reject);
          audioStream.once('error', reject);
          audioStream.pipe(writeStream);
        });
        if (!expired) await validateTtsAudioFile(tempPath);
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          const err = new Error('TTS provider timed out — retry this clip');
          err.code = 'TTS_TIMEOUT';
          reject(err);
          close();
        }, budgetMs);
      })
    ]);
    if (expired) throw Object.assign(new Error('TTS provider timed out'), { code: 'TTS_TIMEOUT' });
    atomicCommitFile(tempPath, outputPath);
    if (options._synthesisMeta) options._synthesisMeta.actualVoiceId = voiceId;
    return outputPath;
  } finally {
    clearTimeout(timer);
    close();
    cleanupTempFile(tempPath);
    // On Windows the file handle may close asynchronously after destroy().
    if (writeStream && !writeStream.closed) writeStream.once('close', () => cleanupTempFile(tempPath));
  }
}

// All Edge clients share the upstream rate limit. Never try another Edge
// transport immediately after a 429. Honor Retry-After when available.
function createEdgeCooldownError(now = Date.now()) {
  const retryAfterSec = Math.max(1, Math.ceil((edgeTtsRateLimitCooldownUntil - now) / 1000));
  return Object.assign(new Error('Edge TTS rate limited'), { code: 'TTS_RATE_LIMIT', status: 429, retryAfterSec });
}
function registerEdgeRateLimit(err, now = Date.now()) {
  const headers = err?.response?.headers || err?.headers;
  const raw = headers?.get?.('retry-after') ?? headers?.['retry-after'] ?? headers?.['Retry-After'];
  const seconds = raw == null || raw === '' ? NaN : Number(raw);
  const date = Number.isFinite(seconds) ? NaN : Date.parse(raw);
  const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 :
    Number.isFinite(date) ? Math.max(0, date - now) : 60000;
  edgeTtsRateLimitCooldownUntil = Math.max(edgeTtsRateLimitCooldownUntil, now + Math.max(1000, delay));
  return createEdgeCooldownError(now);
}
function normalizeEdgeError(err) {
  if (isRateLimit429Error(err)) return registerEdgeRateLimit(err);
  const message = String(err?.message || err || '');
  if (err?.code === 'TTS_TIMEOUT' || /timed?\s*out|timeout|ETIMEDOUT/i.test(message)) {
    return Object.assign(new Error('Edge TTS connection or synthesis timed out'), { code: 'TTS_TIMEOUT', status: 504 });
  }
  return err instanceof Error ? err : new Error(message);
}

// Prefer the existing node-edge-tts transport (same selected neural voice).
// Separate temp file and a hard deadline prevent a late provider result from
// replacing the published clip. Do not race a second provider on timeout.
async function synthesizeInteractivePreferred(text, voiceId, outputPath, rate, pitch, options = {}) {
  if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
  if (interactiveEdgeActive) {
    throw Object.assign(new Error('Another clip is generating voice'), { code: 'TTS_BUSY', status: 503, retryAfterSec: 2 });
  }
  interactiveEdgeActive = true;
  const tempPath = path.join(path.dirname(outputPath), '.tmp_preferred_' + crypto.randomBytes(12).toString('hex') + '.mp3');
  let timer, expired = false, pending = null;
  try {
    const started = Date.now();
    const tts = new EdgeTTS({ voice: voiceId, rate: rate || '+0%', pitch: pitch || '+0Hz', timeout: 14000 });
    pending = (async () => {
      await tts.ttsPromise(text, tempPath);
      if (!expired) await validateTtsAudioFile(tempPath);
    })();
    try {
      await Promise.race([pending, new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(Object.assign(new Error('Edge TTS timed out'), { code: 'TTS_TIMEOUT' }));
        }, 16000);
      })]);
      atomicCommitFile(tempPath, outputPath);
      if (options._synthesisMeta) options._synthesisMeta.actualVoiceId = voiceId;
      return outputPath;
    } catch (err) {
      clearTimeout(timer);
      const normalized = normalizeEdgeError(err);
      // Rate limit and timeouts are not an invitation to start another socket.
      if (normalized.code === 'TTS_RATE_LIMIT' || normalized.code === 'TTS_TIMEOUT') throw normalized;
      const remaining = 24000 - (Date.now() - started);
      if (!isTransientTtsError(normalized) || remaining < 2000) throw normalized;
      if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
      try {
        return await synthesizeInteractiveEdge(text, voiceId, outputPath, rate, pitch,
          { ...options, interactiveBudgetMs: Math.min(remaining, 8000) });
      } catch (fallbackError) {
        throw normalizeEdgeError(fallbackError);
      }
    }
  } finally {
    clearTimeout(timer);
    cleanupTempFile(tempPath);
    if (expired && pending) {
      // Do not open another socket until the timed-out provider settles.
      const release = () => { cleanupTempFile(tempPath); interactiveEdgeActive = false; };
      pending.then(release, release);
    } else interactiveEdgeActive = false;
  }
}

async function synthesizeWithEdgeNeural(text, voiceId, outputPath, rate = "+0%", pitch = "+0Hz", options = {}) {
  const cleanText = cleanTextForTts(text);
  if (!cleanText) {
    throw new Error("អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ (Empty text)!");
  }

  const outDir = path.dirname(outputPath);
  if (!fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  if (options.interactive === true) return synthesizeInteractivePreferred(cleanText, voiceId, outputPath, rate, pitch, options);

  const maxRetries = Number.isInteger(options.maxRetries) ? options.maxRetries : 3;
  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Respect shared Edge TTS 429 cooldown across concurrent workers
    const waitMs = edgeTtsRateLimitCooldownUntil - Date.now();
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 6000)));
      if (edgeTtsRateLimitCooldownUntil > Date.now()) throw createEdgeCooldownError();
    }

    const randTag = crypto.randomBytes(4).toString("hex");
    const tempFileName = `.tmp_tts_${Date.now()}_${randTag}.mp3`;
    const tempPath = path.join(outDir, tempFileName);

    let succeeded = false;
    const attemptErrors = [];

    // Layer 1: node-edge-tts (លឿន និងមានស្ថេរភាពខ្ពស់បំផុត)
    try {
      const tts = new EdgeTTS({
        voice: voiceId,
        rate: rate || "+0%",
        pitch: pitch || "+0Hz",
      });
      await tts.ttsPromise(cleanText, tempPath);
      await validateTtsAudioFile(tempPath);
      atomicCommitFile(tempPath, outputPath);
      if (options._synthesisMeta && typeof options._synthesisMeta === "object") {
        options._synthesisMeta.actualVoiceId = voiceId;
      }
      succeeded = true;
      return outputPath;
    } catch (err1) {
      cleanupTempFile(tempPath);
      attemptErrors.push(err1);
      lastError = err1;
      if (isRateLimit429Error(err1)) {
        throw registerEdgeRateLimit(err1);
      }
      console.warn(`[TTSService] ⚠️ node-edge-tts warning (${err1.message}), attempt ${attempt + 1}/${maxRetries + 1}...`);
    }

    // Layer 2: msedge-tts stream
    if (!succeeded) {
      let tts = null;
      try {
        tts = new MsEdgeTTS();
        await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3);
        const { audioStream } = tts.toStream(cleanText, { rate, pitch });

        await new Promise((resolve, reject) => {
          const writeStream = fs.createWriteStream(tempPath);
          audioStream.pipe(writeStream);
          writeStream.on("finish", resolve);
          writeStream.on("error", reject);
          audioStream.on("error", reject);
        });

        await validateTtsAudioFile(tempPath);
        atomicCommitFile(tempPath, outputPath);
        if (options._synthesisMeta && typeof options._synthesisMeta === "object") {
          options._synthesisMeta.actualVoiceId = voiceId;
        }
        succeeded = true;
        return outputPath;
      } catch (err2) {
        cleanupTempFile(tempPath);
        attemptErrors.push(err2);
        lastError = err2;
        if (isRateLimit429Error(err2)) {
          throw registerEdgeRateLimit(err2);
        }
        console.warn(`[TTSService] ⚠️ msedge-tts warning (${err2.message}), attempt ${attempt + 1}/${maxRetries + 1}...`);
      } finally {
        try { tts?.close?.(); } catch (_) { }
      }
    }

    // Layer 3: edge-tts CLI (only spawn when probed available on PATH — never repeatedly spawn ENOENT)
    if (!succeeded && isEdgeTtsCliAvailable()) {
      try {
        await new Promise((resolve, reject) => {
          const args = [
            "--voice", voiceId,
            "--text", cleanText,
            `--rate=${rate}`,
            `--pitch=${pitch}`,
            "--write-media", tempPath,
          ];
          const proc = spawn("edge-tts", args, { windowsHide: true });
          proc.on("close", (code) => {
            if (code === 0) {
              resolve(tempPath);
            } else {
              reject(new Error(`Edge TTS CLI exited with code ${code}`));
            }
          });
          proc.on("error", (err) => reject(err));
        });

        await validateTtsAudioFile(tempPath);
        atomicCommitFile(tempPath, outputPath);
        if (options._synthesisMeta && typeof options._synthesisMeta === "object") {
          options._synthesisMeta.actualVoiceId = voiceId;
        }
        succeeded = true;
        return outputPath;
      } catch (err3) {
        cleanupTempFile(tempPath);
        attemptErrors.push(err3);
        if (isRateLimit429Error(err3)) throw registerEdgeRateLimit(err3);
        if (err3.code === "ENOENT") {
          cachedEdgeTtsCliAvailable = false;
        }
        // Preserve upstream transient/network error instead of clobbering it with missing optional CLI ENOENT
        if (err3.code !== "ENOENT" || !lastError) {
          lastError = err3;
        }
        console.warn(`[TTSService] ⚠️ edge-tts CLI warning (${err3.message}), attempt ${attempt + 1}/${maxRetries + 1}...`);
      }
    }

    const retryError = pickAttemptRetryError(attemptErrors);
    if (retryError) {
      lastError = retryError;
    }

    // Check if any layer error is transient and eligible for backoff retry
    if (attempt < maxRetries) {
      if (isTransientTtsError(retryError)) {
        console.warn(`[TTSService] ⏳ Transient error detected (${retryError.message}). Retrying with jittered exponential backoff...`);
        await sleepWithJitter(attempt);
        continue;
      } else {
        console.warn(`[TTSService] 🛑 Non-transient error detected (${retryError?.message}). Skipping further Edge TTS retries.`);
        break;
      }
    }
  }

  // Layer 4: Fallback ទៅកាន់ Google Translate TTS
  if (rate && rate !== "+0%") {
    console.warn(`[TTS] ⚠️ Requested rate ${rate} (speed=${options.requestedSpeed ?? rate}) cannot be applied on Google Translate TTS Fallback`);
  }
  console.warn(`[TTSService] ⚠️ Edge TTS attempts exhausted (${lastError?.message}), using Google Translate TTS Fallback...`);
  if (options._synthesisMeta && typeof options._synthesisMeta === "object") {
    options._synthesisMeta.actualVoiceId = "google-km-standard";
    options._synthesisMeta.usedGoogleFallback = true;
  }
  return await synthesizeWithGoogleFallback(cleanText, outputPath, options);
}

/**
 * 2. បង្កើតសំឡេងតាមរយៈ Google Translate TTS Khmer (Fallback)
 */
function synthesizeWithGoogleFallback(text, outputPath, options = {}) {
  if (options._synthesisMeta && typeof options._synthesisMeta === "object" && !options._synthesisMeta.actualVoiceId) {
    options._synthesisMeta.actualVoiceId = "google-km-standard";
  }
  return new Promise((resolve, reject) => {
    const cleanText = cleanTextForTts(text).slice(0, 200);
    if (!cleanText) {
      return reject(new Error("អត្ថបទសម្រាប់បង្កើតសំឡេងទទេ (Empty text)!"));
    }
    const outDir = path.dirname(outputPath);
    if (!fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }

    const randTag = crypto.randomBytes(4).toString("hex");
    const tempFileName = `.tmp_gtts_${Date.now()}_${randTag}.mp3`;
    const tempPath = path.join(outDir, tempFileName);

    const encodedText = encodeURIComponent(cleanText);
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodedText}&tl=km&client=tw-ob`;

    const fileStream = fs.createWriteStream(tempPath);
    const req = https
      .get(
        url,
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          timeout: 12000,
        },
        (response) => {
          if (response.statusCode !== 200) {
            fileStream.close();
            cleanupTempFile(tempPath);
            return reject(new Error(`Google TTS HTTP Status ${response.statusCode}`));
          }
          response.pipe(fileStream);
          fileStream.on("finish", async () => {
            fileStream.close();
            try {
              await validateTtsAudioFile(tempPath);
              atomicCommitFile(tempPath, outputPath);
              resolve(outputPath);
            } catch (valErr) {
              cleanupTempFile(tempPath);
              reject(valErr);
            }
          });
        }
      );

    req.on("error", (err) => {
      fileStream.close();
      cleanupTempFile(tempPath);
      reject(err);
    });

    req.on("timeout", () => {
      req.destroy();
      fileStream.close();
      cleanupTempFile(tempPath);
      reject(new Error("Google TTS request timed out"));
    });
  });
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

async function generateSingleSegmentAudio(segment, uploadsDir, options = {}) {
  if (shouldSkipNonSpeechTts(segment)) return markNonSpeechSkipped(segment);
  if (hasUnresolvedCharacterVoiceConflict(segment, options)) {
    const err = new Error('Character voice conflict: verify the speaker or select the voice manually before re-TTS');
    err.code = 'CHARACTER_VOICE_CONFLICT';
    throw err;
  }
  const { autoStretch = true, maxSpeed = 1.50, pitch = "+0Hz" } = options;

  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  const speedInfo = resolveSegmentSpeed(segment, options);
  const rate = speedInfo.rate;
  const hasExplicitUserSpeed = speedInfo.hasExplicitUserSpeed;
  const effectiveAutoStretch = Boolean(autoStretch) && !hasExplicitUserSpeed;

  const rawText = segment.khmer || segment.khmerText || segment.khmerTranslatedText || segment.text || "";
  const acknowledgment = validateKhmerAcknowledgment(rawText, getSegmentChineseText(segment), segment);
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
  const isExplicitSegmentManual = Boolean(segment.userOverridden || segment.voiceAssignmentSource === "manual" || segment.voiceOverride || segment.manualCharacterOverridden);
  const isManualSegment = isExplicitSegmentManual || regIsManual;

  const hasVerifiedStep1 = Boolean(
    segment.speakerStatus === "verified" ||
    segment.speakerVerified === true ||
    segment.voiceAssignmentSource === "multimodal_verified" ||
    segment.voiceAssignmentSource === "series_glossary"
  );
  const knownSegGender = regIsManual
    ? (normalizeKnownGender(regEntry?.voiceGender || regEntry?.gender) || normalizeKnownGender(segment.voiceGender))
    : (
        normalizeKnownGender(segment.voiceGender) ||
        normalizeKnownGender(segment.gender) ||
        normalizeKnownGender(segment.speakerGender) ||
        normalizeKnownGender(regEntry?.voiceGender || regEntry?.gender) ||
        (hasVerifiedStep1 ? "" : normalizeKnownGender(detectSpeakerGender(speakerKeyName, "", "")))
      );

  const segGender = knownSegGender || "unknown";
  let rawAssignedVoice;
  if (options.forceVoice && options.voiceId) {
    rawAssignedVoice = options.voiceId;
  } else if (isExplicitSegmentManual) {
    rawAssignedVoice = segment.voiceOverride || segment.khmerVoiceId || segment.voiceId || segment.voice || registryVoice || options.voiceId;
  } else if (regIsManual && registryVoice) {
    rawAssignedVoice = registryVoice;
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
  const audioEffect = options.audioEffect || segment.audioEffect || (isThought ? "inner_thought_reverb" : "none");
  const effectConfig = options.effectConfig || segment.effectConfig || { inGain: 0.85, outGain: 0.75, delays: "40|90", decays: "0.3|0.15" };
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
  const preservedShiftedStart = (
    preserveTrimFields &&
    (segment.userShifted || segment.audioTrimmed || segment.userTrimmed) &&
    typeof segment.audioStartSec === "number" &&
    Number.isFinite(segment.audioStartSec)
  )
    ? segment.audioStartSec
    : rawStartSec;
  const startSec = rawStartSec;
  const endSec = Number(segment.endSeconds ?? segment.endSec ?? parseTimeToSec(segment.end, startSec + 2.5));

  // Explicit Three-Duration Model:
  // 1. sourceSpeechDuration: original dialogue timing reference for lip-sync evaluation (immutable reference)
  const sourceSpeechDuration = (typeof segment.sourceSpeechDuration === 'number' && segment.sourceSpeechDuration > 0)
    ? segment.sourceSpeechDuration
    : (typeof segment.sourceEndSec === 'number' && typeof segment.sourceStartSec === 'number' && segment.sourceEndSec > segment.sourceStartSec)
      ? parseFloat((segment.sourceEndSec - segment.sourceStartSec).toFixed(2))
      : parseFloat((endSec - startSec).toFixed(2));

  // 2. availableSlotDuration: hard non-overlap boundary until next dialogue onset
  const availableSlotDuration = (typeof segment.availableSlotDuration === 'number' && segment.availableSlotDuration > 0)
    ? segment.availableSlotDuration
    : (typeof segment.slotDuration === 'number' && segment.slotDuration > 0)
      ? segment.slotDuration
      : (typeof options.targetDurationSec === 'number' && options.targetDurationSec > 0 ? options.targetDurationSec : sourceSpeechDuration);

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

  // 1. Check if an exact provenance-verified cached version of this audio already exists
  let cacheCandidatePath = null;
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
  if (!options.forceRegen && fs.existsSync(outputPath)) {
    const outProv = verifyAudioFileProvenance(outputPath, outputProvExpected, { uploadsDir });
    if (outProv.valid) {
      cacheCandidatePath = outputPath;
      cacheProvMeta = outProv.meta;
    } else {
      invalidateContaminatedCacheFile(outputPath, outProv.reason);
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
        : (await getMediaDuration(cacheCandidatePath));
      if (cachedDur && cachedDur > 0) {
        outputPath = cacheCandidatePath;
        fileName = path.basename(cacheCandidatePath);
        finalDuration = cachedDur;
        originalDuration = cachedDur;
        naturalSpeechDuration = (typeof cacheProvMeta?.naturalAudioDuration === "number" && cacheProvMeta.naturalAudioDuration > 0)
          ? cacheProvMeta.naturalAudioDuration
          : cachedDur;
        appliedSpeed = Number(cacheProvMeta?.appliedSpeed ?? appliedSpeed);
        actualVoiceId = cacheProvMeta?.actualVoiceId || voiceId;
        voiceMatchesRequested = actualVoiceId === voiceId;
        usedCache = true;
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
  if (fs.existsSync(natural1xPath)) {
    const natCheck = verifyAudioFileProvenance(natural1xPath, natural1xExpected, { uploadsDir });
    if (!natCheck.valid) {
      invalidateContaminatedCacheFile(natural1xPath, `base1x:${natCheck.reason}`);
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

      if (!options.forceRegen && !hasVerifiedThoughtBase) {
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
        }
      }

      if (options.forceRegen || !hasVerifiedThoughtBase) {
        // Always synthesize natural 1.0x speech (+0%) so exact speed is applied once via FFmpeg atempo (zero stacking/prosody drift)
        const synthMeta = {};
        try {
          if (voiceId === "google-km-standard") {
            await synthesizeWithGoogleFallback(textToSpeak, rawFilePath, { _synthesisMeta: synthMeta });
            actualVoiceId = "google-km-standard";
          } else {
            await synthesizeWithEdgeNeural(textToSpeak, voiceId, rawFilePath, "+0%", pitchStr, {
              requestedSpeed: speedInfo.requested,
              interactive: options.interactive === true,
              _synthesisMeta: synthMeta,
            });
            actualVoiceId = synthMeta.actualVoiceId || voiceId;
          }
        } catch (edgeErr) {
          if (options.interactive === true || isRateLimit429Error(edgeErr)) throw edgeErr;
          console.warn(`[TTSService] ⚠️ Edge TTS failed for raw thought base #${segment.id}, using Google TTS: ${edgeErr.message}`);
          await synthesizeWithGoogleFallback(textToSpeak, rawFilePath, { _synthesisMeta: synthMeta });
          actualVoiceId = "google-km-standard";
        }
        voiceMatchesRequested = actualVoiceId === voiceId;

        // Strip Edge TTS ~200ms leading & ~800ms trailing dead silence immediately after synthesis
        if (fs.existsSync(rawFilePath)) {
          try {
            await trimTtsSilence(rawFilePath, { leadInCushionSec: 0.025, leadOutCushionSec: 0.060, microFadeMs: 8 });
          } catch (trimErr) {
            console.warn(`[TTSService] ⚠️ trimTtsSilence warning (thought raw): ${trimErr.message}`);
          }
        }

        const natThoughtDur = fs.existsSync(rawFilePath) ? (await getMediaDuration(rawFilePath)) : null;
        if (voiceMatchesRequested && fs.existsSync(rawFilePath) && fs.statSync(rawFilePath).size >= 250) {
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
            maxSpeed: maxSpeed,
            minSpeed: 0.90,
            leadInCushionSec: 0.025,
            leadOutCushionSec: 0.060,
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
      naturalSpeechDuration = (fs.existsSync(natural1xPath) ? await getMediaDuration(natural1xPath) : null)
        || (fs.existsSync(rawFilePath) ? await getMediaDuration(rawFilePath) : null)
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
      if (!options.forceRegen) {
        const natCheck = fs.existsSync(natural1xPath)
          ? verifyAudioFileProvenance(natural1xPath, natural1xExpected, { uploadsDir })
          : { valid: false };
        if (natCheck.valid) {
          try {
            fs.copyFileSync(natural1xPath, outputPath);
            reusedNatural1x = true;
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
        }
      }

      if (!reusedNatural1x) {
        // Synthesize natural 1.0x speech (+0%) via Edge TTS
        const synthMeta = {};
        try {
          if (voiceId === "google-km-standard") {
            await synthesizeWithGoogleFallback(textToSpeak, outputPath, { _synthesisMeta: synthMeta });
            actualVoiceId = "google-km-standard";
          } else {
            await synthesizeWithEdgeNeural(textToSpeak, voiceId, outputPath, "+0%", pitchStr, {
              requestedSpeed: speedInfo.requested,
              interactive: options.interactive === true,
              _synthesisMeta: synthMeta,
            });
            actualVoiceId = synthMeta.actualVoiceId || voiceId;
          }
        } catch (edgeErr) {
          if (options.interactive === true || isRateLimit429Error(edgeErr)) throw edgeErr;
          console.warn(`[TTSService] ⚠️ Edge TTS failed for segment #${segment.id}, using Google TTS: ${edgeErr.message}`);
          await synthesizeWithGoogleFallback(textToSpeak, outputPath, { _synthesisMeta: synthMeta });
          actualVoiceId = "google-km-standard";
        }
        voiceMatchesRequested = actualVoiceId === voiceId;

        // Verify generated audio file existence and non-zero size
        if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 200) {
          if (fs.existsSync(outputPath)) {
            try { fs.unlinkSync(outputPath); } catch (_) { }
          }
          throw new Error(`TTS audio file is missing or invalid (<200 bytes) for segment #${segment.id || 'unknown'}`);
        }

        // Always trim Edge TTS dead ~200ms leading & ~800ms trailing padding before duration measurement / slot fit
        try {
          await trimTtsSilence(outputPath, { leadInCushionSec: 0.025, leadOutCushionSec: 0.060, microFadeMs: 8 });
        } catch (trimErr) {
          console.warn(`[TTSService] ⚠️ trimTtsSilence warning: ${trimErr.message}`);
        }

        const natOutDur = await getMediaDuration(outputPath);
        // Save a clean copy of trimmed 1.0x natural speech as immutable natural1xPath ONLY when voice matches requested voiceId
        if (voiceMatchesRequested && fs.existsSync(outputPath)) {
          try {
            fs.copyFileSync(outputPath, natural1xPath);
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
      const naturalDuration = voiceMatchesRequested ? ((await getMediaDuration(outputPath)) || targetDuration) : 0;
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
      } else if (voiceMatchesRequested && effectiveAutoStretch && fs.existsSync(outputPath)) {
        const MIN_COLLISION_SAFETY_MARGIN_SEC = 0.100;
        const safeSlotTarget = Math.max(0.20, parseFloat((availableSlotDuration - MIN_COLLISION_SAFETY_MARGIN_SEC).toFixed(3)));

        const ratio = naturalDuration / safeSlotTarget;
        const maxAllowedStretchSpeed = Math.max(1.50, maxSpeed || 1.50);
        const shouldStretch = ratio > 1.02;
        const targetSpeed = Math.min(maxAllowedStretchSpeed, ratio);

        if (shouldStretch) {
          try {
            const stretchResult = await autoStretchTtsAudio({
              inputAudioPath: outputPath,
              targetDuration: safeSlotTarget,
              maxSpeed: targetSpeed,
              minSpeed: 1.0,
              leadInCushionSec: 0.025,
              leadOutCushionSec: 0.060,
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
              leadInCushionSec: 0.025,
              leadOutCushionSec: 0.060,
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
  const uploadsRoot = path.resolve(__dirname, "..", "uploads");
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

  const incomingGender = segment.voiceGender || segment.gender;
  const isUnknown = incomingGender === "unknown" || incomingGender === "UNKNOWN";
  const resolvedGender = (!knownSegGender && isUnknown) ? "unknown" : (isFemale ? "female" : "male");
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

  // Auto-discover the other voice variant ONLY if its provenance sidecar passes strict verification
  if (!updatedVariants[otherVoice]?.provenanceVerified && uploadsDir && fs.existsSync(uploadsDir)) {
    try {
      const prefix = `${epPrefix}seg_${cleanId}_${otherVoice}_`;
      const files = fs.readdirSync(uploadsDir);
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
    } catch (_) {}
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
  if (!updatedDeliveryVariants[otherDelivery]?.provenanceVerified && uploadsDir && fs.existsSync(uploadsDir)) {
    try {
      const otherTag = isThought ? "voice" : "thought";
      const otherEffect = otherDelivery === "inner_thought" ? "inner_thought_reverb" : "none";
      const otherEffectKey = buildEffectConfigKey(otherDelivery, otherEffect, otherDelivery === "inner_thought" ? effectConfig : null);
      const prefix = `${epPrefix}seg_${cleanId}_${voiceId}_${otherTag}_`;
      const files = fs.readdirSync(uploadsDir);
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
          const otherDur = otherProv.meta.audioDurationSec || (await getMediaDuration(otherPath)) || finalDuration;
          updatedDeliveryVariants[otherDelivery] = {
            deliveryType: otherDelivery,
            audioEffect: otherEffect,
            effectConfigKey: otherEffectKey,
            audioUrl: `/uploads/${otherRel}`,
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
    } catch (_) {}
  }

  const preservedOffset = preserveTrimFields ? Number(segment.audioOffset || 0) : 0;
  const preservedTrimmed = preserveTrimFields && Boolean(segment.audioTrimmed || segment.userTrimmed);
  const preservedEndSec = (preservedTrimmed && typeof segment.audioEndSec === "number" && Number.isFinite(segment.audioEndSec))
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
    voiceAssignmentSource: options.forceVoice ? "manual" : (segment.voiceAssignmentSource || "automatic"),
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
    originalAudioDuration: originalDuration,
    rawAudioDur: finalDuration,
    sourceSpeechDuration: sourceSpeechDuration,
    availableSlotDuration: availableSlotDuration,
    finalAudioDuration: finalDuration,
    audioDuration: finalDuration,
    audioDurationSec: finalDuration,
    audioStartSec: preservedShiftedStart,
    audioEndSec: preservedEndSec,
    speed: resolvedSpeedValue,
    userCustomSpeed: hasExplicitUserSpeed,
    ttsRate: rate,
    appliedSpeed: appliedSpeed,
    ...(speedInfo.speedApplyFailed ? { speedWarning: `unapplied:${speedInfo.requested}` } : {}),
    audioOffset: preservedOffset,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    ...(preserveTrimFields && segment.audioTrimStartSec !== undefined ? { audioTrimStartSec: segment.audioTrimStartSec } : {}),
    ...(preserveTrimFields && segment.audioTrimEndSec !== undefined ? { audioTrimEndSec: segment.audioTrimEndSec } : {}),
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
    ...(voiceMatchesRequested ? {} : { error: `Requested voice ${voiceId} fell back to mismatched voice ${actualVoiceId}` }),
    voiceAudioVariants: updatedVariants,
    deliveryVariants: updatedDeliveryVariants,
    _wasNewlySynthesized: voiceMatchesRequested && !usedCache,
  };
}

const activeTtsJobs = new Map();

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
    for (const [key, state] of activeTtsJobs.entries()) {
      state.aborted = true;
      count++;
    }
    activeTtsJobs.clear();
  } else if (targetKey) {
    for (const [key, state] of activeTtsJobs.entries()) {
      if (key === targetKey || key.startsWith(`${targetKey}:`)) {
        state.aborted = true;
        activeTtsJobs.delete(key);
        count++;
      }
    }
  }
  return { cancelled: true, count };
}

/**
 * 4. បង្កើតសំឡេងសម្រាប់គ្រប់ឃ្លាទាំងអស់ (Batch Parallel Generation, Concurrency = 3 default)
 */
async function generateBatchSegmentsAudio(segments = [], uploadsDir, options = {}) {
  segments = reconcileCharacterVoices(segments, options.seriesSpeakerMap || {}).segments;
  const { autoStretch = true, maxSpeed = 1.50 } = options;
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
  const jobState = {
    aborted: false,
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
  };
  activeTtsJobs.set(jobKey, jobState);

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

  // Base concurrency: 4 if pending >= 8, else 3 (bounded between 1 and 6)
  const userRequestedConcurrency = Number(options.concurrency);
  const baseConcurrency = !isNaN(userRequestedConcurrency) && userRequestedConcurrency > 0
    ? Math.max(1, Math.min(6, userRequestedConcurrency))
    : (pendingIndices.length >= 8 ? 4 : 3);

  let activeConcurrency = baseConcurrency;
  let consecutiveErrors = 0;
  let consecutiveSuccesses = 0;

  console.log(
    `[TTSService] 🎙️ ចាប់ផ្តើមបង្កើតសំឡេងខ្មែរចំនួន ${segments.length} ឃ្លា (${pendingIndices.length} pending, Concurrency: ${baseConcurrency}, Job: ${jobKey}, BatchRate: ${batchSpeedInfo.valid ? batchSpeedInfo.rate : 'INVALID'})...`
  );
  const startTime = Date.now();

  let nextPendingIndex = 0;

  async function worker(workerId) {
    while (nextPendingIndex < pendingIndices.length) {
      if (jobState.aborted || options.signal?.aborted) {
        console.log(`[TTSService] 🛑 TTS Generation stopped/killed for ${jobKey}`);
        break;
      }

      // If concurrency was backed off due to network errors, let higher-index workers yield
      if (workerId >= activeConcurrency) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        if (workerId >= activeConcurrency) continue;
      }

      const currentQueuePos = nextPendingIndex++;
      if (currentQueuePos >= pendingIndices.length) break;
      const idx = pendingIndices[currentQueuePos];
      const seg = segments[idx];

      const text = seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || "";
      const cleanedTextToSpeak = cleanTextForTts(text);

      try {
        const generateFn = options.generateSingleFn || generateSingleSegmentAudio;

        const segHasUserFlag = Boolean(seg.userCustomSpeed);
        const hasSegSpeed = seg.speed !== undefined && seg.speed !== null && seg.speed !== "";
        const hasSegRate = seg.rate !== undefined && seg.rate !== null && seg.rate !== "";
        const segOwnRaw = hasSegSpeed ? seg.speed : (hasSegRate ? seg.rate : undefined);
        const segOwnInfo = speedToEdgeRate(segOwnRaw);
        const segHasOwnCustomSpeed = segHasUserFlag || segOwnInfo.isCustomNonDefault || Boolean(segOwnInfo.provided && !segOwnInfo.valid);

        let perSegOptions;
        if (segHasOwnCustomSpeed) {
          if (segOwnInfo.provided && !segOwnInfo.valid) {
            console.warn(`[TTS] ⚠️ Batch Segment #${seg.id || idx + 1} requested speed ${JSON.stringify(segOwnInfo.requested)} cannot be applied (${segOwnInfo.reason})`);
          }
          perSegOptions = {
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
          perSegOptions = {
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
          perSegOptions = {
            ...options,
            autoStretch,
            maxSpeed,
            rate: "+0%",
            speed: segOwnRaw !== undefined ? segOwnRaw : "normal",
            userCustomSpeed: false,
            sharedAudioPaths,
          };
        }

        results[idx] = await generateFn(seg, uploadsDir, perSegOptions);
        jobState.completed++;
        if (results[idx]?.audioFileName) {
          jobState.lastFile = results[idx].audioFileName;
        }

        const wasNewlySynth = Boolean(results[idx]?._wasNewlySynthesized);
        if (wasNewlySynth) {
          consecutiveSuccesses++;
          consecutiveErrors = 0;
          if (consecutiveSuccesses >= 5 && activeConcurrency < baseConcurrency) {
            activeConcurrency = baseConcurrency;
          }
          // Small pacing delay between network Edge TTS requests to avoid bursting WebSocket
          const pacingDelay = consecutiveErrors > 0 ? 250 : 35;
          await new Promise((resolve) => setTimeout(resolve, pacingDelay));
        }

        const completedCount = jobState.completed;
        const pct = Math.round((completedCount / segments.length) * 100);
        console.log(`[TTSService] 🎙️ [${completedCount}/${segments.length}] (${pct}%) Seg #${seg.id || idx + 1}: "${cleanedTextToSpeak.substring(0, 30)}..." [${results[idx]?.voiceId || 'Neural'}, rate=${perSegOptions.rate || '+0%'}, fit=${perSegOptions.autoStretch}${wasNewlySynth ? '' : ' (cached)'}]`);
      } catch (err) {
        consecutiveErrors++;
        consecutiveSuccesses = 0;
        const is429 = isRateLimit429Error(err);
        // Adaptive bounded concurrency backoff on 429 / network errors
        if (is429 && activeConcurrency > 1) {
          console.warn(`[TTSService] ⚠️ Edge TTS 429 rate limit detected — throttling concurrency to 1 with backoff`);
          activeConcurrency = 1;
          edgeTtsRateLimitCooldownUntil = Math.max(edgeTtsRateLimitCooldownUntil, Date.now() + 2500);
        } else if (consecutiveErrors >= 2 && activeConcurrency > 2) {
          console.warn(`[TTSService] ⚠️ Network pressure detected (${consecutiveErrors} consecutive errors) — backing off concurrency to 2`);
          activeConcurrency = 2;
        }

        const isEmptyErr = err.message && (err.message.includes("Empty text") || err.message.includes("ទទេ"));
        if (isEmptyErr) {
          console.warn(`[TTSService] ⚠️ រំលងឃ្លា #${seg.id || idx + 1} (គ្មានអត្ថបទខ្មែរ)`);
          jobState.skippedEmpty++;
        } else {
          console.error(`[TTSService] ❌ បរាជ័យឃ្លា #${seg.id || idx + 1}:`, err.message);
          jobState.failed++;
          // Pause after error before next attempt (longer on 429)
          await new Promise((resolve) => setTimeout(resolve, is429 ? 1200 : 300));
        }
        jobState.completed++;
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
  } finally {
    activeTtsJobs.delete(jobKey);
  }

  const succeededCount = results.filter((r) => r && r.audioUrl && r.ttsStatus !== "error" && r.ttsStatus !== "voice_mismatch").length;
  const failedCount = results.filter((r) => r && (r.error || r._failed || r.ttsStatus === "error" || r.ttsStatus === "voice_mismatch")).length;
  const newlySynthesizedCount = results.filter((r) => r && r._wasNewlySynthesized).length;
  const reusedCount = results.filter((r) => r && r.audioGenerated && !r._wasNewlySynthesized).length;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const isComplete = failedCount === 0 && jobState.skippedEmpty === 0;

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
    activeConcurrency: baseConcurrency,
    availableProviders: getAvailableTtsProviders(),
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

  const previewFileName = `preview_${resolvedVoice}.mp3`;
  const previewPath = path.join(uploadsDir, previewFileName);

  if (!fs.existsSync(previewPath) || customText) {
    if (resolvedVoice === "google-km-standard") {
      await synthesizeWithGoogleFallback(sampleText, previewPath);
    } else {
      await synthesizeWithEdgeNeural(sampleText, resolvedVoice, previewPath);
    }
  }

  return {
    voiceId: resolvedVoice,
    audioUrl: `/uploads/${previewFileName}`,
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
    const audioEffect = options.audioEffect || segment.audioEffect || (isThought ? "inner_thought_reverb" : "none");
    const effectConfig = options.effectConfig || segment.effectConfig || { inGain: 0.85, outGain: 0.75, delays: "40|90", decays: "0.3|0.15" };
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

module.exports = {
  markNonSpeechSkipped,
  hasUnresolvedCharacterVoiceConflict,
  SUPPORTED_VOICES,
  getSupportedVoices,
  validateVoiceId,
  resolveKhmerVoice,
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
  speedToEdgeRate,
  resolveSegmentSpeed,
  isTransientTtsError,
  isRateLimit429Error,
  isEdgeTtsCliAvailable,
  getAvailableTtsProviders,
  pickAttemptRetryError,
  sleepWithJitter,
  validateTtsAudioFile,
  computeSegmentAudioSignature,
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
  synthesizeInteractiveEdge,
  synthesizeInteractivePreferred,
  normalizeEdgeError,
  synthesizeWithGoogleFallback,
  generateSingleSegmentAudio,
  generateBatchSegmentsAudio,
  getTtsJobProgress,
  resolvePriorSegmentAudioPath,
  cancelTtsJob,
  generateVoicePreview,
  generateSingleSegmentSpeech,
};