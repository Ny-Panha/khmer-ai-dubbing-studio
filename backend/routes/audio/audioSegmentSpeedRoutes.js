const path = require("path");
const {
  sanitizeProjectName,
  sanitizeEpisodeId,
  ensureProjectDirs,
  resolveMediaFile,
} = require("../../utils/pathUtils");
const { isSegmentMuted, getSegmentKhmerText, getSegmentSpokenText } = require("../../models/segmentModel");
const { promoteNonCollidingClipsToMainTrack } = require("../../utils/autoFitPlacement");
const { computeTextSha256, verifyAudioFileProvenance } = require("../../services/ttsService");
const { parseTimeToSec, getMediaDuration } = require("../../services/ffmpegService");
const { createExactAudioSpeedVariant } = require("../../services/segmentSpeedService");
const {
  readEpisodeMetadataAsync,
  withSeriesMetadataLock,
  updateEpisodeMetadataAsync,
} = require("../../services/episodeService");
const {
  getUploadsDir,
  segmentSpeedJobs,
  isInsideUploadsRoot,
  safeUnlinkSync,
  invalidateEpisodeRenderCache,
  firstTruthy,
  getRawSegmentText,
} = require("./audioHelpers");

const SPEED_AUDIO_FIELDS = [
  "audioPath", "audioFile", "audioUrl", "speed", "appliedSpeed", "audioFileSpeed",
  "rawAudioDurationSec", "naturalAudioDuration", "audioFileDurationSec",
  "audioDurationSec", "audioDuration", "finalAudioDuration", "originalAudioDuration",
  "rawAudioDur", "audioOutdated", "speedPending", "textStatus",
];

function findSegmentIndexByIdentity(segments, segmentUid, segmentId) {
  return segments.findIndex((item) => (
    (segmentUid && String(item?._uid) === String(segmentUid)) ||
    (segmentId !== undefined && String(item?.id ?? item?.segmentId) === String(segmentId))
  ));
}

function resolveSegmentIdentitySnapshot(segment) {
  const audioRef = firstTruthy(segment.audioUrl, segment.audioPath, segment.audioFile) || null;
  const textHash = computeTextSha256(getSegmentSpokenText(segment) || String(getRawSegmentText(segment)));
  const voiceId = firstTruthy(segment.voiceId, segment.khmerVoiceId, segment.actualVoiceId) || null;
  return { audioRef, textHash, voiceId };
}

function resolveVoiceIdentityForCompare(segment) {
  const voice = firstTruthy(segment.voiceId, segment.khmerVoiceId, segment.actualVoiceId);
  if (voice) return voice;
  return segment.speakerGender === "FEMALE" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
}

function resolveAudioStartSec(segment, fallback = 0) {
  if (Number.isFinite(Number(segment.audioStartSec))) return Number(segment.audioStartSec);
  if (Number.isFinite(Number(segment.startSec))) return Number(segment.startSec);
  return parseTimeToSec(segment.start, fallback);
}

function computeNextClipSlotEnd(segments, startIndex, audioStartSec, segment, audioEndSec) {
  const nextSpoken = segments.slice(startIndex + 1).find((candidate) => (
    candidate &&
    !isSegmentMuted(candidate) &&
    Boolean(firstTruthy(candidate.audioUrl, candidate.audioPath, candidate.audioFile) || Number(candidate.audioDurationSec) > 0)
  ));
  const nextStartSec = nextSpoken ? Number(nextSpoken.audioStartSec ?? nextSpoken.startSec) : NaN;
  if (Number.isFinite(nextStartSec) && nextStartSec > audioStartSec + 0.15) return nextStartSec - 0.04;
  return Number.isFinite(Number(segment.endSec)) ? Number(segment.endSec) + 0.05 : audioEndSec;
}

function markEpisodeAudioAndRenderStale(episode) {
  episode.scriptData.updatedAt = Date.now();
  episode.audioOutdated = true;
  episode.isAudioOutdated = true;
  episode.fullAudioUrl = null;
  episode.fullAudioPath = null;
  invalidateEpisodeRenderCache(episode);
}

