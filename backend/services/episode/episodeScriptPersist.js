const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const {
  getProjectsDir,
  loggedHydratedEpisodes,
  sanitizeProjectName,
  sanitizeEpisodeId,
  withSeriesMetadataLock,
  firstTruthy,
  firstDefined,
} = require('./episodeLocking');
const {
  readSeriesManifestAsync,
  readEpisodeFromManifestAsync,
  saveEpisodeDataAndManifestAsync,
} = require('./episodeStorageAsync');

function createNonRetryableError(errMsg) {
  console.error(errMsg);
  const err = new Error(errMsg);
  err.nonRetryable = true;
  return err;
}

function validatePersistIdentifiers({ seriesId, episodeId, expectedSeriesId, expectedEpisodeId, jobId }) {
  const jobLabel = jobId || 'n/a';
  if (!seriesId || !episodeId) {
    throw createNonRetryableError(
      `[Persist] ERROR: Missing required identifier(s) seriesId=${seriesId}, episodeId=${episodeId}, expectedSeriesId=${expectedSeriesId}, expectedEpisodeId=${expectedEpisodeId}, jobId=${jobLabel}`
    );
  }
  const cleanSeries = sanitizeProjectName(seriesId);
  const cleanEpisode = sanitizeEpisodeId(episodeId);

  if (expectedSeriesId != null && sanitizeProjectName(expectedSeriesId) !== cleanSeries) {
    throw createNonRetryableError(
      `[Persist] ERROR: Series ID mismatch! expectedSeriesId=${expectedSeriesId}, actualSeriesId=${seriesId}, episodeId=${episodeId}, jobId=${jobLabel}`
    );
  }
  if (expectedEpisodeId != null && sanitizeEpisodeId(expectedEpisodeId) !== cleanEpisode) {
    throw createNonRetryableError(
      `[Persist] ERROR: Episode ID mismatch! seriesId=${seriesId}, expectedEpisodeId=${expectedEpisodeId}, actualEpisodeId=${episodeId}, jobId=${jobLabel}`
    );
  }
  return { cleanSeries, cleanEpisode };
}

function hasLowAutoCharacterConfidence(charObj) {
  if (charObj.hasVerifiedName === false) return true;
  return typeof charObj.characterNameConfidence === 'number' && charObj.characterNameConfidence < 0.72;
}

function isRetainableGlossaryCharacter(charObj, helpers) {
  if (!charObj) return false;
  const isManual = Boolean(charObj.userOverridden || charObj.manualCharacterOverridden);
  const name = String(firstTruthy(charObj.name, charObj.khmerName, '')).trim();
  if (!name || helpers.isPlaceholderSpeakerName(name)) return false;
  const idToCheck = firstTruthy(charObj.id, charObj.speakerId);
  if (!isManual) {
    if (helpers.isUnnamedCharacterId(idToCheck) || helpers.isUnnamedCharacterId(charObj.characterId)) return false;
    if (hasLowAutoCharacterConfidence(charObj)) return false;
  }
  return !(helpers.isPositionalSpeakerId(idToCheck) && !charObj.manualCharacterOverridden);
}

function buildNewGlossaryCharacter(entry, canonicalPinyin) {
  return {
    id: entry.speakerId,
    speakerId: entry.speakerId,
    characterId: entry.characterId || null,
    name: entry.name,
    pinyinName: canonicalPinyin || entry.name,
    khmerName: entry.name,
    aliases: Array.isArray(entry.aliases) ? entry.aliases : [entry.name],
    gender: entry.gender,
    characterGender: firstTruthy(entry.characterGender, entry.speakerGender, entry.gender),
    voiceActorTimbre: firstTruthy(entry.voiceActorTimbre, entry.speakerGender, entry.gender),
    voiceId: entry.voiceId,
    khmerVoiceId: entry.khmerVoiceId,
    recognitionConfidence: entry.recognitionConfidence ?? null,
    visualAppearance: entry.visualAppearance || null,
    voiceTimbreDesc: entry.voiceTimbreDesc || null,
    voiceAssignmentSource: entry.voiceAssignmentSource,
    userOverridden: Boolean(entry.userOverridden),
    manualCharacterOverridden: Boolean(entry.manualCharacterOverridden),
  };
}

