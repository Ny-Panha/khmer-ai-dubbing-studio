const fs = require("fs");
const path = require("path");
const {
  validateVoiceId,
  speedToEdgeRate,
  computeTextSha256,
  writeAudioProvenance,
  verifyAudioFileProvenance,
} = require("../../services/ttsService");
const { detectSpeakerGender } = require("../../models/speakerRegistry");
const { readEpisodeMetadataAsync } = require("../../services/episodeService");
const { firstTruthy } = require("./audioHelpers");

function normKnownGender(g) {
  const s = String(g || "").trim().toLowerCase();
  if (["female", "f", "ស្រី", "girl", "woman"].includes(s)) return "female";
  if (["male", "m", "ប្រុស", "boy", "man"].includes(s)) return "male";
  return "";
}

function resolveSegmentGenderForTts(segment) {
  const segSpeakerName = String(firstTruthy(segment.speaker, segment.speakerName, "")).trim();
  const isStep1VerifiedAudio = Boolean(
    segment.speakerStatus === "verified" ||
    segment.speakerVerified === true ||
    segment.voiceAssignmentSource === "multimodal_verified" ||
    segment.voiceAssignmentSource === "series_glossary"
  );
  const heuristicGender = isStep1VerifiedAudio ? "" : normKnownGender(detectSpeakerGender(segSpeakerName, "", ""));
  return firstTruthy(
    normKnownGender(segment.voiceGender),
    normKnownGender(segment.gender),
    normKnownGender(segment.speakerGender),
    heuristicGender,
    "unknown"
  );
}

function resolveTargetVoiceId(segment, requestedVoice, isSegManual, segGender) {
  if (requestedVoice) return validateVoiceId(requestedVoice);
  const derivedGenderVoice = segGender === "female"
    ? "km-KH-SreymomNeural"
    : (segGender === "male" ? "km-KH-PisethNeural" : null);
  if (isSegManual) {
    return validateVoiceId(firstTruthy(segment.voiceOverride, segment.khmerVoiceId, segment.voiceId, segment.voice, derivedGenderVoice, "km-KH-PisethNeural"));
  }
  return validateVoiceId(firstTruthy(derivedGenderVoice, segment.khmerVoiceId, segment.voice, segment.voiceId, "km-KH-PisethNeural"));
}

function resolveVoicePresentation(targetVoice, isUnknownVoice) {
  if (targetVoice.includes("Sreymom")) {
    return { voiceLabel: "ស្រីមុំ (Sreymom)", avatar: "👩", badgeColor: "#ec4899" };
  }
  if (isUnknownVoice) {
    return { voiceLabel: "ពិសិដ្ឋ (Piseth - Fallback)", avatar: "👤", badgeColor: "#64748b" };
  }
  return { voiceLabel: "ពិសិដ្ឋ (Piseth)", avatar: "👨", badgeColor: "#38bdf8" };
}

function buildResolvedVoiceMetadata(segment, targetVoice, resolvedGender, isManual) {
  const isUnknownVoice = resolvedGender === "unknown" && !isManual;
  const speakerGender = resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN");
  const source = isManual ? "manual" : (isUnknownVoice ? "fallback" : (segment.voiceAssignmentSource || "automatic"));
  return {
    voice: targetVoice,
    voiceId: targetVoice,
    khmerVoiceId: targetVoice,
    gender: resolvedGender,
    voiceGender: resolvedGender,
    speakerGender,
    ...resolveVoicePresentation(targetVoice, isUnknownVoice),
    voiceAssignmentSource: source,
    ...(isManual ? { characterVoiceConflict: false, voiceOverride: targetVoice } : {}),
    userOverridden: isManual ? true : Boolean(segment.userOverridden),
    isFallback: isUnknownVoice,
    reviewNeeded: isUnknownVoice || Boolean(segment.reviewNeeded),
  };
}

function resolveSingleSegmentVoiceContext(segment, reqBody, rawBodyVoiceId) {
  const segGender = resolveSegmentGenderForTts(segment);
  const requestedVoice = rawBodyVoiceId || null;
  const isSegManual = Boolean(
    segment.genderSource === "manual" ||
    segment.userOverridden ||
    segment.voiceAssignmentSource === "manual" ||
    segment.voiceOverride
  );
  const isManual = Boolean(reqBody.forceVoice === true || (reqBody.forceVoice === undefined && requestedVoice) || isSegManual);
  const targetVoice = resolveTargetVoiceId(segment, requestedVoice, isSegManual, segGender);
  const resolvedGender = segGender !== "unknown" ? segGender : firstTruthy(segment.gender, segment.voiceGender, "unknown");
  const resolvedVoiceMeta = buildResolvedVoiceMetadata(segment, targetVoice, resolvedGender, isManual);
  return { isManual, targetVoice, resolvedVoiceMeta };
}