function resolvePreviousSegmentSpeed(latestSegment, audioFileSpeed) {
  const rawSpeedField = Number(latestSegment.speed);
  const useAppliedAsPrev = !latestSegment.userCustomSpeed &&
    Number(latestSegment.appliedSpeed) > 0 &&
    (!Number.isFinite(rawSpeedField) || Math.abs(rawSpeedField - 1.0) < 0.005);
  const parsedPrev = useAppliedAsPrev
    ? Number(latestSegment.appliedSpeed)
    : Number(latestSegment.speed ?? latestSegment.appliedSpeed ?? audioFileSpeed);
  return Number.isFinite(parsedPrev) && parsedPrev > 0 ? parsedPrev : audioFileSpeed;
}

function resolveBaseAudioDurationSec(latestSegment, audioFileSpeed, previousSpeed) {
  const currentDur = Number(firstTruthy(latestSegment.finalAudioDuration, latestSegment.audioDurationSec, latestSegment.audioDuration));
  return [
    latestSegment.baseAudioDurationSec,
    latestSegment.rawAudioDurationSec,
    latestSegment.naturalAudioDuration,
    Number(latestSegment.audioFileDurationSec) * audioFileSpeed,
    currentDur * previousSpeed,
  ].map(Number).find((value) => Number.isFinite(value) && value > 0) || null;
}

function clampAudioFileSpeed(latestSegment) {
  const parsed = Number(firstTruthy(latestSegment.audioFileSpeed, latestSegment.appliedSpeed, 1));
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(4, Math.max(0.25, parsed)) : 1;
}

function computeMetadataOnlySpeedSegment(latestSegment, speed, sourceAudioRef) {
  const audioFileSpeed = clampAudioFileSpeed(latestSegment);
  const previousSpeed = resolvePreviousSegmentSpeed(latestSegment, audioFileSpeed);
  const baseAudioDurationSec = resolveBaseAudioDurationSec(latestSegment, audioFileSpeed, previousSpeed);

  const audioStartSec = resolveAudioStartSec(latestSegment, 0);
  const previousEndSec = Number(latestSegment.audioEndSec);
  const isTrimmed = Boolean(latestSegment.audioTrimmed || latestSegment.userTrimmed);
  const trimmedBaseDuration = isTrimmed && Number.isFinite(previousEndSec) && previousEndSec > audioStartSec
    ? (previousEndSec - audioStartSec) * previousSpeed
    : baseAudioDurationSec;
  const finalDuration = baseAudioDurationSec
    ? Math.min(baseAudioDurationSec, trimmedBaseDuration || baseAudioDurationSec) / speed
    : null;
  const hasAudio = Boolean(sourceAudioRef);

  const next = {
    ...latestSegment,
    speed,
    appliedSpeed: speed,
    audioFileSpeed,
    audioOutdated: hasAudio ? false : Boolean(latestSegment.audioOutdated),
    speedPending: false,
    textStatus: hasAudio ? "ready" : latestSegment.textStatus,
  };
  if (baseAudioDurationSec) {
    next.baseAudioDurationSec = baseAudioDurationSec;
    next.rawAudioDurationSec = Number(latestSegment.rawAudioDurationSec) > 0
      ? latestSegment.rawAudioDurationSec
      : baseAudioDurationSec;
  }
  if (finalDuration) {
    next.audioDurationSec = finalDuration;
    next.audioDuration = finalDuration;
    next.finalAudioDuration = finalDuration;
    next.audioEndSec = Number((audioStartSec + finalDuration).toFixed(3));
  }
  return next;
}

