const path = require("node:path");
const { generateBatchSegmentsAudio, computeMasterAudioSignature, verifyAudioFileProvenance, computeTextSha256, markNonSpeechSkipped } = require("../../services/ttsService");
const { shouldSkipNonSpeechTts } = require("../../utils/translationQuality");
const { getSegmentKhmerText, getSegmentSpokenText, isSegmentMuted, isSegmentSkipTts } = require("../../models/segmentModel");
const { updateEpisodeMetadataAsync, withSeriesMetadataLock } = require("../../services/episodeService");
const { acquireEpisodeVoiceLock } = require("../../services/episode/episodeLocking");
const { hydrateEpisodeSegmentAudio } = require("../../services/episode/episodeAudioRelink");
const { getUploadsDir, activeBatchStages, publishTtsStepProgress, invalidateEpisodeRenderCache } = require("./audioHelpers");
const { resolveAutoFitSegmentAudioPath, resyncAutoFitMasterNarration } = require("./audioAutoFitPersistence");
const { createAllowedAutoFitAudioPathChecker } = require("./audioAutoFitHandler");
const { fitEpisodeVoiceSlots } = require("./fitEpisodeVoiceSlots");

const jobs = new Map();
const VOICE_CONFLICT_FIELDS = [
  "startSec", "endSec", "speakerId", "voiceId", "voiceOverride", "manualTextOverridden",
  "muted", "isMuted", "skipTts", "userShifted", "userTrimmed", "audioOffset",
  "userCustomSpeed", "speed", "rate", "pitch", "deliveryType", "audioEffect",
];

function hasUserEditableSegmentChange(latestSegs, originalSegs) {
  if (!Array.isArray(latestSegs) || !Array.isArray(originalSegs)) return true;
  if (latestSegs.length !== originalSegs.length) return true;
  for (let i = 0; i < originalSegs.length; i += 1) {
    const a = originalSegs[i] || {};
    const b = latestSegs[i] || {};
    if (String(a.id ?? "") !== String(b.id ?? "")) return true;
    if (getSegmentKhmerText(a) !== getSegmentKhmerText(b)) return true;
    for (const field of VOICE_CONFLICT_FIELDS) {
      if ((a[field] ?? null) !== (b[field] ?? null)) return true;
    }
  }
  return false;
}

function cancelEpisodeVoice(key) {
  for (const [id, controller] of jobs) {
    if (id === key || key === "all" || id.startsWith(key + ":")) controller.abort();
  }
}