function getDefinedSpeedField(val) {
  return val !== undefined && val !== null && val !== "" ? val : undefined;
}

function resolveExplicitUserSpeedFlag(rawBodyUserCustomSpeed, hasBodySpeedOrRate, speedInfo, segment, segHadNonDefaultSpeed) {
  if (rawBodyUserCustomSpeed !== undefined) return Boolean(rawBodyUserCustomSpeed);
  if (hasBodySpeedOrRate) return Boolean(speedInfo.isCustomNonDefault || (segment.userCustomSpeed && !segHadNonDefaultSpeed));
  return Boolean(speedInfo.isCustomNonDefault || segment.userCustomSpeed);
}

function resolveSingleSegmentSpeedContext(segment, hasBodySpeed, hasBodyRate, rawBodySpeed, rawBodyRate, rawBodyUserCustomSpeed) {
  const segOwnRawSpeed = getDefinedSpeedField(segment.speed) ?? getDefinedSpeedField(segment.rate);
  const requestedSpeedRaw = hasBodyRate ? rawBodyRate : (hasBodySpeed ? rawBodySpeed : segOwnRawSpeed);
  const speedInfo = speedToEdgeRate(requestedSpeedRaw);
  if (speedInfo.provided && !speedInfo.valid) {
    console.warn(`[TTS] ⚠️ Route /generate-audio single segment #${segment.id || "N/A"} requested speed ${JSON.stringify(speedInfo.requested)} cannot be applied (${speedInfo.reason})`);
  }
  const resolvedRate = speedInfo.valid ? speedInfo.rate : "+0%";
  const segHadNonDefaultSpeed = Boolean(speedToEdgeRate(segOwnRawSpeed).isCustomNonDefault);
  const hasExplicitUserSpeed = resolveExplicitUserSpeedFlag(
    rawBodyUserCustomSpeed, hasBodySpeed || hasBodyRate, speedInfo, segment, segHadNonDefaultSpeed
  );
  const isNormalLiteral = typeof speedInfo.requested === "string" && speedInfo.requested.trim().toLowerCase() === "normal";
  const resolvedSegSpeed = (speedInfo.valid && speedInfo.provided)
    ? (isNormalLiteral ? "normal" : (speedInfo.numericSpeed ?? 1.0))
    : (segment.speed ?? "normal");

  return { requestedSpeedRaw, speedInfo, resolvedRate, hasExplicitUserSpeed, resolvedSegSpeed };
}

function addResolvedAudioRefNoStat(ref, audioDir, targetSet) {
  if (!ref || typeof ref !== "string") return;
  const clean = ref.split("?")[0].trim();
  if (!clean) return;
  if (path.isAbsolute(clean)) {
    targetSet.add(path.resolve(clean));
    if (audioDir) targetSet.add(path.resolve(audioDir, path.basename(clean)));
    return;
  }
  if (audioDir) {
    targetSet.add(path.resolve(audioDir, path.basename(clean)));
  } else {
    targetSet.add(path.resolve(clean));
  }
}

function collectSegmentAudioRefsNoStat(seg, audioDir, targetSet) {
  if (!seg || typeof seg !== "object") return;
  addResolvedAudioRefNoStat(seg.audioPath, audioDir, targetSet);
  addResolvedAudioRefNoStat(seg.audioFile, audioDir, targetSet);
  addResolvedAudioRefNoStat(seg.audioUrl, audioDir, targetSet);
}

async function resolvePeerSegmentsForSharedScanAsync(reqBody, isEpisode, cleanSeries, cleanEpisode) {
  if (Array.isArray(reqBody.allSegments)) return reqBody.allSegments;
  if (!isEpisode || !cleanSeries || !cleanEpisode) return [];
  const ep = await readEpisodeMetadataAsync(cleanSeries, cleanEpisode, { skipDiskHydration: true });
  return Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : [];
}

