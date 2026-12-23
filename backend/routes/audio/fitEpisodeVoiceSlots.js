const { getGeminiClient } = require("../../services/geminiService");
const { autoShortenOverflowingSegments } = require("../../services/pipeline/stages/stage9_generateSegmentTTS");
const { ensureProjectDirs } = require("../../utils/pathUtils");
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

const { getSegmentKhmerText } = require("../../models/segmentModel");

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
  cappedMaxSpeed = 1.25, progressKey, totalDuration = 0, signal = new AbortController().signal, allowShorten = true, aiClient: providedClient }) {
  const mediaScope = buildAutoFitMediaScope(seriesId, episodeId);
  const isAllowedAutoFitAudioPath = createAllowedAutoFitAudioPathChecker(seriesId, episodeId);
  const workItems = buildAutoFitWorkItems([...segments], targetSet, isAllowedAutoFitAudioPath, mediaScope);

  const probedMap = await probeAutoFitDurationsInParallel(workItems, signal);
  signal.throwIfAborted();
  const fitSegments = [...segments];
  const allShortenedSet = new Set();
  const capMeasurements = await measureItemsAtCap(workItems, probedMap, cappedMaxSpeed, signal);
  const attempts = segments.map(s => Number(s.autoFitReTtsAttempts) || 0);
  const needsRewrite = it => capMeasurements.get(it.idx)?.requiresShortening && attempts[it.idx] < 2;
  let activeTooLongItems = workItems.filter(needsRewrite);
  if (allowShorten && activeTooLongItems.length > 0) {
    let aiClient = providedClient;
    try { aiClient ??= getGeminiClient(); } catch (_e) { aiClient = null; }
    const paths = ensureProjectDirs(seriesId, episodeId, seriesId);
    const attemptedRewrites = new Set();
    const maxShortenPasses = 2;
    for (let pass = 1; pass <= maxShortenPasses && activeTooLongItems.length > 0 && !signal.aborted; pass++) {
      for (const item of activeTooLongItems) item.capDuration = Math.max(capMeasurements.get(item.idx)?.duration || 0, probedMap.get(item.idx)?.baseDur / cappedMaxSpeed);
      const candidates = [...fitSegments];
      const regenerated = await shortenTooLongAutoFitSegments(candidates, activeTooLongItems, probedMap, {
        shortenFn: autoShortenOverflowingSegments,
        aiClient,
        audioDir: paths?.audioDir,
        cap: cappedMaxSpeed,
        maxTotal: activeTooLongItems.length,
        shouldAbort: () => signal.aborted,
        signal,
        ttsOptions: { seriesId, episodeId, attemptedRewrites,
          onRewriteAttempt: i => { attempts[i]++; }, autoShortenTimeoutMs: 10000, autoStretch: false, compareBaseDur: true, honorResolvedVoice: true },
      });
      if (!aiClient) break;
      if (!regenerated.length) continue;
      const redo = buildAutoFitWorkItems(candidates, new Set(regenerated.map(i => String(candidates[i].id ?? i))), isAllowedAutoFitAudioPath, mediaScope);
      const reProbed = await probeAutoFitDurationsInParallel(redo, signal);
      const measured = await measureItemsAtCap(redo, reProbed, cappedMaxSpeed, signal);
      for (const item of redo) {
        const i = item.idx;
        const next = measured.get(i);
        if (!next?.frames || next.frames >= capMeasurements.get(i).frames) continue;
        fitSegments[i] = candidates[i];
        probedMap.set(i, reProbed.get(i));
        capMeasurements.set(i, next);
        allShortenedSet.add(i);
      }
      activeTooLongItems = buildAutoFitWorkItems(fitSegments, targetSet, isAllowedAutoFitAudioPath, mediaScope).filter(needsRewrite);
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
module.exports = { fitEpisodeVoiceSlots, withSpokenTake };
