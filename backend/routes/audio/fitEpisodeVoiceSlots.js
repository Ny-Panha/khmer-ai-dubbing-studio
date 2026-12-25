const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const runExecFile = require("node:util").promisify(execFile);
const { getGeminiClient } = require("../../services/geminiService");
const { autoShortenOverflowingSegments } = require("../../services/pipeline/stages/stage9_generateSegmentTTS");
const { ensureProjectDirs, isSafeUploadPath } = require("../../utils/pathUtils");
const { FFMPEG_PATH } = require("../../services/ffmpeg/ffmpegProbeAndFrames");
const { decodedFileDuration } = require("../../services/ffmpeg/autoFitSlotAudio");
const {
  verifyAudioFileProvenance,
  writeAudioProvenance,
  computeTextSha256,
  atomicCommitFile,
} = require("../../services/ttsService");
const { getUploadsDir } = require("./audioHelpers");
const {
  createAllowedAutoFitAudioPathChecker,
  buildAutoFitWorkItems,
  probeAutoFitDurationsInParallel,
  measureItemsAtCap,
  verifyAutoFitPlacement,
  shortenTooLongAutoFitSegments,
  runTwoStageAutoFitPass,
} = require("./audioAutoFitHandler");
const {
  buildAutoFitMediaScope,
  resolveAutoFitSegmentAudioPath,
} = require("./audioAutoFitPersistence");

const { getSegmentKhmerText, getSegmentSpokenText } = require("../../models/segmentModel");
const { AUTOFIT_MAX_SPEED } = require("../../utils/autoFitPlacement");
const MAX_SHORTEN_ATTEMPTS = 2;

// Tight outer-silence trim ONLY for cues that still exceed their slot at 1.25x:
// strips excess dead padding (~105ms from default 45ms+60ms cushions) down to 10ms+12ms
// without touching speech, text, voice identity, or internal syllable stops.
const TIGHT_SILENCE_FILTER = [
  "silenceremove=start_periods=1:start_duration=0:start_threshold=-42dB:start_silence=0.010",
  "areverse",
  "silenceremove=start_periods=1:start_duration=0:start_threshold=-42dB:start_silence=0.012",
  "areverse",
  "afade=t=in:st=0:d=0.005",
].join(",");
const TIGHT_TRIM_MIN_RESULT_SEC = 0.15;
const TIGHT_TRIM_MIN_GAIN_SEC = 0.008;
const TIGHT_TRIM_MAX_REMOVED_SEC = 0.18;
const TIGHT_TRIM_MIN_RETENTION_RATIO = 0.5;

function toUploadsUrl(filePath) {
  const uploadsRoot = path.resolve(getUploadsDir());
  const resolved = path.resolve(filePath);
  if (!isSafeUploadPath(resolved, uploadsRoot)) return null;
  return "/uploads/" + path.relative(uploadsRoot, resolved).replace(/\\/g, "/");
}

function isEligibleForTightSilenceTrim(seg) {
  if (!seg) return false;
  if (seg.autoFitTightTrimmed) return false;
  return !(seg.userTrimmed || Number(seg.audioOffset || 0) !== 0 || seg.userCustomSpeed);
}

