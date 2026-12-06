const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  isPlaceholderOrEmptyTtsText,
  generateSingleSegmentAudio,
  hasUnresolvedCharacterVoiceConflict,
  computeSegmentAudioSignature,
  hasProvenanceVerifiedSegmentCache,
} = require("../../services/ttsService");
const { shouldSkipNonSpeechTts, validateKhmerAcknowledgment, getSegmentChineseText } = require("../../utils/translationQuality");
const { createSynchronizedNarrationAudio } = require("../../services/ffmpegService");
const { withSeriesMetadataLock, updateSeriesMetadata } = require("../../services/episodeService");
const {
  getUploadsDir,
  singleFlightInteractiveTts,
  firstTruthy,
  getRawSegmentText,
} = require("./audioHelpers");
const {
  resolveSingleSegmentVoiceContext,
  resolveSingleSegmentSpeedContext,
  collectSharedAudioPathsForSingle,
  applySpeakerRegistryPatch,
  scheduleManualVoicePrePersist,
  createRequestAbortController,
  ensureSingleAudioProvenance,
} = require("./ttsSingleSegmentHelpers");

async function resyncMasterIfAllSegmentsPassed(reqBody, updatedSegment, dirCtx) {
  if (!Array.isArray(reqBody.allSegments) || reqBody.allSegments.length === 0) return null;
  const { audioDir, cleanName, cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  try {
    const fullAudioFilename = isEpisode ? `${cleanEpisode}_narration_khmer.mp3` : `${cleanName}_narration_khmer.mp3`;
    const fullAudioPath = path.join(audioDir, fullAudioFilename);
    const syncSegments = reqBody.allSegments
      .map((s) => (s.id === updatedSegment.id ? updatedSegment : s))
      .filter((s) => !shouldSkipNonSpeechTts(s) && s.audioPath && fs.existsSync(s.audioPath));
    if (syncSegments.length === 0) return null;
    await createSynchronizedNarrationAudio(syncSegments, fullAudioPath);
    return isEpisode
      ? `/uploads/projects/${cleanSeries}/episodes/${cleanEpisode}/audio/${fullAudioFilename}?t=${Date.now()}`
      : `/uploads/projects/${cleanName}/audio/${fullAudioFilename}?t=${Date.now()}`;
  } catch (syncErr) {
    console.warn("[TTS] Could not re-sync master narration on single segment update:", syncErr.message);
    return null;
  }
}

function hasAnyRemainingOutdatedSpokenSegment(segments) {
  return segments.some((s) => {
    const txt = String(getRawSegmentText(s)).trim();
    return Boolean(txt) && s?.ttsStatus !== "empty_text" && !isPlaceholderOrEmptyTtsText(txt) && Boolean(s?.audioOutdated || s?.ttsStatus === "outdated");
  });
}

function mergeUpdatedSingleSegment(existingSeg, updatedSegment, resolvedVoiceMeta) {
  const preservedTrimmed = Boolean(updatedSegment.audioTrimmed || updatedSegment.userTrimmed);
  return {
    ...(existingSeg || {}),
    ...updatedSegment,
    ...resolvedVoiceMeta,
    audioOutdated: false,
    textStatus: "ready",
    audioOffset: updatedSegment.audioOffset ?? existingSeg?.audioOffset ?? 0,
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: updatedSegment.audioTrimStartSec ?? existingSeg?.audioTrimStartSec,
    audioTrimEndSec: updatedSegment.audioTrimEndSec ?? existingSeg?.audioTrimEndSec,
  };
}

function applySingleMasterUpdateToEpisode(targetEp, fullAudioUrl, dirCtx) {
  if (fullAudioUrl) {
    targetEp.fullAudioUrl = fullAudioUrl;
    if (!hasAnyRemainingOutdatedSpokenSegment(targetEp.scriptData.segments)) {
      targetEp.audioOutdated = false;
    }
    return;
  }
  targetEp.fullAudioUrl = null;
  targetEp.fullAudioPath = null;
  const staleMasterName = dirCtx.isEpisode ? `${dirCtx.cleanEpisode}_narration_khmer.mp3` : `${dirCtx.cleanName}_narration_khmer.mp3`;
  const staleMasterPath = path.join(dirCtx.audioDir, staleMasterName);
  fs.promises.unlink(staleMasterPath).catch(() => undefined);
  fs.promises.unlink(`${staleMasterPath}.meta.json`).catch(() => undefined);
}

async function persistSingleSegmentResult(params) {
  const { dirCtx, requestAbortController, updatedSegment, resolvedVoiceMeta, speakerUpdate, fullAudioUrl } = params;
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return;

  try {
    const metaPath = path.join(getUploadsDir(), "projects", cleanSeries, "series.json");
    await withSeriesMetadataLock(cleanSeries, () => {
      if (requestAbortController.signal.aborted || !fs.existsSync(metaPath)) return;
      updateSeriesMetadata(cleanSeries, (seriesMeta) => {
        const targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(cleanEpisode));
        if (!targetEp?.scriptData || !Array.isArray(targetEp.scriptData.segments)) return false;

        const segIdx = targetEp.scriptData.segments.findIndex((s) => String(s.id) === String(updatedSegment.id));
        if (segIdx !== -1) {
          targetEp.scriptData.segments[segIdx] = mergeUpdatedSingleSegment(
            targetEp.scriptData.segments[segIdx], updatedSegment, resolvedVoiceMeta
          );
        }
        applySpeakerRegistryPatch(targetEp, speakerUpdate);
        targetEp.scriptData.updatedAt = Date.now();
        applySingleMasterUpdateToEpisode(targetEp, fullAudioUrl, dirCtx);
        targetEp.audioGenerated = true;
        targetEp.hasAudio = true;
        return true;
      }, { skipHydration: true, useStatCache: true, skipSanitize: true });
    });
  } catch (_err) {
    // Non-fatal metadata persistence warning
  }
}