function mergeExistingGlossaryCharacter(existing, entry, canonicalPinyin, hasChineseCharacters) {
  const upgradedName = (hasChineseCharacters(existing.name) && !hasChineseCharacters(entry.name))
    ? entry.name
    : firstTruthy(existing.name, entry.name);
  return {
    ...existing,
    id: entry.speakerId,
    speakerId: entry.speakerId,
    characterId: firstTruthy(entry.characterId, existing.characterId) || null,
    name: upgradedName,
    pinyinName: firstTruthy(existing.pinyinName, canonicalPinyin, upgradedName),
    aliases: Array.from(new Set([...(existing.aliases || []), ...(entry.aliases || [])])),
    gender: entry.gender,
    characterGender: firstTruthy(entry.characterGender, existing.characterGender, entry.gender),
    voiceActorTimbre: firstTruthy(entry.voiceActorTimbre, existing.voiceActorTimbre, entry.gender),
    voiceId: entry.voiceId,
    khmerVoiceId: entry.khmerVoiceId,
    recognitionConfidence: firstDefined(entry.recognitionConfidence, existing.recognitionConfidence) ?? null,
    visualAppearance: firstTruthy(entry.visualAppearance, existing.visualAppearance) || null,
    voiceTimbreDesc: firstTruthy(entry.voiceTimbreDesc, existing.voiceTimbreDesc) || null,
    voiceAssignmentSource: entry.voiceAssignmentSource,
  };
}

function upsertVerifiedGlossaryCharacters(freshSeries, mergedSpeakerMap, helpers) {
  const existingChars = Array.isArray(freshSeries.glossary?.characters)
    ? freshSeries.glossary.characters.filter((c) => isRetainableGlossaryCharacter(c, helpers))
    : [];

  const uniqueVerified = new Map();
  for (const entry of Object.values(mergedSpeakerMap)) {
    if (entry?.speakerId && entry.name && !helpers.isPlaceholderSpeakerName(entry.name) && !uniqueVerified.has(entry.speakerId)) {
      uniqueVerified.set(entry.speakerId, entry);
    }
  }

  for (const entry of uniqueVerified.values()) {
    const canonicalPinyin = helpers.toSpacedAsciiPinyin(entry.name);
    const idx = existingChars.findIndex((c) => c && (
      c.id === entry.speakerId ||
      (entry.characterId && c.characterId === entry.characterId) ||
      String(c.name || '').trim() === entry.name ||
      (canonicalPinyin && String(c.pinyinName || '').toLowerCase() === canonicalPinyin.toLowerCase())
    ));
    if (idx === -1) {
      existingChars.push(buildNewGlossaryCharacter(entry, canonicalPinyin));
    } else if (!existingChars[idx].userOverridden && !existingChars[idx].manualCharacterOverridden) {
      existingChars[idx] = mergeExistingGlossaryCharacter(
        existingChars[idx],
        entry,
        canonicalPinyin,
        helpers.hasChineseCharacters
      );
    }
  }

  freshSeries.glossary = {
    ...(freshSeries.glossary || {}),
    characters: existingChars,
  };
}