async function handleMetadataOnlySpeedUpdate(ctx) {
  const { cleanSeries, cleanEpisode, segment, segmentUid, segmentId, speed, jobKey, jobSeq } = ctx;
  const sourceSnap = resolveSegmentIdentitySnapshot(segment);
  let responseSegment = null;

  const persisted = await withSeriesMetadataLock(cleanSeries, async () => {
    if (segmentSpeedJobs.get(jobKey) !== jobSeq) return false;
    let didMutate = false;
    await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (latestEpisode) => {
      const latestSegments = latestEpisode?.scriptData?.segments;
      if (!Array.isArray(latestSegments)) return false;
      const latestIndex = findSegmentIndexByIdentity(latestSegments, segmentUid, segmentId);
      if (latestIndex < 0 || segmentSpeedJobs.get(jobKey) !== jobSeq) return false;

      const latestSegment = latestSegments[latestIndex];
      const latestSnap = resolveSegmentIdentitySnapshot(latestSegment);
      if (latestSnap.audioRef !== sourceSnap.audioRef || latestSnap.textHash !== sourceSnap.textHash || latestSnap.voiceId !== sourceSnap.voiceId) {
        return false;
      }

      const updatedSegment = computeMetadataOnlySpeedSegment(latestSegment, speed, sourceSnap.audioRef);
      latestSegments[latestIndex] = updatedSegment;
      promoteNonCollidingClipsToMainTrack(latestSegments);
      responseSegment = latestSegments[latestIndex];
      markEpisodeAudioAndRenderStale(latestEpisode);
      didMutate = true;
      return true;
    }, { skipDiskHydration: true, skipNormalize: true });
    return didMutate;
  });

  if (!persisted || !responseSegment) return { success: true, stale: true };
  return { success: true, segment: responseSegment, audioOutdated: true };
}

function resolveRetimingSource(segment, scope = null) {
  const existingRef = firstTruthy(segment.audioPath, segment.audioFile, segment.audioUrl);
  const rawRef = firstTruthy(segment.rawAudioPath, segment.rawAudioFile);
  const scopeFor = (ref) => (
    scope && ref && !path.isAbsolute(ref) && !/^[/\\]?uploads[/\\]/i.test(String(ref))
      ? scope
      : {}
  );
  const existingAudioPath = resolveMediaFile(existingRef, scopeFor(existingRef));
  const rawAudioPath = resolveMediaFile(rawRef, scopeFor(rawRef));
  const rawText = String(getRawSegmentText(segment));
  const rawTextHash = computeTextSha256(rawText);
  const requestedVoice = firstTruthy(segment.voiceId, segment.khmerVoiceId, segment.actualVoiceId);
  const initialVoiceIdentity = resolveVoiceIdentityForCompare(segment);

  const rawProvenance = rawAudioPath
    ? verifyAudioFileProvenance(
      rawAudioPath,
      {
        ...(requestedVoice ? { voiceId: requestedVoice } : {}),
        textHash: rawTextHash,
        pitch: String(segment.pitch || "+0Hz"),
        requireUnscaledBase: true,
      },
      { uploadsDir: getUploadsDir() }
    )
    : { valid: false };

  const canUseNaturalAudio = Boolean(
    rawAudioPath &&
    isInsideUploadsRoot(rawAudioPath) &&
    rawProvenance.valid &&
    String(segment.audioEffect || "none") === "none" &&
    (segment.deliveryType || "out_loud") === "out_loud"
  );
  const sourcePath = canUseNaturalAudio ? rawAudioPath : existingAudioPath;
  return { sourcePath, canUseNaturalAudio, rawTextHash, initialVoiceIdentity };
}

function scaleOptionalField(value, factor) {
  const num = Number(value);
  return Number.isFinite(num) ? Number((num * factor).toFixed(4)) : value;
}