function resolveDeliverySettings(reqBody, segment) {
  const deliveryType = firstTruthy(reqBody.deliveryType, segment.deliveryType, "out_loud");
  const defaultEffect = deliveryType === "inner_thought" ? "inner_thought_reverb" : "none";
  const audioEffect = firstTruthy(reqBody.audioEffect, segment.audioEffect, defaultEffect);
  const deliveryOverride = Boolean(reqBody.deliveryOverride !== undefined ? reqBody.deliveryOverride : segment.deliveryOverride);
  const effectConfig = firstTruthy(reqBody.effectConfig, segment.effectConfig) || null;
  return { deliveryType, audioEffect, deliveryOverride, effectConfig };
}

function buildSingleFlightJobKey(isInteractiveSingle, params) {
  if (!isInteractiveSingle) return null;
  return crypto.createHash("sha256").update(JSON.stringify([
    params.audioDir, String(params.segmentId ?? ""), params.textToSpeak, params.targetVoice,
    params.resolvedRate, params.deliveryType, params.audioEffect,
    Boolean(params.forceRegen), Boolean(params.voiceSwitch),
  ])).digest("hex");
}

function buildVoiceMismatchPayload(updatedSegment, targetVoice) {
  return {
    success: false,
    code: "VOICE_MISMATCH",
    voiceMismatch: true,
    requestedVoiceId: targetVoice,
    actualVoiceId: updatedSegment.actualVoiceId || null,
    error: updatedSegment.error || `Generated audio voice (${updatedSegment.actualVoiceId || "unknown"}) did not match requested voice (${targetVoice})`,
  };
}

function buildSingleSynthesisOptions(reqBody, params) {
  const { autoStretch, maxSpeed, speedInfo, resolvedRate, requestedSpeedRaw, hasExplicitUserSpeed, isManual, targetVoice, delivery, forceRegen, isInteractiveSingle, cleanEpisode, singleSharedAudioPaths } = params;
  const opts = {
    autoStretch,
    maxSpeed,
    rate: speedInfo.valid ? resolvedRate : undefined,
    speed: speedInfo.provided ? requestedSpeedRaw : undefined,
    userCustomSpeed: hasExplicitUserSpeed,
    forceVoice: isManual,
    voiceId: targetVoice,
    deliveryType: delivery.deliveryType,
    audioEffect: delivery.audioEffect,
    deliveryOverride: delivery.deliveryOverride,
    effectConfig: delivery.effectConfig,
    forceRegen: Boolean(forceRegen),
    interactive: isInteractiveSingle,
    episodeId: cleanEpisode,
    sharedAudioPaths: singleSharedAudioPaths,
  };
  if (reqBody.preserveTrim !== undefined) opts.preserveTrim = Boolean(reqBody.preserveTrim);
  if (speedInfo.provided && !speedInfo.valid) opts._suppressInvalidSpeedLog = true;
  return opts;
}

function hasSingleVoiceMismatch(updatedSegment, targetVoice) {
  if (updatedSegment.voiceMismatch || updatedSegment.ttsStatus !== "ready") return true;
  return Boolean(updatedSegment.actualVoiceId && updatedSegment.actualVoiceId !== targetVoice);
}

function throwIfRequestAborted(requestAbortController) {
  if (requestAbortController.signal.aborted) {
    throw Object.assign(new Error("TTS request cancelled"), { code: "TTS_CANCELLED" });
  }
}

