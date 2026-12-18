const fs = require("fs");
const path = require("path");
const {
  validateVoiceId,
  speedToEdgeRate,
  cleanTextForTts,
  isPlaceholderOrEmptyTtsText,
  resolvePriorSegmentAudioPath,
  computeSegmentAudioSignature,
  computeTextSha256,
  buildEffectConfigKey,
  verifyAudioFileProvenance,
} = require("../../services/ttsService");
const { shouldSkipNonSpeechTts, validateKhmerAcknowledgment, getSegmentChineseText } = require("../../utils/translationQuality");
const { emitStepProgress } = require("../../utils/stepProgressEvents");

function getPathUtils() {
  return require("../../utils/pathUtils");
}

function getUploadsDir() {
  return getPathUtils().uploadsDir;
}

// Shared in-memory runtime state maps across audio sub-routers
const activeSyncJobs = new Map();
const activeBatchStages = new Map();
const autoFitProgressMap = new Map();
const autoFitAbortMap = new Map();
const segmentSpeedJobs = new Map();
const cachedEpisodeTotals = new Map();

function publishAutoFitProgress(seriesId, episodeId, entry) {
  emitStepProgress({
    seriesId,
    episodeId,
    step: "autofit",
    status: entry?.status || "running",
    progress: entry?.progress,
    current: entry?.current,
    total: entry?.total,
    message: entry?.message,
  });
}

function publishTtsStepProgress(seriesId, episodeId, values) {
  emitStepProgress({
    seriesId,
    episodeId,
    step: "tts",
    status: values.status || "running",
    stage: values.stage,
    progress: values.progress,
    current: values.current,
    total: values.total,
    message: values.message,
  });
}

const interactiveSingleJobs = new Map();
function singleFlightInteractiveTts(key, generate, signal) {
  const cancelledError = () => Object.assign(new Error("TTS request cancelled"), { code: "TTS_CANCELLED" });
  if (signal?.aborted) return Promise.reject(cancelledError());
  let entry = interactiveSingleJobs.get(key);
  if (entry?.controller.signal.aborted) {
    interactiveSingleJobs.delete(key);
    entry = null;
  }
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, subscribers: 0, settled: false, promise: null };
    entry.promise = Promise.resolve().then(() => generate(controller.signal));
    interactiveSingleJobs.set(key, entry);
    const clear = () => {
      entry.settled = true;
      if (interactiveSingleJobs.get(key) === entry) interactiveSingleJobs.delete(key);
    };
    entry.promise.then(clear, clear);
  }
  if (!signal) return entry.promise;

  entry.subscribers += 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      entry.subscribers -= 1;
      if (entry.subscribers === 0 && !entry.settled) entry.controller.abort();
      if (error) reject(error); else resolve(value);
    };
    const onAbort = () => finish(cancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    entry.promise.then((value) => finish(null, value), (error) => finish(error));
  });
}

function countUniqueSegmentMp3s(mp3s = []) {
  const uniqueSegIds = new Set();
  for (const f of mp3s) {
    if (!f || f.startsWith(".tmp")) continue;
    const m = f.match(/seg_([^_]+)_/);
    uniqueSegIds.add(m?.[1] || f);
  }
  return uniqueSegIds.size;
}

function firstTruthy(...values) {
  for (const val of values) {
    if (val) return val;
  }
  return values.length > 0 ? values[values.length - 1] : undefined;
}

function getRawSegmentText(seg) {
  const raw = firstTruthy(seg?.khmer, seg?.khmerText, seg?.khmerTranslatedText, seg?.text, "");
  return typeof raw === "string" ? raw : (raw === null || raw === undefined ? "" : String(raw));
}

function isSpokenSegment(seg) {
  if (!seg || typeof seg !== "object") return false;
  if (
    seg.skipTts === true ||
    seg.skipTTS === true ||
    seg.ttsStatus === "skipped_non_speech" ||
    seg.status === "skipped_non_speech" ||
    shouldSkipNonSpeechTts(seg) ||
    seg.ttsStatus === "empty_text"
  ) {
    return false;
  }
  const raw = getRawSegmentText(seg);
  return Boolean(typeof raw === "string" && raw.trim() && cleanTextForTts(raw) && !isPlaceholderOrEmptyTtsText(raw));
}