function buildRetimedSegmentPayload(params) {
  const { segment, segments, segmentIndex, cleanSeries, cleanEpisode, outputPath, outputFilename, speed, previousFileSpeed, rawAudioDurationSec, finalDuration } = params;
  const audioStartSec = resolveAudioStartSec(segment, 0);
  const previousEndSec = Number(segment.audioEndSec);
  const trimmed = Boolean(segment.audioTrimmed || segment.userTrimmed);
  const effectiveDuration = trimmed && Number.isFinite(previousEndSec) && previousEndSec > audioStartSec
    ? Math.min(finalDuration, ((previousEndSec - audioStartSec) * previousFileSpeed) / speed)
    : finalDuration;
  const audioEndSec = Number((audioStartSec + effectiveDuration).toFixed(3));
  const slotEndSec = computeNextClipSlotEnd(segments, segmentIndex, audioStartSec, segment, audioEndSec);
  const audioOverrun = audioEndSec > slotEndSec;
  const offsetScale = previousFileSpeed / speed;

  const updatedSegment = {
    ...segment,
    audioPath: outputPath,
    audioFile: outputFilename,
    audioUrl: `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${outputFilename}?t=${Date.now()}`,
    speed,
    appliedSpeed: speed,
    audioFileSpeed: speed,
    rawAudioDurationSec,
    naturalAudioDuration: rawAudioDurationSec,
    audioFileDurationSec: finalDuration,
    audioDurationSec: finalDuration,
    audioDuration: finalDuration,
    finalAudioDuration: finalDuration,
    originalAudioDuration: finalDuration,
    rawAudioDur: finalDuration,
    audioStartSec,
    audioEndSec,
    audioOverrun,
    audioOffset: scaleOptionalField(segment.audioOffset, offsetScale),
    audioTrimStartSec: scaleOptionalField(segment.audioTrimStartSec, offsetScale),
    audioTrimEndSec: scaleOptionalField(segment.audioTrimEndSec, offsetScale),
    audioOutdated: false,
    speedPending: false,
    textStatus: "ready",
  };
  if (!audioOverrun) delete updatedSegment.overrunRatio;
  return { updatedSegment, audioStartSec };
}

function hasConcurrentSegmentMutation(latestSegment, segment, rawTextHash, initialVoiceIdentity) {
  const latestText = getSegmentKhmerText(latestSegment) || String(latestSegment.text || "");
  const latestSpeed = Number(firstTruthy(latestSegment.speed, latestSegment.appliedSpeed, latestSegment.audioFileSpeed, 1));
  const initialSpeed = Number(firstTruthy(segment.speed, segment.appliedSpeed, segment.audioFileSpeed, 1));
  const initialAudioRef = firstTruthy(segment.audioUrl, segment.audioPath, segment.audioFile);
  const latestAudioRef = firstTruthy(latestSegment.audioUrl, latestSegment.audioPath, latestSegment.audioFile);
  return (
    computeTextSha256(latestText) !== rawTextHash ||
    resolveVoiceIdentityForCompare(latestSegment) !== initialVoiceIdentity ||
    Math.abs(latestSpeed - initialSpeed) >= 0.005 ||
    latestAudioRef !== initialAudioRef
  );
}

function mergeRetimedFieldsIntoLatest(latestSegment, updatedSegment, latestSegments, latestIndex, params) {
  const { audioStartSec, finalDuration, previousFileSpeed, speed } = params;
  const merged = { ...latestSegment };
  for (const field of SPEED_AUDIO_FIELDS) {
    if (updatedSegment[field] !== undefined) merged[field] = updatedSegment[field];
  }

  const latestStartSec = resolveAudioStartSec(latestSegment, audioStartSec);
  const latestEndSec = Number(latestSegment.audioEndSec);
  const latestTrimmed = Boolean(latestSegment.audioTrimmed || latestSegment.userTrimmed);
  const latestDuration = latestTrimmed && Number.isFinite(latestEndSec) && latestEndSec > latestStartSec
    ? Math.min(finalDuration, ((latestEndSec - latestStartSec) * previousFileSpeed) / speed)
    : finalDuration;
  merged.audioStartSec = latestStartSec;
  merged.audioEndSec = Number((latestStartSec + latestDuration).toFixed(3));

  const offsetScale = previousFileSpeed / speed;
  for (const field of ["audioOffset", "audioTrimStartSec", "audioTrimEndSec"]) {
    const currentValue = Number(latestSegment[field]);
    if (Number.isFinite(currentValue)) merged[field] = Number((currentValue * offsetScale).toFixed(4));
    else if (updatedSegment[field] !== undefined) merged[field] = updatedSegment[field];
  }

  const slotEndSec = computeNextClipSlotEnd(latestSegments, latestIndex, latestStartSec, latestSegment, merged.audioEndSec);
  merged.audioOverrun = merged.audioEndSec > slotEndSec;
  if (!merged.audioOverrun) delete merged.overrunRatio;
  return merged;
}