async function generateEpisodeVoice(req, res, ctx, episode) {
  const { cleanSeries: seriesId, cleanEpisode: episodeId, audioDir } = ctx.dirCtx;
  const key = seriesId + ":" + episodeId;
  if (jobs.has(key)) return res.status(409).json({ error: "Generate Voice already running" });
  const controller = new AbortController();
  const signal = controller.signal;
  jobs.set(key, controller);
  const releaseVoiceLock = acquireEpisodeVoiceLock(seriesId, episodeId);
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.on("close", onClose);
  try {
    const original = episode.scriptData.segments;
    // Never replace a newer editor selection with audio for an older disk snapshot.
    const editFields = ["startSec", "endSec", "speakerId", "voiceId", "voiceOverride", "manualTextOverridden"];
    if (ctx.inputSegments.some((seg, i) => getSegmentKhmerText(seg) !== getSegmentKhmerText(original[i]) ||
        editFields.some(field => (seg[field] ?? null) !== (original[i][field] ?? null)))) {
      return res.status(409).json({ error: "Script or voice selection changed. Save the episode before generating voice." });
    }
    const revision = Number(episode.scriptData.updatedAt || 0);
    const segments = structuredClone(original);
    if (!ctx.forceRegen && segments.some(seg => seg.autoFitSpokenText)) {
      // Older clients can relink full-script files when opening a shortened take.
      // Recover matching sidecars before deciding which cues need synthesis.
      const selected = segments.filter(seg => seg.autoFitSpokenText && !seg.audioOutdated && !seg._failed &&
        seg.autoShortenedFrom === getSegmentKhmerText(seg));
      if (selected.length) hydrateEpisodeSegmentAudio({ id: episodeId, scriptData: { segments: selected } },
        seriesId, path.join(getUploadsDir(), "projects", seriesId));
    }
    const pending = [];
    const allowed = createAllowedAutoFitAudioPathChecker(seriesId, episodeId);
    for (const [i, seg] of segments.entries()) {
      if (shouldSkipNonSpeechTts(seg)) { segments[i] = markNonSpeechSkipped(seg); continue; }
      if (isSegmentMuted(seg) || isSegmentSkipTts(seg)) continue;
      const file = resolveAutoFitSegmentAudioPath(seg, { seriesId, episodeId }, allowed);
      const spokenText = getSegmentSpokenText(seg);
      if (!ctx.forceRegen && !seg.audioOutdated && !seg._failed && seg.ttsStatus === "ready" && file &&
          verifyAudioFileProvenance(file, { voiceId: seg.voiceOverride || seg.voiceId, textHash: computeTextSha256(spokenText),
            pitch: seg.pitch ?? "+0Hz", deliveryType: seg.deliveryType || "out_loud", effectConfigKey: seg.effectConfigKey }).valid) continue;
      pending.push(i);
    }
    const allowShorten = !req.body.disableAiAutoShorten && !req.body.isZeroGemini && req.body.autoShortenOverflow !== false && req.body.enableAiAutoShorten !== false;
    // Fast-return unchanged episodes whose voices are 100% ready and already checked as slot-review
    // (avoids re-running FFmpeg + Gemini shorten on identical past_slot cues every batch click).
    const prevRuntime = episode.autoFitRuntime;
    const prevReviewCues = Array.isArray(prevRuntime?.reviewCues) ? prevRuntime.reviewCues : [];
    if (!ctx.forceRegen && pending.length === 0 &&
        episode.scriptData?.autoFitVersion === "decoded_slots_v1" &&
        !episode.scriptData?.autoFitted &&
        prevRuntime?.status === "review_needed" &&
        prevRuntime?.reviewNeeded === true &&
        prevReviewCues.length > 0 &&
        !segments.some(s => s._failed || s.ttsStatus === "error")) {
      const sameCheckedRevision = Number(prevRuntime.checkedAtRevision || 0) === revision && revision > 0;
      const allReviewCuesExhausted = prevReviewCues.every((cue) => {
        const seg = segments.find((s) => String(s.id) === String(cue.id));
        if (!seg || seg.autoFitStatus !== "too_long" || !seg.autoFitTightTrimmed) return false;
        return !allowShorten || Number(seg.autoFitReTtsAttempts || 0) >= 2;
      });
      if (sameCheckedRevision || allReviewCuesExhausted) {
        const summaryMessage = "Voice needs review: " + prevReviewCues.map(c => "#" + c.id + " " + (c.reasons || []).join("+")).join(", ");
        publishTtsStepProgress(seriesId, episodeId, {
          status: "review_needed",
          stage: "review",
          reviewNeeded: true,
          failedCount: 0,
          tooLongCount: Number(prevRuntime.tooLongCount || prevReviewCues.length),
          reviewCues: prevReviewCues,
          progress: 100,
          message: summaryMessage,
        });
        return res.json({
          success: false,
          placementChecked: true,
          alreadyReviewed: true,
          autoFitRuntime: prevRuntime,
          reviewNeeded: true,
          reviewCues: prevReviewCues,
          tooLongCount: Number(prevRuntime.tooLongCount || prevReviewCues.length),
          remainingOverlapsCount: Number(prevRuntime.remainingOverlapsCount || 0),
          shortenedCount: Number(prevRuntime.shortenedCount || 0),
          failedCount: 0,
          segments,
          updatedAt: revision,
          fullAudioUrl: null,
          masterAudioSignature: null,
          fullAudioPath: null,
          validCount: segments.filter(s => s.autoFitStatus === "fit").length,
          summaryMessage,
        });
      }
    }
    let telemetry;
    if (pending.length) {
      const pendingSegs = pending.map(i => {
        const seg = segments[i];
        return seg.userCustomSpeed ? seg : { ...seg, speed: 1, rate: "+0%" };
      });
      const generated = await generateBatchSegmentsAudio(pendingSegs, audioDir, {
            seriesId, episodeId, signal, speakerMap: ctx.speakerMap, honorResolvedVoice: true,
            autoStretch: false, forceRegen: ctx.forceRegen, preservePriorAudioOnDisk: true,
            episodeConcurrency: req.body.episodeConcurrency, deferProgressCompletion: true, preserveTrim: true,
          });
      telemetry = generated.telemetry;
      signal.throwIfAborted();
      for (const [j, i] of pending.entries()) {
        const result = generated[j];
        const prior = segments[i];
        const requested = prior.voiceOverride || prior.voiceId;
        if (!result || result._failed || result.voiceMismatch || (requested && result.actualVoiceId && result.actualVoiceId !== requested)) {
          segments[i] = { ...prior, _failed: true, ttsStatus: "error", error: result?.error || "Unverified voice" };
          continue;
        }
        const next = { ...prior, ...result };
        for (const field of [...editFields, "speaker", "speakerName", "characterId", "gender", "voiceGender", "speakerGender",
          "khmer", "khmerText", "khmerTranslatedText", "textKh", "userShifted", "userTrimmed", "audioOffset"]) {
          if (prior[field] !== undefined) next[field] = prior[field];
        }
        delete next.autoFitReTtsAttempts;
        delete next.autoFitSpokenText;
        delete next.autoShortenedFrom;
        delete next.autoFitTightTrimmed;
        segments[i] = next;
      }
    }
    activeBatchStages.set(key, { stage: "fitting", total: segments.length });
    publishTtsStepProgress(seriesId, episodeId, { stage: "fitting", current: segments.length, total: segments.length, progress: 95, message: "Measuring decoded voice against subtitle slots" });
    const { placementRes } = await fitEpisodeVoiceSlots(segments, {
      seriesId, episodeId, signal, progressKey: key,
      allowShorten,
    });
    const { reviewCues, tooLongCount, remainingOverlapsCount } = placementRes;
    const fitted = placementRes.segments.map(seg => {
      const copy = { ...seg };
      delete copy._wasAutoFitted;
      return copy;
    });
    const failedCount = fitted.filter(s => s._failed || s.ttsStatus === "error").length;
    const reviewNeeded = failedCount > 0 || reviewCues.length > 0 || !fitted.some(s => s.autoFitStatus === "fit");
    const shortenedCount = fitted.filter(s => s.autoFitSpokenText).length;
    const autoFitRuntime = { status: reviewNeeded ? "review_needed" : "completed", reviewNeeded, reviewCues,
      tooLongCount, remainingOverlapsCount, shortenedCount };
    let persistedRevision;
    await withSeriesMetadataLock(seriesId, () => updateEpisodeMetadataAsync(seriesId, episodeId, latest => {
      signal.throwIfAborted();
      if (Number(latest.scriptData?.updatedAt || 0) !== revision ||
          hasUserEditableSegmentChange(latest.scriptData?.segments, original)) {
        const conflictErr = new Error("Episode changed during Generate Voice. Current edits were preserved.");
        conflictErr.status = 409;
        conflictErr.statusCode = 409;
        conflictErr.code = "EPISODE_CHANGED_DURING_VOICE";
        throw conflictErr;
      }
      persistedRevision = Math.max(revision + 1, Date.now());
      latest.scriptData = { ...latest.scriptData, segments: fitted, updatedAt: persistedRevision, autoFitted: false, autoFitVersion: "decoded_slots_v1" };
      Object.assign(latest, { autoFitted: false, autoFitVersion: "decoded_slots_v1", audioGenerated: false,
        audioOutdated: true, isAudioOutdated: true, hasAudio: fitted.some(s => s.audioPath),
        fullAudioUrl: null, fullAudioPath: null, masterAudioSignature: null,
        autoFitRuntime: { ...autoFitRuntime, status: reviewNeeded ? "review_needed" : "publishing", ...(reviewNeeded && failedCount === 0 ? { checkedAtRevision: persistedRevision } : {}) } });
      invalidateEpisodeRenderCache(latest);
      return true;
    }, { skipDiskHydration: true, skipNormalize: true }));
    signal.throwIfAborted();
    const fullAudioUrl = reviewNeeded ? null : await resyncAutoFitMasterNarration(seriesId, episodeId, fitted,
      persistedRevision, key, undefined, { expectedRevision: persistedRevision, abortState: signal });
    signal.throwIfAborted();
    if (!reviewNeeded && !fullAudioUrl) throw new Error("Could not publish the verified master.");
    const summaryMessage = reviewNeeded ? "Voice needs review: " + reviewCues.map(c => "#" + c.id + " " + c.reasons.join("+")).join(", ") : "Voice fits every script slot";
    publishTtsStepProgress(seriesId, episodeId, {
      status: reviewNeeded ? (failedCount > 0 ? "error" : "review_needed") : "completed",
      stage: reviewNeeded ? "review" : "completed",
      reviewNeeded,
      failedCount,
      tooLongCount,
      reviewCues,
      progress: 100,
      message: summaryMessage,
    });
    return res.json({ success: !reviewNeeded, placementChecked: true, autoFitRuntime, reviewNeeded, reviewCues, tooLongCount,
      remainingOverlapsCount, shortenedCount, failedCount, segments: fitted, updatedAt: persistedRevision, fullAudioUrl,
      masterAudioSignature: fullAudioUrl ? computeMasterAudioSignature(fitted.filter(s => !isSegmentMuted(s) && !shouldSkipNonSpeechTts(s))) : null,
      fullAudioPath: fullAudioUrl ? path.join(audioDir, episodeId + "_narration_khmer.mp3") : null,
      validCount: fitted.filter(s => s.autoFitStatus === "fit").length, summaryMessage, telemetry });
  } catch (err) {
    if (signal.aborted) return res.destroyed ? undefined : res.status(499).json({ cancelled: true });
    if (err?.status === 409 || err?.statusCode === 409) {
      return res.status(409).json({
        success: false,
        code: err.code || "EPISODE_CHANGED_DURING_VOICE",
        error: err.message,
      });
    }
    throw err;
  } finally {
    res.off("close", onClose);
    releaseVoiceLock();
    jobs.delete(key);
    activeBatchStages.delete(key);
  }
}
module.exports = { generateEpisodeVoice, cancelEpisodeVoice };