async function collectSharedAudioPathsForSingleAsync(req, segment, audioDir, isEpisode, cleanSeries, cleanEpisode) {
  const singleSharedAudioPaths = new Set();
  try {
    if (req.body.skipPeerDiskScan) {
      const sharedList = Array.isArray(req.body.sharedAudioFiles) ? req.body.sharedAudioFiles : [];
      for (const ref of sharedList) {
        addResolvedAudioRefNoStat(ref, audioDir, singleSharedAudioPaths);
      }
      return singleSharedAudioPaths;
    }

    const peerSegments = await resolvePeerSegmentsForSharedScanAsync(req.body, isEpisode, cleanSeries, cleanEpisode);
    for (const peer of peerSegments) {
      if (!peer || String(peer.id) === String(segment.id)) continue;
      collectSegmentAudioRefsNoStat(peer, audioDir, singleSharedAudioPaths);
    }
  } catch (_err) {
    return singleSharedAudioPaths;
  }
  return singleSharedAudioPaths;
}

function applySpeakerRegistryPatch(targetEp, speakerUpdate) {
  if (!speakerUpdate?.key || !speakerUpdate?.entry) return;
  const spkKey = String(speakerUpdate.key);
  targetEp.speakerRegistry = {
    ...(targetEp.speakerRegistry || {}),
    [spkKey]: {
      ...((targetEp.speakerRegistry && targetEp.speakerRegistry[spkKey]) || {}),
      ...speakerUpdate.entry,
    },
  };
}

function createRequestAbortController(req, res) {
  const requestAbortController = new AbortController();
  const abortDisconnectedRequest = () => {
    if (!requestAbortController.signal.aborted) requestAbortController.abort();
  };
  const abortOnRequestClose = () => abortDisconnectedRequest();
  const abortOnResponseClose = () => {
    if (!res.writableEnded) abortDisconnectedRequest();
  };
  const cleanup = () => {
    req.removeListener("aborted", abortOnRequestClose);
    res.removeListener("close", abortOnResponseClose);
  };
  req.once("aborted", abortOnRequestClose);
  res.once("close", abortOnResponseClose);
  res.once("finish", cleanup);
  if (req.aborted || res.destroyed) abortDisconnectedRequest();
  return requestAbortController;
}

function buildSingleProvenancePayload(updatedSegment, params) {
  const { targetVoice, rawSingleTxt, resolvedRate, speedInfo, hasExplicitUserSpeed, autoStretch, deliveryType, audioEffect, effectConfig, singleSig } = params;
  return {
    voiceId: targetVoice,
    actualVoiceId: updatedSegment.actualVoiceId || targetVoice,
    rawVoiceId: updatedSegment.rawVoiceId || targetVoice,
    text: rawSingleTxt,
    textHash: updatedSegment.textHash || computeTextSha256(rawSingleTxt),
    pitch: String(updatedSegment.pitch || "+0Hz"),
    rate: firstTruthy(updatedSegment.ttsRate, resolvedRate, "+0%"),
    originalSpeed: Number(speedInfo.numericSpeed ?? 1.0),
    appliedSpeed: Number(updatedSegment.appliedSpeed ?? 1.0),
    speedCacheMode: hasExplicitUserSpeed ? "custom" : (autoStretch ? "fit" : "raw"),
    deliveryType,
    audioEffect,
    effectConfig,
    audioSignature: singleSig,
    audioDurationSec: updatedSegment.audioDurationSec || updatedSegment.duration,
  };
}

function ensureSingleAudioProvenance(updatedSegment, audioDir, params) {
  if (updatedSegment._provenanceVerified) return;
  if (!updatedSegment.audioPath || !fs.existsSync(updatedSegment.audioPath)) return;
  try {
    const provCheck = verifyAudioFileProvenance(
      updatedSegment.audioPath,
      {
        voiceId: params.targetVoice,
        textHash: updatedSegment.textHash || computeTextSha256(params.rawSingleTxt),
        pitch: String(updatedSegment.pitch || "+0Hz"),
      },
      { uploadsDir: audioDir }
    );
    if (!provCheck.valid) {
      writeAudioProvenance(updatedSegment.audioPath, buildSingleProvenancePayload(updatedSegment, params));
    }
  } catch (_err) {
    // Best-effort provenance backfill
  }
}

module.exports = {
  resolveSingleSegmentVoiceContext,
  resolveSingleSegmentSpeedContext,
  collectSharedAudioPathsForSingleAsync,
  applySpeakerRegistryPatch,
  createRequestAbortController,
  ensureSingleAudioProvenance,
};
