const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  generateSingleSegmentAudio,
  hasUnresolvedCharacterVoiceConflict,
  computeSegmentAudioSignature,
} = require("../../services/ttsService");
const { validateKhmerAcknowledgment, getSegmentChineseText } = require("../../utils/translationQuality");
const { resolveInnerThoughtEffectConfig, reconcileSegmentTextAliasesFromPrev } = require("../../models/segmentModel");
const { withSeriesMetadataLock, updateEpisodeMetadataAsync } = require("../../services/episodeService");
const {
  singleFlightInteractiveTts,
  firstTruthy,
  getRawSegmentText,
} = require("./audioHelpers");
const {
  resolveSingleSegmentVoiceContext,
  resolveSingleSegmentSpeedContext,
  collectSharedAudioPathsForSingleAsync,
  applySpeakerRegistryPatch,
  createRequestAbortController,
  ensureSingleAudioProvenance,
} = require("./ttsSingleSegmentHelpers");
const {
  scheduleBackgroundMasterResync,
} = require("./singleSegmentMasterSync");

function mergeVerifiedVoiceVariants(existingVariants, updatedVariants) {
  const merged = { ...(existingVariants || {}) };
  for (const [voiceId, updatedVariant] of Object.entries(updatedVariants || {})) {
    const existingVariant = merged[voiceId];
    if (existingVariant?.provenanceVerified === true && updatedVariant?.provenanceVerified !== true) {
      continue;
    }
    merged[voiceId] = { ...(existingVariant || {}), ...updatedVariant };
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeUpdatedSingleSegment(existingSeg, updatedSegment, resolvedVoiceMeta) {
  const preservedTrimmed = Boolean(updatedSegment.audioTrimmed || updatedSegment.userTrimmed);
  const resolvedAudioFileDurationSec = (
    typeof updatedSegment.audioFileDurationSec === "number" &&
    Number.isFinite(updatedSegment.audioFileDurationSec) &&
    updatedSegment.audioFileDurationSec > 0
  )
    ? updatedSegment.audioFileDurationSec
    : (
      typeof updatedSegment.finalAudioDuration === "number" &&
      Number.isFinite(updatedSegment.finalAudioDuration) &&
      updatedSegment.finalAudioDuration > 0
        ? updatedSegment.finalAudioDuration
        : (
          typeof updatedSegment.audioDurationSec === "number" &&
          Number.isFinite(updatedSegment.audioDurationSec) &&
          updatedSegment.audioDurationSec > 0
            ? updatedSegment.audioDurationSec
            : existingSeg?.audioFileDurationSec
        )
    );
  const mergedVoiceVariants = mergeVerifiedVoiceVariants(
    existingSeg?.voiceAudioVariants,
    updatedSegment?.voiceAudioVariants
  );
  const mergedDeliveryVariants = (existingSeg?.deliveryVariants || updatedSegment?.deliveryVariants)
    ? { ...(existingSeg?.deliveryVariants || {}), ...(updatedSegment?.deliveryVariants || {}) }
    : undefined;
  const isReadySegment = updatedSegment?.ttsStatus === "ready" && !updatedSegment?.voiceMismatch;
  const merged = {
    ...(existingSeg || {}),
    ...updatedSegment,
    ...resolvedVoiceMeta,
    ...(mergedVoiceVariants ? { voiceAudioVariants: mergedVoiceVariants } : {}),
    ...(mergedDeliveryVariants ? { deliveryVariants: mergedDeliveryVariants } : {}),
    ...(isReadySegment ? { error: null, _failed: false } : {}),
    audioOutdated: false,
    textStatus: "ready",
    audioOffset: Number.isFinite(Number(updatedSegment.audioOffset)) ? Number(updatedSegment.audioOffset) : 0,
    ...(resolvedAudioFileDurationSec ? { audioFileDurationSec: resolvedAudioFileDurationSec } : {}),
    audioTrimmed: preservedTrimmed,
    userTrimmed: preservedTrimmed,
    audioTrimStartSec: updatedSegment.audioTrimStartSec ?? undefined,
    audioTrimEndSec: updatedSegment.audioTrimEndSec ?? undefined,
  };
  return existingSeg ? reconcileSegmentTextAliasesFromPrev(merged, existingSeg) : merged;
}

function invalidateStaleMasterNarration(targetEp, dirCtx) {
  targetEp.fullAudioUrl = null;
  targetEp.fullAudioPath = null;
  targetEp.masterAudioSignature = null;
  if (targetEp.renderedVideo !== null) {
    const prevRenderedAt = Number(targetEp.renderedVideo?.renderedAt || 0);
    targetEp.renderedVideo = null;
    targetEp.renderInvalidatedAt = Math.max(Date.now(), Number(targetEp.renderInvalidatedAt || 0) + 1, prevRenderedAt > 0 ? prevRenderedAt + 1 : 0);
  }
  const staleMasterName = dirCtx.isEpisode
    ? `${dirCtx.cleanEpisode}_narration_khmer.mp3`
    : `${dirCtx.cleanName}_narration_khmer.mp3`;
  const staleMasterPath = path.join(dirCtx.audioDir, staleMasterName);
  fs.promises.unlink(staleMasterPath).catch(() => undefined);
  fs.promises.unlink(`${staleMasterPath}.meta.json`).catch(() => undefined);
  fs.promises.unlink(`${staleMasterPath}.sig`).catch(() => undefined);
}

async function persistSingleSegmentResult(params) {
  const { dirCtx, requestAbortController, updatedSegment, resolvedVoiceMeta, speakerUpdate } = params;
  const { cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return 0;

  let persistedUpdatedAt = 0;
  try {
    await withSeriesMetadataLock(cleanSeries, async () => {
      if (requestAbortController.signal.aborted) return;
      await updateEpisodeMetadataAsync(
        cleanSeries,
        cleanEpisode,
        (targetEp) => {
          if (!targetEp?.scriptData || !Array.isArray(targetEp.scriptData.segments)) return false;

          const segIdx = targetEp.scriptData.segments.findIndex((s) => (
            (updatedSegment._uid && s._uid && String(s._uid) === String(updatedSegment._uid)) ||
            String(s.id ?? s.segmentId) === String(updatedSegment.id ?? updatedSegment.segmentId)
          ));
          if (segIdx !== -1) {
            targetEp.scriptData.segments[segIdx] = mergeUpdatedSingleSegment(
              targetEp.scriptData.segments[segIdx],
              updatedSegment,
              resolvedVoiceMeta
            );
          }
          applySpeakerRegistryPatch(targetEp, speakerUpdate);
          const nextUpdatedAt = Math.max(Date.now(), Number(targetEp.scriptData.updatedAt || 0) + 1);
          targetEp.scriptData.updatedAt = nextUpdatedAt;
          targetEp.lastModified = Math.max(nextUpdatedAt, Number(targetEp.lastModified || 0) + 1);
          invalidateStaleMasterNarration(targetEp, dirCtx);
          const blocked = targetEp.scriptData.segments.some(s => s.slotPlacementBlocked && !s.muted && !s.isMuted);
          if (blocked) {
            targetEp.autoFitted = targetEp.scriptData.autoFitted = false;
            targetEp.audioOutdated = targetEp.isAudioOutdated = true;
          }
          targetEp.audioGenerated = !blocked;
          targetEp.hasAudio = true;
          persistedUpdatedAt = nextUpdatedAt;
          return true;
        },
        { skipDiskHydration: true }
      );
    });
  } catch (err) {
    console.warn("[TTS Single] Failed to persist single segment result:", err?.message || err);
  }
  return persistedUpdatedAt;
}

function resolveDeliverySettings(reqBody, segment) {
  const deliveryType = firstTruthy(reqBody.deliveryType, segment.deliveryType, "out_loud");
  const isThought = deliveryType === "inner_thought";
  const sameDeliveryAsSeg = segment.deliveryType === deliveryType;
  const rawReqEffect = reqBody.audioEffect && (!isThought || reqBody.audioEffect !== "none") ? reqBody.audioEffect : null;
  const audioEffect = isThought
    ? firstTruthy(rawReqEffect, sameDeliveryAsSeg && segment.audioEffect !== "none" ? segment.audioEffect : null, "inner_thought_reverb")
    : "none";
  const deliveryOverride = Boolean(reqBody.deliveryOverride !== undefined ? reqBody.deliveryOverride : segment.deliveryOverride);
  const effectConfig = isThought
    ? resolveInnerThoughtEffectConfig(firstTruthy(reqBody.effectConfig, segment.effectConfig))
    : null;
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
  const { autoStretch, maxSpeed, speedInfo, resolvedRate, requestedSpeedRaw, hasExplicitUserSpeed, isManual, targetVoice, delivery, forceRegen, isInteractiveSingle, cleanEpisode, singleSharedAudioPaths, timing } = params;
  const opts = {
    autoStretch,
    maxSpeed,
    rate: speedInfo.valid ? resolvedRate : undefined,
    speed: speedInfo.provided ? requestedSpeedRaw : undefined,
    userCustomSpeed: hasExplicitUserSpeed,
    forceVoice: isManual,
    honorResolvedVoice: true,
    voiceId: targetVoice,
    deliveryType: delivery.deliveryType,
    audioEffect: delivery.audioEffect,
    deliveryOverride: delivery.deliveryOverride,
    effectConfig: delivery.effectConfig,
    forceRegen: Boolean(forceRegen),
    bypassPhraseCache: reqBody.bypassPhraseCache === true,
    interactive: isInteractiveSingle,
    voiceSwitch: reqBody.voiceSwitch === true,
    episodeId: cleanEpisode,
    sharedAudioPaths: singleSharedAudioPaths,
    _timing: timing,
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

function isImmutableContentHashedAudioUrl(url) {
  const fileName = path.basename(String(url || "").split("?")[0]);
  return /\.mp3$/i.test(fileName) && (
    /^(?:ep_[a-z0-9_-]+_)?seg_[a-z0-9_-]+_[a-z0-9_-]+_(?:voice|thought|raw)_[a-f0-9]{8}\.mp3$/i.test(fileName) ||
    /^segment_[a-z0-9_-]+_speed_[0-9]+(?:\.[0-9]+)?_[0-9]+\.mp3$/i.test(fileName)
  );
}

function sanitizePublicSegment(segment, { forceRegen = false } = {}) {
  const cleaned = { ...segment };
  delete cleaned._provenanceVerified;
  delete cleaned._timing;
  if (typeof cleaned.audioUrl === "string" && cleaned.audioUrl) {
    const cleanUrl = cleaned.audioUrl.split("?")[0];
    // Preserve clean URL for immutable content-hashed segment files so browser Cache-Control: immutable hits 100%,
    // EXCEPT on forceRegen where the same filename is overwritten in place and must bust client/browser caches.
    const canKeepCleanImmutable = !forceRegen && isImmutableContentHashedAudioUrl(cleanUrl);
    cleaned.audioUrl = canKeepCleanImmutable ? cleanUrl : `${cleanUrl}?t=${Date.now()}`;
  }
  return cleaned;
}

function resolveFinalTtsTimingMs(timing, synthElapsedMs, generated) {
  if (timing.ttsMs === 0 && !timing.cacheHit && generated?._wasNewlySynthesized) {
    timing.ttsMs = Math.max(0, synthElapsedMs - timing.ffprobeMs);
  }
}

function logSingleSegmentTiming(segmentId, timing, persistMs, totalMs) {
  const cacheTag = timing.cacheHit ? " (cacheHit)" : "";
  console.log(
    `[TTS Single Timing] seg=#${segmentId} ttsMs=${timing.ttsMs} ffprobeMs=${timing.ffprobeMs} persistMs=${persistMs} totalMs=${totalMs}${cacheTag}`
  );
}

async function handleSingleSegmentTts(req, res, ctx) {
  const requestStartMs = Date.now();
  const timing = { ttsMs: 0, ffprobeMs: 0, cacheHit: false };
  const { segment, rawBodyVoiceId, rawBodySpeed, rawBodyRate, rawBodyUserCustomSpeed, hasBodySpeed, hasBodyRate, autoStretch, maxSpeed, forceRegen, dirCtx } = ctx;
  const { audioDir, cleanSeries, cleanEpisode, isEpisode } = dirCtx;
  const generateSingleFn = ctx.generateSingleSegmentAudio || generateSingleSegmentAudio;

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
  const singleSharedAudioPaths = await collectSharedAudioPathsForSingleAsync(req, segment, audioDir, isEpisode, cleanSeries, cleanEpisode);

  const segmentPayload = {
    ...segment, ...resolvedVoiceMeta, ...delivery,
    speed: resolvedSegSpeed, userCustomSpeed: hasExplicitUserSpeed, episodeId: cleanEpisode,
  };
  const isInteractiveSingle = req.body.batch !== true && req.body.interactive !== false;
  const synthOpts = buildSingleSynthesisOptions(req.body, {
    autoStretch, maxSpeed, speedInfo, resolvedRate, requestedSpeedRaw,
    hasExplicitUserSpeed, isManual, targetVoice, delivery, forceRegen,
    isInteractiveSingle, cleanEpisode, singleSharedAudioPaths, timing,
  });

  const requestAbortController = createRequestAbortController(req, res);

  console.log(`[TTS] Regenerating single segment #${segment.id} [${delivery.deliveryType}] with voice ${targetVoice}, rate=${resolvedRate} (requestedSpeed=${requestedSpeedRaw ?? "default"}, userCustomSpeed=${hasExplicitUserSpeed}, interactive=${isInteractiveSingle})${cleanEpisode ? ` [Episode: ${cleanEpisode}]` : ""}...`);
  const generateClip = (signal) => generateSingleFn(segmentPayload, audioDir, {
    ...synthOpts,
    ...(isEpisode ? { preservePriorAudioOnDisk: true } : {}),
    batch: req.body.batch === true,
    signal,
  });

  const jobKey = buildSingleFlightJobKey(isInteractiveSingle, {
    audioDir, segmentId: segment.id, textToSpeak, targetVoice, resolvedRate,
    deliveryType: delivery.deliveryType, audioEffect: delivery.audioEffect, forceRegen, voiceSwitch: req.body.voiceSwitch,
  });
  const synthStartMs = Date.now();
  const generated = jobKey
    ? await singleFlightInteractiveTts(jobKey, generateClip, requestAbortController.signal)
    : await generateClip(requestAbortController.signal);
  resolveFinalTtsTimingMs(timing, Date.now() - synthStartMs, generated);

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

  let publicSegment = sanitizePublicSegment(updatedSegment, { forceRegen });
  if (isEpisode && segment.startSec != null && segment.endSec != null) {
    const { fitEpisodeVoiceSlots } = require("./fitEpisodeVoiceSlots");
    const fresh = { ...publicSegment, startSec: segment.startSec, endSec: segment.endSec,
      autoFitSpokenText: null, autoShortenedFrom: null, autoFitReTtsAttempts: 0 };
    const { placementRes } = await fitEpisodeVoiceSlots([fresh], {
      seriesId: cleanSeries, episodeId: cleanEpisode, signal: requestAbortController.signal,
      allowShorten: !req.body.disableAiAutoShorten && !req.body.isZeroGemini && req.body.autoShortenOverflow !== false && req.body.enableAiAutoShorten !== false,
    });
    publicSegment = placementRes.segments[0];
    delete publicSegment._wasAutoFitted;
    throwIfRequestAborted(requestAbortController);
  }
  const persistStartMs = Date.now();
  const persistedUpdatedAt = await persistSingleSegmentResult({
    dirCtx,
    requestAbortController,
    updatedSegment: publicSegment,
    resolvedVoiceMeta,
    speakerUpdate: req.body.speakerUpdate,
  });
  const persistMs = Date.now() - persistStartMs;

  // Decouple full-episode FFmpeg master narration re-sync from HTTP response:
  // coalesces rapid edits per (seriesId, episodeId) in a debounced background job.
  const masterSyncScheduled = !publicSegment.slotPlacementBlocked && scheduleBackgroundMasterResync({
    dirCtx,
    allSegments: req.body.allSegments,
    updatedSegment: publicSegment,
  });

  logSingleSegmentTiming(segment.id, timing, persistMs, Date.now() - requestStartMs);

  return res.json({
    success: true,
    projectName: cleanSeries,
    seriesId: cleanSeries,
    episodeId: cleanEpisode,
    segment: publicSegment,
    reviewNeeded: Boolean(publicSegment.slotPlacementBlocked),
    updatedAt: persistedUpdatedAt || Date.now(),
    fullAudioUrl: null,
    masterSyncScheduled,
  });
}

module.exports = {
  handleSingleSegmentTts,
  mergeUpdatedSingleSegment,
};