async function createTightTrimmedAudioVariant(seg, srcPath, origBaseDur, fileSpeed, audioDir, signal) {
  if (!srcPath || !audioDir || !(origBaseDur > TIGHT_TRIM_MIN_RESULT_SEC) || !(fileSpeed > 0)) return null;
  if (/_tight_[a-f0-9]{8}\.[^.]+$/i.test(srcPath)) return null;
  const srcBase = path.basename(srcPath, path.extname(srcPath));
  const tag = crypto.createHash("md5").update(`${srcPath}|${origBaseDur.toFixed(4)}|tight_v1`).digest("hex").slice(0, 8);
  const outName = `${srcBase}_tight_${tag}.mp3`;
  const outPath = path.join(audioDir, outName);
  const tmpPath = path.join(audioDir, `.tmp_${outName}_${process.pid}_${Date.now()}.mp3`);
  let createdOutPath = false;
  try {
    if (!fs.existsSync(outPath)) {
      await runExecFile(
        FFMPEG_PATH,
        [
          "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
          "-i", srcPath,
          "-map", "0:a:0",
          "-af", TIGHT_SILENCE_FILTER,
          "-ar", "44100", "-ac", "2", "-c:a", "libmp3lame", "-q:a", "2",
          tmpPath,
        ],
        { windowsHide: true, signal }
      );
      signal?.throwIfAborted?.();
      atomicCommitFile(tmpPath, outPath);
      createdOutPath = true;
    }
    const trimmedFileDur = await decodedFileDuration(outPath);
    const trimmedBaseDur = trimmedFileDur * fileSpeed;
    const removedSec = origBaseDur - trimmedBaseDur;
    const validReduction =
      Number.isFinite(trimmedBaseDur) &&
      trimmedBaseDur >= TIGHT_TRIM_MIN_RESULT_SEC &&
      removedSec >= TIGHT_TRIM_MIN_GAIN_SEC &&
      removedSec <= TIGHT_TRIM_MAX_REMOVED_SEC &&
      trimmedBaseDur >= origBaseDur * TIGHT_TRIM_MIN_RETENTION_RATIO;
    if (!validReduction) {
      if (createdOutPath && path.resolve(outPath) !== path.resolve(srcPath)) {
        await fs.promises.unlink(outPath).catch(() => {});
      }
      return null;
    }
    const existingProv = verifyAudioFileProvenance(srcPath);
    const prevMeta = existingProv.meta || {};
    const spokenText = getSegmentSpokenText(seg);
    const voiceId = seg.voiceOverride || seg.voiceId || prevMeta.voiceId || "km-KH-PisethNeural";
    writeAudioProvenance(outPath, {
      ...prevMeta,
      voiceId,
      actualVoiceId: prevMeta.actualVoiceId || seg.actualVoiceId || voiceId,
      rawVoiceId: prevMeta.rawVoiceId || seg.rawVoiceId || voiceId,
      text: prevMeta.text || spokenText,
      textHash: computeTextSha256(spokenText),
      pitch: String(seg.pitch ?? prevMeta.pitch ?? "+0Hz"),
      deliveryType: seg.deliveryType || prevMeta.deliveryType || "out_loud",
      effectConfigKey: seg.effectConfigKey || prevMeta.effectConfigKey || "clean",
      appliedSpeed: fileSpeed,
      audioDurationSec: trimmedBaseDur,
    });
    return {
      audioPath: outPath,
      audioFile: outName,
      audioFileName: outName,
      audioUrl: toUploadsUrl(outPath) || seg.audioUrl,
      fileDur: trimmedFileDur,
      baseDur: trimmedBaseDur,
      fileSpeed,
    };
  } catch (err) {
    await fs.promises.unlink(tmpPath).catch(() => {});
    if (signal?.aborted) throw err;
    return null;
  }
}