async function persistRetimedSegmentLocked(params) {
  const { cleanSeries, cleanEpisode, segmentUid, segmentId, jobKey, jobSeq, segment, updatedSegment, rawTextHash, initialVoiceIdentity } = params;
  let persisted = false;
  let responseSegment = updatedSegment;

  await withSeriesMetadataLock(cleanSeries, async () => {
    if (segmentSpeedJobs.get(jobKey) !== jobSeq) return;
    await updateEpisodeMetadataAsync(cleanSeries, cleanEpisode, (latestEpisode) => {
      const latestSegments = latestEpisode?.scriptData?.segments;
      if (!Array.isArray(latestSegments)) return false;
      const latestIndex = findSegmentIndexByIdentity(latestSegments, segmentUid, segmentId);
      if (latestIndex < 0 || segmentSpeedJobs.get(jobKey) !== jobSeq) return false;

      const latestSegment = latestSegments[latestIndex];
      if (hasConcurrentSegmentMutation(latestSegment, segment, rawTextHash, initialVoiceIdentity)) return false;

      const merged = mergeRetimedFieldsIntoLatest(latestSegment, updatedSegment, latestSegments, latestIndex, params);
      latestSegments[latestIndex] = merged;
      promoteNonCollidingClipsToMainTrack(latestSegments);
      responseSegment = latestSegments[latestIndex];
      markEpisodeAudioAndRenderStale(latestEpisode);
      persisted = true;
      return true;
    }, { skipDiskHydration: true, skipNormalize: true });
  });

  return { persisted, responseSegment };
}

function validateSegmentSpeedRequest(body) {
  const { seriesId, episodeId, segmentId, segmentUid } = body || {};
  const speed = Number(body?.speed);
  if (!seriesId || !episodeId || (segmentId === undefined && !segmentUid)) {
    return { error: "seriesId, episodeId, segmentId, and speed are required" };
  }
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2.0) {
    return { error: "speed must be between 0.5 and 2.0" };
  }
  return { seriesId, episodeId, segmentId, segmentUid, speed };
}

async function executeFfmpegSpeedRetiming(params) {
  const { cleanSeries, cleanEpisode, segment, segments, segmentIndex, segmentUid, segmentId, speed, jobKey, jobSeq, setOutputPath } = params;
  const { sourcePath, canUseNaturalAudio, rawTextHash, initialVoiceIdentity } = resolveRetimingSource(segment, {
    seriesId: cleanSeries,
    episodeId: cleanEpisode,
  });
  if (!sourcePath || !isInsideUploadsRoot(sourcePath)) {
    return { status: 409, body: { success: false, error: "The segment has no available audio file to retime" } };
  }

  const parsedFileSpeed = Number(firstTruthy(segment.audioFileSpeed, segment.appliedSpeed, 1.0));
  const previousFileSpeed = Number.isFinite(parsedFileSpeed) && parsedFileSpeed > 0
    ? Math.max(0.25, Math.min(4.0, parsedFileSpeed))
    : 1.0;
  const sourceSpeed = canUseNaturalAudio ? 1.0 : previousFileSpeed;
  const sourceDuration = await getMediaDuration(sourcePath);
  const rawAudioDurationSec = canUseNaturalAudio
    ? sourceDuration
    : Number(firstTruthy(segment.rawAudioDurationSec, segment.naturalAudioDuration, sourceDuration * sourceSpeed));

  const { audioDir } = ensureProjectDirs(cleanSeries, cleanEpisode, cleanSeries);
  const safeSegId = String(firstTruthy(segment._uid, segment.id, segment.segmentId, segmentIndex)).replace(/[^a-zA-Z0-9_-]/g, "_");
  const outputFilename = `segment_${safeSegId}_speed_${speed.toFixed(4)}_${Date.now()}.mp3`;
  const outputPath = path.join(audioDir, outputFilename);
  setOutputPath(outputPath);

  const rendered = await createExactAudioSpeedVariant(sourcePath, outputPath, speed / sourceSpeed);
  if (segmentSpeedJobs.get(jobKey) !== jobSeq) {
    safeUnlinkSync(outputPath);
    return { status: 200, body: { success: true, stale: true } };
  }

  const { updatedSegment, audioStartSec } = buildRetimedSegmentPayload({
    segment, segments, segmentIndex, cleanSeries, cleanEpisode,
    outputPath, outputFilename, speed, previousFileSpeed,
    rawAudioDurationSec, finalDuration: rendered.finalDuration,
  });

  const { persisted, responseSegment } = await persistRetimedSegmentLocked({
    cleanSeries, cleanEpisode, segmentUid, segmentId, jobKey, jobSeq,
    segment, updatedSegment, rawTextHash, initialVoiceIdentity,
    audioStartSec, finalDuration: rendered.finalDuration, previousFileSpeed, speed,
  });
  if (!persisted) {
    safeUnlinkSync(outputPath);
    return { status: 200, body: { success: true, stale: true } };
  }
  return { status: 200, body: { success: true, segment: responseSegment, audioOutdated: true } };
}