async function handleSingleSegmentTts(req, res, ctx) {
  const { segment, rawBodyVoiceId, rawBodySpeed, rawBodyRate, rawBodyUserCustomSpeed, hasBodySpeed, hasBodyRate, autoStretch, maxSpeed, forceRegen, dirCtx } = ctx;
  const { audioDir, cleanSeries, cleanEpisode, isEpisode } = dirCtx;

  const rawText = getRawSegmentText(segment);
  const textToSpeak = typeof rawText === "string" ? rawText.trim() : "";
  const acknowledgment = validateKhmerAcknowledgment(rawText, getSegmentChineseText(segment), segment);
  if (!acknowledgment.valid) {
    return res.status(422).json({ success: false, code: acknowledgment.code, error: "ពាក្យឆ្លើយតបមិនត្រឹមត្រូវ — សូមបកប្រែឃ្លានេះឡើងវិញ" });
  }

  const { isManual, targetVoice, resolvedVoiceMeta } = resolveSingleSegmentVoiceContext(segment, req.body, rawBodyVoiceId);
  if (hasUnresolvedCharacterVoiceConflict(segment, { forceVoice: isManual })) {
    return res.status(409).json({ success: false, code: "CHARACTER_VOICE_CONFLICT", error: "ភេទតួអង្គមិនទាន់ច្បាស់ — សូមពិនិត្យតួអង្គ ឬជ្រើសសំឡេងដោយដៃសិន" });
  }

  const delivery = resolveDeliverySettings(req.body, segment);
  const { requestedSpeedRaw, speedInfo, resolvedRate, hasExplicitUserSpeed, resolvedSegSpeed } = resolveSingleSegmentSpeedContext(
    segment, hasBodySpeed, hasBodyRate, rawBodySpeed, rawBodyRate, rawBodyUserCustomSpeed
  );
  const singleSharedAudioPaths = collectSharedAudioPathsForSingle(req, segment, audioDir, isEpisode, cleanSeries, cleanEpisode);

  const segmentPayload = {
    ...segment, ...resolvedVoiceMeta, ...delivery,
    speed: resolvedSegSpeed, userCustomSpeed: hasExplicitUserSpeed, episodeId: cleanEpisode,
  };
  const isInteractiveSingle = req.body.batch !== true && req.body.interactive !== false;
  const synthOpts = buildSingleSynthesisOptions(req.body, {
    autoStretch, maxSpeed, speedInfo, resolvedRate, requestedSpeedRaw,
    hasExplicitUserSpeed, isManual, targetVoice, delivery, forceRegen,
    isInteractiveSingle, cleanEpisode, singleSharedAudioPaths,
  });

  const hasCachedTargetVoice = !forceRegen && hasProvenanceVerifiedSegmentCache(segmentPayload, audioDir, synthOpts);
  const prePersistPromise = scheduleManualVoicePrePersist({
    isEpisode, cleanSeries, cleanEpisode, isManual, hasCachedTargetVoice,
    segment, resolvedVoiceMeta, speakerUpdate: req.body.speakerUpdate,
  });
  const requestAbortController = createRequestAbortController(req, res);

  console.log(`[TTS] Regenerating single segment #${segment.id} [${delivery.deliveryType}] with voice ${targetVoice}, rate=${resolvedRate} (requestedSpeed=${requestedSpeedRaw ?? "default"}, userCustomSpeed=${hasExplicitUserSpeed}, interactive=${isInteractiveSingle})${cleanEpisode ? ` [Episode: ${cleanEpisode}]` : ""}...`);
  const generateClip = (signal) => generateSingleSegmentAudio(segmentPayload, audioDir, {
    ...synthOpts,
    batch: req.body.batch === true,
    signal,
  });

  const jobKey = buildSingleFlightJobKey(isInteractiveSingle, {
    audioDir, segmentId: segment.id, textToSpeak, targetVoice, resolvedRate,
    deliveryType: delivery.deliveryType, audioEffect: delivery.audioEffect, forceRegen, voiceSwitch: req.body.voiceSwitch,
  });
  const generated = jobKey
    ? await singleFlightInteractiveTts(jobKey, generateClip, requestAbortController.signal)
    : await generateClip(requestAbortController.signal);
  const updatedSegment = { ...generated };
  throwIfRequestAborted(requestAbortController);

  const rawSingleTxt = getRawSegmentText(updatedSegment);
  const singleSig = computeSegmentAudioSignature(rawSingleTxt, targetVoice, updatedSegment.speed ?? updatedSegment.rate, updatedSegment.pitch);
  updatedSegment.audioSignature = singleSig;

  if (hasSingleVoiceMismatch(updatedSegment, targetVoice)) {
    return res.status(502).json(buildVoiceMismatchPayload(updatedSegment, targetVoice));
  }

  ensureSingleAudioProvenance(updatedSegment, audioDir, {
    targetVoice, rawSingleTxt, resolvedRate, speedInfo, hasExplicitUserSpeed,
    autoStretch, ...delivery, singleSig,
  });

  await prePersistPromise;
  throwIfRequestAborted(requestAbortController);

  const fullAudioUrl = await resyncMasterIfAllSegmentsPassed(req.body, updatedSegment, dirCtx);
  await persistSingleSegmentResult({
    dirCtx, requestAbortController, updatedSegment, resolvedVoiceMeta,
    speakerUpdate: req.body.speakerUpdate, fullAudioUrl,
  });

  return res.json({
    success: true,
    projectName: cleanSeries,
    seriesId: cleanSeries,
    episodeId: cleanEpisode,
    segment: updatedSegment,
    fullAudioUrl,
  });
}

module.exports = {
  handleSingleSegmentTts,
};