async function tightenOverflowingAutoFitSilence(fitSegments, items, probedMap, capMeasurements, {
  seriesId,
  episodeId,
  cappedMaxSpeed,
  signal,
}) {
  const targets = items.filter((it) => {
    const cap = capMeasurements.get(it.idx);
    return cap?.requiresShortening && cap.frames && probedMap.has(it.idx) && isEligibleForTightSilenceTrim(fitSegments[it.idx]);
  });
  if (!targets.length) return 0;
  const paths = ensureProjectDirs(seriesId, episodeId, seriesId);
  if (!paths?.audioDir) return 0;
  const candidates = [];
  for (const item of targets) {
    signal?.throwIfAborted?.();
    const i = item.idx;
    const probe = probedMap.get(i);
    const variant = await createTightTrimmedAudioVariant(
      fitSegments[i],
      item.resolvedAudio,
      probe.baseDur,
      probe.fileSpeed,
      paths.audioDir,
      signal
    );
    if (!variant) continue;
    candidates.push({ item, variant });
  }
  if (!candidates.length) return 0;
  const measureItems = candidates.map(({ item, variant }) => ({
    ...item,
    resolvedAudio: variant.audioPath,
    currentDur: variant.baseDur,
  }));
  const candidateProbes = new Map(candidates.map(({ item, variant }) => [
    item.idx,
    { baseDur: variant.baseDur, fileSpeed: variant.fileSpeed, fileDur: variant.fileDur },
  ]));
  const measured = await measureItemsAtCap(measureItems, candidateProbes, cappedMaxSpeed, signal);
  let tightenedCount = 0;
  for (const { item, variant } of candidates) {
    const i = item.idx;
    const nextCap = measured.get(i);
    const prevCap = capMeasurements.get(i);
    if (!nextCap?.frames || !prevCap?.frames || nextCap.frames >= prevCap.frames) continue;
    fitSegments[i] = {
      ...fitSegments[i],
      audioPath: variant.audioPath,
      audioFile: variant.audioFile,
      audioFileName: variant.audioFileName,
      audioUrl: variant.audioUrl,
      audioFileSpeed: variant.fileSpeed,
      audioFileDurationSec: variant.fileDur,
      baseAudioDurationSec: variant.baseDur,
      rawAudioDurationSec: variant.baseDur,
      naturalAudioDuration: variant.baseDur,
      autoFitTightTrimmed: true,
    };
    probedMap.set(i, candidateProbes.get(i));
    capMeasurements.set(i, nextCap);
    tightenedCount += 1;
  }
  return tightenedCount;
}

// Keep subtitles and the user's translation independent from the shorter spoken take.
function withSpokenTake(original, take) {
  const selected = { ...take, autoShortenedFrom: getSegmentKhmerText(original), autoFitSpokenText: getSegmentKhmerText(take) };
  for (const key of ["khmer", "khmerText", "khmerTranslatedText", "textKh", "text"]) {
    if (original[key] === undefined) delete selected[key];
    else selected[key] = original[key];
  }
  return selected;
}

