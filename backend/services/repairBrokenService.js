const fs = require('fs');
const path = require('path');
const { getConfiguredTtsConcurrency } = require('./ttsQueue');
const { uploadsDir: DEFAULT_UPLOADS_DIR, sanitizeProjectName, sanitizeEpisodeId } = require('../utils/pathUtils');
const {
  getSegmentKhmerText,
  getSegmentChineseText,
  isSegmentTextBroken,
  isNonChineseAsrHallucination,
  scanEpisodeBrokenSegments,
  validateKhmerTranslationQuality,
  verifiedDialogueGender,
  alignAcknowledgmentGenderToSegment,
} = require('../utils/translationQuality');
const {
  DIALOGUE_PROMPT_VERSION,
  buildDialogueCue,
} = require('./dialoguePrompt');
const {
  computeDialogueBudget,
  verifyDialogue,
} = require('./dialogueVerifier');
const {
  getSeriesMetadata,
  readSeriesManifestAsync,
  readEpisodeMetadataAsync,
  updateEpisodeMetadataAsync,
  withSeriesMetadataLock,
  ensureEpisodeDirectories,
} = require('./episodeService');
const {
  extractAllGeminiKeys,
  createSmartGenAIClient,
  isQuotaOrRateLimitError,
} = require('./geminiKeyManager');
const {
  resolveTranslationProvider,
  createSmartOpenAIClient,
  resolveOpenAIPrimaryModel,
  extractAllOpenAIKeys,
} = require('./openaiClientService');
const {
  isMuse4AIConfigured,
  createSmartMuse4AIClient,
} = require('./muse4aiClientService');
const { GENERATION_MODES } = require('./pipeline/pipelineTypes');
const { generateModeSpecificScript } = require('./pipeline/stages/stage6_generateModeSpecificScript');
const {
  resolveValidModelName,
  sanitizeKhmerDialogue,
} = require('./geminiService');
const {
  generateBatchSegmentsAudio,
  getTtsJobProgress,
  computeTextSha256,
  verifyAudioFileProvenance,
} = require('./ttsService');
const {
  createSynchronizedNarrationAudio,
} = require('./ffmpegService');
const { parseTimeToSec } = require('../models/timestampUtils');

const REPAIR_BATCH_SIZE = 25;

function createAbortError(message = 'Repair job was cancelled by user') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function buildDiskAudioChecker(epAudioDir, baseUploadsDir = DEFAULT_UPLOADS_DIR) {
  const resolvedUploads = path.resolve(baseUploadsDir);
  return function checkAudioExistsOnDisk(seg) {
    if (!seg || typeof seg !== 'object') return false;
    if (seg.audioPath && typeof seg.audioPath === 'string') {
      try {
        if (fs.existsSync(seg.audioPath) && fs.statSync(seg.audioPath).size > 0) {
          return true;
        }
      } catch (_) {}
    }
    if (typeof seg.audioUrl === 'string' && seg.audioUrl.startsWith('/uploads/')) {
      const rel = seg.audioUrl.slice('/uploads/'.length).split('?')[0];
      const candidate = path.resolve(resolvedUploads, rel);
      const relFromUploads = path.relative(resolvedUploads, candidate);
      if (!relFromUploads.startsWith('..') && !path.isAbsolute(relFromUploads)) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) {
            return true;
          }
        } catch (_) {}
      }
    }
    if (seg.audioFile && typeof seg.audioFile === 'string' && epAudioDir) {
      const candidate = path.join(epAudioDir, path.basename(seg.audioFile));
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).size > 0) {
          return true;
        }
      } catch (_) {}
    }
    return false;
  };
}

function getPriorAudioCandidates(segment, epAudioDir, baseUploadsDir) {
  const candidates = [];
  if (typeof segment?.audioPath === 'string') candidates.push(segment.audioPath);
  if (typeof segment?.audioFile === 'string') {
    candidates.push(path.join(epAudioDir, path.basename(segment.audioFile)));
  }
  if (typeof segment?.audioUrl === 'string' && segment.audioUrl.startsWith('/uploads/')) {
    candidates.push(path.resolve(baseUploadsDir, segment.audioUrl.slice('/uploads/'.length).split('?')[0]));
  }
  return candidates;
}

function isWithinDirectory(directory, filePath) {
  const relativePath = path.relative(directory, filePath);
  return Boolean(relativePath) &&
    relativePath !== '..' &&
    !relativePath.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relativePath);
}

function readVerifiedAudioProvenance(candidate, realAudioDir, baseUploadsDir, voiceId) {
  let resolvedCandidate;
  let realCandidate;
  try {
    resolvedCandidate = path.resolve(candidate);
    realCandidate = fs.realpathSync(resolvedCandidate);
  } catch (_) {
    return null;
  }
  if (!isWithinDirectory(realAudioDir, realCandidate)) return null;

  const provenance = verifyAudioFileProvenance(
    resolvedCandidate,
    voiceId ? { voiceId } : {},
    { uploadsDir: baseUploadsDir }
  );
  return provenance.valid ? { audioPath: resolvedCandidate, meta: provenance.meta } : null;
}

function isValidRecoveredAudioText(text, meta, segment, sourceText) {
  return Boolean(
    text &&
    meta?.textHash &&
    computeTextSha256(text) === meta.textHash &&
    validateKhmerTranslationQuality(text, sourceText, segment).valid
  );
}

function recoverPriorAudioText(candidate, segment, realAudioDir, baseUploadsDir, sourceText, voiceId) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const verified = readVerifiedAudioProvenance(candidate, realAudioDir, baseUploadsDir, voiceId);
  const text = String(verified?.meta?.text || '').trim();
  if (!verified || !isValidRecoveredAudioText(text, verified.meta, segment, sourceText)) return null;
  return { ...verified, text };
}

function findVerifiedPriorAudioText(segment, epAudioDir, baseUploadsDir, sourceText = '') {
  let realAudioDir;
  try {
    realAudioDir = fs.realpathSync(path.resolve(epAudioDir));
  } catch (_) {
    return null;
  }
  const voiceId = resolveSegmentVoiceId(segment);
  for (const candidate of getPriorAudioCandidates(segment, epAudioDir, baseUploadsDir)) {
    const recovered = recoverPriorAudioText(candidate, segment, realAudioDir, baseUploadsDir, sourceText, voiceId);
    if (recovered) return recovered;
  }
  return null;
}

function resolveSegmentVoiceId(segment) {
  return segment?.voiceOverride || segment?.khmerVoiceId || segment?.voiceId || segment?.voice || null;
}

function buildSpeakerMap(ep, series) {
  const speakerMap = {};
  const regSource =
    (ep?.speakerRegistry && Object.keys(ep.speakerRegistry).length > 0)
      ? ep.speakerRegistry
      : (series?.glossary?.characters || {});

  Object.values(regSource)
    .sort((a, b) => (a?.lineCount || 0) - (b?.lineCount || 0))
    .forEach((spk) => {
      if (spk && spk.voiceId) {
        const key = spk.id || spk.speakerId || spk.name;
        if (key) speakerMap[key] = spk.voiceId;
        const isGeneric =
          !spk.name ||
          spk.name === 'តួអង្គ' ||
          String(spk.name).toLowerCase() === 'speaker';
        if (!isGeneric) speakerMap[spk.name] = spk.voiceId;
      }
    });

  return speakerMap;
}

function resolveRepairEffectiveGenre(targetEp, seriesMeta) {
  return targetEp?.scriptData?.detectedGenre ||
    targetEp?.scriptData?.genre ||
    targetEp?.genre ||
    seriesMeta?.genre ||
    'auto';
}

function buildRepairSeriesGlossary(seriesMeta, targetEp) {
  return {
    ...(seriesMeta?.glossary && typeof seriesMeta.glossary === 'object' ? seriesMeta.glossary : {}),
    seriesSpeakerMap: {
      ...(seriesMeta?.seriesSpeakerMap && typeof seriesMeta.seriesSpeakerMap === 'object' ? seriesMeta.seriesSpeakerMap : {}),
      ...(targetEp?.scriptData?.seriesSpeakerMap && typeof targetEp.scriptData.seriesSpeakerMap === 'object' ? targetEp.scriptData.seriesSpeakerMap : {}),
    },
  };
}