function mergeVerifiedSeriesSpeakers(freshSeries, incomingSegments, restScriptData, seriesSpeakerMap, cleanSeries) {
  try {
    const { buildVerifiedSeriesSpeakerMapPatch, isUnnamedCharacterId } = require('../pipeline/speakerIdentificationService');
    const incomingMap = (seriesSpeakerMap && typeof seriesSpeakerMap === 'object')
      ? seriesSpeakerMap
      : (restScriptData.seriesSpeakerMap && typeof restScriptData.seriesSpeakerMap === 'object' ? restScriptData.seriesSpeakerMap : {});
    const mergedSpeakerMap = buildVerifiedSeriesSpeakerMapPatch(
      incomingSegments,
      restScriptData.speakerRegistry || {},
      { ...(freshSeries.seriesSpeakerMap || {}), ...incomingMap },
      { seriesId: cleanSeries }
    );
    if (Object.keys(mergedSpeakerMap).length === 0) return;
    freshSeries.seriesSpeakerMap = mergedSpeakerMap;
    const { isPlaceholderSpeakerName, isPositionalSpeakerId } = require('../../models/speakerRegistry');
    const { toSpacedAsciiPinyin, hasChineseCharacters } = require('../../utils/pinyinSpeakerUtils');
    upsertVerifiedGlossaryCharacters(freshSeries, mergedSpeakerMap, {
      isUnnamedCharacterId,
      isPlaceholderSpeakerName,
      isPositionalSpeakerId,
      toSpacedAsciiPinyin,
      hasChineseCharacters,
    });
  } catch (memErr) {
    console.warn('[Persist] Non-fatal seriesSpeakerMap merge warning:', memErr.message);
  }
}

async function verifyPersistedEpisodeFile({ episodePath, cleanSeries, cleanEpisode, expectedCount, jobId }) {
  const jobLabel = jobId || 'n/a';
  try {
    await fsp.access(episodePath);
  } catch (verifyErr) {
    const errMsg = `[Persist] ERROR: series.json missing on disk immediately after write! seriesId=${cleanSeries}, episodeId=${cleanEpisode}, jobId=${jobLabel}`;
    console.error(errMsg);
    throw new Error(`${errMsg} (${verifyErr.message})`);
  }

  let diskEp;
  try {
    diskEp = JSON.parse(await fsp.readFile(episodePath, 'utf8'));
  } catch (parseErr) {
    const errMsg = `[Persist] ERROR: Failed re-reading episode data for verification! seriesId=${cleanSeries}, episodeId=${cleanEpisode}, jobId=${jobLabel}, parseError=${parseErr.message}`;
    console.error(errMsg);
    throw new Error(errMsg);
  }

  const diskCount = Array.isArray(diskEp?.scriptData?.segments) ? diskEp.scriptData.segments.length : -1;
  if (!diskEp || diskCount !== expectedCount) {
    const errMsg = `[Persist] ERROR: Post-write verification mismatch! seriesId=${cleanSeries}, episodeId=${cleanEpisode}, expectedSegments=${expectedCount}, diskSegments=${diskCount}, jobId=${jobLabel}`;
    console.error(errMsg);
    throw new Error(errMsg);
  }
  return diskCount;
}

function applyScriptDataToTargetEpisode(targetEp, incomingSegments, restScriptData, generationMode, status) {
  const resolvedMode = restScriptData.mode || 'dialogue';
  const resolvedGenMode = firstTruthy(generationMode, restScriptData.generationMode, targetEp.generationMode, resolvedMode);
  const hasAnyVoicedSegment = incomingSegments.some(
    (seg) => seg && typeof seg === 'object' && Boolean(firstTruthy(seg.audioUrl, seg.audioPath, seg.audioFile)) && seg.audioGenerated !== false
  );
  const hadPriorAudio = Boolean(
    firstTruthy(targetEp.audioGenerated, targetEp.hasAudio, targetEp.fullAudioUrl, targetEp.fullAudioPath, targetEp.audioOutdated)
  );

  targetEp.scriptData = {
    ...restScriptData,
    mode: resolvedMode,
    generationMode: resolvedGenMode,
    segments: incomingSegments,
    hasScript: incomingSegments.length > 0,
    totalSegments: incomingSegments.length,
    updatedAt: Date.now(),
  };
  targetEp.generationMode = resolvedGenMode;
  targetEp.deletedSegmentKeys = [];
  if (incomingSegments.length > 0) {
    targetEp.status = status || 'translated';
    if (!hasAnyVoicedSegment && hadPriorAudio) targetEp.audioOutdated = true;
  }
  targetEp.lastModified = Date.now();
}