async function fitEpisodeVoiceSlots(segments, { seriesId, episodeId, targetSet = null, fitTs = Date.now(),
  cappedMaxSpeed = AUTOFIT_MAX_SPEED, progressKey, totalDuration = 0, signal = new AbortController().signal,
  allowShorten = true, aiClient: providedClient, shortenFn = autoShortenOverflowingSegments }) {
  cappedMaxSpeed = Math.min(AUTOFIT_MAX_SPEED, Math.max(1, Number(cappedMaxSpeed) || AUTOFIT_MAX_SPEED));
  const mediaScope = buildAutoFitMediaScope(seriesId, episodeId);
  const isAllowedAutoFitAudioPath = createAllowedAutoFitAudioPathChecker(seriesId, episodeId);
  const workItems = buildAutoFitWorkItems([...segments], targetSet, isAllowedAutoFitAudioPath, mediaScope);

  const probedMap = await probeAutoFitDurationsInParallel(workItems, signal);
  signal.throwIfAborted();
  const fitSegments = [...segments];
  const allShortenedSet = new Set();
  const capMeasurements = await measureItemsAtCap(workItems, probedMap, cappedMaxSpeed, signal);

  // Pass 0: strip excess dead outer silence padding (45ms+60ms -> 10ms+12ms) on overflowing cues
  // BEFORE burning Gemini shorten calls so natural Khmer short lines fit cleanly at <= 1.25x.
  const tightenedInitial = await tightenOverflowingAutoFitSilence(fitSegments, workItems, probedMap, capMeasurements, {
    seriesId, episodeId, cappedMaxSpeed, signal,
  });
  signal.throwIfAborted();
  const currentWorkItems = tightenedInitial > 0
    ? buildAutoFitWorkItems(fitSegments, targetSet, isAllowedAutoFitAudioPath, mediaScope)
    : workItems;

  const attempts = segments.map(s => Math.max(0, Math.ceil(Number(s.autoFitReTtsAttempts) || 0)));
  const needsRewrite = it => {
    const measurement = capMeasurements.get(it.idx);
    return probedMap.has(it.idx) && measurement?.frames && measurement.requiresShortening && attempts[it.idx] < MAX_SHORTEN_ATTEMPTS;
  };
  let activeTooLongItems = currentWorkItems.filter(needsRewrite);
  if (allowShorten && activeTooLongItems.length > 0) {
    let aiClient = providedClient;
    try { aiClient ??= getGeminiClient(); } catch (_e) { aiClient = null; }
    const paths = ensureProjectDirs(seriesId, episodeId, seriesId);
    const attemptedRewrites = new Set();
    for (let pass = 0; pass < MAX_SHORTEN_ATTEMPTS && activeTooLongItems.length && aiClient && !signal.aborted; pass++) {
      for (const item of activeTooLongItems) item.capDuration = Math.max(capMeasurements.get(item.idx)?.duration || 0, probedMap.get(item.idx)?.baseDur / cappedMaxSpeed);
      const candidates = [...fitSegments];
      const regenerated = await shortenTooLongAutoFitSegments(candidates, activeTooLongItems, probedMap, {
        shortenFn,
        aiClient,
        audioDir: paths?.audioDir,
        cap: cappedMaxSpeed,
        maxTotal: activeTooLongItems.length,
        shouldAbort: () => signal.aborted,
        signal,
        ttsOptions: { seriesId, episodeId, attemptedRewrites,
          onRewriteAttempt: i => { attempts[i]++; }, autoShortenTimeoutMs: 10000, autoStretch: false, compareBaseDur: true, honorResolvedVoice: true },
      });
      if (!regenerated.length) break;
      const redo = buildAutoFitWorkItems(regenerated.map(i => candidates[i]), null, isAllowedAutoFitAudioPath, mediaScope)
        .map(item => ({ ...item, idx: regenerated[item.idx] }));
      const reProbed = await probeAutoFitDurationsInParallel(redo, signal);
      const measured = await measureItemsAtCap(redo, reProbed, cappedMaxSpeed, signal);
      // Newly synthesized shortened takes also carry default 45ms+60ms outer padding; tighten if still past slot.
      await tightenOverflowingAutoFitSilence(candidates, redo, reProbed, measured, {
        seriesId, episodeId, cappedMaxSpeed, signal,
      });
      // A rejected, failed or unmeasurable take cannot justify another model request.
      activeTooLongItems = [];
      for (const item of redo) {
        const i = item.idx;
        const next = measured.get(i);
        if (!next?.frames || !reProbed.has(i) || next.frames >= capMeasurements.get(i).frames) continue;
        fitSegments[i] = candidates[i];
        probedMap.set(i, reProbed.get(i));
        capMeasurements.set(i, next);
        allShortenedSet.add(i);
        if (needsRewrite(item)) activeTooLongItems.push(item);
      }
    }
    signal.throwIfAborted();
  }

  attempts.forEach((count, i) => {
    if (count) fitSegments[i] = { ...fitSegments[i], autoFitReTtsAttempts: count };
  });
  for (const i of allShortenedSet) fitSegments[i] = withSpokenTake(segments[i], fitSegments[i]);
  const placementRes = runTwoStageAutoFitPass(fitSegments, probedMap, {
    cappedMaxSpeed,
    targetSet,
    fitTs,
    progressKey,
    seriesId,
    episodeId,
    totalDuration,
  });
  await verifyAutoFitPlacement(placementRes, capMeasurements, cappedMaxSpeed,
    seg => resolveAutoFitSegmentAudioPath(seg, mediaScope, isAllowedAutoFitAudioPath), targetSet, signal);
  signal.throwIfAborted();
  return { placementRes, shortenedCount: allShortenedSet.size };
}
module.exports = { fitEpisodeVoiceSlots, withSpokenTake, tightenOverflowingAutoFitSilence };