function resolveRepairAiClient({ needAiClient, deps, cfg, seriesMeta, transientKey }) {
  const rawRequested = String(cfg.translationProvider || deps.translationProvider || '').trim().toLowerCase();
  const resolvedProvider = resolveTranslationProvider({
    requestedProvider: !rawRequested || rawRequested === 'auto' ? seriesMeta?.translationProvider : rawRequested,
  });
  let aiClient = deps.aiClient || null;
  if (needAiClient && !aiClient && typeof deps.translateBatchFn !== 'function') {
    if (resolvedProvider === 'muse4ai') {
      if (!isMuse4AIConfigured()) {
        throw Object.assign(new Error('MUSE4AI_API_KEY មិនទាន់បានកំណត់ក្នុង backend/.env ទេ'), {
          code: 'MUSE4AI_MISSING_KEY',
          nonRetryable: true,
        });
      }
      aiClient = createSmartMuse4AIClient({ employee: 'translator', disableGeminiFallback: true });
    } else if (resolvedProvider === 'openai') {
      if (!extractAllOpenAIKeys().length) {
        throw Object.assign(new Error('OPENAI_API_KEY មិនទាន់បានកំណត់ទេ'), { nonRetryable: true });
      }
      aiClient = createSmartOpenAIClient();
    } else {
      const keys = extractAllGeminiKeys(transientKey);
      if (!keys.length) {
        throw Object.assign(new Error('Gemini API Key មិនទាន់បានកំណត់ទេ'), { nonRetryable: true });
      }
      aiClient = createSmartGenAIClient(keys.join(','));
    }
  }
  const activeProvider = aiClient?.isMuse4AI || aiClient?.isMuse4AIClient || aiClient?.provider === 'muse4ai'
    ? 'muse4ai'
    : (aiClient?.isOpenAI || aiClient?.provider === 'openai' ? 'openai' : resolvedProvider);
  const primaryModel = activeProvider === 'muse4ai'
    ? `muse4ai:@${aiClient?.employee || 'translator'}`
    : (activeProvider === 'openai'
      ? resolveOpenAIPrimaryModel(cfg.modelName)
      : resolveValidModelName(cfg.modelName || process.env.GEMINI_MODEL));
  return { aiClient, activeProvider, primaryModel };
}

// After Stage 6's pass-1 + 1-time repair pass, never discard valid non-empty Khmer
// back into untranslated/broken text for soft semantic/budget advisories; flag reviewNeeded instead.
const SOFT_REPAIR_VERIFIER_ADVISORIES = new Set([
  'OVER_DURATION_BUDGET',
  'MISSING_PRONOUN',
  'MISSING_NEGATION',
  'MISSING_QUANTITY',
]);

function isHardRepairVerifierFailure(check) {
  if (!check || check.ok) return false;
  return check.issues.some((code) => !SOFT_REPAIR_VERIFIER_ADVISORIES.has(code));
}

function normalizeRepairLookupKey(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? String(value) : null;
  }
  if (typeof value === 'string') {
    const clean = value.trim().replace(/^#/, '');
    return clean ? clean : null;
  }
  return null;
}

function extractRepairItems(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.segments)) return parsed.segments;
  if (Array.isArray(parsed?.items)) return parsed.items;
  if (
    parsed &&
    typeof parsed === 'object' &&
    (parsed.khmerText ||
      parsed.khmerTranslatedText ||
      parsed.khmer ||
      parsed.translatedKhmer ||
      parsed.text ||
      parsed.khmer_text ||
      parsed.translation)
  ) {
    return [parsed];
  }
  return [];
}

function resolveRepairBatchMatches(parsed, inputLines = []) {
  const items = extractRepairItems(parsed).filter((it) => it && typeof it === 'object');
  const matches = new Array(inputLines.length).fill(null);
  const usedItems = new Set();

  // Pass 1: Strict key lookup (id / segmentId / index; tolerates "#86" or "86")
  const itemByKey = new Map();
  items.forEach((it, ii) => {
    for (const rawKey of [it.id, it.segmentId, it.index]) {
      const k = normalizeRepairLookupKey(rawKey);
      if (k && !itemByKey.has(k)) {
        itemByKey.set(k, ii);
      }
    }
  });

  for (let i = 0; i < inputLines.length; i++) {
    const lineKey = normalizeRepairLookupKey(inputLines[i]?.id);
    if (!lineKey) continue;
    const ii = itemByKey.get(lineKey);
    if (ii !== undefined && !usedItems.has(ii)) {
      matches[i] = items[ii];
      usedItems.add(ii);
    }
  }

  // Pass 2: Relative 1..N or 1:1 positional match when response count equals slice count and no foreign negative/zero IDs exist
  const hasUnmatched = matches.some((m) => !m);
  if (hasUnmatched && items.length > 0) {
    const hasInvalidNegativeKey = items.some((it) => {
      const rawVals = [it.id, it.segmentId, it.index].filter((v) => v !== undefined && v !== null);
      return rawVals.some((v) => typeof v === 'number' && v <= 0);
    });
    if (!hasInvalidNegativeKey) {
      const relMap = new Map();
      items.forEach((it, ii) => {
        if (usedItems.has(ii)) return;
        const k = normalizeRepairLookupKey(it.id ?? it.index ?? it.segmentId);
        const numK = k && /^\d+$/.test(k) ? Number(k) : null;
        if (numK && numK >= 1 && numK <= inputLines.length && !relMap.has(numK)) {
          relMap.set(numK, ii);
        }
      });
      for (let i = 0; i < inputLines.length; i++) {
        if (matches[i]) continue;
        const ii = relMap.get(i + 1);
        if (ii !== undefined && !usedItems.has(ii)) {
          matches[i] = items[ii];
          usedItems.add(ii);
        }
      }

      if (items.length === inputLines.length) {
        for (let i = 0; i < inputLines.length; i++) {
          if (!matches[i] && !usedItems.has(i) && items[i]) {
            matches[i] = items[i];
            usedItems.add(i);
          }
        }
      }
    }
  }

  return matches;
}

function clearRepairedSegmentErrors(seg) {
  if (!seg) return;
  if (
    seg.translationWarning === 'MISSING_SEGMENT_TRANSLATION' ||
    seg.translationWarning === 'TRANSLATION_FAILED' ||
    seg.translationWarning === 'ACKNOWLEDGMENT_GENDER_MISMATCH' ||
    seg.translationWarning === 'FOREIGN_LATIN_LEAK'
  ) {
    seg.translationWarning = null;
  }
  if (seg._failed) delete seg._failed;
  if (seg.error) seg.error = null;
  if (Array.isArray(seg.validationErrors) && seg.validationErrors.length > 0) {
    seg.validationErrors = seg.validationErrors.filter((e) => {
      const msg = String(e);
      return (
        !msg.includes('មិនមានលទ្ធផលបកប្រែពី AI') &&
        !msg.includes('ការបកប្រែ AI បរាជ័យ') &&
        !msg.includes('មិនទាន់មានអត្ថបទបកប្រែ') &&
        !msg.includes('រកឃើញអត្ថបទជំនួស') &&
        !msg.includes('រកឃើញអត្ថបទមានតែសញ្ញាវណ្ណយុត្តិ') &&
        !msg.includes('Use the verified speaker response')
      );
    });
  }
}

function applyRepairedTextSegmentState(candidateSeg, { isTextOnlyRepair = false, textActuallyChanged = true } = {}) {
  clearRepairedSegmentErrors(candidateSeg);
  const syncedKhmer = getSegmentKhmerText(candidateSeg);
  const khmerTextSync = syncedKhmer
    ? {
        textKh: syncedKhmer,
        khmerTranslatedText: syncedKhmer,
        khmerText: syncedKhmer,
        khmer: syncedKhmer,
      }
    : {};
  if (isTextOnlyRepair) {
    return {
      ...candidateSeg,
      ...khmerTextSync,
      textStatus: 'retranslated',
      reviewNeeded: false,
      translationStatus: 'translated',
      ...(textActuallyChanged
        ? {
            audioGenerated: false,
            audioOutdated: true,
            ttsStatus: 'outdated',
          }
        : {}),
    };
  }
  delete candidateSeg.audioFileMissing;
  return {
    ...candidateSeg,
    ...khmerTextSync,
    textStatus: 'retranslated',
    reviewNeeded: false,
    translationStatus: 'translated',
    audioUrl: null,
    audioPath: null,
    audioFile: null,
    audioGenerated: false,
    audioOutdated: true,
    ttsStatus: 'pending',
  };
}