/**
 * Persist completed pipeline scriptData to its episode sidecar under the per-series mutex,
 * verify the exact episodeId written matches expected job IDs, and immediately re-read
 * that episode file to confirm the persisted segments match finalResult count.
 */
async function persistEpisodeScriptData({
  seriesId,
  episodeId,
  expectedSeriesId = null,
  expectedEpisodeId = null,
  scriptData,
  generationMode = null,
  status = 'translated',
  seriesGenre = null,
  seriesDetectedGenre = null,
  seriesSpeakerMap = null,
  jobId = null,
  projectsDir = getProjectsDir(),
  _afterWriteHook = null,
}) {
  const { cleanSeries, cleanEpisode } = validatePersistIdentifiers({
    seriesId, episodeId, expectedSeriesId, expectedEpisodeId, jobId,
  });
  const incomingSegments = Array.isArray(scriptData?.segments)
    ? scriptData.segments
    : (Array.isArray(scriptData?.script) ? scriptData.script : []);

  return await withSeriesMetadataLock(cleanSeries, async () => {
    const seriesDir = path.join(projectsDir, cleanSeries);
    const metaPath = path.join(seriesDir, 'series.json');
    let diskExists = true;
    try {
      await fsp.access(metaPath);
    } catch (err) {
      if (err.code === 'ENOENT') diskExists = false;
      else throw err;
    }

    const freshSeries = await readSeriesManifestAsync(cleanSeries, { projectsDir });
    if (!freshSeries || !Array.isArray(freshSeries.episodes)) {
      throw createNonRetryableError(
        `[Persist] ERROR: Unable to load series metadata! seriesId=${cleanSeries}, episodeId=${cleanEpisode}, jobId=${jobId || 'n/a'}`
      );
    }

    const targetManifestEp = freshSeries.episodes.find(
      (e) => sanitizeEpisodeId(e.id) === cleanEpisode || String(e.id) === String(episodeId)
    );
    if (!targetManifestEp) {
      const availableIds = freshSeries.episodes.map((e) => e.id).join(', ');
      throw createNonRetryableError(
        `[Persist] ERROR: Target episode not found in series.json (diskExists=${diskExists})! seriesId=${cleanSeries}, episodeId=${cleanEpisode}, expectedEpisodeId=${expectedEpisodeId || episodeId}, jobId=${jobId || 'n/a'}, availableEpisodes=[${availableIds}]`
      );
    }

    const targetEp = await readEpisodeFromManifestAsync(cleanSeries, targetManifestEp, { projectsDir });
    const { script: _droppedDupScript, ...restScriptData } = (scriptData && typeof scriptData === 'object') ? scriptData : {};
    applyScriptDataToTargetEpisode(targetEp, incomingSegments, restScriptData, generationMode, status);

    if (seriesGenre) freshSeries.genre = seriesGenre;
    if (seriesDetectedGenre) freshSeries.detectedGenre = seriesDetectedGenre;
    mergeVerifiedSeriesSpeakers(freshSeries, incomingSegments, restScriptData, seriesSpeakerMap, cleanSeries);

    const { episodePath, manifest } = await saveEpisodeDataAndManifestAsync(freshSeries, targetEp, { projectsDir });
    if (typeof _afterWriteHook === 'function') {
      await _afterWriteHook({ metaPath, episodePath, seriesId: cleanSeries, episodeId: cleanEpisode });
    }

    const diskCount = await verifyPersistedEpisodeFile({
      episodePath,
      cleanSeries,
      cleanEpisode,
      expectedCount: incomingSegments.length,
      jobId,
    });

    loggedHydratedEpisodes.delete(`${projectsDir}::${cleanSeries}:${targetEp.id}`);
    console.log(
      `[Persist] ✅ Verified ${diskCount} segments on disk in episode-data.json for series=${cleanSeries}, episode=${cleanEpisode}${jobId ? ` (job=${jobId})` : ''}`
    );

    return {
      seriesId: cleanSeries,
      episodeId: targetEp.id,
      savedCount: diskCount,
      series: manifest,
    };
  }, { projectsDir });
}

module.exports = {
  persistEpisodeScriptData,
};