async function loadEpisodeSegmentForSpeed(cleanSeries, cleanEpisode, segmentUid, segmentId) {
  const episode = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true, skipNormalize: true });
  const segments = episode?.scriptData?.segments;
  if (!Array.isArray(segments)) return { error: `Episode ${cleanEpisode} has no saved segments` };
  const segmentIndex = findSegmentIndexByIdentity(segments, segmentUid, segmentId);
  if (segmentIndex < 0) return { error: `Segment ${segmentId ?? segmentUid} was not found` };
  return { segments, segmentIndex, segment: segments[segmentIndex] };
}

async function handleSegmentSpeed(req, res) {
  const validated = validateSegmentSpeedRequest(req.body);
  if (validated.error) return res.status(400).json({ success: false, error: validated.error });
  const { seriesId, episodeId, segmentId, segmentUid, speed } = validated;

  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);
  const jobKey = `${cleanSeries}:${cleanEpisode}:${String(segmentUid || segmentId)}`;
  const jobSeq = (segmentSpeedJobs.get(jobKey) || 0) + 1;
  segmentSpeedJobs.set(jobKey, jobSeq);
  let outputPath = null;

  try {
    const loaded = await loadEpisodeSegmentForSpeed(cleanSeries, cleanEpisode, segmentUid, segmentId);
    if (loaded.error) return res.status(404).json({ success: false, error: loaded.error });
    const { segments, segmentIndex, segment } = loaded;

    if (req.body?.metadataOnly === true) {
      const result = await handleMetadataOnlySpeedUpdate({
        cleanSeries, cleanEpisode, segment, segmentUid, segmentId, speed, jobKey, jobSeq,
      });
      return res.json(result);
    }

    const retimed = await executeFfmpegSpeedRetiming({
      cleanSeries, cleanEpisode, segment, segments, segmentIndex, segmentUid, segmentId, speed, jobKey, jobSeq,
      setOutputPath: (p) => { outputPath = p; },
    });
    return res.status(retimed.status).json(retimed.body);
  } catch (error) {
    console.error(`[Audio Speed] Failed to update ${cleanSeries}/${cleanEpisode}/${segmentId ?? segmentUid}:`, error);
    safeUnlinkSync(outputPath);
    return res.status(500).json({ success: false, error: error.message || "Failed to update segment speed" });
  }
}

function registerSegmentSpeedRoutes(router) {
  router.post("/audio/segment-speed", handleSegmentSpeed);
}

module.exports = {
  registerSegmentSpeedRoutes,
};