/**
 * Runs a single queued repair job for ONE episode:
 *  1) Scans stored segments on disk (text-broken + voice-broken).
 *  2) Restores text from verified matching audio provenance when possible; otherwise re-translates
 *     text-broken segments via the selected translation provider and validates every output.
 *  3) Generates Edge-TTS voice ONLY for segments that now have real text and lack valid audio,
 *     leaving all healthy segments' text and .mp3 files byte-untouched.
 *  4) Re-syncs episode master narration if any segment audio changed.
 *  5) Reports honest 'completed' (remaining == 0) or 'partial' (quota/remaining > 0).
 */
async function runRepairBrokenSegmentsJob(job, deps = {}) {
  const seriesId = job?.seriesId || 'series_default';
  const episodeId = job?.episodeId || 'ep_1';
  const projectsDir = deps.projectsDir || path.join(DEFAULT_UPLOADS_DIR, 'projects');
  const baseUploadsDir = deps.baseUploadsDir || DEFAULT_UPLOADS_DIR;
  const abortSignal = deps.signal || null;
  const queue = deps.queue || null;
  const cfg = job?.config || {};

  const skipTts = Boolean(
    cfg.skipTts === true ||
    cfg.skipTts === 'true' ||
    deps.skipTts === true ||
    cfg.repairVoice === false ||
    deps.repairVoice === false
  );
  const repairText =
    cfg.repairText !== undefined
      ? Boolean(cfg.repairText)
      : (deps.repairText !== undefined ? Boolean(deps.repairText) : true);
  const repairVoice = skipTts
    ? false
    : (cfg.repairVoice !== undefined
        ? Boolean(cfg.repairVoice)
        : (deps.repairVoice !== undefined ? Boolean(deps.repairVoice) : true));
  const isTextOnlyRepair = repairText && !repairVoice;
  const isVoiceOnlyRepair = !repairText && repairVoice;
  const repairScope = isTextOnlyRepair ? 'text_only' : (isVoiceOnlyRepair ? 'voice_only' : 'both');

  const reportProgress = (progress, currentStage, stageMessage, repairStats = null) => {
    if (queue && job?.jobId && typeof queue.updateJob === 'function') {
      queue.updateJob(job.jobId, {
        progress,
        currentStage,
        stageMessage,
        ...(repairStats ? { repairStats } : {}),
      });
    }
  };

  if (abortSignal?.aborted) {
    throw createAbortError();
  }

  const cleanSeriesForRead = sanitizeProjectName(seriesId);
  let seriesMeta = await readSeriesManifestAsync(cleanSeriesForRead, { projectsDir });
  let targetEp = seriesMeta
    ? await readEpisodeMetadataAsync(cleanSeriesForRead, episodeId, { projectsDir, skipDiskHydration: true })
    : null;
  if (seriesMeta) {
    const seriesDataPath = path.join(projectsDir, cleanSeriesForRead, 'series-data.json');
    try {
      const parsedSeriesData = JSON.parse(await fs.promises.readFile(seriesDataPath, 'utf8'));
      if (parsedSeriesData && typeof parsedSeriesData === 'object') {
        seriesMeta = { ...seriesMeta, ...parsedSeriesData };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn(`[RepairBroken] series-data.json notice for ${seriesId}:`, err.message);
      }
    }
  }
  if (!targetEp) {
    seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true, projectsDir, skipHydration: true });
    targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(episodeId));
  }
  if (!targetEp || !targetEp.scriptData || !Array.isArray(targetEp.scriptData.segments)) {
    const err = new Error(`Episode ${episodeId} has no stored script segments to repair`);
    err.nonRetryable = true;
    throw err;
  }

  const episodeNumber = cfg.episodeNumber || targetEp.episodeNumber || null;

  const cleanRepairSeries = sanitizeProjectName(seriesId);
  const cleanRepairEpisode = sanitizeEpisodeId(episodeId);
  const epDirInfo =
    projectsDir === path.join(DEFAULT_UPLOADS_DIR, 'projects')
      ? ensureEpisodeDirectories(cleanRepairSeries, cleanRepairEpisode)
      : {
          audioDir: path.join(projectsDir, cleanRepairSeries, 'episodes', cleanRepairEpisode, 'audio'),
          cleanSeries: cleanRepairSeries,
          cleanEpisode: cleanRepairEpisode,
        };
  if (!fs.existsSync(epDirInfo.audioDir)) {
    fs.mkdirSync(epDirInfo.audioDir, { recursive: true });
  }

  const checkAudioFileFn =
    typeof deps.checkAudioFileFn === 'function'
      ? deps.checkAudioFileFn
      : buildDiskAudioChecker(epDirInfo.audioDir, baseUploadsDir);

  const getRepairSegKey = (seg, fallbackIdx) =>
    seg?._uid ? `uid:${seg._uid}` : `id:${String(seg?.id ?? seg?.segmentId ?? fallbackIdx)}`;
  const rawWorkingSegments = targetEp.scriptData.segments.map((s) => ({ ...s }));
  const initialSegSnapshots = new Map(
    rawWorkingSegments.map((s, idx) => [getRepairSegKey(s, idx), JSON.stringify(s)])
  );
  const droppedSegKeys = new Set();
  const rawInitialScan = scanEpisodeBrokenSegments(
    { id: episodeId, scriptData: { segments: rawWorkingSegments } },
    { checkAudioFileFn }
  );

  // Preserve stored segment count strictly during text-only / voice-only repair (never delete segments).
  const allowHallucinationAutoDrop = repairScope === 'both' && cfg.preserveSegmentCount !== true;
  let workingSegments = [];
  let droppedJunkCount = 0;
  if (allowHallucinationAutoDrop) {
    for (let rawIdx = 0; rawIdx < rawWorkingSegments.length; rawIdx++) {
      const seg = rawWorkingSegments[rawIdx];
      if (isNonChineseAsrHallucination(seg)) {
        droppedJunkCount += 1;
        droppedSegKeys.add(getRepairSegKey(seg, rawIdx));
      } else {
        workingSegments.push(seg);
      }
    }
  } else {
    workingSegments = rawWorkingSegments;
  }

  if (droppedJunkCount > 0) {
    console.log(
      `[RepairBroken] 🧹 Auto-dropped ${droppedJunkCount} non-Chinese ASR hallucination segment(s) from ${seriesId}/${episodeId} (preserving healthy segment IDs).`
    );
    await withSeriesMetadataLock(
      seriesId,
      () =>
        updateEpisodeMetadataAsync(
          seriesId,
          episodeId,
          (ep) => {
            if (!ep || !ep.scriptData) return false;
            ep.scriptData.segments = workingSegments;
            ep.scriptData.hasScript = workingSegments.length > 0;
            ep.scriptData.totalSegments = workingSegments.length;
            ep.scriptData.updatedAt = Date.now();
            ep.lastModified = Date.now();
            return true;
          },
          { projectsDir, skipDiskHydration: true, skipNormalize: true }
        ),
      { projectsDir }
    );
  }

  const initialScan = scanEpisodeBrokenSegments(
    { id: episodeId, scriptData: { segments: workingSegments } },
    { checkAudioFileFn }
  );

  const isManualProtectedSegment = (seg) =>
    Boolean(
      seg &&
      (seg.manualTextOverridden === true ||
        seg.translationSource === 'manual' ||
        (seg.userOverridden === true && seg.voiceAssignmentSource !== 'manual')) &&
      getSegmentKhmerText(seg).length > 0
    );

  const textTargetIndices = repairText
    ? initialScan.textBrokenIndices.filter((idx) => !isManualProtectedSegment(workingSegments[idx]))
    : [];
  const voiceTargetIndicesInitial = repairVoice ? initialScan.voiceBrokenIndices : [];
  const scopedInitialTotal = isTextOnlyRepair
    ? textTargetIndices.length
    : (isVoiceOnlyRepair ? voiceTargetIndicesInitial.length : initialScan.totalBrokenCount);
  const healthyCount = Math.max(0, workingSegments.length - scopedInitialTotal);

  const buildRepairStats = ({
    repairedCount = 0,
    remainingBroken = scopedInitialTotal,
    textFixedCount = 0,
    voiceFixedCount = 0,
    remainingTextBroken = textTargetIndices.length,
    remainingVoiceBroken = voiceTargetIndicesInitial.length,
  } = {}) => ({
    scope: repairScope,
    repairText,
    repairVoice,
    skipTts,
    episodeNumber,
    totalSegments: workingSegments.length,
    totalBroken: scopedInitialTotal,
    repairedCount,
    remainingBroken,
    healthyCount,
    textFixed: textFixedCount,
    voiceFixed: voiceFixedCount,
    remainingTextBroken,
    remainingVoiceBroken,
  });

  if (scopedInitialTotal === 0) {
    const fixedFromDrop = Math.max(0, rawInitialScan.totalBrokenCount - initialScan.totalBrokenCount);
    const doneStats = buildRepairStats({
      repairedCount: fixedFromDrop,
      remainingBroken: 0,
      remainingTextBroken: isTextOnlyRepair ? 0 : initialScan.textBrokenCount,
      remainingVoiceBroken: isVoiceOnlyRepair ? 0 : initialScan.voiceBrokenCount,
    });
    return {
      success: true,
      status: 'completed',
      episodeId,
      repairScope,
      repairStats: doneStats,
      fixedCount: fixedFromDrop,
      remainingCount: 0,
      textFixed: 0,
      voiceFixed: 0,
      ...(droppedJunkCount > 0 ? { droppedJunkCount } : {}),
      remainingTextBroken: isTextOnlyRepair ? 0 : initialScan.textBrokenCount,
      remainingVoiceBroken: isVoiceOnlyRepair ? 0 : initialScan.voiceBrokenCount,
      remainingBroken: 0,
      message:
        droppedJunkCount > 0
          ? `✅ ជួសជុល និងលុបឃ្លាខូចមិនមែនភាសាចិនរួចរាល់ 100% (${fixedFromDrop} ឃ្លា)!`
          : (isTextOnlyRepair
            ? 'គ្មានឃ្លាអក្សរខូចទេ — រក្សាឃ្លាល្អដដែល 100%!'
            : 'គ្មានឃ្លាខូចទេ — គ្រប់ឃ្លារួចរាល់ 100%!'),
    };
  }

  reportProgress(
    10,
    'repair_scan',
    isTextOnlyRepair
      ? `រកឃើញឃ្លាខូច: ${scopedInitialTotal} ឃ្លា • រក្សាឃ្លាល្អដដែល (${healthyCount} ឃ្លា)`
      : isVoiceOnlyRepair
        ? `រកឃើញសំឡេងខ្វះ/ចាស់: ${scopedInitialTotal} ឃ្លា • រក្សាសំឡេងល្អដដែល (${healthyCount} ឃ្លា)`
        : `🔍 រកឃើញឃ្លាខូចសរុប ${initialScan.totalBrokenCount} ឃ្លា (អត្ថបទខូច: ${initialScan.textBrokenCount} • សំឡេងខ្វះ: ${initialScan.voiceBrokenCount})`,
    buildRepairStats({
      repairedCount: 0,
      remainingBroken: scopedInitialTotal,
    })
  );

  let textFixed = 0;
  let recoveredAudioCount = 0;
  let quotaExhausted = false;
  let quotaErrorMessage = null;
  const repairFailureReasons = new Map();

  // ── PHASE A: Re-translate ONLY TEXT-BROKEN segments (skipped completely in voice-only mode) ──
  const epGenre = resolveRepairEffectiveGenre(targetEp, seriesMeta);
  const repairSeriesGlossary = buildRepairSeriesGlossary(seriesMeta, targetEp);
  if (repairText && textTargetIndices.length > 0) {
    // Deterministic 0ms pass: auto-align standalone Khmer acknowledgment mismatches
    // (e.g. "ចាស។" <-> "បាទ។" when a speaker's verified voice gender is male vs female)
    // before spending Gemini calls on batches.
    const remainingAiTargetIndices = [];
    let deterministicFixedCount = 0;
    for (const segIdx of textTargetIndices) {
      const origSeg = workingSegments[segIdx];
      if (!origSeg) continue;
      const prevKhmer = getSegmentKhmerText(origSeg);
      const sourceText = getSegmentChineseText(origSeg) || String(origSeg.spokenAudioText || '').trim();
      const priorAudio = findVerifiedPriorAudioText(origSeg, epDirInfo.audioDir, baseUploadsDir, sourceText);
      if (priorAudio) {
        const restoredSeg = {
          ...origSeg,
          textKh: priorAudio.text,
          khmerTranslatedText: priorAudio.text,
          khmerText: priorAudio.text,
          khmer: priorAudio.text,
          textStatus: 'retranslated',
          translationStatus: 'translated',
          reviewNeeded: false,
          audioPath: priorAudio.audioPath,
          audioFile: path.basename(priorAudio.audioPath),
          ttsStatus: 'ready',
          audioGenerated: true,
          audioOutdated: false,
          textHash: priorAudio.meta.textHash,
          ...(priorAudio.meta.audioSignature ? { audioSignature: priorAudio.meta.audioSignature } : {}),
          ...(priorAudio.meta.actualVoiceId ? { actualVoiceId: priorAudio.meta.actualVoiceId } : {}),
        };
        clearRepairedSegmentErrors(restoredSeg);
        delete restoredSeg.audioFileMissing;
        workingSegments[segIdx] = restoredSeg;
        repairFailureReasons.delete(String(origSeg.id ?? segIdx + 1));
        textFixed += 1;
        recoveredAudioCount += 1;
        continue;
      }

      const candidateSeg = { ...origSeg };
      if (alignAcknowledgmentGenderToSegment(candidateSeg) && !isSegmentTextBroken(candidateSeg)) {
        const nextKhmer = getSegmentKhmerText(candidateSeg);
        workingSegments[segIdx] = applyRepairedTextSegmentState(candidateSeg, {
          isTextOnlyRepair,
          textActuallyChanged: nextKhmer !== prevKhmer,
        });
        textFixed += 1;
        deterministicFixedCount += 1;
        continue;
      }
      remainingAiTargetIndices.push(segIdx);
    }

    if (deterministicFixedCount > 0) {
      await withSeriesMetadataLock(
        seriesId,
        () =>
          updateEpisodeMetadataAsync(
            seriesId,
            episodeId,
            (ep) => {
              if (!ep || !ep.scriptData) return false;
              ep.scriptData.segments = workingSegments;
              ep.scriptData.hasScript = workingSegments.length > 0;
              ep.scriptData.totalSegments = workingSegments.length;
              ep.scriptData.updatedAt = Date.now();
              ep.audioOutdated = true;
              ep.lastModified = Date.now();
              return true;
            },
            { projectsDir, skipDiskHydration: true, skipNormalize: true }
          ),
        { projectsDir }
      );
    }

    const brokenIndices = remainingAiTargetIndices;
    const totalBatches = Math.ceil(brokenIndices.length / REPAIR_BATCH_SIZE);
    const needAiClient = brokenIndices.some((segIdx) => {
      const seg = workingSegments[segIdx];
      return Boolean(getSegmentChineseText(seg) || String(seg?.spokenAudioText || '').trim());
    });

    const transientKey = deps.transientApiKey || null;
    const { aiClient, activeProvider, primaryModel } = resolveRepairAiClient({
      needAiClient,
      deps,
      cfg,
      seriesMeta,
      transientKey,
    });

    for (let b = 0; b < totalBatches; b++) {
      if (abortSignal?.aborted) {
        throw createAbortError();
      }

      const sliceIndices = brokenIndices.slice(b * REPAIR_BATCH_SIZE, (b + 1) * REPAIR_BATCH_SIZE);
      const inputLines = [];
      const indexBySegId = new Map();

      for (const segIdx of sliceIndices) {
        const seg = workingSegments[segIdx];
        if (!seg) continue;
        const segId = seg.id !== undefined && seg.id !== null ? seg.id : segIdx + 1;
        const chineseText = getSegmentChineseText(seg);
        const spokenContext = String(seg.spokenAudioText || '').trim();
        const sourceToTranslate = chineseText || spokenContext;
        if (!sourceToTranslate) {
          repairFailureReasons.set(String(segId), 'missing_source_text_and_trusted_audio_provenance');
          continue;
        }

        const nextSeg = workingSegments[segIdx + 1] || null;
        const timedSpan = Number(seg.endSec) > Number(seg.startSec)
          ? Number(seg.endSec) - Number(seg.startSec)
          : 0;
        const rawDur = timedSpan > 0
          ? timedSpan
          : (typeof seg.duration === 'number' && seg.duration > 0 ? seg.duration : 1.5);
        const slotUntilNext = (nextSeg && typeof nextSeg.startSec === 'number' && nextSeg.startSec > Number(seg.startSec || 0))
          ? Number(nextSeg.startSec) - Number(seg.startSec || 0)
          : rawDur;
        const reliableSpeechDur =
          Number.isFinite(seg.speechDuration) && seg.speechDuration > 0 ? seg.speechDuration : null;
        const effectiveDur = Number(Math.min(rawDur, slotUntilNext, reliableSpeechDur || rawDur).toFixed(3));
        const budget = computeDialogueBudget(effectiveDur);

        const prevChinese = segIdx > 0 ? getSegmentChineseText(workingSegments[segIdx - 1]) : '';
        const nextChinese =
          segIdx + 1 < workingSegments.length ? getSegmentChineseText(workingSegments[segIdx + 1]) : '';

        const verifiedGender = verifiedDialogueGender(seg);
        const existingKhmer = getSegmentKhmerText(seg);
        let initialRejectionMeta = {};
        if (existingKhmer) {
          const existingQuality = validateKhmerTranslationQuality(existingKhmer, sourceToTranslate, seg);
          if (!existingQuality.valid) {
            initialRejectionMeta = {
              previousRejectedText: existingKhmer,
              rejectionReason: `${existingQuality.code || 'TEXT_BROKEN'}: ${existingQuality.reason || existingQuality.code || 'TEXT_BROKEN'}`,
            };
          }
        }
        indexBySegId.set(String(segId), segIdx);
        inputLines.push({
          id: segId,
          sourceChineseToTranslate: sourceToTranslate,
          ...(prevChinese ? { prevContext: prevChinese } : {}),
          ...(nextChinese ? { nextContext: nextChinese } : {}),
          ...initialRejectionMeta,
          speaker: seg.speaker || seg.speakerName || 'តួអង្គ',
          ...(verifiedGender ? { speakerGender: verifiedGender } : {}),
          durationSec: budget.durationSec,
          slotSec: budget.slotSec,
          maxKhmerChars: budget.maxKhmerChars,
          hardMaxKhmerChars: budget.maxKhmerChars,
        });
      }

      if (inputLines.length === 0) continue;

      const pct = isTextOnlyRepair
        ? 25 + Math.round(((b + 0.5) / totalBatches) * 45)
        : 10 + Math.round(((b + 0.5) / totalBatches) * 45);
      reportProgress(
        pct,
        'repair_translate',
        isTextOnlyRepair
          ? `កំពុងជួសជុលឃ្លាខូច (${textFixed}/${brokenIndices.length} ឃ្លា · Batch ${b + 1}/${totalBatches})...`
          : `✨ កំពុងបកប្រែឃ្លាខូច Batch ${b + 1}/${totalBatches} (${inputLines.length} ឃ្លា)...`,
        buildRepairStats({
          repairedCount: textFixed,
          remainingBroken: Math.max(0, scopedInitialTotal - textFixed),
          textFixedCount: textFixed,
          remainingTextBroken: Math.max(0, brokenIndices.length - textFixed),
        })
      );

      let parsedItems = null;
      try {
        if (typeof deps.translateBatchFn === 'function') {
          parsedItems = await deps.translateBatchFn(inputLines, { batchIndex: b, totalBatches, signal: abortSignal });
        } else {
          // Shared Step 1 translation path for ALL repair scopes & ALL providers (Muse4AI / Gemini / OpenAI).
          // Sends full timeline context (±5 neighbors, cast, glossary, genre) and copies only verified targets back by stable cue ID.
          const targetIndices = inputLines.map((line) => indexBySegId.get(String(line.id)));
          const reconciledSegments = workingSegments.map((seg, i) => ({
            ...seg,
            sourceCueId: seg.sourceCueId || `repair_${i}`,
            originalChineseText: getSegmentChineseText(seg) || String(seg.spokenAudioText || '').trim(),
          }));
          console.log(`[Dialogue] provider=${activeProvider} mode=repair_batch batch=${b + 1}/${totalBatches} targets=${targetIndices.length}`);
          const { scriptSegments } = await generateModeSpecificScript({
            mode: GENERATION_MODES.MODE_A_DIALOGUE,
            generationMode: GENERATION_MODES.FAST_OCR,
            reconciledSegments,
            targetIndices,
            force: true,
            useTranslationCache: false,
            aiClient,
            modelName: primaryModel,
            signal: abortSignal,
            genre: epGenre,
            userDirection: targetEp.scriptData.customPrompt || seriesMeta?.customPrompt,
            seriesGlossary: repairSeriesGlossary,
            castRegistry: targetEp.scriptData.castRegistry || targetEp.scriptData.speakerRegistry || targetEp.speakerRegistry,
            ...(deps.fallbackModels ? { fallbackModels: deps.fallbackModels } : {}),
            ...(deps.timeoutMs ? { batchTimeoutMs: deps.timeoutMs, rescueTimeoutMs: deps.timeoutMs } : {}),
          });
          parsedItems = targetIndices.map((idx, i) => {
            const result = scriptSegments[idx];
            if (result?.sourceCueId !== reconciledSegments[idx].sourceCueId) {
              throw new Error('Step 1 repair cue mapping mismatch');
            }
            return {
              id: inputLines[i].id,
              khmerText: result.keepOriginal ? '' : (result.khmerTranslatedText || ''),
              keepOriginal: Boolean(result.keepOriginal),
              skipTts: Boolean(result.skipTts),
              translationIssues: Array.isArray(result.translationIssues) ? result.translationIssues : [],
              reviewNeeded: Boolean(result.reviewNeeded),
            };
          });
        }
      } catch (batchErr) {
        if (batchErr?.name === 'AbortError' || abortSignal?.aborted) {
          throw createAbortError();
        }
        if (isQuotaOrRateLimitError(batchErr) || batchErr?.status === 429 || batchErr?.status === 503) {
          quotaExhausted = true;
          quotaErrorMessage = batchErr.message || '429 Quota exceeded';
          console.warn(
            `[RepairBroken] ⚠️ Quota exhausted at batch ${b + 1}/${totalBatches} for ${seriesId}/${episodeId}: ${quotaErrorMessage}`
          );
          break;
        }
        console.warn(
          `[RepairBroken] ⚠️ Batch ${b + 1}/${totalBatches} failed for ${seriesId}/${episodeId}:`,
          batchErr.message
        );
        for (const line of inputLines) {
          repairFailureReasons.set(String(line.id), `translation_failed: ${batchErr.message || 'unknown error'}`);
        }
        continue;
      }

      let batchFixedCount = 0;
      const resolvedSegIndices = new Set();
      const rejectionBySegId = new Map();
      const rejectedTextBySegId = new Map();
      const applyParsedRepairItems = (parsedPayload, expectedLines = inputLines) => {
        const matched = resolveRepairBatchMatches(parsedPayload, expectedLines);
        for (let i = 0; i < expectedLines.length; i++) {
          const item = matched[i];
          const line = expectedLines[i];
          if (!item || !line) continue;

          const targetIdx = indexBySegId.get(String(line.id));
          if (targetIdx === undefined || resolvedSegIndices.has(targetIdx)) continue;

          const origSeg = workingSegments[targetIdx];
          const origChinese = getSegmentChineseText(origSeg);
          const verifyCue = buildDialogueCue(workingSegments, targetIdx, line.durationSec, {}, repairSeriesGlossary);

          if (item.keepOriginal || item.skipTts || verifyDialogue(verifyCue, '', { genre: epGenre }).keepOriginal) {
            workingSegments[targetIdx] = {
              ...origSeg,
              textKh: '',
              khmerTranslatedText: '',
              khmerText: '',
              khmer: '',
              skipTts: true,
              keepOriginal: true,
              translationStatus: 'skipped_non_speech',
              ttsStatus: 'skipped_non_speech',
              translationPromptVersion: DIALOGUE_PROMPT_VERSION,
              reviewNeeded: false,
            };
            clearRepairedSegmentErrors(workingSegments[targetIdx]);
            repairFailureReasons.delete(String(line.id));
            resolvedSegIndices.add(targetIdx);
            batchFixedCount += 1;
            textFixed += 1;
            continue;
          }

          const rawKhmer =
            item.khmerText ||
            item.khmerTranslatedText ||
            item.khmer ||
            item.translatedKhmer ||
            item.text ||
            item.khmer_text ||
            item.translation ||
            '';
          if (!rawKhmer) {
            repairFailureReasons.set(String(line.id), 'translation_returned_empty_text');
            continue;
          }

          const cleanKhmer = sanitizeKhmerDialogue(String(rawKhmer).trim(), origChinese);
          const candidateSeg = {
            ...origSeg,
            textKh: cleanKhmer,
            khmerTranslatedText: cleanKhmer,
            khmerText: cleanKhmer,
            khmer: cleanKhmer,
          };

          // Re-verify using shared dialogueVerifier + broken scanner.
          const verified = verifyDialogue(verifyCue, cleanKhmer, { genre: epGenre });
          const brokenText = isSegmentTextBroken(candidateSeg);
          const hardVerifierFail = isHardRepairVerifierFailure(verified);
          if (brokenText || hardVerifierFail) {
            const qRes = brokenText
              ? validateKhmerTranslationQuality(cleanKhmer, origChinese, candidateSeg)
              : { valid: false, code: verified.issues[0] || 'VERIFIER_REJECTED', reason: verified.reason };
            const reasonText = qRes?.reason || verified.reason || qRes?.code || 'TEXT_BROKEN';
            const fullReason = `${qRes?.code || verified.issues[0] || 'TEXT_BROKEN'}: ${reasonText}`;
            const segKey = String(line.id);
            rejectionBySegId.set(segKey, fullReason);
            rejectedTextBySegId.set(segKey, cleanKhmer);
            repairFailureReasons.set(segKey, fullReason);
            console.warn(
              `[RepairBroken] ⚠️ Rejected candidate for ${seriesId}/${episodeId} seg #${line.id} (${qRes?.code || verified.issues[0] || 'TEXT_BROKEN'}): "${cleanKhmer.slice(0, 80)}" — ${reasonText}`
            );
            continue;
          }

          const prevKhmer = getSegmentKhmerText(origSeg);
          const textActuallyChanged = cleanKhmer !== prevKhmer;
          const nextState = applyRepairedTextSegmentState(candidateSeg, {
            isTextOnlyRepair,
            textActuallyChanged,
          });
          nextState.translationPromptVersion = DIALOGUE_PROMPT_VERSION;
          if (!verified.ok) {
            nextState.reviewNeeded = true;
            nextState.translationWarning = verified.issues[0] || 'VERIFIER_ADVISORY';
            nextState.translationIssues = verified.reasons;
          } else {
            delete nextState.translationIssues;
          }
          workingSegments[targetIdx] = nextState;
          repairFailureReasons.delete(String(line.id));
          resolvedSegIndices.add(targetIdx);
          batchFixedCount += 1;
          textFixed += 1;
        }
      };

      applyParsedRepairItems(parsedItems, inputLines);

      const enrichLineWithLatestRejection = (line) => {
        const segKey = String(line.id);
        const latestReason = rejectionBySegId.get(segKey) || line.rejectionReason || null;
        const latestRejectedText = rejectedTextBySegId.get(segKey) || line.previousRejectedText || null;
        return {
          ...line,
          ...(latestReason ? { rejectionReason: latestReason } : {}),
          ...(latestRejectedText ? { previousRejectedText: latestRejectedText } : {}),
        };
      };

      // Optional in-job retry strictly for injected translateBatchFn tests; real AI calls already run Stage 6's shared reject+repair once pass.
      const allowRetryPass = typeof deps.translateBatchFn === 'function' && deps.enableInJobRetry === true;
      if (allowRetryPass && !quotaExhausted) {
        const retryLines = inputLines
          .filter((line) => {
            const idx = indexBySegId.get(String(line.id));
            return idx !== undefined && !resolvedSegIndices.has(idx);
          })
          .map(enrichLineWithLatestRejection);
        if (retryLines.length > 0) {
          const RETRY_SLICE_SIZE = 10;
          for (let rs = 0; rs < retryLines.length; rs += RETRY_SLICE_SIZE) {
            if (abortSignal?.aborted) {
              throw createAbortError();
            }
            if (quotaExhausted) break;
            const retrySlice = retryLines.slice(rs, rs + RETRY_SLICE_SIZE);
            try {
              const retryParsed = await deps.translateBatchFn(retrySlice, {
                batchIndex: b,
                totalBatches,
                isRetry: true,
                signal: abortSignal,
              });
              applyParsedRepairItems(retryParsed, retrySlice);
            } catch (retryErr) {
              if (retryErr?.name === 'AbortError' || abortSignal?.aborted) {
                throw createAbortError();
              }
              if (isQuotaOrRateLimitError(retryErr) || retryErr?.status === 429 || retryErr?.status === 503) {
                quotaExhausted = true;
                quotaErrorMessage = retryErr.message || '429 Quota exceeded';
              }
            }
          }

          const stillUnresolved = inputLines
            .filter((line) => {
              const idx = indexBySegId.get(String(line.id));
              return idx !== undefined && !resolvedSegIndices.has(idx);
            })
            .map(enrichLineWithLatestRejection);
          if (stillUnresolved.length > 0 && !quotaExhausted) {
            const singleTargets = stillUnresolved.slice(0, 15);
            for (const singleLine of singleTargets) {
              if (abortSignal?.aborted) {
                throw createAbortError();
              }
              if (quotaExhausted) break;
              const targetIdx = indexBySegId.get(String(singleLine.id));
              const attemptLine = enrichLineWithLatestRejection(singleLine);
              try {
                const singleParsed = await deps.translateBatchFn([attemptLine], {
                  batchIndex: b,
                  totalBatches,
                  isRetry: true,
                  isSingleLine: true,
                  singleAttempt: 0,
                  signal: abortSignal,
                });
                applyParsedRepairItems(singleParsed, [attemptLine]);
                if (targetIdx !== undefined && resolvedSegIndices.has(targetIdx)) {
                  continue;
                }
              } catch (singleErr) {
                if (singleErr?.name === 'AbortError' || abortSignal?.aborted) {
                  throw createAbortError();
                }
                if (isQuotaOrRateLimitError(singleErr) || singleErr?.status === 429 || singleErr?.status === 503) {
                  quotaExhausted = true;
                  quotaErrorMessage = singleErr.message || '429 Quota exceeded';
                  break;
                }
              }
            }
          }
        }
      }

      // Persist each repaired batch atomically so progress survives mid-job quota exhaustion
      if (batchFixedCount > 0) {
        reportProgress(
          isTextOnlyRepair ? 30 + Math.round(((b + 1) / totalBatches) * 45) : 15 + Math.round(((b + 1) / totalBatches) * 40),
          'repair_translate',
          `ជួសជុលរួច: ${textFixed}/${brokenIndices.length} ឃ្លា • រក្សាឃ្លាល្អដដែល`,
          buildRepairStats({
            repairedCount: textFixed,
            remainingBroken: Math.max(0, scopedInitialTotal - textFixed),
            textFixedCount: textFixed,
            remainingTextBroken: Math.max(0, brokenIndices.length - textFixed),
          })
        );
        await withSeriesMetadataLock(
          seriesId,
          () =>
            updateEpisodeMetadataAsync(
              seriesId,
              episodeId,
              (ep) => {
                if (!ep || !ep.scriptData) return false;
                const changedByKey = new Map();
                workingSegments.forEach((seg, idx) => {
                  const key = getRepairSegKey(seg, idx);
                  if (initialSegSnapshots.get(key) !== JSON.stringify(seg)) {
                    changedByKey.set(key, seg);
                  }
                });
                const freshSegs = Array.isArray(ep.scriptData.segments) ? ep.scriptData.segments : [];
                const mergedSegs = freshSegs
                  .filter((s, idx) => !droppedSegKeys.has(getRepairSegKey(s, idx)))
                  .map((s, idx) => changedByKey.get(getRepairSegKey(s, idx)) || s);
                ep.scriptData.segments = mergedSegs;
                ep.scriptData.hasScript = mergedSegs.length > 0;
                ep.scriptData.totalSegments = mergedSegs.length;
                ep.scriptData.updatedAt = Date.now();
                ep.audioOutdated = true;
                ep.lastModified = Date.now();
                return true;
              },
              { projectsDir, skipDiskHydration: true, skipNormalize: true }
            ),
          { projectsDir }
        );
      }
    }
  }

  if (abortSignal?.aborted) {
    throw createAbortError();
  }

  // ── PHASE B: Generate Edge-TTS voice ONLY when repairVoice is enabled and skipTts is false ──
  const postTextScan = scanEpisodeBrokenSegments(
    { id: episodeId, scriptData: { segments: workingSegments } },
    { checkAudioFileFn }
  );

  if (isTextOnlyRepair) {
    const remainingTextAfter = postTextScan.textBrokenIndices.filter((idx) => !isManualProtectedSegment(workingSegments[idx])).length;
    reportProgress(
      82,
      'repair_validate',
      `ផ្ទៀងផ្ទាត់ឃ្លាដែលបានកែ: ${textFixed}/${scopedInitialTotal} ឃ្លា (នៅសល់ ${remainingTextAfter} ឃ្លា)`,
      buildRepairStats({
        repairedCount: textFixed,
        remainingBroken: remainingTextAfter,
        textFixedCount: textFixed,
        remainingTextBroken: remainingTextAfter,
        remainingVoiceBroken: postTextScan.voiceBrokenCount,
      })
    );
  }

  let voiceFixed = 0;
  if (repairVoice && !skipTts && postTextScan.voiceBrokenIndices.length > 0) {
    reportProgress(
      isVoiceOnlyRepair ? 25 : 62,
      'repair_tts',
      `🎙️ កំពុងបង្កើតសំឡេងខ្មែរ AI សម្រាប់ ${postTextScan.voiceBrokenIndices.length} ឃ្លាដែលខ្វះ/ទើបកែរួច...`,
      buildRepairStats({
        repairedCount: textFixed,
        remainingBroken: postTextScan.voiceBrokenIndices.length,
        textFixedCount: textFixed,
        voiceFixedCount: 0,
        remainingTextBroken: postTextScan.textBrokenCount,
        remainingVoiceBroken: postTextScan.voiceBrokenIndices.length,
      })
    );

    const voiceSubset = postTextScan.voiceBrokenIndices.map((idx) => workingSegments[idx]);
    const speakerMap = buildSpeakerMap(targetEp, seriesMeta);
    const batchTtsFn = deps.generateBatchTtsFn || generateBatchSegmentsAudio;

    const totalVoiceTarget = postTextScan.voiceBrokenIndices.length;
    const progressPollTimer = setInterval(() => {
      try {
        const p = getTtsJobProgress(seriesId, episodeId);
        if (p && !p.aborted && p.total > 0) {
          const doneNow = Math.min(totalVoiceTarget, Number(p.completed || 0));
          const subPct = Math.min(100, Math.round((doneNow / Math.max(1, totalVoiceTarget)) * 100));
          const jobPct = 62 + Math.round((subPct / 100) * 24);
          reportProgress(
            jobPct,
            'repair_tts',
            `🎙️ កំពុងបង្កើតសំឡេងខ្មែរ AI: ${doneNow}/${totalVoiceTarget} ឃ្លា (${subPct}%)...`
          );
        }
      } catch (_) {}
    }, 2000);
    progressPollTimer.unref?.();

    let voicedSubset;
    try {
      voicedSubset = await batchTtsFn(voiceSubset, epDirInfo.audioDir, {
        concurrency: getConfiguredTtsConcurrency(),
        seriesId,
        episodeId,
        speakerMap,
        signal: abortSignal,
        ...(deps.generateSingleTtsFn ? { generateSingleFn: deps.generateSingleTtsFn } : {}),
      });
    } finally {
      clearInterval(progressPollTimer);
    }

    if (abortSignal?.aborted) {
      throw createAbortError();
    }

    const failedPositions = [];
    for (let k = 0; k < postTextScan.voiceBrokenIndices.length; k++) {
      const targetIdx = postTextScan.voiceBrokenIndices[k];
      const voicedSeg = voicedSubset[k];
      if (!voicedSeg) {
        failedPositions.push(k);
        continue;
      }
      const merged = {
        ...workingSegments[targetIdx],
        ...voicedSeg,
      };
      if (merged.audioUrl && !merged.error && merged.ttsStatus !== 'error') {
        delete merged.audioFileMissing;
        merged.audioOutdated = false;
        merged._failed = false;
        merged.error = null;
        voiceFixed += 1;
      } else {
        failedPositions.push(k);
      }
      workingSegments[targetIdx] = merged;
    }

    // Automatic single retry pass for any transient Edge TTS failures (1006 / timeout)
    // so one click completes 100% instead of stopping at partial (e.g. 125/133).
    if (failedPositions.length > 0 && failedPositions.length < totalVoiceTarget && !abortSignal?.aborted) {
      reportProgress(
        86,
        'repair_tts',
        `🔄 កំពុងព្យាយាមបង្កើតសំឡេងឡើងវិញ ${failedPositions.length} ឃ្លាដែលបរាជ័យបណ្ដោះអាសន្ន...`
      );
      const retrySubset = failedPositions.map((k) => {
        const targetIdx = postTextScan.voiceBrokenIndices[k];
        return { ...workingSegments[targetIdx], error: null, _failed: false };
      });
      const retried = await batchTtsFn(retrySubset, epDirInfo.audioDir, {
        concurrency: 2,
        seriesId,
        episodeId,
        speakerMap,
        signal: abortSignal,
        ...(deps.generateSingleTtsFn ? { generateSingleFn: deps.generateSingleTtsFn } : {}),
      });
      if (abortSignal?.aborted) {
        throw createAbortError();
      }
      for (let r = 0; r < failedPositions.length; r++) {
        const targetIdx = postTextScan.voiceBrokenIndices[failedPositions[r]];
        const retriedSeg = retried[r];
        if (!retriedSeg) continue;
        const merged = {
          ...workingSegments[targetIdx],
          ...retriedSeg,
        };
        if (merged.audioUrl && !merged.error && merged.ttsStatus !== 'error') {
          delete merged.audioFileMissing;
          merged.audioOutdated = false;
          merged._failed = false;
          merged.error = null;
          voiceFixed += 1;
        }
        workingSegments[targetIdx] = merged;
      }
    }
  }

  // Rebuild master narration if any segment audio was newly synthesized
  const safeEpId = epDirInfo.cleanEpisode || cleanRepairEpisode;
  const safeSeriesId = epDirInfo.cleanSeries || cleanRepairSeries;
  const narrationFilename = `${safeEpId}_narration_khmer.mp3`;
  const fullAudioPath = path.join(epDirInfo.audioDir, narrationFilename);
  const relAudioUrl = `/uploads/projects/${safeSeriesId}/episodes/${safeEpId}/audio/${narrationFilename}`;
  let narrationSynced = fs.existsSync(fullAudioPath);

  if (repairVoice && !skipTts && voiceFixed > 0) {
    reportProgress(88, 'repair_sync', '🎧 កំពុងផ្គុំ Master Narration ឡើងវិញ...');
    const syncSegments = workingSegments
      .filter((s) => s && s.audioPath && s.ttsStatus !== 'empty_text' && fs.existsSync(s.audioPath))
      .map((s, idx) => ({
        ...s,
        audioPath: s.audioPath,
        startSec:
          typeof s.audioStartSec === 'number' && !Number.isNaN(s.audioStartSec)
            ? s.audioStartSec
            : typeof s.startSec === 'number' && !Number.isNaN(s.startSec)
              ? s.startSec
              : parseTimeToSec(s.start, idx * 4),
      }));

    if (syncSegments.length > 0) {
      const syncFn = deps.syncNarrationFn || createSynchronizedNarrationAudio;
      try {
        await syncFn(syncSegments, fullAudioPath);
        narrationSynced = fs.existsSync(fullAudioPath);
      } catch (syncErr) {
        console.warn(`[RepairBroken] ⚠️ Master narration sync warning for ${episodeId}:`, syncErr.message);
      }
    }
  }

  // Final stored-segment verification
  const finalScan = scanEpisodeBrokenSegments(
    { id: episodeId, scriptData: { segments: workingSegments } },
    { checkAudioFileFn }
  );
  const finalRemainingTextCount = finalScan.textBrokenIndices.filter(
    (idx) => !isManualProtectedSegment(workingSegments[idx])
  ).length;
  const unresolvedIndices = new Set();
  if (repairText) {
    for (const idx of finalScan.textBrokenIndices) {
      if (!isManualProtectedSegment(workingSegments[idx])) unresolvedIndices.add(idx);
    }
  }
  if (repairVoice) {
    for (const idx of finalScan.voiceBrokenIndices) unresolvedIndices.add(idx);
  }
  const unresolvedSegments = [...unresolvedIndices].map((idx) => {
    const segment = workingSegments[idx] || {};
    const id = segment.id !== undefined && segment.id !== null ? segment.id : idx + 1;
    const textBroken = finalScan.textBrokenIndices.includes(idx);
    const sourceText = getSegmentChineseText(segment) || String(segment.spokenAudioText || '').trim();
    const reason = repairFailureReasons.get(String(id)) ||
      (textBroken
        ? (sourceText ? 'translation_not_repaired' : 'missing_source_text_and_trusted_audio_provenance')
        : (segment.ttsError || segment.error || `audio_not_ready (ttsStatus=${segment.ttsStatus || segment.status || 'unknown'})`));
    return { id, reason };
  });

  const fixedCount = isTextOnlyRepair
    ? textFixed
    : isVoiceOnlyRepair
      ? voiceFixed
      : Math.max(0, rawInitialScan.totalBrokenCount - finalScan.totalBrokenCount);
  const remainingCount = isTextOnlyRepair
    ? finalRemainingTextCount
    : isVoiceOnlyRepair
      ? finalScan.voiceBrokenCount
      : finalScan.totalBrokenCount;

  const finalRepairStats = buildRepairStats({
    repairedCount: fixedCount,
    remainingBroken: remainingCount,
    textFixedCount: textFixed,
    voiceFixedCount: voiceFixed,
    remainingTextBroken: finalRemainingTextCount,
    remainingVoiceBroken: finalScan.voiceBrokenCount,
  });

  reportProgress(
    92,
    'repair_save',
    isTextOnlyRepair
      ? `រក្សាទុកឃ្លាដែលបានកែ (${fixedCount}/${scopedInitialTotal} ឃ្លា) • រក្សាឃ្លាល្អដដែល`
      : `រក្សាទុកលទ្ធផលជួសជុល (${fixedCount}/${scopedInitialTotal} ឃ្លា)...`,
    finalRepairStats
  );

  const hasRepairChangesToPersist =
    droppedJunkCount > 0 || textFixed > 0 || voiceFixed > 0 || narrationSynced || finalScan.totalBrokenCount === 0;
  if (hasRepairChangesToPersist) {
    await withSeriesMetadataLock(
      seriesId,
      () =>
        updateEpisodeMetadataAsync(
          seriesId,
          episodeId,
          (ep) => {
            if (!ep || !ep.scriptData) return false;
            const changedByKey = new Map();
            workingSegments.forEach((seg, idx) => {
              const key = getRepairSegKey(seg, idx);
              if (initialSegSnapshots.get(key) !== JSON.stringify(seg)) {
                changedByKey.set(key, seg);
              }
            });
            const freshSegs = Array.isArray(ep.scriptData.segments) ? ep.scriptData.segments : [];
            const mergedSegs = freshSegs
              .filter((s, idx) => !droppedSegKeys.has(getRepairSegKey(s, idx)))
              .map((s, idx) => changedByKey.get(getRepairSegKey(s, idx)) || s);
            ep.scriptData.segments = mergedSegs;
            ep.scriptData.hasScript = mergedSegs.length > 0;
            ep.scriptData.totalSegments = mergedSegs.length;
            ep.scriptData.updatedAt = Date.now();
            ep.lastModified = Date.now();

            if (isTextOnlyRepair) {
              if (textFixed > recoveredAudioCount) {
                ep.audioOutdated = true;
              } else if (recoveredAudioCount > 0 && finalScan.totalBrokenCount === 0) {
                ep.audioOutdated = false;
              }
            } else {
              if (narrationSynced && (voiceFixed > 0 || finalScan.totalBrokenCount === 0)) {
                ep.hasAudio = true;
                ep.fullAudioUrl = relAudioUrl;
                ep.fullAudioPath = fullAudioPath;
              }
              if (finalScan.totalBrokenCount === 0 && workingSegments.length > 0) {
                ep.audioGenerated = true;
                ep.hasAudio = true;
                ep.audioOutdated = false;
              } else if (finalScan.voiceBrokenCount > 0) {
                ep.audioOutdated = true;
              }
            }
            return true;
          },
          { projectsDir, skipDiskHydration: true, skipNormalize: true }
        ),
      { projectsDir }
    );
  }

  if (remainingCount > 0) {
    const message = quotaExhausted
      ? `កែបាន ${fixedCount} • នៅសល់ ${remainingCount} (quota) — ចុចម្ដងទៀតដើម្បីបន្ត`
      : `កែបាន ${fixedCount} • នៅសល់ ${remainingCount} — ចុចម្ដងទៀតដើម្បីបន្ត`;

    return {
      success: true,
      status: 'partial',
      episodeId,
      repairScope,
      repairStats: finalRepairStats,
      fixedCount,
      remainingCount,
      textFixed,
      voiceFixed,
      ...(droppedJunkCount > 0 ? { droppedJunkCount } : {}),
      remainingTextBroken: finalRemainingTextCount,
      remainingVoiceBroken: finalScan.voiceBrokenCount,
      remainingBroken: remainingCount,
      unresolvedSegments,
      reason: quotaExhausted ? 'quota' : 'incomplete',
      ...(quotaErrorMessage ? { quotaError: quotaErrorMessage } : {}),
      message,
    };
  }

  return {
    success: true,
    status: 'completed',
    episodeId,
    repairScope,
    repairStats: finalRepairStats,
    fixedCount,
    remainingCount: 0,
    textFixed,
    voiceFixed,
    ...(droppedJunkCount > 0 ? { droppedJunkCount } : {}),
    remainingTextBroken: finalRemainingTextCount,
    remainingVoiceBroken: finalScan.voiceBrokenCount,
    remainingBroken: 0,
    unresolvedSegments,
    message: isTextOnlyRepair
      ? `✅ ជួសជុលអត្ថបទខូចរួចរាល់ ${fixedCount}/${scopedInitialTotal} ឃ្លា!`
      : isVoiceOnlyRepair
        ? `✅ ជួសជុលសំឡេងរួចរាល់ ${fixedCount}/${scopedInitialTotal} ឃ្លា!`
        : `✅ ជួសជុលឃ្លាខូច & Generate សំឡេងរួចរាល់ 100% (${fixedCount} ឃ្លា)!`,
  };
}

module.exports = {
  REPAIR_BATCH_SIZE,
  buildDiskAudioChecker,
  runRepairBrokenSegmentsJob,
};