function hasValidPhysicalAudioFile(filePath) {
  try {
    return fs.statSync(filePath).size >= 500;
  } catch (_err) {
    return false;
  }
}

function buildExpectedProvenance(seg, raw, targetVoice) {
  const deliveryType = seg.deliveryType || "out_loud";
  const audioEffect = seg.audioEffect || (deliveryType === "inner_thought" ? "inner_thought_reverb" : "none");
  const ownSpeedInfo = speedToEdgeRate(seg.speed ?? seg.rate);
  return {
    voiceId: targetVoice,
    textHash: computeTextSha256(raw),
    pitch: String(seg.pitch || "+0Hz"),
    deliveryType,
    effectConfigKey: buildEffectConfigKey(deliveryType, audioEffect, seg.effectConfig || null),
    originalSpeed: Number(ownSpeedInfo.numericSpeed ?? 1.0),
  };
}

function checkSignedSegmentProvenance(seg, existingPath, currentSig, targetVoice, expectedProv, audioDir) {
  if (seg.audioSignature !== currentSig) return true;
  const sidecarPath = existingPath.replace(/\.[^.]+$/, ".json");
  if (!fs.existsSync(sidecarPath)) return false;

  const prov = verifyAudioFileProvenance(existingPath, expectedProv, {
    uploadsDir: typeof audioDir === "string" ? audioDir : undefined,
  });
  if (!prov.valid && !prov.isLegacy) return true;
  if (!prov.isLegacy) return false;
  try {
    const legacyMeta = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    return Boolean(legacyMeta?.voiceId && legacyMeta.voiceId !== targetVoice);
  } catch (_err) {
    return true;
  }
}

function hasCustomSpeedRateMismatch(seg, batchSpeedInfo, batchExplicitCustom) {
  const ownInfo = speedToEdgeRate(seg.speed ?? seg.rate);
  if ((seg.userCustomSpeed || ownInfo.isCustomNonDefault) && seg.ttsRate && ownInfo.valid && seg.ttsRate !== ownInfo.rate) {
    return true;
  }
  return Boolean(!seg.userCustomSpeed && batchExplicitCustom && batchSpeedInfo?.valid && seg.ttsRate && seg.ttsRate !== batchSpeedInfo.rate);
}

function hasSpeedOrLegacyVoiceMismatch(seg, existingPath, batchSpeedInfo, batchExplicitCustom) {
  if (hasCustomSpeedRateMismatch(seg, batchSpeedInfo, batchExplicitCustom)) return true;
  if (!seg.voiceId || seg.audioSignature) return false;
  const validVoice = validateVoiceId(seg.voiceId);
  return validVoice !== "google-km-standard" && !path.basename(existingPath).includes(validVoice);
}

function hasInvalidatingSegmentFlags(seg, raw) {
  if (!validateKhmerAcknowledgment(raw, getSegmentChineseText(seg), seg).valid) return true;
  if (seg.audioOutdated || seg.force || seg.forceRegen) return true;
  return seg.ttsStatus === "pending" || seg.ttsStatus === "error" || seg.status === "tts_error";
}

function resolveAudioDirArg(seg, audioDir, batchSpeedInfo) {
  if (typeof audioDir !== "boolean") return { force: false, resolvedDir: typeof audioDir === "string" ? audioDir : "" };
  if (audioDir) return { force: true, resolvedDir: "" };
  const fallback = typeof batchSpeedInfo === "string" && batchSpeedInfo.includes(path.sep)
    ? batchSpeedInfo
    : path.dirname(seg?.audioPath || "");
  return { force: false, resolvedDir: fallback };
}

function hasVoiceIdentityDrift(seg, targetVoice) {
  if (seg.rawVoiceId && seg.rawVoiceId !== targetVoice) return true;
  return Boolean(seg.actualVoiceId && seg.actualVoiceId !== targetVoice);
}

function needsProvenanceRegeneration(seg, existingPath, raw, targetVoice, resolvedDir) {
  const currentSig = computeSegmentAudioSignature(raw, targetVoice, seg.speed ?? seg.rate, seg.pitch);
  const expectedProv = buildExpectedProvenance(seg, raw, targetVoice);
  if (seg.audioSignature) {
    return checkSignedSegmentProvenance(seg, existingPath, currentSig, targetVoice, expectedProv, resolvedDir);
  }
  const prov = verifyAudioFileProvenance(existingPath, expectedProv, { uploadsDir: resolvedDir || undefined });
  if (!prov.valid) return true;
  seg.audioSignature = currentSig;
  return false;
}

function doesSegmentNeedTts(seg, audioDir, batchSpeedInfo = null, batchExplicitCustom = false) {
  const { hasUnresolvedCharacterVoiceConflict } = require("../../services/ttsService");
  if (!isSpokenSegment(seg)) return false;
  const raw = getRawSegmentText(seg);
  const { force, resolvedDir } = resolveAudioDirArg(seg, audioDir, batchSpeedInfo);
  if (force || hasInvalidatingSegmentFlags(seg, raw) || hasUnresolvedCharacterVoiceConflict(seg)) return true;

  const existingPath = resolvePriorSegmentAudioPath(seg, resolvedDir);
  if (!existingPath || !hasValidPhysicalAudioFile(existingPath)) return true;

  const targetVoice = seg.voiceId || seg.khmerVoiceId || "km-KH-PisethNeural";
  if (hasVoiceIdentityDrift(seg, targetVoice)) return true;
  if (needsProvenanceRegeneration(seg, existingPath, raw, targetVoice, resolvedDir)) return true;

  return hasSpeedOrLegacyVoiceMismatch(seg, existingPath, batchSpeedInfo, batchExplicitCustom);
}

function configureLongRunningSocket(req, res) {
  if (req.socket) {
    req.socket.setTimeout(0);
    if (typeof req.socket.setKeepAlive === "function") {
      req.socket.setKeepAlive(true, 10000);
    }
  }
  if (typeof res.setTimeout === "function") {
    res.setTimeout(0);
  }
}

function extractProjectIdsFromAudioPath(audioPath) {
  if (!audioPath || typeof audioPath !== "string") return null;
  const match = audioPath.match(/projects[/\\]([^/\\]+)(?:[/\\]episodes[/\\]([^/\\]+))?/);
  if (!match?.[1]) return null;
  return { seriesId: match[1], episodeId: match[2] || null };
}

function extractSeriesEpisodeFromSegments(segment, segments) {
  let extractedSeries = null;
  let extractedEpisode = null;
  const singleMatch = extractProjectIdsFromAudioPath(segment?.audioPath || segment?.audioUrl);
  if (singleMatch) {
    extractedSeries = singleMatch.seriesId;
    extractedEpisode = singleMatch.episodeId;
  }
  if (!extractedEpisode && Array.isArray(segments)) {
    for (const seg of segments) {
      const m = extractProjectIdsFromAudioPath(seg?.audioPath || seg?.audioUrl);
      if (!m) continue;
      extractedSeries = m.seriesId;
      if (m.episodeId) extractedEpisode = m.episodeId;
      break;
    }
  }
  return { extractedSeries, extractedEpisode };
}

function isInsideUploadsRoot(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  try {
    const resolvedPath = fs.realpathSync(filePath);
    const resolvedRoot = fs.realpathSync(path.resolve(getUploadsDir()));
    return resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}${path.sep}`);
  } catch (_err) {
    return false;
  }
}

function safeUnlinkSync(filePath) {
  if (!filePath) return false;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return true;
  } catch (_err) {
    return false;
  }
}

function invalidateEpisodeRenderCache(episode) {
  const prevRenderedAt = Number(episode.renderedVideo?.renderedAt || 0);
  episode.renderedVideo = null;
  episode.renderInvalidatedAt = Math.max(
    Date.now(),
    Number(episode.renderInvalidatedAt || 0) + 1,
    prevRenderedAt > 0 ? prevRenderedAt + 1 : 0
  );
}

module.exports = {
  getPathUtils,
  getUploadsDir,
  activeSyncJobs,
  activeBatchStages,
  autoFitProgressMap,
  autoFitAbortMap,
  segmentSpeedJobs,
  interactiveSingleJobs,
  cachedEpisodeTotals,
  publishAutoFitProgress,
  publishTtsStepProgress,
  singleFlightInteractiveTts,
  countUniqueSegmentMp3s,
  firstTruthy,
  getRawSegmentText,
  isSpokenSegment,
  doesSegmentNeedTts,
  configureLongRunningSocket,
  extractSeriesEpisodeFromSegments,
  isInsideUploadsRoot,
  safeUnlinkSync,
  invalidateEpisodeRenderCache,
};
