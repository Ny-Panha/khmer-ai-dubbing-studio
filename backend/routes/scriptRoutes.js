const express = require("express");
const { validateKhmerAcknowledgment } = require("../utils/translationQuality");
const fs = require("fs");
const path = require("path");
const { isSegmentSkipTts, getSegmentKhmerText } = require("../models/segmentModel");
const { uploadsDir, getFileSha256, resolveMediaFile, sanitizeProjectName, sanitizeEpisodeId } = require("../utils/pathUtils");
const {
  extractAllGeminiKeys,
  createSmartGenAIClient,
  isAuthOrInvalidKeyError,
  isQuotaOrRateLimitError,
  isModelOverloadOrUnavailable,
} = require("../services/geminiKeyManager");
const {
  extractAllOpenAIKeys,
  createSmartOpenAIClient,
  resolveOpenAIPrimaryModel,
} = require("../services/openaiClientService");
const {
  isMuse4AIConfigured,
  createSmartMuse4AIClient,
} = require("../services/muse4aiClientService");
const {
  resolveJobTranslationProvider,
  translationConfigError,
} = require("../services/pipeline/jobWorker");
const { generateModeSpecificScript } = require("../services/pipeline/stages/stage6_generateModeSpecificScript");
const { translateAndValidateKhmer } = require("../services/pipeline/stages/stage7_translateAndValidateKhmer");
const { syncSegmentsWithSpeakerRegistry, isNonRecurringSpeakerRole } = require("../models/speakerRegistry");
const {
  generateStorytellingScript,
  retranslateSingleDialogue,
  retranslateBatchDialogues,
} = require("../services/geminiService");
const { runDubbingPipeline } = require("../services/pipeline");
const { productionJobQueue } = require("../services/pipeline/productionJobQueue");
const { GENERATION_MODES, createCanonicalSegment } = require("../services/pipeline/pipelineTypes");
const {
  getSeriesMetadata,
  updateSeriesMetadata,
  withSeriesMetadataLock,
} = require("../services/episodeService");
const {
  extractLeadingGenderTag,
  parseSrtContent,
  parseJsonContent,
  splitSrtContentAcrossEpisodes,
} = require("../utils/subtitleParser");
const {
  parseGenderCsvContent,
  isMultiEpisodeGenderCsv,
  splitCsvCuesAcrossEpisodes,
  applyGenderCsvSliceToSegments,
  applySrtSegmentsToExisting,
} = require("../utils/csvSubtitleParser");
const { getVideoMetadata } = require("../services/ffmpegService");
const { deduplicateFastOcrCues } = require("../services/pipeline/stages/stage3_extractChineseSubtitles");
const { applySurgicalPolishToSegment } = require("../services/episode/surgicalPolish");

const router = express.Router();
const normalizePolishText = (text) => String(text ?? "").normalize("NFC").replace(/\s+/g, " ").trim();

/**
 * Generate Script endpoint using @google/genai Multimodal + Proxy 360p
 */
router.post("/generate-script", async (req, res) => {
  if (req.socket) {
    req.socket.setTimeout(0);
    if (typeof req.socket.setKeepAlive === "function") {
      req.socket.setKeepAlive(true, 10000);
    }
  }
  if (typeof res.setTimeout === "function") {
    res.setTimeout(0);
  }
  try {
    const {
      videoPath,
      videoId,
      videoFileName,
      mode: rawMode = "dialogue",
      generationMode: rawGenMode,
      recapStyle = "standard",
      customPrompt = "",
      narratorGender = "male",
      genre = "auto",
      inputText = "",
      modelName,
      translationProvider = "auto",
      apiKey,
      requestId,
      projectId,
      seriesId,
      episodeId,
      seriesGlossary,
      jobId,
      ocrMode = null,
      ocrOnly = false,
      ocrRegion = null,
      ocrZone = null,
      force = false,
      forceRegen = false,
      confirmed = false,
      overwriteEditedClips,
      fillMissing = false,
      autoDeduplicate,
    } = req.body;

    const isConfirmed = Boolean(confirmed === true || confirmed === 'true');
    const isForce = Boolean(force === true || force === 'true' || forceRegen === true || forceRegen === 'true' || isConfirmed);
    const isFillMissing = Boolean(fillMissing === true || fillMissing === 'true');
    const allowOverwriteEditedClips = !isFillMissing && isForce && (
      overwriteEditedClips !== undefined
        ? (overwriteEditedClips === true || overwriteEditedClips === 'true')
        : true
    );
    const isAutoDeduplicate = autoDeduplicate !== undefined
      ? Boolean(autoDeduplicate === true || autoDeduplicate === 'true')
      : isFillMissing;

    const isOcrOnly = Boolean(
      ocrOnly === true ||
      ocrOnly === 'true' ||
      rawGenMode === 'ocr_only' ||
      rawMode === 'ocr_only'
    );
    const generationMode = isOcrOnly
      ? 'ocr_only'
      : (rawGenMode || (rawMode === 'fast_ocr' ? 'fast_ocr' : 'standard'));
    const mode = isOcrOnly
      ? GENERATION_MODES.MODE_A_DIALOGUE
      : (generationMode === 'fast_ocr' ? GENERATION_MODES.FAST_OCR : rawMode);

    const seriesMetaForProvider = seriesId ? getSeriesMetadata(seriesId, { forceDisk: true }) : null;
    const resolvedProvider = resolveJobTranslationProvider(translationProvider, seriesMetaForProvider?.translationProvider);
    const availableKeys = extractAllGeminiKeys(apiKey);
    const providerConfigError = !isOcrOnly && translationConfigError(resolvedProvider, availableKeys);
    if (providerConfigError) {
      return res.status(400).json({ success: false, error: providerConfigError });
    }
    const keyToUse = availableKeys.length > 0 ? availableKeys.join(',') : null;

    const rawVideoRef = videoPath || (videoFileName ? (path.isAbsolute(videoFileName) ? videoFileName : path.join(uploadsDir, videoFileName)) : null) || videoId;
    const resolvedVideoPath = rawVideoRef ? resolveMediaFile(rawVideoRef) : null;
    let promptText = customPrompt || inputText || "";

    // Muse4AI dialogue already receives the structured glossary in Stage 6.
    // Duplicating it in userDirection would make it impossible to filter per batch.
    const usesMuseGlossary = resolvedVideoPath && mode !== GENERATION_MODES.MODE_B_RECAP &&
      resolvedProvider === "muse4ai";
    if (!usesMuseGlossary && seriesGlossary && typeof seriesGlossary === "object") {
      const glossaryParts = [];
      if (Array.isArray(seriesGlossary.characters) && seriesGlossary.characters.length > 0) {
        const charNames = seriesGlossary.characters
          .map((c) => `${c.name || c.id}${c.khmerName ? ` -> "${c.khmerName}"` : ""}${c.gender ? ` (${c.gender})` : ""}`)
          .join(", ");
        glossaryParts.push(`តួអង្គក្នុងរឿង (Character Names): ${charNames}`);
      }
      if (Array.isArray(seriesGlossary.terms) && seriesGlossary.terms.length > 0) {
        const termsList = seriesGlossary.terms
          .map((t) => `${t.term}${t.khmerTerm ? ` -> "${t.khmerTerm}"` : ""}`)
          .join(", ");
        glossaryParts.push(`ពាក្យបច្ចេកទេស/ឋានៈ (Key Terms): ${termsList}`);
      }
      if (Array.isArray(seriesGlossary.relationships) && seriesGlossary.relationships.length > 0) {
        const relList = seriesGlossary.relationships
          .filter((r) => r && (r.from || r.to))
          .map((r) => `${r.from || "?"} -> ${r.to || "?"} (${r.relationshipType || "relation"}: ${r.selfKh || ""}/${r.otherKh || ""})`)
          .join("; ");
        if (relList) {
          glossaryParts.push(`ទំនាក់ទំនង & សព្វនាម (Relationships & Pronouns): ${relList}`);
        }
      }
      if (glossaryParts.length > 0) {
        const glossaryNote = `[SERIES GLOSSARY CONSISTENCY (ភាពស៊ីសង្វាក់គ្នានៃឈ្មោះតួអង្គរវាងភាគ)]:\n${glossaryParts.join("\n")}\nសូមរក្សាឈ្មោះតួអង្គ និងពាក្យខាងលើឲ្យស្របតាមភាគមុនជានិច្ច តែត្រូវបកប្រែឈុតឆាក និងការសន្ទនាជាក់ស្តែងនៃភាគនេះ!`;
        promptText = promptText ? `${glossaryNote}\n\n${promptText}` : glossaryNote;
      }
    }

    console.log(`[Server] 🎬 ទទួលសំណើ Generate Script សម្រាប់ File: ${resolvedVideoPath || "(Text Prompt)"}${episodeId ? ` [Episode: ${episodeId}]` : ""}`);

    let result;
    let fileHash = null;

    if (resolvedVideoPath && fs.existsSync(resolvedVideoPath)) {
      fileHash = await getFileSha256(resolvedVideoPath);
      console.log(`[GenerateScript] Processing video [Mode: ${mode}, Model: ${modelName || "default"}, SHA-256: ${fileHash}]: ${resolvedVideoPath}`);

      const resolvedSeriesSpeakerMap = {};
      if (req.body.seriesSpeakerMap && typeof req.body.seriesSpeakerMap === "object") {
        Object.assign(resolvedSeriesSpeakerMap, req.body.seriesSpeakerMap);
      }
      if (seriesGlossary && typeof seriesGlossary === "object") {
        if (seriesGlossary.seriesSpeakerMap && typeof seriesGlossary.seriesSpeakerMap === "object") {
          Object.assign(resolvedSeriesSpeakerMap, seriesGlossary.seriesSpeakerMap);
        }
        if (Array.isArray(seriesGlossary.characters)) {
          for (const char of seriesGlossary.characters) {
            const key = char.id || char.speakerId || char.name;
            const charName = char.khmerName || char.name || "";
            if (key && !isNonRecurringSpeakerRole(charName, key)) {
              const existing = resolvedSeriesSpeakerMap[key];
              // Never overwrite an explicit manual assignment or user override with an unconfirmed glossary entry
              if (existing && (existing.userOverridden || existing.voiceAssignmentSource === "manual")) {
                continue;
              }
              const charGender = String(char.gender || char.voiceGender || "").toLowerCase();
              const isFemale = charGender === "female" || charGender === "f" || charGender === "ស្រី";
              const isMale = charGender === "male" || charGender === "m" || charGender === "ប្រុស";
              const resolvedGender = isFemale ? "female" : (isMale ? "male" : "unknown");
              const resolvedVoice = char.khmerVoiceId || char.voiceId || (isFemale ? "km-KH-SreymomNeural" : "km-KH-PisethNeural");
              const voiceIsFemale = String(resolvedVoice).toLowerCase().includes("sreymom");
              if (!char.manualCharacterOverridden && ((isFemale && !voiceIsFemale) || (isMale && voiceIsFemale))) {
                continue;
              }
              const isCharManual = Boolean(char.manualCharacterOverridden);
              resolvedSeriesSpeakerMap[key] = {
                speakerId: key,
                speakerName: charName || key,
                voiceGender: resolvedGender,
                gender: resolvedGender,
                speakerGender: resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN"),
                khmerVoiceId: resolvedVoice,
                voiceId: resolvedVoice,
                voiceAssignmentSource: isCharManual ? "manual" : "series_glossary",
                userOverridden: isCharManual,
                manualCharacterOverridden: isCharManual,
              };
            }
          }
        }
      }

      const cleanTargetSeries = seriesId || "series_default";
      const cleanTargetEpisode = episodeId || "ep_1";

      // Concurrency Guard: Mutual exclusion with background job queue
      if (productionJobQueue.hasActiveJobForEpisode(cleanTargetSeries, cleanTargetEpisode)) {
        const activeJob = productionJobQueue.getActiveJobForEpisode(cleanTargetSeries, cleanTargetEpisode);
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_ACTIVE_JOB',
          error: `មិនអាចដំណើរការ Direct Pipeline បានទេ ព្រោះមាន Job កំពុងដំណើរការ (#${activeJob?.jobId || 'active'}) សម្រាប់ ${cleanTargetSeries}/${cleanTargetEpisode}`,
          existingJobId: activeJob?.jobId,
          status: activeJob?.status,
        });
      }

      // Acquire exclusive episode execution lock for direct pipeline and register execution
      const directJobId = jobId || requestId || `direct_${cleanTargetSeries}_${cleanTargetEpisode}_${Date.now()}`;
      const directController = new AbortController();

      productionJobQueue.acquireEpisodeLock(cleanTargetSeries, cleanTargetEpisode, 'direct_pipeline', directJobId, {
        controller: directController,
      });

      const onClientClose = () => {
        if (!res.writableEnded) {
          console.warn(`[GenerateScript] Client disconnected from direct pipeline ${directJobId}, aborting...`);
          directController.abort();
        }
      };
      res.on('close', onClientClose);

      try {
        console.log(`[GenerateScript] 🚀 Running Clean 10-Stage Dubbing Pipeline (Mode: ${mode}, Model: ${modelName || "default"})...`);
        result = await runDubbingPipeline({
          videoPath: resolvedVideoPath,
          mode,
          seriesId: cleanTargetSeries,
          episodeId: cleanTargetEpisode,
          apiKey: keyToUse,
          modelName: modelName || process.env.GEMINI_MODEL,
          translationProvider: resolvedProvider,
          customPrompt: promptText,
          narratorGender,
          seriesGlossary: {
          ...(seriesGlossary && typeof seriesGlossary === "object" ? seriesGlossary : {}),
          seriesSpeakerMap: resolvedSeriesSpeakerMap,
        },
          genre,
          jobId: directJobId,
          ocrMode,
          ocrOnly: isOcrOnly,
          ocrRegion: ocrRegion || ocrZone || null,
          signal: directController.signal,
          force: isForce,
          forceRegen: isForce,
          confirmed: isConfirmed || isForce,
          overwriteEditedClips: allowOverwriteEditedClips,
          fillMissing: isFillMissing,
          autoDeduplicate: isAutoDeduplicate,
        });
      } finally {
        res.off('close', onClientClose);
        productionJobQueue.releaseEpisodeLock(cleanTargetSeries, cleanTargetEpisode, true, directJobId);
      }
    } else if (!rawVideoRef && promptText && promptText.trim()) {
      console.log(`[GenerateScript] Processing text prompt (Mode: ${mode}): ${promptText.slice(0, 50)}...`);
      result = await generateStorytellingScript(promptText.trim(), keyToUse, {
        mode,
        recapStyle,
        customPrompt: promptText,
        narratorGender,
        genre,
        modelName,
      });
    } else {
      console.error(`[Server] ❌ Generate Script Error: File not found for '${rawVideoRef}'.`);
      return res.status(400).json({ success: false, error: `រកមិនឃើញ File វីដេអូ (${rawVideoRef || "គ្មាន File"}) នៅលើ Server ឡើយ។ សូម Upload វីដេអូម្តងទៀត។` });
    }

    res.json({
      success: true,
      videoId: rawVideoRef ? path.basename(rawVideoRef) : null,
      requestId: requestId || null,
      projectId: projectId || null,
      seriesId: seriesId || null,
      episodeId: episodeId || null,
      sha256: fileHash,
      ...result,
      data: {
        ...result,
        videoId: rawVideoRef ? path.basename(rawVideoRef) : null,
        requestId: requestId || null,
        seriesId: seriesId || null,
        episodeId: episodeId || null,
        sha256: fileHash,
      },
    });
  } catch (error) {
    const causeMsg = error.cause ? ` (${error.cause.message || error.cause.code || error.cause})` : "";
    let cleanMsg = `${error.message || "Gemini script generation failed"}${causeMsg}`;
    if (cleanMsg.includes("429") || cleanMsg.includes("Quota exceeded") || cleanMsg.includes("RESOURCE_EXHAUSTED")) {
      cleanMsg = "Gemini API Quota Exceeded (429)៖ កូតាសម្រាប់ម៉ូដែលនេះបានអស់ហើយ។ ប្រព័ន្ធបានប្តូរទៅប្រើម៉ូដែល flash-lite ឬសូមរង់ចាំបន្តិច/ប្តូរ Key ថ្មី។";
    } else if (cleanMsg === "fetch failed" || cleanMsg.startsWith("fetch failed")) {
      cleanMsg = `ការតភ្ជាប់ទៅកាន់ Google Gemini AI បរាជ័យ (${error.cause?.message || error.cause?.code || "Network / DNS Connection issue"})។ សូមពិនិត្យការតភ្ជាប់អ៊ីនធឺណិត ឬ Gemini API Key។`;
    }
    console.error("❌ Generate Script Server Error:", cleanMsg);
    res.status(500).json({
      success: false,
      error: cleanMsg,
    });
  }
});

function formatRetranslateRouteError(err) {
  const rawMsg = String(err?.message || err || "Failed to retranslate dialogue")
    .replace(/key=[a-zA-Z0-9_-]+/gi, "key=[REDACTED]")
    .replace(/msk_[A-Za-z0-9_-]+/g, "msk_[REDACTED]");
  const lowerMsg = rawMsg.toLowerCase();
  const status = err?.status || err?.statusCode;

  if (err?.isMuse4AIError || String(err?.code || "").startsWith("MUSE4AI_")) {
    const museStatus = Number(status) || (
      err?.code === "MUSE4AI_MISSING_KEY" || err?.code === "MUSE4AI_PROMPT_TOO_LARGE"
        ? 400
        : (err?.code === "MUSE4AI_TIMEOUT" ? 504 : (err?.code === "MUSE4AI_UNAVAILABLE" ? 503 : 502))
    );
    return {
      statusCode: museStatus,
      code: err?.code || "MUSE4AI_ERROR",
      error: rawMsg,
    };
  }

  if (lowerMsg.includes("មិនរកឃើញ gemini_api_key")) {
    return {
      statusCode: 400,
      code: "MISSING_API_KEY",
      error: "Gemini API Key មិនទាន់បានកំណត់ទេ។ សូមបញ្ចូល API Key ក្នុង Settings ឬ .env ជាមុនសិន។",
    };
  }

  if (isAuthOrInvalidKeyError(err)) {
    return {
      statusCode: 401,
      code: "INVALID_API_KEY",
      error: "Gemini API Key មិនត្រឹមត្រូវ ឬអស់សុពលភាព (401/403)។ សូមពិនិត្យ API Key ក្នុង Settings ឬ .env ឡើងវិញ។",
    };
  }

  const isExplicitQuota =
    status === 429 ||
    lowerMsg.includes("429") ||
    lowerMsg.includes("resource_exhausted") ||
    lowerMsg.includes("quota") ||
    lowerMsg.includes("rate limit") ||
    lowerMsg.includes("too many requests");

  if (isExplicitQuota) {
    const retryMatch = rawMsg.match(/retry in\s+([0-9hms.]+)/i);
    const retryHint = retryMatch ? ` (អាចសាកម្ដងទៀតក្នុង ${retryMatch[1]})` : "";
    return {
      statusCode: 429,
      code: "QUOTA_EXCEEDED",
      error: `Gemini API Quota ពេញហើយ (429) លើគ្រប់ Model បម្រុងទាំងអស់${retryHint}។ សូមរង់ចាំបន្តិច ឬបន្ថែម/ប្តូរ API Key ថ្មី។`,
    };
  }

  const isTimeout =
    status === 504 ||
    err?.name === "TimeoutError" ||
    err?.code === "ETIMEDOUT" ||
    lowerMsg.includes("504") ||
    lowerMsg.includes("deadline_exceeded") ||
    lowerMsg.includes("deadline exceeded") ||
    lowerMsg.includes("deadline expired") ||
    lowerMsg.includes("gateway timeout") ||
    lowerMsg.includes("timed out") ||
    lowerMsg.includes("timeout");

  if (isTimeout) {
    return {
      statusCode: 504,
      code: "UPSTREAM_TIMEOUT",
      error: "Google Gemini AI ឆ្លើយតបយឺតហួសពេលកំណត់ (Timeout / 504)។ សូមចុច 'សាកម្តងទៀត' បន្តិចទៀត!",
    };
  }

  const isOverloadOrUnavailable =
    status === 503 ||
    lowerMsg.includes("503") ||
    lowerMsg.includes("high demand") ||
    lowerMsg.includes("unavailable") ||
    isModelOverloadOrUnavailable(err) ||
    isQuotaOrRateLimitError(err);

  if (isOverloadOrUnavailable) {
    return {
      statusCode: 503,
      code: "UPSTREAM_UNAVAILABLE",
      error: "Google Gemini AI កំពុងមានអ្នកប្រើប្រាស់ច្រើន (High Demand / 503)។ សូមចុច 'សាកម្តងទៀត' បន្តិចទៀត!",
    };
  }

  return {
    statusCode: 500,
    code: "RETRANSLATE_FAILED",
    error: rawMsg,
  };
}

/**
 * AI In-App Re-Translation Endpoints (Classical Cinema Quality — Original Gemini Path)
 */
router.post("/dubbing/retranslate-segment", async (req, res) => {
  try {
    const { chineseText, context = {} } = req.body || {};
    if (!chineseText || !String(chineseText).trim()) {
      return res.status(400).json({ success: false, error: "Chinese dialogue text is required" });
    }
    const mergedContext = {
      ...context,
      translationProvider: "gemini",
      ...(req.body?.durationSec !== undefined && context.durationSec === undefined
        ? { durationSec: req.body.durationSec }
        : {}),
    };
    const result = await retranslateSingleDialogue(chineseText, req.body?.apiKey, mergedContext);
    res.json({ success: true, ...result });
  } catch (err) {
    const formatted = formatRetranslateRouteError(err);
    console.error(`[API] /api/dubbing/retranslate-segment error (${formatted.statusCode}):`, formatted.error);
    res.status(formatted.statusCode).json({
      success: false,
      code: formatted.code,
      error: formatted.error,
    });
  }
});

function buildPronounTranslationContext(seriesMeta, targetEp = null, overrideOptions = {}) {
  const baseGlossary = (seriesMeta?.glossary && typeof seriesMeta.glossary === "object")
    ? seriesMeta.glossary
    : {};
  const optGlossary = (overrideOptions?.seriesGlossary && typeof overrideOptions.seriesGlossary === "object")
    ? overrideOptions.seriesGlossary
    : {};
  const mergedRelationships = Array.isArray(optGlossary.relationships)
    ? optGlossary.relationships
    : (Array.isArray(baseGlossary.relationships) ? baseGlossary.relationships : []);
  const seriesSpeakerMap = {
    ...(seriesMeta?.seriesSpeakerMap && typeof seriesMeta.seriesSpeakerMap === "object" ? seriesMeta.seriesSpeakerMap : {}),
    ...(targetEp?.scriptData?.seriesSpeakerMap && typeof targetEp.scriptData.seriesSpeakerMap === "object" ? targetEp.scriptData.seriesSpeakerMap : {}),
    ...(optGlossary.seriesSpeakerMap && typeof optGlossary.seriesSpeakerMap === "object" ? optGlossary.seriesSpeakerMap : {}),
  };
  const seriesGlossary = {
    ...baseGlossary,
    ...optGlossary,
    relationships: mergedRelationships,
    seriesSpeakerMap,
  };
  const castRegistry = overrideOptions?.castRegistry
    || targetEp?.scriptData?.castRegistry
    || targetEp?.scriptData?.speakerRegistry
    || targetEp?.speakerRegistry
    || (Object.keys(seriesSpeakerMap).length > 0 ? seriesSpeakerMap : null);
  return { seriesGlossary, castRegistry, relationships: mergedRelationships };
}

router.post("/dubbing/retranslate-all", async (req, res) => {
  try {
    const { segments: rawSegments, seriesId, episodeId, options = {} } = req.body || {};
    const seriesMeta = seriesId ? getSeriesMetadata(seriesId, { forceDisk: true }) : null;
    const targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(episodeId)) || null;
    const segments = (Array.isArray(rawSegments) && rawSegments.length > 0)
      ? rawSegments
      : (Array.isArray(targetEp?.scriptData?.segments) && targetEp.scriptData.segments.length > 0
        ? targetEp.scriptData.segments
        : (Array.isArray(targetEp?.scriptSegments) && targetEp.scriptSegments.length > 0
          ? targetEp.scriptSegments
          : (Array.isArray(targetEp?.segments) ? targetEp.segments : [])));
    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({ success: false, error: "Segments array is required" });
    }
    const pronounCtx = buildPronounTranslationContext(seriesMeta, targetEp, options);
    const requestedProvider = req.body?.translationProvider || options?.translationProvider || "auto";
    const resolvedProvider = resolveJobTranslationProvider(requestedProvider, seriesMeta?.translationProvider);
    const resolvedGenre = (options.genre && options.genre !== "auto")
      ? options.genre
      : (targetEp?.scriptData?.detectedGenre || targetEp?.scriptData?.genre || seriesMeta?.genre || "auto");
    const targetOptions = {
      style: options.style || "compact",
      ...options,
      genre: resolvedGenre,
      translationProvider: resolvedProvider,
      seriesTranslationProvider: seriesMeta?.translationProvider,
      seriesGlossary: pronounCtx.seriesGlossary,
      relationships: pronounCtx.relationships,
      ...(pronounCtx.castRegistry ? { castRegistry: pronounCtx.castRegistry } : {}),
    };
    const updated = await retranslateBatchDialogues(
      segments,
      resolvedProvider === "gemini" ? req.body?.apiKey : null,
      targetOptions
    );

    // Validate 1:1 cue count, identifiers, timestamps, and order before persistence
    if (!Array.isArray(updated) || updated.length !== segments.length) {
      return res.status(422).json({
        success: false,
        code: "COMPACT_VALIDATION_FAILED",
        error: `1:1 cue validation failed: expected ${segments.length} cues, got ${Array.isArray(updated) ? updated.length : 0}`,
      });
    }

    for (let i = 0; i < segments.length; i++) {
      const orig = segments[i];
      const next = updated[i];
      if (!next || String(next.id) !== String(orig.id)) {
        return res.status(422).json({
          success: false,
          code: "COMPACT_VALIDATION_FAILED",
          error: `Cue order or id mismatch at index ${i}`,
        });
      }
      if (orig.sourceCueId && String(next.sourceCueId || "") !== String(orig.sourceCueId)) {
        return res.status(422).json({
          success: false,
          code: "COMPACT_VALIDATION_FAILED",
          error: `sourceCueId mismatch for cue "${orig.id}"`,
        });
      }
      if (orig.startSec !== next.startSec || orig.endSec !== next.endSec) {
        return res.status(422).json({
          success: false,
          code: "COMPACT_VALIDATION_FAILED",
          error: `Timestamp modified for cue "${orig.id}"`,
        });
      }
    }

    const readSegKhmer = (seg) => getSegmentKhmerText(seg) || String(seg?.text || "").trim();
    const scannedCount = segments.length;
    const changedCount = segments.reduce((count, segment, index) => {
      const oldText = readSegKhmer(segment);
      const newText = readSegKhmer(updated[index]);
      return count + (normalizePolishText(oldText) === normalizePolishText(newText) ? 0 : 1);
    }, 0);
    const totalSegments = updated.length;
    const unchangedCount = scannedCount - changedCount;
    const preservedCount = unchangedCount;
    const preservedReadyCount = segments.reduce((count, segment, index) => {
      const unchanged = normalizePolishText(readSegKhmer(segment)) === normalizePolishText(readSegKhmer(updated[index]));
      return count + (unchanged && segment.ttsStatus === "ready" ? 1 : 0);
    }, 0);

    // If seriesId and episodeId provided, atomically update series.json and episode sidecars
    const computeSpokenOutdated = (segList) => (segList || []).some((seg) => {
      if (!seg || isSegmentSkipTts(seg) || seg.ttsStatus === "empty_text") return false;
      return Boolean(readSegKhmer(seg) && (seg.audioOutdated || seg.ttsStatus === "outdated"));
    });
    let persistedAudioOutdated = computeSpokenOutdated(updated);
    if (seriesId && episodeId) {
      const persisted = await withSeriesMetadataLock(seriesId, () =>
        updateSeriesMetadata(seriesId, (freshSeries) => {
          const freshTargetEp = (freshSeries?.episodes || []).find((e) => String(e.id) === String(episodeId));
          if (!freshTargetEp || !freshTargetEp.scriptData) throw new Error("Compact persistence failed: episode not found");

          const sourceText = (s) => String(
            s.originalChineseText || s.chineseText || s.originalText || s.original || s.spokenAudioText ||
            (targetOptions.smartReview ? (s.originalKhmerText || getSegmentKhmerText(s)) : "")
          ).trim();
          const textOf = s => String(s?.khmerTranslatedText || s?.khmerText || s?.khmer || "");
          const freshSegments = freshTargetEp.scriptData.segments || [];

          const segmentMap = new Map();
            updated.filter((s) => sourceText(s) && (!targetOptions.smartReview || (!s.userAdded && !isSegmentSkipTts(s)))).forEach((s) => segmentMap.set(String(s.id ?? s.index), s));
            const inputById = new Map(segments.map(s => [String(s.id ?? s.index), s]));
            if (targetOptions.smartReview) {
              for (const input of segments) {
                const id = String(input.id ?? input.index);
                const matches = freshSegments.filter((s) => String(s.id ?? s.index) === id);
                const current = matches[0];
                if (matches.length !== 1 ||
                  String(current.sourceCueId ?? "") !== String(input.sourceCueId ?? "") ||
                  current.startSec !== input.startSec ||
                  current.endSec !== input.endSec ||
                  sourceText(current) !== sourceText(input) ||
                  normalizePolishText(textOf(current)) !== normalizePolishText(textOf(input))) {
                  throw new Error(`Compact persistence failed: stale or missing cue ${id}`);
                }
              }
            }
            for (const [id, match] of segmentMap) {
              const matches = freshSegments.filter((s) => String(s.id ?? s.index) === id);
              const current = matches[0];
              const input = inputById.get(id);
              if (matches.length !== 1 || String(current.sourceCueId ?? "") !== String(match.sourceCueId ?? "") || current.startSec !== match.startSec || current.endSec !== match.endSec || sourceText(current) !== sourceText(match) || (targetOptions.smartReview && normalizePolishText(textOf(current)) !== normalizePolishText(textOf(input)))) {
                throw new Error(`Compact persistence failed: stale or missing cue ${id}`);
              }
            }

            freshTargetEp.scriptData.segments = (freshTargetEp.scriptData.segments || []).map((orig) => {
              const match = segmentMap.get(String(orig.id ?? orig.index));
              if (!match) return orig;
              const hasOrigAudioRef = Boolean(orig.audioPath || orig.audioUrl || orig.audioFile);
              if (targetOptions.smartReview) {
                return applySurgicalPolishToSegment(orig, match);
              }
              const preservedOriginalKhmer = orig.originalKhmerText
                || orig.khmerTranslatedText
                || orig.khmerText
                || orig.khmer
                || "";
              return {
                ...orig,
                ...(preservedOriginalKhmer ? { originalKhmerText: preservedOriginalKhmer } : {}),
                textKh: match.textKh || match.khmerTranslatedText || match.khmerText || match.khmer,
                khmerTranslatedText: match.khmerTranslatedText,
                khmerText: match.khmerText,
                khmer: match.khmer,
                ...(match.addressee !== undefined ? { addressee: match.addressee } : {}),
                ...(match.addresseeId !== undefined ? { addresseeId: match.addresseeId } : {}),
                ...(match.relationshipType !== undefined ? { relationshipType: match.relationshipType } : {}),
                ...(match.pronounPair !== undefined ? { pronounPair: match.pronounPair } : {}),
                translationStyle: match.translationStyle || targetOptions.style,
                textStatus: match.textStatus || "retranslated",
                audioOutdated: true,
                audioGenerated: false,
                ...(hasOrigAudioRef ? { ttsStatus: "outdated" } : {}),
                // Preserve original identifiers and timestamps strictly
                id: orig.id,
                ...(orig.sourceCueId ? { sourceCueId: orig.sourceCueId } : {}),
                startSec: orig.startSec,
                endSec: orig.endSec,
                ...(orig.startTime !== undefined ? { startTime: orig.startTime } : {}),
                ...(orig.endTime !== undefined ? { endTime: orig.endTime } : {}),
              };
            });
            if (targetOptions.style === 'compact') {
              const allCompacted = freshTargetEp.scriptData.segments.every((seg) => {
                const hasSource = Boolean(String(seg.originalChineseText || seg.chineseText || seg.originalText || seg.spokenAudioText || '').trim());
                if (targetOptions.smartReview) {
                  const text = String(seg.khmerText || seg.khmerTranslatedText || seg.khmer || seg.textKh || "");
                  const validationSource = /[\u3400-\u9fff]/u.test(sourceText(seg)) ? sourceText(seg) : "";
                  return !sourceText(seg) || seg.userAdded || (seg.compactReviewVersion === "v11_surgical_polish" && seg.compactReviewedSource === sourceText(seg) && seg.compactReviewedText === normalizePolishText(text) && Boolean(text.trim()) && validateKhmerAcknowledgment(text, validationSource, seg).valid);
                }
                return !hasSource || seg.translationStyle === 'compact';
              });
              if (allCompacted) {
                freshTargetEp.scriptData.autoCompacted = true;
              } else if (targetOptions.smartReview) {
                freshTargetEp.scriptData.autoCompacted = false;
              }
            }
            const anySpokenOutdated = freshTargetEp.scriptData.segments.some((seg) => {
              if (!seg || isSegmentSkipTts(seg) || seg.ttsStatus === 'empty_text') return false;
              return Boolean(getSegmentKhmerText(seg) && (seg.audioOutdated || seg.ttsStatus === 'outdated'));
            });
            persistedAudioOutdated = Boolean(anySpokenOutdated || freshTargetEp.audioOutdated);
            if (anySpokenOutdated) {
              freshTargetEp.audioOutdated = true;
              freshTargetEp.isAudioOutdated = true;
              freshTargetEp.fullAudioUrl = null;
              freshTargetEp.fullAudioPath = null;
              const anySpokenStillFresh = freshTargetEp.scriptData.segments.some((seg) => {
                if (!seg || isSegmentSkipTts(seg) || seg.ttsStatus === 'empty_text') return false;
                const hasAudio = Boolean(seg.audioUrl || seg.audioPath || seg.audioFile);
                return hasAudio && !seg.audioOutdated && seg.ttsStatus !== 'outdated';
              });
              if (!anySpokenStillFresh) {
                freshTargetEp.audioGenerated = false;
                freshTargetEp.hasAudio = false;
              }
            }
            if (Array.isArray(freshTargetEp.scriptSegments)) {
              freshTargetEp.scriptSegments = freshTargetEp.scriptData.segments;
            }
            freshTargetEp.scriptData.updatedAt = Date.now();
            return true;
          })
        );
      if (!persisted) throw new Error("Compact persistence failed: series not found");
    }

    res.json({
      success: true,
      segments: updated,
      count: updated.length,
      totalSegments,
      scannedCount,
      changedCount,
      unchangedCount,
      preservedCount,
      preservedReadyCount,
      audioOutdated: persistedAudioOutdated,
    });
  } catch (err) {
    const formatted = formatRetranslateRouteError(err);
    let partialSaved = false;
    let savedCount = 0;
    const partialSegments = Array.isArray(err?.partialSegments) ? err.partialSegments : null;
    const completedIdSet = new Set(Array.isArray(err?.completedIds) ? err.completedIds.map(String) : []);
    const { seriesId, episodeId, options = {} } = req.body || {};

    if (partialSegments && completedIdSet.size > 0 && seriesId && episodeId) {
      try {
        await withSeriesMetadataLock(seriesId, () =>
          updateSeriesMetadata(seriesId, (freshSeries) => {
            const freshTargetEp = (freshSeries?.episodes || []).find((e) => String(e.id) === String(episodeId));
            if (!freshTargetEp || !freshTargetEp.scriptData) return false;

            const segmentMap = new Map();
            partialSegments.forEach((s) => {
              const key = String(s.id ?? s.index ?? "");
              if (completedIdSet.has(key)) segmentMap.set(key, s);
            });

            freshTargetEp.scriptData.segments = (freshTargetEp.scriptData.segments || []).map((orig) => {
              const match = segmentMap.get(String(orig.id ?? orig.index ?? ""));
              if (!match) return orig;
              const oldKhmer = getSegmentKhmerText(orig) || String(orig.text || "").trim();
              const preservedOriginalKhmer = orig.originalKhmerText
                || oldKhmer
                || "";
              savedCount++;
              const hasOrigAudioRef = Boolean(orig.audioPath || orig.audioUrl || orig.audioFile);
              return {
                ...orig,
                ...(preservedOriginalKhmer ? { originalKhmerText: preservedOriginalKhmer } : {}),
                textKh: match.textKh || match.khmerTranslatedText || match.khmerText || match.khmer,
                khmerTranslatedText: match.khmerTranslatedText,
                khmerText: match.khmerText,
                khmer: match.khmer,
                ...(match.addressee !== undefined ? { addressee: match.addressee } : {}),
                ...(match.addresseeId !== undefined ? { addresseeId: match.addresseeId } : {}),
                ...(match.relationshipType !== undefined ? { relationshipType: match.relationshipType } : {}),
                ...(match.pronounPair !== undefined ? { pronounPair: match.pronounPair } : {}),
                translationStyle: match.translationStyle || options.style || "compact",
                textStatus: match.textStatus || "retranslated",
                audioOutdated: true,
                audioGenerated: false,
                ...(hasOrigAudioRef ? { ttsStatus: "outdated" } : {}),
                id: orig.id,
                ...(orig.sourceCueId ? { sourceCueId: orig.sourceCueId } : {}),
                startSec: orig.startSec,
                endSec: orig.endSec,
                ...(orig.startTime !== undefined ? { startTime: orig.startTime } : {}),
                ...(orig.endTime !== undefined ? { endTime: orig.endTime } : {}),
              };
            });
            if (savedCount > 0) {
              freshTargetEp.audioOutdated = true;
              freshTargetEp.isAudioOutdated = true;
              freshTargetEp.fullAudioUrl = null;
              freshTargetEp.fullAudioPath = null;
            }
            freshTargetEp.scriptData.updatedAt = Date.now();
            return true;
          })
        );
        partialSaved = savedCount > 0;
      } catch (persistErr) {
        console.warn("[API] /api/dubbing/retranslate-all partial save warning:", persistErr.message);
      }
    }

    console.error(`[API] /api/dubbing/retranslate-all error (${formatted.statusCode}):`, formatted.error);
    res.status(formatted.statusCode).json({
      success: false,
      code: formatted.code,
      error: formatted.error,
      ...(partialSegments && completedIdSet.size > 0
        ? {
            partialSaved,
            savedCount: partialSaved ? savedCount : completedIdSet.size,
            completedCount: completedIdSet.size,
            segments: partialSegments,
          }
        : {}),
    });
  }
});

router.formatRetranslateRouteError = formatRetranslateRouteError;

async function buildEpisodeRangesForSeries(sortedAll = [], seriesId = "series_default") {
  const allRanges = [];
  let sequentialCursor = 0;
  for (const ep of sortedAll) {
    let epDur = Number(ep.duration || ep.video?.durationSec || ep.metadata?.durationSec || 0);
    if (!(epDur > 0)) {
      const videoRef = ep.sourceVideoPath || ep.video?.videoPath || ep.videoFile || ep.video?.videoUrl;
      const resolved = videoRef ? resolveMediaFile(videoRef, { seriesId, episodeId: ep.id }) : null;
      if (resolved && fs.existsSync(resolved)) {
        try {
          const meta = await getVideoMetadata(resolved);
          if (meta?.duration > 0) epDur = meta.duration;
        } catch (_) {}
      }
    }
    if (!(epDur > 0) && Array.isArray(ep.scriptData?.segments) && ep.scriptData.segments.length > 0) {
      const maxSegEnd = ep.scriptData.segments.reduce(
        (m, s) => Math.max(m, Number(s?.endSec ?? s?.sourceEndSec ?? 0) || 0),
        0
      );
      if (maxSegEnd > 0) epDur = maxSegEnd;
    }
    if (!(epDur > 0)) epDur = 300;

    const hasExactBounds =
      Number.isFinite(Number(ep.sourceStartSec)) &&
      Number.isFinite(Number(ep.sourceEndSec)) &&
      Number(ep.sourceEndSec) > Number(ep.sourceStartSec);

    const startSec = hasExactBounds ? Number(ep.sourceStartSec) : sequentialCursor;
    const endSec = hasExactBounds ? Number(ep.sourceEndSec) : sequentialCursor + epDur;
    sequentialCursor = endSec;

    allRanges.push({
      episodeId: ep.id,
      episodeNumber: ep.episodeNumber,
      title: ep.title || (ep.episodeNumber ? `EP${ep.episodeNumber}` : String(ep.id)),
      startSec,
      endSec,
      durationSec: hasExactBounds ? endSec - startSec : epDur,
    });
  }
  return allRanges;
}

function buildStrictUpdatedAt(prevTs = 0) {
  return Math.max(Date.now(), Number(prevTs || 0) + 1);
}

/**
 * STEP 4: Subtitle Import endpoint (.srt / .json)
 * Parses external subtitles, validates line by line, deduplicates via deduplicateFastOcrCues,
 * translates to Khmer (or replaces directly for Khmer SRT), optionally applies boy/girl CSV in the same upload,
 * invalidates voice ONLY for clips whose text or voice changed, and persists immediately.
 */
router.post("/dubbing/import-subtitles", async (req, res) => {
  try {
    const {
      fileContent,
      fileType = "srt",
      seriesId = "series_default",
      episodeId = "ep_1",
      defaultGender = "male",
      apiKey,
      force = false,
      confirmed = false,
      importMode = "auto",
      skipTranslation = false,
      subtitleLanguage = "auto",
      translationProvider = "auto",
      genderCsvContent = null,
    } = req.body;

    if (!fileContent || typeof fileContent !== "string" || !fileContent.trim()) {
      return res.status(400).json({
        success: false,
        validationErrors: ["File content is empty or invalid."],
        error: "សូមជ្រើសរើស File Subtitle (.srt ឬ .json) ដែលមានទិន្នន័យត្រឹមត្រូវ!",
      });
    }

    // 1. Parse Subtitle
    const isJson = fileType === "json" || fileContent.trim().startsWith("{") || fileContent.trim().startsWith("[");
    const parseResult = isJson
      ? parseJsonContent(fileContent, GENERATION_MODES.FAST_OCR, { importMode, subtitleLanguage, skipTranslation })
      : parseSrtContent(fileContent, GENERATION_MODES.FAST_OCR, { importMode, subtitleLanguage, skipTranslation });

    // If parsing produced 0 segments or fatal errors, return detailed validation errors
    if (!parseResult.success || !Array.isArray(parseResult.segments) || parseResult.segments.length === 0) {
      return res.status(400).json({
        success: false,
        validationErrors: parseResult.warnings?.length > 0
          ? parseResult.warnings
          : ["File parsing produced 0 valid subtitle cues."],
        error: "ការអាន File Subtitle បរាជ័យ — សូមពិនិត្យ timecodes និង format!",
      });
    }

    // Optional boy/girl CSV parsed upfront if supplied in the same upload
    let parsedGenderCsv = null;
    if (typeof genderCsvContent === "string" && genderCsvContent.trim()) {
      parsedGenderCsv = parseGenderCsvContent(genderCsvContent);
      if (!parsedGenderCsv.success || parsedGenderCsv.cues.length === 0) {
        return res.status(400).json({
          success: false,
          validationErrors: parsedGenderCsv.warnings || ["Invalid gender CSV content."],
          error: parsedGenderCsv.warnings?.[0] || "ការអាន File CSV ភេទ/សំឡេង បរាជ័យ!",
        });
      }
    }

    // 2. Re-Translate Safety Check if Episode already has segments
    const seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true });
    const targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(episodeId));
    if (targetEp?.scriptData?.segments?.length > 0) {
      const isConfirmed = force === true || force === "true" || confirmed === true || confirmed === "true";
      if (!isConfirmed) {
        return res.status(409).json({
          success: false,
          requireConfirmation: true,
          validationErrors: parseResult.warnings || [],
          error: `ភាគ ${episodeId} មាន Script រួចហើយ (${targetEp.scriptData.segments.length} ឃ្លា)។ ការ Import ថ្មីនឹង overwrite ទិន្នន័យចាស់ សូមបញ្ជាក់ជាមុន!`,
          alreadyCompleted: true,
          episodeId,
          segmentsCount: targetEp.scriptData.segments.length,
        });
      }

      // Snapshot backups before overwrite
      try {
        const seriesCleanId = sanitizeProjectName(seriesId);
        const episodeCleanId = sanitizeEpisodeId(episodeId);
        const seriesDir = path.join(uploadsDir, 'projects', seriesCleanId);
        const episodeDir = path.join(seriesDir, 'episodes', episodeCleanId);
        const backupsDir = path.join(episodeDir, 'backups');
        if (!fs.existsSync(backupsDir)) {
          fs.mkdirSync(backupsDir, { recursive: true });
        }
        const now = Date.now();
        fs.writeFileSync(path.join(backupsDir, `script_backup_${now}.json`), JSON.stringify(targetEp.scriptData, null, 2), 'utf8');

        const seriesJsonPath = path.join(seriesDir, 'series.json');
        if (fs.existsSync(seriesJsonPath)) {
          const seriesBackupPath = path.join(seriesDir, `series.json.backup_${now}`);
          fs.copyFileSync(seriesJsonPath, seriesBackupPath);
        } else if (seriesMeta) {
          const seriesBackupPath = path.join(seriesDir, `series.json.backup_${now}`);
          fs.writeFileSync(seriesBackupPath, JSON.stringify(seriesMeta, null, 2), 'utf8');
        }
      } catch (backupErr) {
        return res.status(500).json({
          success: false,
          error: `Re-Translate Safety Error: Could not create required backups (${backupErr.message}). Import refused.`,
        });
      }
    }

    // 3. Fast OCR Deduplication & Normalization
    const dedupedCues = deduplicateFastOcrCues(parseResult.segments, defaultGender);
    if (dedupedCues.length === 0) {
      return res.status(400).json({
        success: false,
        validationErrors: ["All subtitle cues were dropped during deduplication."],
        error: "រកមិនឃើញអត្ថបទត្រឹមត្រូវក្នុង File Subtitle នេះឡើយ!",
      });
    }

    // 4. Batch Translate Chinese Text to Khmer (Skip if Khmer direct, import only, or skipTranslation is true)
    let finalizedSegments = dedupedCues;
    const importWarnings = [...(parseResult.warnings || [])];
    const hasKhmerCues = dedupedCues.some((s) => /[\u1780-\u17FF]/.test(String(s.khmerTranslatedText || s.khmerText || s.khmer || '')));
    const isKhmerDirect = importMode === 'khmer_direct' || subtitleLanguage === 'khmer' || (importMode === 'auto' && hasKhmerCues);
    const isImportOnly = importMode === 'import_only';
    const shouldTranslate = !skipTranslation && !isKhmerDirect && !isImportOnly;

    const availableKeys = extractAllGeminiKeys(apiKey);
    const keyToUse = availableKeys.length > 0 ? availableKeys.join(',') : undefined;
    const resolvedImportProvider = resolveJobTranslationProvider(translationProvider, seriesMeta?.translationProvider);
    const importProviderConfigError = translationConfigError(resolvedImportProvider, availableKeys);
    let geminiCallsCount = 0;

    if (shouldTranslate && !importProviderConfigError) {
      try {
        const importPronounCtx = buildPronounTranslationContext(seriesMeta, targetEp);
        const translatedList = await retranslateBatchDialogues(
          dedupedCues,
          resolvedImportProvider === 'gemini' ? keyToUse : null,
          {
            narratorGender: defaultGender,
            translationProvider: resolvedImportProvider,
            seriesTranslationProvider: seriesMeta?.translationProvider,
            genre: targetEp?.scriptData?.detectedGenre || targetEp?.scriptData?.genre || seriesMeta?.genre || 'auto',
            seriesGlossary: importPronounCtx.seriesGlossary,
            relationships: importPronounCtx.relationships,
            ...(importPronounCtx.castRegistry ? { castRegistry: importPronounCtx.castRegistry } : {}),
          }
        );
        finalizedSegments = translatedList.map((seg) => {
          const kmText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
          return kmText
            ? {
                ...seg,
                khmerTranslatedText: kmText,
                khmerText: kmText,
                khmer: kmText,
                textKh: kmText,
                khmer_dialogue: kmText,
                translationStatus: 'translated',
                status: 'translated',
                audioOutdated: true,
              }
            : seg;
        });
        geminiCallsCount = resolvedImportProvider === 'gemini' ? 1 : 0;
      } catch (transErr) {
        console.warn(`[SubtitleImport] Batch translation warning: ${transErr.message}. Keeping raw segments.`);
        if (Array.isArray(transErr?.partialSegments) && transErr.partialSegments.length === dedupedCues.length) {
          finalizedSegments = transErr.partialSegments.map((seg) => {
            const kmText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || '').trim();
            return kmText
              ? {
                  ...seg,
                  khmerTranslatedText: kmText,
                  khmerText: kmText,
                  khmer: kmText,
                  textKh: kmText,
                  khmer_dialogue: kmText,
                  translationStatus: 'translated',
                  status: 'translated',
                  audioOutdated: true,
                }
              : seg;
          });
        }
        importWarnings.push(`AI translation warning: ${transErr.message}`);
      }
    } else if (shouldTranslate && importProviderConfigError) {
      importWarnings.push(`${importProviderConfigError} — បាន Import អត្ថបទដើមដោយមិនទាន់បកប្រែ។`);
    } else if (isKhmerDirect) {
      finalizedSegments = dedupedCues.map((seg) => {
        const kmText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || seg.originalChineseText || seg.chineseText || seg.text || '').trim();
        return {
          ...seg,
          khmerTranslatedText: kmText,
          khmerText: kmText,
          khmer: kmText,
          textKh: kmText,
          khmer_dialogue: kmText,
          translationStatus: 'translated',
          status: 'translated',
        };
      });
    }

    // Pre-compute episode range if genderCsvContent is also provided in the same upload
    let singleEpCsvCues = null;
    if (parsedGenderCsv && seriesMeta?.episodes?.length) {
      const sortedAll = [...seriesMeta.episodes].sort(
        (a, b) => (Number(a.episodeNumber) || 0) - (Number(a.episodeNumber) || 0)
      );
      const allRanges = await buildEpisodeRangesForSeries(sortedAll, seriesId);
      const epRange = allRanges.filter((r) => String(r.episodeId) === String(episodeId));
      if (epRange.length > 0) {
        const csvSlices = splitCsvCuesAcrossEpisodes(parsedGenderCsv.cues, epRange);
        if (csvSlices[0]?.cueCount > 0) {
          singleEpCsvCues = csvSlices[0].cues;
        }
      }
    }

    const genderTagSummary = parseResult.genderTagSummary || { totalTagged: 0, femaleCount: 0, maleCount: 0, mixedCount: 0 };

    // 5. Persist to Episode & series.json under per-series mutex (explicit REPLACE + selective voice invalidation)
    let updatedAt = buildStrictUpdatedAt(targetEp?.scriptData?.updatedAt || targetEp?.lastModified || 0);
    let persisted = false;
    let appliedMode = 'imported_full';
    let matchedCount = finalizedSegments.length;
    let replacedCount = finalizedSegments.length;
    let voiceChangedCount = 0;
    let audioInvalidatedCount = finalizedSegments.length;
    let keepOriginalCount = 0;
    let keepOriginalAutoMarkedCount = 0;
    let mixedCueCount = 0;
    let mixedCueIds = [];
    let appliedGenderCsvSummary = null;
    let persistedSegments = finalizedSegments;
    let epNumber = targetEp?.episodeNumber ?? null;

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        const freshTargetEp = (freshSeries?.episodes || []).find((e) => String(e.id) === String(episodeId));
        if (!freshTargetEp) return false;
        epNumber = freshTargetEp.episodeNumber ?? epNumber;
        updatedAt = buildStrictUpdatedAt(Math.max(freshTargetEp.scriptData?.updatedAt || 0, freshTargetEp.lastModified || 0));

        const existingSegments = Array.isArray(freshTargetEp.scriptData?.segments) ? freshTargetEp.scriptData.segments : [];
        const srtApplied = applySrtSegmentsToExisting(existingSegments, finalizedSegments, {
          isKhmerDirect: isKhmerDirect || shouldTranslate,
        });

        let nextSegments = srtApplied.segments;
        appliedMode = srtApplied.mode;
        matchedCount = srtApplied.matchedCount;
        replacedCount = srtApplied.replacedCount;
        voiceChangedCount = srtApplied.voiceChangedCount;
        audioInvalidatedCount = srtApplied.audioInvalidatedCount;
        mixedCueCount = srtApplied.mixedCueCount || 0;
        mixedCueIds = Array.isArray(srtApplied.mixedCueIds) ? srtApplied.mixedCueIds : [];

        // If gender CSV was uploaded together with SRT, apply boy/girl + voice in the same upload
        // (preserving the SRT Khmer text we just applied while updating gender/voice & invalidating changed voices)
        if (Array.isArray(singleEpCsvCues) && singleEpCsvCues.length > 0) {
          const voiceOnlyCues = singleEpCsvCues.map((c) => ({ ...c, text: '' }));
          const csvApplied = applyGenderCsvSliceToSegments(nextSegments, voiceOnlyCues, defaultGender);
          nextSegments = csvApplied.segments;
          voiceChangedCount += csvApplied.voiceChangedCount;
          audioInvalidatedCount = Math.max(
            srtApplied.audioInvalidatedCount,
            nextSegments.filter((s, i) => s.audioOutdated === true && existingSegments[i]?.audioOutdated !== true).length
          );
          appliedGenderCsvSummary = {
            matchedCount: csvApplied.matchedCount,
            femaleCount: csvApplied.femaleCount,
            maleCount: csvApplied.maleCount,
            lowConfidenceCount: csvApplied.lowConfidenceCount,
            mixedCount: csvApplied.mixedCount,
            keepOriginalCount: csvApplied.keepOriginalCount || 0,
            keepOriginalAutoMarkedCount: csvApplied.keepOriginalAutoMarkedCount || 0,
            mixedCueCount: csvApplied.mixedCueCount || 0,
          };
          if ((csvApplied.mixedCueCount || 0) > mixedCueCount) {
            mixedCueCount = csvApplied.mixedCueCount;
            mixedCueIds = Array.isArray(csvApplied.mixedCueIds) ? csvApplied.mixedCueIds : mixedCueIds;
          }
        }

        keepOriginalCount = nextSegments.filter((s) => s && s.keepOriginal === true).length;
        keepOriginalAutoMarkedCount = nextSegments.filter((s) => s && s.keepOriginal === true && s.keepOriginalAutoMarked === true).length;
        persistedSegments = nextSegments;
        const hasAnyRemainingAudio = nextSegments.some((s) => Boolean(s && !s.audioOutdated && (s.audioUrl || s.audioPath || s.audioFile)));
        const anyAudioInvalidated = appliedMode === 'imported_full' || audioInvalidatedCount > 0 || voiceChangedCount > 0 || replacedCount > 0;

        freshTargetEp.scriptData = {
          ...(appliedMode === 'matched_existing' ? (freshTargetEp.scriptData || {}) : {}),
          mode: GENERATION_MODES.FAST_OCR,
          generationMode: 'fast_ocr',
          ocrOnly: false,
          source: isKhmerDirect ? 'imported_khmer_subtitles' : 'imported_subtitles',
          subtitleLanguage: isKhmerDirect ? 'khmer' : (subtitleLanguage || 'auto'),
          importMode,
          segments: nextSegments,
          hasScript: nextSegments.length > 0,
          totalSegments: nextSegments.length,
          ...(appliedGenderCsvSummary ? { genderCsvAppliedAt: updatedAt, genderCsvSummary: appliedGenderCsvSummary } : {}),
          lastImportAt: updatedAt,
          updatedAt,
        };
        freshTargetEp.generationMode = 'fast_ocr';
        if (anyAudioInvalidated) {
          freshTargetEp.status = hasAnyRemainingAudio ? (freshTargetEp.status || 'translated') : 'translated';
          freshTargetEp.audioGenerated = hasAnyRemainingAudio ? Boolean(freshTargetEp.audioGenerated) : false;
          freshTargetEp.hasAudio = hasAnyRemainingAudio;
          freshTargetEp.audioOutdated = true;
          freshTargetEp.fullAudioUrl = null;
          freshTargetEp.fullAudioPath = null;
        } else if (!freshTargetEp.status || freshTargetEp.status === 'uploaded' || freshTargetEp.status === 'ocr_ready') {
          freshTargetEp.status = 'translated';
        }
        freshTargetEp.lastModified = updatedAt;
        persisted = true;
        return true;
      })
    );

    const genderBadge = genderTagSummary.totalTagged > 0
      ? ` · 👩 ${genderTagSummary.femaleCount} / 👨 ${genderTagSummary.maleCount}`
      : (appliedGenderCsvSummary
          ? ` · 👩 ${appliedGenderCsvSummary.femaleCount} / 👨 ${appliedGenderCsvSummary.maleCount}`
          : '');

    const epResult = {
      episodeId,
      episodeNumber: epNumber,
      mode: appliedMode,
      matchedCount,
      replacedCount,
      voiceChangedCount,
      audioInvalidatedCount,
      segmentCount: persistedSegments.length,
      ...(appliedGenderCsvSummary || {}),
      keepOriginalCount,
      keepOriginalAutoMarkedCount,
      mixedCueCount,
      mixedCueIds,
    };

    return res.json({
      success: true,
      message: isKhmerDirect
        ? `Import Subtitle ខ្មែរជោគជ័យ! (${persistedSegments.length} ឃ្លា · ជំនួសអត្ថបទ ${replacedCount} ឃ្លា${genderBadge})`
        : `Import Subtitle ជោគជ័យ! (${persistedSegments.length} ឃ្លា · ជំនួសអត្ថបទ ${replacedCount} ឃ្លា${genderBadge})`,
      count: persistedSegments.length,
      segments: persistedSegments,
      totalEpisodes: 1,
      updatedCount: persisted ? 1 : 0,
      matchedEpisodesCount: persisted ? 1 : 0,
      unmatchedCount: persisted ? 0 : 1,
      unmatchedEpisodes: persisted
        ? []
        : [{ episodeId, episodeNumber: epNumber, title: String(episodeId), reasonCode: 'episode_not_found', reason: `Episode ${episodeId} not found in series ${seriesId}.` }],
      matchedCount,
      replacedCount,
      totalReplacedClips: replacedCount,
      voiceChangedCount,
      totalVoiceChanged: voiceChangedCount,
      audioInvalidatedCount,
      keepOriginalCount,
      keepOriginalAutoMarkedCount,
      mixedCueCount,
      mixedCueIds,
      results: persisted ? [epResult] : [],
      genderTagSummary,
      ...(appliedGenderCsvSummary ? { genderCsvSummary: appliedGenderCsvSummary } : {}),
      isKhmerDirect: Boolean(isKhmerDirect),
      geminiCallsCount,
      persisted,
      updatedAt,
      lastImportAt: updatedAt,
      mergedCount: parseResult.mergedCount || 0,
      mergedClips: parseResult.mergedClips || [],
      validationErrors: importWarnings,
      warnings: importWarnings,
    });
  } catch (err) {
    console.error("[API] /api/dubbing/import-subtitles error:", err);
    res.status(500).json({
      success: false,
      error: `Import Subtitle បរាជ័យ: ${err.message}`,
      validationErrors: [err.message],
    });
  }
});

/**
 * Full-Movie SRT Auto-Split & Multi-Episode Import
 * Splits a single full-length .srt across all (or selected) episodes in a series
 * using saved keyframe bounds (sourceStartSec/sourceEndSec) or probed durations,
 * shifts timestamps to 00:00:00 per episode, explicitly replaces Khmer text,
 * optionally applies boy/girl CSV in the same upload, invalidates voice only for changed clips,
 * and returns honest matched/replaced counts + unmatchedEpisodes with reasons.
 */
router.post("/dubbing/import-full-srt-split", async (req, res) => {
  try {
    const {
      fileContent,
      seriesId = "series_default",
      episodeIds = null,
      defaultGender = "male",
      importMode = "auto",
      subtitleLanguage = "auto",
      translationProvider = "auto",
      genderCsvContent = null,
    } = req.body || {};

    if (!fileContent || typeof fileContent !== "string" || !fileContent.trim()) {
      return res.status(400).json({
        success: false,
        error: "សូមជ្រើសរើស File Full .SRT ដែលមានទិន្នន័យត្រឹមត្រូវ!",
      });
    }

    let parsedGenderCsv = null;
    if (typeof genderCsvContent === "string" && genderCsvContent.trim()) {
      parsedGenderCsv = parseGenderCsvContent(genderCsvContent);
      if (!parsedGenderCsv.success || parsedGenderCsv.cues.length === 0) {
        return res.status(400).json({
          success: false,
          error: parsedGenderCsv.warnings?.[0] || "ការអាន File CSV ភេទ/សំឡេង បរាជ័យ!",
          validationErrors: parsedGenderCsv.warnings || [],
        });
      }
    }

    const seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true });
    if (!seriesMeta || !Array.isArray(seriesMeta.episodes) || seriesMeta.episodes.length === 0) {
      return res.status(404).json({
        success: false,
        error: `រកមិនឃើញភាគក្នុង Series "${seriesId}" ទេ — សូម Upload ឬ កាត់ភាគវីដេអូជាមុនសិន!`,
      });
    }

    const resolvedSplitProvider = resolveJobTranslationProvider(translationProvider, seriesMeta?.translationProvider);
    const sortedAll = [...seriesMeta.episodes].sort(
      (a, b) => (Number(a.episodeNumber) || 0) - (Number(b.episodeNumber) || 0)
    );
    const idFilterSet = Array.isArray(episodeIds) && episodeIds.length > 0
      ? new Set(episodeIds.map((id) => String(id)))
      : null;
    const targetEpisodes = idFilterSet
      ? sortedAll.filter((ep) => idFilterSet.has(String(ep.id)))
      : sortedAll;

    if (targetEpisodes.length === 0) {
      return res.status(400).json({
        success: false,
        error: "មិនមានភាគគោលដៅសម្រាប់ Auto-Split .SRT ទេ!",
      });
    }

    const allRanges = await buildEpisodeRangesForSeries(sortedAll, seriesId);
    const ranges = idFilterSet
      ? allRanges.filter((r) => idFilterSet.has(String(r.episodeId)))
      : allRanges;

    const splitResult = splitSrtContentAcrossEpisodes(fileContent, ranges);
    if (!splitResult.success) {
      return res.status(400).json({
        success: false,
        error: splitResult.warnings?.[0] || "ការអាន File Full .SRT បរាជ័យ!",
        validationErrors: splitResult.warnings || [],
      });
    }

    const csvSliceByEpId = new Map();
    if (parsedGenderCsv) {
      const csvSlices = splitCsvCuesAcrossEpisodes(parsedGenderCsv.cues, ranges);
      for (const s of csvSlices) {
        if (s.cueCount > 0) csvSliceByEpId.set(String(s.episodeId), s);
      }
    }

    const isKhmerDirect =
      importMode === "khmer_direct" ||
      subtitleLanguage === "khmer" ||
      (importMode === "auto" && splitResult.isKhmer);
    const effectiveSliceImportMode = isKhmerDirect ? "khmer_direct" : "import_only";

    const sliceByEpId = new Map();
    const unmatchedByEpId = new Map();
    const totalGenderTagSummary = { totalTagged: 0, femaleCount: 0, maleCount: 0, mixedCount: 0 };
    const mergedByEpisode = [];
    for (const slice of splitResult.slices) {
      if (!slice.srtContent || slice.cueCount === 0) {
        unmatchedByEpId.set(String(slice.episodeId), {
          episodeId: slice.episodeId,
          episodeNumber: slice.episodeNumber ?? null,
          reasonCode: "no_cues_in_time_range",
          reason: `No SRT cues fall within episode time range ${slice.startSec}s–${slice.endSec}s.`,
        });
        continue;
      }
      const parsedSlice = parseSrtContent(slice.srtContent, GENERATION_MODES.FAST_OCR, {
        importMode: effectiveSliceImportMode,
        subtitleLanguage: isKhmerDirect ? "khmer" : "chinese",
        skipTranslation: true,
      });
      if (!parsedSlice.success || !Array.isArray(parsedSlice.segments) || parsedSlice.segments.length === 0) {
        unmatchedByEpId.set(String(slice.episodeId), {
          episodeId: slice.episodeId,
          episodeNumber: slice.episodeNumber ?? null,
          reasonCode: "parse_empty_slice",
          reason: parsedSlice.warnings?.[0] || "SRT slice produced 0 valid subtitle segments.",
        });
        continue;
      }
      if (parsedSlice.genderTagSummary) {
        totalGenderTagSummary.totalTagged += parsedSlice.genderTagSummary.totalTagged || 0;
        totalGenderTagSummary.femaleCount += parsedSlice.genderTagSummary.femaleCount || 0;
        totalGenderTagSummary.maleCount += parsedSlice.genderTagSummary.maleCount || 0;
        totalGenderTagSummary.mixedCount += parsedSlice.genderTagSummary.mixedCount || 0;
      }
      if (parsedSlice.mergedCount) mergedByEpisode.push({
        episodeId: slice.episodeId, mergedCount: parsedSlice.mergedCount, mergedClips: parsedSlice.mergedClips,
      });
      const deduped = deduplicateFastOcrCues(parsedSlice.segments, defaultGender);
      const finalSegments = isKhmerDirect
        ? deduped.map((seg) => {
            const kmText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || seg.text || "").trim();
            return {
              ...seg,
              khmerTranslatedText: kmText,
              khmerText: kmText,
              khmer: kmText,
              textKh: kmText,
              khmer_dialogue: kmText,
              translationStatus: "translated",
              status: "translated",
            };
          })
        : deduped;

      if (finalSegments.length > 0) {
        sliceByEpId.set(String(slice.episodeId), {
          ...slice,
          segments: finalSegments,
        });
      } else {
        unmatchedByEpId.set(String(slice.episodeId), {
          episodeId: slice.episodeId,
          episodeNumber: slice.episodeNumber ?? null,
          reasonCode: "dedup_empty_slice",
          reason: "All SRT cues in this episode were dropped during deduplication.",
        });
      }
    }

    const updatedAt = buildStrictUpdatedAt(
      Math.max(0, ...targetEpisodes.map((e) => Math.max(e.scriptData?.updatedAt || 0, e.lastModified || 0)))
    );
    const results = [];
    let totalReplacedClips = 0;
    let totalVoiceChanged = 0;
    let totalAudioInvalidated = 0;
    let totalKeepOriginalCount = 0;
    let totalKeepOriginalAutoMarkedCount = 0;
    let totalMixedCueCount = 0;

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        if (!freshSeries || !Array.isArray(freshSeries.episodes)) return false;
        let touched = false;
        for (const freshEp of freshSeries.episodes) {
          const entry = sliceByEpId.get(String(freshEp.id));
          if (!entry) continue;

          const existingSegments = Array.isArray(freshEp.scriptData?.segments) ? freshEp.scriptData.segments : [];
          const srtApplied = applySrtSegmentsToExisting(existingSegments, entry.segments, { isKhmerDirect });
          let nextSegments = srtApplied.segments;
          let epVoiceChanged = srtApplied.voiceChangedCount;
          let epAudioInvalidated = srtApplied.audioInvalidatedCount;
          let epCsvSummary = null;

          const csvSlice = csvSliceByEpId.get(String(freshEp.id));
          if (csvSlice && csvSlice.cueCount > 0) {
            const voiceOnlyCues = csvSlice.cues.map((c) => ({ ...c, text: "" }));
            const csvApplied = applyGenderCsvSliceToSegments(nextSegments, voiceOnlyCues, defaultGender);
            nextSegments = csvApplied.segments;
            epVoiceChanged += csvApplied.voiceChangedCount;
            epAudioInvalidated = Math.max(
              srtApplied.audioInvalidatedCount,
              nextSegments.filter((s, i) => s.audioOutdated === true && existingSegments[i]?.audioOutdated !== true).length
            );
            epCsvSummary = {
              matchedCount: csvApplied.matchedCount,
              femaleCount: csvApplied.femaleCount,
              maleCount: csvApplied.maleCount,
              lowConfidenceCount: csvApplied.lowConfidenceCount,
              mixedCount: csvApplied.mixedCount,
              keepOriginalCount: csvApplied.keepOriginalCount || 0,
              keepOriginalAutoMarkedCount: csvApplied.keepOriginalAutoMarkedCount || 0,
              mixedCueCount: csvApplied.mixedCueCount || 0,
            };
          }

          const epKeepOriginalCount = nextSegments.filter((s) => s && s.keepOriginal === true).length;
          const epKeepOriginalAutoMarkedCount = nextSegments.filter((s) => s && s.keepOriginal === true && s.keepOriginalAutoMarked === true).length;
          const epMixedCueCount = Math.max(srtApplied.mixedCueCount || 0, epCsvSummary?.mixedCueCount || 0);

          const hasAnyRemainingAudio = nextSegments.some((s) => Boolean(s && !s.audioOutdated && (s.audioUrl || s.audioPath || s.audioFile)));
          const anyAudioInvalidated = srtApplied.mode === "imported_full" || epAudioInvalidated > 0 || epVoiceChanged > 0 || srtApplied.replacedCount > 0;

          freshEp.scriptData = {
            ...(srtApplied.mode === "matched_existing" ? (freshEp.scriptData || {}) : {}),
            mode: GENERATION_MODES.FAST_OCR,
            generationMode: "fast_ocr",
            ocrOnly: false,
            source: isKhmerDirect ? "imported_khmer_subtitles" : "imported_subtitles",
            subtitleLanguage: isKhmerDirect ? "khmer" : "chinese",
            importMode: effectiveSliceImportMode,
            translationProvider: resolvedSplitProvider,
            segments: nextSegments,
            hasScript: true,
            totalSegments: nextSegments.length,
            ...(epCsvSummary ? { genderCsvAppliedAt: updatedAt, genderCsvSummary: epCsvSummary } : {}),
            lastImportAt: updatedAt,
            updatedAt,
          };
          freshEp.generationMode = "fast_ocr";
          if (anyAudioInvalidated) {
            freshEp.status = isKhmerDirect ? (hasAnyRemainingAudio ? (freshEp.status || "translated") : "translated") : "imported";
            freshEp.audioGenerated = hasAnyRemainingAudio ? Boolean(freshEp.audioGenerated) : false;
            freshEp.hasAudio = hasAnyRemainingAudio;
            freshEp.audioOutdated = true;
            freshEp.fullAudioUrl = null;
            freshEp.fullAudioPath = null;
          } else if (!freshEp.status || freshEp.status === "uploaded" || freshEp.status === "ocr_ready") {
            freshEp.status = isKhmerDirect ? "translated" : "imported";
          }
          freshEp.lastModified = updatedAt;
          touched = true;

          totalReplacedClips += srtApplied.replacedCount;
          totalVoiceChanged += epVoiceChanged;
          totalAudioInvalidated += epAudioInvalidated;
          totalKeepOriginalCount += epKeepOriginalCount;
          totalKeepOriginalAutoMarkedCount += epKeepOriginalAutoMarkedCount;
          totalMixedCueCount += epMixedCueCount;

          results.push({
            episodeId: freshEp.id,
            episodeNumber: freshEp.episodeNumber,
            mode: srtApplied.mode,
            startSec: entry.startSec,
            endSec: entry.endSec,
            matchedCount: srtApplied.matchedCount,
            replacedCount: srtApplied.replacedCount,
            voiceChangedCount: epVoiceChanged,
            audioInvalidatedCount: epAudioInvalidated,
            segmentCount: nextSegments.length,
            ...(epCsvSummary || {}),
            keepOriginalCount: epKeepOriginalCount,
            keepOriginalAutoMarkedCount: epKeepOriginalAutoMarkedCount,
            mixedCueCount: epMixedCueCount,
          });
        }
        return touched;
      })
    );

    const updatedIds = new Set(results.map((r) => String(r.episodeId)));
    const unmatchedEpisodes = targetEpisodes
      .filter((ep) => !updatedIds.has(String(ep.id)))
      .map((ep) => {
        const info = unmatchedByEpId.get(String(ep.id));
        return {
          episodeId: ep.id,
          episodeNumber: ep.episodeNumber ?? null,
          title: ep.title || (ep.episodeNumber ? `EP${ep.episodeNumber}` : String(ep.id)),
          reasonCode: info?.reasonCode || "no_cues_in_time_range",
          reason: info?.reason || `No SRT cues matched ${ep.title || ep.id}.`,
        };
      });

    const updatedCount = results.length;
    const skippedCount = unmatchedEpisodes.length;
    const splitGenderBadge = totalGenderTagSummary.totalTagged > 0
      ? ` · 👩 ${totalGenderTagSummary.femaleCount} / 👨 ${totalGenderTagSummary.maleCount}`
      : "";
    const unmatchedSuffix = skippedCount > 0 ? ` · មិនផ្គូផ្គង ${skippedCount} ភាគ` : "";
    const msg = isKhmerDirect
      ? `កាត់ & Import Full Khmer .SRT ចូល ${updatedCount}/${targetEpisodes.length} ភាគ (ជំនួស ${totalReplacedClips} ឃ្លា${splitGenderBadge}${unmatchedSuffix})`
      : `កាត់ & Import Full .SRT ចូល ${updatedCount}/${targetEpisodes.length} ភាគ (ជំនួស ${totalReplacedClips} ឃ្លា${splitGenderBadge}${unmatchedSuffix})`;

    return res.json({
      success: true,
      message: msg,
      totalCues: splitResult.totalCues,
      totalEpisodes: targetEpisodes.length,
      updatedCount,
      matchedEpisodesCount: updatedCount,
      skippedCount,
      unmatchedCount: skippedCount,
      unmatchedEpisodes,
      replacedCount: totalReplacedClips,
      totalReplacedClips,
      voiceChangedCount: totalVoiceChanged,
      totalVoiceChanged,
      audioInvalidatedCount: totalAudioInvalidated,
      keepOriginalCount: totalKeepOriginalCount,
      keepOriginalAutoMarkedCount: totalKeepOriginalAutoMarkedCount,
      mixedCueCount: totalMixedCueCount,
      isKhmerDirect,
      translationProvider: resolvedSplitProvider,
      genderTagSummary: totalGenderTagSummary,
      results,
      updatedAt,
      lastImportAt: updatedAt,
      mergedCount: mergedByEpisode.reduce((total, row) => total + row.mergedCount, 0),
      mergedByEpisode,
      warnings: splitResult.warnings || [],
    });
  } catch (err) {
    console.error("[API] /api/dubbing/import-full-srt-split error:", err);
    return res.status(500).json({
      success: false,
      error: `Auto-Split Full .SRT បរាជ័យ: ${err.message}`,
    });
  }
});

/**
 * Gender / Voice CSV Import & Auto-Split Across Series Episodes
 * Supports clean CSV files (cue, part, start, end, gender, voice, median_f0_hz, voiced_frames, confidence, khmer_text).
 * - Explicit upload/import REPLACES Khmer text when CSV includes `khmer_text` (or optional `srtContent` is provided).
 * - Applies boy/girl gender + voice in the same upload.
 * - Invalidates old generated voice ONLY for clips whose Khmer text OR voice changed; unchanged clips keep their voice.
 * - Supports per-episode `part` matching (local timestamps) AND full-movie continuous timeline splitting.
 * - Returns honest matched/replaced counts + `unmatchedEpisodes` list with exact reasons.
 */
router.post("/dubbing/import-gender-csv", async (req, res) => {
  try {
    const {
      fileContent,
      seriesId = "series_default",
      episodeIds = null,
      defaultGender = "male",
      autoExpandFullCsv = false,
      srtContent = null,
    } = req.body || {};

    if (!fileContent || typeof fileContent !== "string" || !fileContent.trim()) {
      return res.status(400).json({
        success: false,
        error: "សូមជ្រើសរើស File CSV ភេទ/សំឡេង ដែលមានទិន្នន័យត្រឹមត្រូវ!",
      });
    }

    const parsedCsv = parseGenderCsvContent(fileContent);
    if (!parsedCsv.success || parsedCsv.cues.length === 0) {
      return res.status(400).json({
        success: false,
        error: parsedCsv.warnings?.[0] || "ការអាន File CSV បរាជ័យ — សូមពិនិត្យ header (start, end, gender, voice, khmer_text)!",
        validationErrors: parsedCsv.warnings || [],
      });
    }

    const seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true });
    if (!seriesMeta || !Array.isArray(seriesMeta.episodes) || seriesMeta.episodes.length === 0) {
      return res.status(404).json({
        success: false,
        error: `រកមិនឃើញភាគក្នុង Series "${seriesId}" ទេ — សូម Upload ឬ កាត់ភាគវីដេអូជាមុនសិន!`,
      });
    }

    const sortedAll = [...seriesMeta.episodes].sort(
      (a, b) => (Number(a.episodeNumber) || 0) - (Number(b.episodeNumber) || 0)
    );
    const idFilterSet = Array.isArray(episodeIds) && episodeIds.length > 0
      ? new Set(episodeIds.map((id) => String(id)))
      : null;
    const targetEpisodes = idFilterSet
      ? sortedAll.filter((ep) => idFilterSet.has(String(ep.id)))
      : sortedAll;

    if (targetEpisodes.length === 0) {
      return res.status(400).json({
        success: false,
        error: "មិនមានភាគគោលដៅសម្រាប់ Import CSV ទេ!",
      });
    }

    const allRanges = await buildEpisodeRangesForSeries(sortedAll, seriesId);

    let effectiveTargetEpisodes = targetEpisodes;
    let ranges = idFilterSet
      ? allRanges.filter((r) => idFilterSet.has(String(r.episodeId)))
      : allRanges;

    // When the sidebar full-series CSV uploader sends a partial selection (e.g. 1 episode auto-selected
    // on a stage tab) with a multi-episode CSV (EP01..EP26 / >1 episode timeline), expand to all episodes.
    if (
      autoExpandFullCsv &&
      idFilterSet &&
      sortedAll.length > 1 &&
      effectiveTargetEpisodes.length < sortedAll.length
    ) {
      const maxTargetDur = ranges.reduce((m, r) => Math.max(m, Number(r.durationSec) || 300), 300);
      if (isMultiEpisodeGenderCsv(parsedCsv, maxTargetDur)) {
        effectiveTargetEpisodes = sortedAll;
        ranges = allRanges;
      }
    }

    // Optional SRT content supplied alongside CSV: split/parse per episode so SRT Khmer text + CSV voice apply together
    const srtSegmentsByEpId = new Map();
    if (typeof srtContent === "string" && srtContent.trim()) {
      if (ranges.length === 1) {
        const parsedSingleSrt = parseSrtContent(srtContent, GENERATION_MODES.FAST_OCR, {
          importMode: "khmer_direct",
          subtitleLanguage: "khmer",
          skipTranslation: true,
        });
        if (parsedSingleSrt.success && parsedSingleSrt.segments.length > 0) {
          srtSegmentsByEpId.set(String(ranges[0].episodeId), deduplicateFastOcrCues(parsedSingleSrt.segments, defaultGender));
        }
      } else {
        const splitSrt = splitSrtContentAcrossEpisodes(srtContent, ranges);
        if (splitSrt.success) {
          for (const s of splitSrt.slices) {
            if (!s.srtContent || s.cueCount === 0) continue;
            const parsedSlice = parseSrtContent(s.srtContent, GENERATION_MODES.FAST_OCR, {
              importMode: "khmer_direct",
              subtitleLanguage: "khmer",
              skipTranslation: true,
            });
            if (parsedSlice.success && parsedSlice.segments.length > 0) {
              srtSegmentsByEpId.set(String(s.episodeId), deduplicateFastOcrCues(parsedSlice.segments, defaultGender));
            }
          }
        }
      }
    }

    const slices = splitCsvCuesAcrossEpisodes(parsedCsv.cues, ranges);
    const sliceByEpId = new Map();
    const unmatchedByEpId = new Map();
    for (const slice of slices) {
      if (slice.cueCount > 0) {
        sliceByEpId.set(String(slice.episodeId), slice);
      } else {
        unmatchedByEpId.set(String(slice.episodeId), {
          episodeId: slice.episodeId,
          episodeNumber: slice.episodeNumber ?? null,
          reasonCode: slice.unmatchedReasonCode || "no_cues_in_time_range",
          reason: slice.unmatchedReason || `No CSV cues matched episode ${slice.episodeId}.`,
        });
      }
    }

    const updatedAt = buildStrictUpdatedAt(
      Math.max(0, ...effectiveTargetEpisodes.map((e) => Math.max(e.scriptData?.updatedAt || 0, e.lastModified || 0)))
    );
    const results = [];
    let totalMatchedCues = 0;
    let totalReplacedClips = 0;
    let totalVoiceChanged = 0;
    let totalAudioInvalidated = 0;
    let totalFemale = 0;
    let totalMale = 0;
    let totalLowConfidence = 0;
    let totalMixed = 0;
    let totalKeepOriginalCount = 0;
    let totalKeepOriginalAutoMarkedCount = 0;
    let totalMixedCueCount = 0;

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        if (!freshSeries || !Array.isArray(freshSeries.episodes)) return false;
        let touched = false;
        for (const freshEp of freshSeries.episodes) {
          const epKey = String(freshEp.id);
          const slice = sliceByEpId.get(epKey);
          if (!slice) continue;

          let workingSegments = Array.isArray(freshEp.scriptData?.segments) ? freshEp.scriptData.segments : [];
          let srtReplacedCount = 0;
          let srtAudioInvalidated = 0;
          let srtMixedCueCount = 0;

          // If SRT content was provided in the same upload, replace Khmer text from SRT first
          const epSrtSegs = srtSegmentsByEpId.get(epKey);
          if (Array.isArray(epSrtSegs) && epSrtSegs.length > 0) {
            const srtApplied = applySrtSegmentsToExisting(workingSegments, epSrtSegs, { isKhmerDirect: true });
            workingSegments = srtApplied.segments;
            srtReplacedCount = srtApplied.replacedCount;
            srtAudioInvalidated = srtApplied.audioInvalidatedCount;
            srtMixedCueCount = srtApplied.mixedCueCount || 0;
          }

          // When SRT already supplied Khmer text for this episode, let CSV apply voice/gender without clobbering SRT text
          const effectiveCsvCues = (Array.isArray(epSrtSegs) && epSrtSegs.length > 0)
            ? slice.cues.map((c) => ({ ...c, text: "" }))
            : slice.cues;

          const applied = applyGenderCsvSliceToSegments(workingSegments, effectiveCsvCues, defaultGender);
          if (!Array.isArray(applied.segments) || applied.segments.length === 0) {
            unmatchedByEpId.set(epKey, {
              episodeId: freshEp.id,
              episodeNumber: freshEp.episodeNumber ?? null,
              reasonCode: "no_existing_script_and_no_text",
              reason: "Episode has no existing script and CSV has no khmer_text column to create segments.",
            });
            continue;
          }
          if (applied.mode === "matched_existing" && applied.matchedCount === 0 && srtReplacedCount === 0) {
            unmatchedByEpId.set(epKey, {
              episodeId: freshEp.id,
              episodeNumber: freshEp.episodeNumber ?? null,
              reasonCode: "no_matching_timestamps",
              reason: `CSV had ${slice.cueCount} row(s) in range, but none matched this episode's segment timestamps.`,
            });
            continue;
          }

          const epReplacedCount = srtReplacedCount + (applied.replacedCount || 0);
          const epAudioInvalidated = Math.max(srtAudioInvalidated, applied.audioInvalidatedCount || 0);
          const epKeepOriginalCount = applied.segments.filter((s) => s && s.keepOriginal === true).length;
          const epKeepOriginalAutoMarkedCount = applied.segments.filter((s) => s && s.keepOriginal === true && s.keepOriginalAutoMarked === true).length;
          const epMixedCueCount = (Array.isArray(epSrtSegs) && epSrtSegs.length > 0)
            ? srtMixedCueCount
            : (applied.mixedCueCount || 0);
          const isFullImport = applied.mode === "imported_full";
          const hasAnyRemainingAudio = applied.segments.some((s) => Boolean(s && !s.audioOutdated && (s.audioUrl || s.audioPath || s.audioFile)));

          freshEp.scriptData = {
            ...(freshEp.scriptData || {}),
            mode: freshEp.scriptData?.mode || GENERATION_MODES.FAST_OCR,
            generationMode: freshEp.scriptData?.generationMode || "fast_ocr",
            ocrOnly: false,
            source: isFullImport
              ? (parsedCsv.hasKhmerText ? "imported_khmer_subtitles" : "imported_subtitles")
              : (freshEp.scriptData?.source || "imported_khmer_subtitles"),
            segments: applied.segments,
            hasScript: true,
            totalSegments: applied.segments.length,
            genderCsvAppliedAt: updatedAt,
            lastImportAt: updatedAt,
            genderCsvSummary: {
              matchedCount: applied.matchedCount,
              replacedCount: epReplacedCount,
              audioInvalidatedCount: epAudioInvalidated,
              femaleCount: applied.femaleCount,
              maleCount: applied.maleCount,
              lowConfidenceCount: applied.lowConfidenceCount,
              mixedCount: applied.mixedCount,
              keepOriginalCount: epKeepOriginalCount,
              keepOriginalAutoMarkedCount: epKeepOriginalAutoMarkedCount,
              mixedCueCount: epMixedCueCount,
              pronounHintCount: applied.segments.filter((s) => Boolean(s.addressee || s.relationshipType || s.pronounPair)).length,
            },
            updatedAt,
          };

          if (isFullImport) {
            freshEp.generationMode = "fast_ocr";
            freshEp.status = parsedCsv.hasKhmerText ? "translated" : "imported";
            freshEp.audioGenerated = false;
            freshEp.hasAudio = false;
            freshEp.audioOutdated = true;
            freshEp.fullAudioUrl = null;
            freshEp.fullAudioPath = null;
          } else if (applied.voiceChangedCount > 0 || epReplacedCount > 0 || epAudioInvalidated > 0) {
            freshEp.audioOutdated = true;
            freshEp.fullAudioUrl = null;
            freshEp.fullAudioPath = null;
            if (!hasAnyRemainingAudio) {
              freshEp.audioGenerated = false;
              freshEp.hasAudio = false;
            }
          }
          freshEp.lastModified = updatedAt;

          touched = true;
          totalMatchedCues += applied.matchedCount;
          totalReplacedClips += epReplacedCount;
          totalVoiceChanged += applied.voiceChangedCount;
          totalAudioInvalidated += epAudioInvalidated;
          totalFemale += applied.femaleCount;
          totalMale += applied.maleCount;
          totalLowConfidence += applied.lowConfidenceCount;
          totalMixed += applied.mixedCount;
          totalKeepOriginalCount += epKeepOriginalCount;
          totalKeepOriginalAutoMarkedCount += epKeepOriginalAutoMarkedCount;
          totalMixedCueCount += epMixedCueCount;

          results.push({
            episodeId: freshEp.id,
            episodeNumber: freshEp.episodeNumber,
            mode: applied.mode,
            matchedCount: applied.matchedCount,
            replacedCount: epReplacedCount,
            voiceChangedCount: applied.voiceChangedCount,
            audioInvalidatedCount: epAudioInvalidated,
            segmentCount: applied.segments.length,
            femaleCount: applied.femaleCount,
            maleCount: applied.maleCount,
            lowConfidenceCount: applied.lowConfidenceCount,
            keepOriginalCount: epKeepOriginalCount,
            keepOriginalAutoMarkedCount: epKeepOriginalAutoMarkedCount,
            mixedCueCount: epMixedCueCount,
          });
        }
        return touched;
      })
    );

    const updatedIds = new Set(results.map((r) => String(r.episodeId)));
    const unmatchedEpisodes = effectiveTargetEpisodes
      .filter((ep) => !updatedIds.has(String(ep.id)))
      .map((ep) => {
        const info = unmatchedByEpId.get(String(ep.id));
        return {
          episodeId: ep.id,
          episodeNumber: ep.episodeNumber ?? null,
          title: ep.title || (ep.episodeNumber ? `EP${ep.episodeNumber}` : String(ep.id)),
          reasonCode: info?.reasonCode || "no_cues_in_time_range",
          reason: info?.reason || `No CSV rows matched ${ep.title || ep.id}.`,
        };
      });

    const updatedCount = results.length;
    const unmatchedCount = unmatchedEpisodes.length;
    const lowBadge = totalLowConfidence > 0 ? ` · ⚠️ Low ${totalLowConfidence}` : "";
    const replacedBadge = totalReplacedClips > 0 ? ` · ជំនួសអត្ថបទ ${totalReplacedClips} ឃ្លា` : "";
    const unmatchedBadge = unmatchedCount > 0 ? ` · មិនផ្គូផ្គង ${unmatchedCount} ភាគ` : "";
    const msg = `Import CSV ភេទ/សំឡេង ជោគជ័យ ${updatedCount}/${effectiveTargetEpisodes.length} ភាគ (👩 ${totalFemale} · 👨 ${totalMale}${replacedBadge}${lowBadge}${unmatchedBadge})!`;

    return res.json({
      success: true,
      message: msg,
      mergedCount: parsedCsv.mergedCount,
      mergedClips: parsedCsv.mergedClips,
      totalCsvRows: parsedCsv.cues.length + parsedCsv.mergedCount,
      totalEpisodes: effectiveTargetEpisodes.length,
      updatedCount,
      matchedEpisodesCount: updatedCount,
      unmatchedCount,
      unmatchedEpisodes,
      totalMatchedCues,
      replacedCount: totalReplacedClips,
      totalReplacedClips,
      totalVoiceChanged,
      voiceChangedCount: totalVoiceChanged,
      audioInvalidatedCount: totalAudioInvalidated,
      keepOriginalCount: totalKeepOriginalCount,
      keepOriginalAutoMarkedCount: totalKeepOriginalAutoMarkedCount,
      mixedCueCount: totalMixedCueCount,
      genderCsvSummary: {
        femaleCount: totalFemale,
        maleCount: totalMale,
        lowConfidenceCount: totalLowConfidence,
        mixedCount: totalMixed,
        keepOriginalCount: totalKeepOriginalCount,
        keepOriginalAutoMarkedCount: totalKeepOriginalAutoMarkedCount,
        mixedCueCount: totalMixedCueCount,
        pronounHintCount: parsedCsv.summary?.pronounHintCount || 0,
      },
      results,
      updatedAt,
      lastImportAt: updatedAt,
      warnings: parsedCsv.warnings,
    });
  } catch (err) {
    console.error("[API] /api/dubbing/import-gender-csv error:", err);
    return res.status(500).json({
      success: false,
      error: `Import CSV ភេទ/សំឡេង បរាជ័យ: ${err.message}`,
    });
  }
});

/**
 * ChatGPT 1-Click SRT Bridge — Lossless Zero-API Save Endpoint
 * Saves Khmer translations pasted from ChatGPT Web directly into the target episode:
 * - sourceMode='episode': merges Khmer text 1:1 onto existing segments (preserving speakers, voices, timestamps)
 * - sourceMode='external_srt': creates canonical Khmer segments ready for Edge TTS (0 Gemini API calls)
 */
router.post("/dubbing/apply-bridge-script", async (req, res) => {
  try {
    const {
      seriesId = "series_default",
      episodeId = "ep_1",
      segments = [],
      sourceMode = "episode",
      defaultGender = "male",
    } = req.body || {};

    if (!Array.isArray(segments) || segments.length === 0) {
      return res.status(400).json({
        success: false,
        error: "មិនមានទិន្នន័យឃ្លា Subtitle សម្រាប់រក្សាទុកទេ!",
      });
    }

    const defVoiceGender = String(defaultGender || "male").toLowerCase() === "female" ? "female" : "male";
    const defVoiceId = defVoiceGender === "female" ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";

    const seriesMeta = getSeriesMetadata(seriesId);
    const targetEp = (seriesMeta?.episodes || []).find((e) => String(e.id) === String(episodeId));

    // Backup existing script before replacing
    if (targetEp?.scriptData?.segments?.length > 0) {
      try {
        const seriesCleanId = sanitizeProjectName(seriesId);
        const episodeCleanId = sanitizeEpisodeId(episodeId);
        const seriesDir = path.join(uploadsDir, "projects", seriesCleanId);
        const episodeDir = path.join(seriesDir, "episodes", episodeCleanId);
        const backupsDir = path.join(episodeDir, "backups");
        if (!fs.existsSync(backupsDir)) {
          fs.mkdirSync(backupsDir, { recursive: true });
        }
        const now = Date.now();
        fs.writeFileSync(
          path.join(backupsDir, `script_backup_bridge_${now}.json`),
          JSON.stringify(targetEp.scriptData, null, 2),
          "utf8"
        );
        const seriesJsonPath = path.join(seriesDir, "series.json");
        if (fs.existsSync(seriesJsonPath)) {
          fs.copyFileSync(seriesJsonPath, path.join(seriesDir, `series.json.backup_${now}`));
        }
      } catch (backupErr) {
        return res.status(500).json({
          success: false,
          error: `Bridge Safety Error: Could not create backup (${backupErr.message}).`,
        });
      }
    }

    const buildNormalizedSegments = (existingSegments = []) => {
      const canMergeExisting =
        sourceMode === "episode" &&
        Array.isArray(existingSegments) &&
        existingSegments.length === segments.length;

      if (canMergeExisting) {
        return existingSegments.map((orig, idx) => {
          const incoming = segments[idx] || {};
          const rawNextKhmer = String(incoming.khmerTranslatedText || incoming.khmerText || incoming.khmer || "").trim();
          const tagInfo = extractLeadingGenderTag(rawNextKhmer);
          const nextKhmer = tagInfo.text;
          if (!nextKhmer) return { ...orig };
          const prevKhmer = String(orig.khmerTranslatedText || orig.khmerText || orig.khmer || "").trim();
          const genderChanged = Boolean(tagInfo.gender && tagInfo.gender !== orig.voiceGender);
          const changed = nextKhmer !== prevKhmer || genderChanged;
          const tagVoicePatch = tagInfo.gender
            ? {
                voiceGender: tagInfo.gender,
                gender: tagInfo.gender,
                speakerGender: tagInfo.gender.toUpperCase(),
                voiceId: tagInfo.khmerVoiceId,
                khmerVoiceId: tagInfo.khmerVoiceId,
                voice: tagInfo.khmerVoiceId,
                voiceAssignmentSource: "srt_gender_tag",
                speakerStatus: "verified",
                speakerVerified: true,
                unverifiedSpeaker: false,
              }
            : {};
          return {
            ...orig,
            ...tagVoicePatch,
            khmerTranslatedText: nextKhmer,
            khmerText: nextKhmer,
            khmer: nextKhmer,
            textKh: nextKhmer,
            translationStatus: "translated",
            status: "translated",
            translationSource: "chatgpt_srt_bridge",
            reviewNeeded: false,
            uncertainOcr: false,
            ocrDisagreement: false,
            audioOutdated: changed ? true : Boolean(orig.audioOutdated),
          };
        });
      }

      return segments.map((seg, idx) => {
        const rawKmText = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || "").trim();
        const kmTagInfo = extractLeadingGenderTag(rawKmText);
        const kmText = kmTagInfo.text;
        const rawOrigText = String(seg.originalChineseText || seg.chineseText || seg.text || rawKmText).trim();
        const origTagInfo = extractLeadingGenderTag(rawOrigText);
        const origText = origTagInfo.text || kmText;
        const activeTag = kmTagInfo.hasTag ? kmTagInfo : origTagInfo;
        const isTranslated = Boolean(kmText) && (/[\u1780-\u17FF]/.test(kmText) || seg.translationStatus === "translated");
        const segGender = activeTag.gender
          ? activeTag.gender
          : (String(seg.voiceGender || seg.gender || "").toLowerCase() === "female"
              ? "female"
              : (String(seg.voiceGender || seg.gender || "").toLowerCase() === "male" ? "male" : defVoiceGender));
        const segVoiceId = activeTag.khmerVoiceId || seg.voiceId || seg.khmerVoiceId || (segGender === "female" ? "km-KH-SreymomNeural" : defVoiceId);

        const canonical = createCanonicalSegment(
          {
            ...seg,
            startSec: Number.isFinite(Number(seg.startSec)) ? Number(seg.startSec) : idx * 2,
            endSec: Number.isFinite(Number(seg.endSec)) ? Number(seg.endSec) : idx * 2 + 2,
            originalChineseText: origText,
            chineseText: origText,
            text: isTranslated ? kmText : origText,
            khmerTranslatedText: isTranslated ? kmText : "",
            khmerText: isTranslated ? kmText : "",
            khmer: isTranslated ? kmText : "",
            textKh: isTranslated ? kmText : "",
            ...(activeTag.speaker ? { speaker: activeTag.speaker, speakerName: activeTag.speaker, speakerId: activeTag.speakerId } : {}),
            ...(activeTag.gender ? { voiceAssignmentSource: "srt_gender_tag", speakerStatus: "verified", speakerVerified: true, unverifiedSpeaker: false, genderConfidence: 0.99 } : {}),
            voiceGender: segGender,
            voiceId: segVoiceId,
            khmerVoiceId: segVoiceId,
            source: "chatgpt_srt_bridge",
            translationSource: "chatgpt_srt_bridge",
            translationStatus: isTranslated ? "translated" : "review_needed",
            status: isTranslated ? "translated" : "needs_translation",
          },
          idx,
          GENERATION_MODES.FAST_OCR
        );
        return {
          ...canonical,
          id: idx + 1,
          segmentId: idx + 1,
          voiceGender: segGender,
          voiceId: segVoiceId,
          khmerVoiceId: segVoiceId,
          voice: segVoiceId,
          audioOutdated: true,
        };
      });
    };

    const updatedAt = Date.now();
    let persisted = false;
    let finalSegments = buildNormalizedSegments(targetEp?.scriptData?.segments || []);

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        const freshTargetEp = (freshSeries?.episodes || []).find((e) => String(e.id) === String(episodeId));
        if (!freshTargetEp) return false;

        finalSegments = buildNormalizedSegments(freshTargetEp?.scriptData?.segments || []);
        const anyChanged = finalSegments.some((s) => Boolean(s.audioOutdated));

        const prevGenMode = freshTargetEp.scriptData?.generationMode;
        const resolvedGenMode = (!prevGenMode || prevGenMode === "ocr_only") ? "fast_ocr" : prevGenMode;
        const prevSource = freshTargetEp.scriptData?.source;
        const resolvedSource = (sourceMode === "external_srt" || prevSource === "ocr_only_srt")
          ? "chatgpt_srt_bridge"
          : (prevSource || "chatgpt_srt_bridge");

        freshTargetEp.scriptData = {
          ...(freshTargetEp.scriptData || {}),
          mode: GENERATION_MODES.FAST_OCR,
          generationMode: resolvedGenMode,
          ocrOnly: false,
          source: resolvedSource,
          translationSource: "chatgpt_srt_bridge",
          segments: finalSegments,
          hasScript: finalSegments.length > 0,
          totalSegments: finalSegments.length,
          updatedAt,
        };
        freshTargetEp.generationMode = (!freshTargetEp.generationMode || freshTargetEp.generationMode === "ocr_only")
          ? "fast_ocr"
          : freshTargetEp.generationMode;
        freshTargetEp.status = "translated";
        if (sourceMode === "external_srt") {
          freshTargetEp.audioGenerated = false;
          freshTargetEp.hasAudio = false;
          freshTargetEp.audioOutdated = true;
          freshTargetEp.fullAudioUrl = null;
          freshTargetEp.fullAudioPath = null;
        } else if (anyChanged) {
          freshTargetEp.audioOutdated = true;
          freshTargetEp.fullAudioUrl = null;
          freshTargetEp.fullAudioPath = null;
        }
        persisted = true;
        return true;
      })
    );

    const translatedCount = finalSegments.filter((s) => Boolean(String(s.khmerTranslatedText || s.khmerText || s.khmer || "").trim())).length;

    return res.json({
      success: true,
      message: `រក្សាទុក Script ពី ChatGPT SRT Bridge ជោគជ័យ! (${translatedCount}/${finalSegments.length} ឃ្លា · 0 Gemini API)`,
      count: finalSegments.length,
      translatedCount,
      segments: finalSegments,
      geminiCallsCount: 0,
      persisted,
      updatedAt,
    });
  } catch (err) {
    console.error("[API] /api/dubbing/apply-bridge-script error:", err);
    return res.status(500).json({
      success: false,
      error: `រក្សាទុក ChatGPT SRT Bridge បរាជ័យ: ${err.message}`,
    });
  }
});

/**
 * Fresh Character Rescan for an Episode or Entire Series.
 * Re-discovers characters from current source video + dialogue + acoustic pitch WITHOUT touching:
 * - Stage 3 OCR caches
 * - Original Chinese subtitles, Khmer translations, immutable sourceCueId, or timeline positions
 * - Manual character/voice overrides
 * - Existing TTS MP3s wherever voiceId did not change
 */
router.post(["/dubbing/rescan-characters", "/rescan-characters"], async (req, res) => {
  if (req.socket) {
    req.socket.setTimeout(0);
    if (typeof req.socket.setKeepAlive === "function") {
      req.socket.setKeepAlive(true, 10000);
    }
  }
  if (typeof res.setTimeout === "function") {
    res.setTimeout(0);
  }
  try {
    const {
      seriesId,
      episodeId = null,
      scope = "episode",
      clearStaleRegistry = true,
      apiKey: bodyApiKey = null,
      modelName = null,
    } = req.body || {};

    if (!seriesId) {
      return res.status(400).json({ success: false, error: "seriesId is required" });
    }
    if (String(scope || "episode").toLowerCase() !== "series" && !episodeId) {
      return res.status(400).json({ success: false, error: "episodeId is required for episode scope" });
    }

    const seriesMeta = getSeriesMetadata(seriesId);
    if (!seriesMeta) {
      return res.status(404).json({ success: false, error: `Series not found: ${seriesId}` });
    }

    const { rescanEpisodeOrSeriesCharacters, isUnnamedCharacterId } = require("../services/pipeline/speakerIdentificationService");
    const { isPlaceholderSpeakerName, isPositionalSpeakerId } = require("../models/speakerRegistry");

    const keys = extractAllGeminiKeys(bodyApiKey);
    const effectiveApiKey = bodyApiKey || keys[0] || process.env.GEMINI_API_KEY || null;

    const scanResult = await rescanEpisodeOrSeriesCharacters({
      seriesMeta,
      episodeId,
      scope,
      clearStaleRegistry: clearStaleRegistry !== false,
      resolveVideoPath: (rawRef) => {
        const direct = rawRef ? resolveMediaFile(rawRef) : null;
        if (direct && fs.existsSync(direct)) return direct;
        return null;
      },
      apiKey: effectiveApiKey,
      modelName,
    });

    let updatedGlossaryCharacters = [];
    let finalSeriesSpeakerMap = scanResult.seriesSpeakerMap || {};

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        if (!freshSeries) return false;
        const resultByEpId = new Map(
          scanResult.episodeResults.map((r) => [String(r.episodeId), r])
        );
        for (const ep of freshSeries.episodes || []) {
          const epRes = resultByEpId.get(String(ep.id));
          if (!epRes) continue;
          if (!ep.scriptData) ep.scriptData = {};
          ep.scriptData.segments = epRes.segments;
          ep.scriptData.updatedAt = Date.now();
          ep.scriptSegments = epRes.segments;
          ep.speakerRegistry = epRes.speakerRegistry;
          if (epRes.hasAudioOutdated) {
            ep.isAudioOutdated = true;
            ep.audioOutdated = true;
          }
          ep.updatedAt = Date.now();
        }

        freshSeries.seriesSpeakerMap = finalSeriesSpeakerMap;

        const baseChars = clearStaleRegistry !== false
          ? (Array.isArray(freshSeries.glossary?.characters)
              ? freshSeries.glossary.characters.filter((c) => c && c.manualCharacterOverridden === true)
              : [])
          : (Array.isArray(freshSeries.glossary?.characters)
              ? freshSeries.glossary.characters.filter((c) => c && !isPlaceholderSpeakerName(c.name || c.khmerName) && !isPositionalSpeakerId(c.id || c.speakerId) && !isUnnamedCharacterId(c.characterId || c.id))
              : []);

        const mergedChars = [...baseChars];
        const uniqueMapEntries = new Map();
        for (const entry of Object.values(finalSeriesSpeakerMap)) {
          if (entry && entry.speakerId && entry.name && !isPlaceholderSpeakerName(entry.name) && !isUnnamedCharacterId(entry.characterId || entry.speakerId) && !uniqueMapEntries.has(entry.speakerId)) {
            uniqueMapEntries.set(entry.speakerId, entry);
          }
        }
        for (const entry of uniqueMapEntries.values()) {
          const idx = mergedChars.findIndex(
            (c) => c && (c.id === entry.speakerId || (entry.characterId && c.characterId === entry.characterId) || String(c.name || "").trim() === entry.name)
          );
          if (idx === -1) {
            mergedChars.push({
              id: entry.speakerId,
              speakerId: entry.speakerId,
              characterId: entry.characterId || null,
              seriesId: freshSeries.id,
              name: entry.name,
              khmerName: entry.name,
              aliases: Array.isArray(entry.aliases) ? entry.aliases : [entry.name],
              gender: entry.gender,
              characterGender: entry.characterGender || entry.speakerGender || entry.gender,
              voiceActorTimbre: entry.voiceActorTimbre || entry.speakerGender || entry.gender,
              voiceId: entry.voiceId,
              khmerVoiceId: entry.khmerVoiceId,
              recognitionConfidence: entry.recognitionConfidence ?? null,
              characterNameConfidence: entry.characterNameConfidence ?? null,
              hasVerifiedName: entry.hasVerifiedName !== false,
              visualAppearance: entry.visualAppearance || null,
              voiceTimbreDesc: entry.voiceTimbreDesc || null,
              voiceAssignmentSource: entry.voiceAssignmentSource,
              userOverridden: Boolean(entry.userOverridden),
              manualCharacterOverridden: Boolean(entry.manualCharacterOverridden),
            });
          }
        }
        updatedGlossaryCharacters = mergedChars;
        freshSeries.glossary = {
          ...(freshSeries.glossary || {}),
          characters: mergedChars,
          relationships: Array.isArray(freshSeries.glossary?.relationships)
            ? freshSeries.glossary.relationships
            : [],
        };
        return true;
      })
    );

    const activeEpResult = episodeId
      ? scanResult.episodeResults.find((r) => String(r.episodeId) === String(episodeId))
      : scanResult.episodeResults[0];
    const totalChangedVoiceCues = scanResult.episodeResults.reduce((acc, r) => acc + (r.changedVoiceCuesCount || 0), 0);
    const totalPreservedAudioCues = scanResult.episodeResults.reduce((acc, r) => acc + (r.preservedAudioCount || 0), 0);

    res.json({
      success: true,
      scope: scanResult.scope,
      seriesId,
      episodeId: activeEpResult?.episodeId || episodeId || null,
      episodesScanned: scanResult.episodeResults.length,
      changedVoiceCuesCount: totalChangedVoiceCues,
      preservedAudioCount: totalPreservedAudioCues,
      segments: activeEpResult?.segments || null,
      speakerRegistry: activeEpResult?.speakerRegistry || null,
      seriesSpeakerMap: finalSeriesSpeakerMap,
      glossaryCharacters: updatedGlossaryCharacters,
      episodeResults: scanResult.episodeResults.map((r) => ({
        episodeId: r.episodeId,
        changedVoiceCuesCount: r.changedVoiceCuesCount,
        preservedAudioCount: r.preservedAudioCount,
        castCount: r.castCount,
        geminiCallsCount: r.geminiCallsCount,
      })),
    });
  } catch (err) {
    console.error("[RescanCharacters] Error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Targeted Duplicate Introduction Repair for an Existing Saved Episode.
 * Consolidates repeated/fragmented introduction cues (vertical cards, OCR fluctuations,
 * bottom-ROI overhang tails) into ONE narration cue without regenerating the entire episode.
 * Strictly preserves manual edits, immutable non-fragment sourceCueIds, dialogue, and unaffected audio MP3s.
 */
router.post(["/dubbing/repair-introductions", "/repair-introductions"], async (req, res) => {
  try {
    const {
      seriesId,
      episodeId,
      synthesizeMissingAudio = true,
      narratorGender = null,
    } = req.body || {};

    if (!seriesId || !episodeId) {
      return res.status(400).json({ success: false, error: "seriesId and episodeId are required" });
    }

    const seriesMeta = getSeriesMetadata(seriesId);
    if (!seriesMeta) {
      return res.status(404).json({ success: false, error: `Series not found: ${seriesId}` });
    }
    const targetEp = (seriesMeta.episodes || []).find((e) => String(e.id) === String(episodeId));
    if (!targetEp) {
      return res.status(404).json({ success: false, error: `Episode not found: ${episodeId}` });
    }

    const { repairEpisodeIntroductions } = require("../services/pipeline/introductionRepairService");
    const { generateSegmentTTS } = require("../services/pipeline/stages/stage9_generateSegmentTTS");

    const cleanSeriesId = sanitizeProjectName(seriesId);
    const cleanEpisodeId = sanitizeEpisodeId(episodeId);
    const sampleWithAudio = (targetEp.scriptData?.segments || targetEp.scriptSegments || []).find((s) => s?.audioPath);
    const segAudioDir = sampleWithAudio?.audioPath
      ? path.dirname(sampleWithAudio.audioPath)
      : path.join(uploadsDir, "projects", cleanSeriesId, "episodes", cleanEpisodeId, "audio");

    const synthesizeSingleSegmentFn = synthesizeMissingAudio
      ? async ({ segment }) => {
          const singleRes = await generateSegmentTTS({
            segments: [segment],
            speakerRegistry: targetEp.speakerRegistry || {},
            audioDir: segAudioDir,
            baseUploadsDir: uploadsDir,
            seriesId: String(seriesId),
            episodeId: String(episodeId),
            defaultVoiceId: segment.voiceId || segment.khmerVoiceId || "km-KH-PisethNeural",
            forceRegen: true,
          });
          return Array.isArray(singleRes?.segmentsWithAudio) && singleRes.segmentsWithAudio[0]
            ? singleRes.segmentsWithAudio[0]
            : null;
        }
      : null;

    const repairRes = await repairEpisodeIntroductions({
      seriesMeta,
      episode: targetEp,
      narratorGender: narratorGender || targetEp.narratorGender || seriesMeta.narratorGender || "male",
      synthesizeSingleSegmentFn,
      uploadsRoot: uploadsDir,
    });

    if (repairRes.changed) {
      await withSeriesMetadataLock(seriesId, () =>
        updateSeriesMetadata(seriesId, (freshSeries) => {
          if (!freshSeries) return false;
          const ep = (freshSeries.episodes || []).find((e) => String(e.id) === String(episodeId));
          if (!ep) return false;
          if (!ep.scriptData) ep.scriptData = {};
          ep.scriptData.segments = repairRes.segments;
          ep.scriptData.updatedAt = Date.now();
          ep.scriptSegments = repairRes.segments;
          ep.speakerRegistry = repairRes.speakerRegistry;
          ep.fullAudioPath = null;
          ep.fullAudioUrl = null;
          ep.masterAudioSignature = null;
          ep.audioOutdated = true;
          ep.isAudioOutdated = true;
          ep.updatedAt = Date.now();
          return true;
        })
      );
    }

    res.json({
      success: true,
      seriesId,
      episodeId,
      changed: repairRes.changed,
      consolidatedGroupsCount: repairRes.consolidatedGroupsCount,
      removedDuplicatesCount: repairRes.removedDuplicatesCount,
      synthesizedCount: repairRes.synthesizedCount,
      preservedAudioCount: repairRes.preservedAudioCount,
      segmentsCount: repairRes.segments.length,
      segments: repairRes.segments,
      speakerRegistry: repairRes.speakerRegistry,
    });
  } catch (err) {
    console.error("[RepairIntroductions] Error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * Auto-Translate an existing episode's extracted Chinese .SRT (10-Step `ocr_ready` or raw segments)
 * into natural spoken Khmer using OpenAI GPT (or Gemini) without re-running Stage 3 OCR / Stage 4 ASR.
 */
router.post("/scripts/translate-ocr-episode", async (req, res) => {
  try {
    const {
      seriesId = "series_default",
      episodeId = "ep_1",
      translationProvider = "auto",
      apiKey = null,
      modelName = null,
      narratorGender = null,
      genre = null,
      customPrompt = "",
    } = req.body || {};

    const seriesMeta = getSeriesMetadata(seriesId, { forceDisk: true });
    if (!seriesMeta) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញ Series: ${seriesId}` });
    }
    const targetEp = (seriesMeta.episodes || []).find((e) => String(e.id) === String(episodeId));
    if (!targetEp) {
      return res.status(404).json({ success: false, error: `រកមិនឃើញភាគ: ${episodeId}` });
    }
    const existingSegments = Array.isArray(targetEp.scriptData?.segments) ? targetEp.scriptData.segments : [];
    if (existingSegments.length === 0) {
      return res.status(400).json({ success: false, error: "ភាគនេះមិនទាន់មានឃ្លា Subtitle ចិនសម្រាប់បកប្រែទេ" });
    }

    const providerUsed = resolveJobTranslationProvider(translationProvider, seriesMeta?.translationProvider);
    let aiClient = null;
    let resolvedModel = modelName;

    if (providerUsed === "openai") {
      const oaiKeys = extractAllOpenAIKeys();
      if (oaiKeys.length === 0) {
        return res.status(400).json({
          success: false,
          error: "OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)",
        });
      }
      aiClient = createSmartOpenAIClient();
      resolvedModel = resolveOpenAIPrimaryModel(modelName);
    } else if (providerUsed === "muse4ai") {
      if (!isMuse4AIConfigured()) {
        return res.status(400).json({
          success: false,
          error: "MUSE4AI_API_KEY មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (Muse-only mode: Gemini disabled)",
        });
      }
      aiClient = createSmartMuse4AIClient({ employee: "translator", disableGeminiFallback: true });
      resolvedModel = `muse4ai:@${aiClient.employee}`;
    } else {
      const geminiKeys = extractAllGeminiKeys(apiKey);
      if (geminiKeys.length === 0) {
        return res.status(400).json({
          success: false,
          error: "Gemini API Key មិនទាន់បានកំណត់ទេ",
        });
      }
      aiClient = createSmartGenAIClient(geminiKeys.join(","));
    }

    const effNarratorGender = narratorGender || targetEp.narratorGender || seriesMeta.narratorGender || "male";
    const effGenre = genre || targetEp.scriptData?.genre || seriesMeta.genre || "auto";
    const effDurationSec = Number(targetEp.duration || targetEp.video?.duration || 0) ||
      Math.max(...existingSegments.map((s) => Number(s.endSec || 0)), 0);

    const translatePronounCtx = buildPronounTranslationContext(seriesMeta, targetEp);
    const scriptResult = await generateModeSpecificScript({
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
      generationMode: GENERATION_MODES.FAST_OCR,
      reconciledSegments: existingSegments,
      durationSec: effDurationSec,
      aiClient,
      modelName: resolvedModel,
      userDirection: customPrompt || targetEp.scriptData?.customPrompt || seriesMeta.customPrompt || "",
      narratorGender: effNarratorGender,
      seriesGlossary: translatePronounCtx.seriesGlossary,
      ...(translatePronounCtx.castRegistry ? { castRegistry: translatePronounCtx.castRegistry } : {}),
      seriesId,
      episodeId,
      genre: effGenre,
      force: true,
    });

    const validationRes = await translateAndValidateKhmer({
      scriptSegments: scriptResult.scriptSegments,
      sourceCues: existingSegments,
      mode: GENERATION_MODES.MODE_A_DIALOGUE,
    });

    const syncRes = syncSegmentsWithSpeakerRegistry(validationRes.validatedSegments, {
      seriesSpeakerMap: seriesMeta.seriesSpeakerMap || {},
    });
    const rawFinalSegments = syncRes.segments || validationRes.validatedSegments;
    const prevTextById = new Map(
      existingSegments.map((s) => [String(s?.segmentId ?? s?.id ?? ""), getSegmentKhmerText(s)])
    );
    const epHadPriorAudio = Boolean(
      targetEp.audioGenerated ||
      targetEp.hasAudio ||
      targetEp.fullAudioUrl ||
      targetEp.fullAudioPath ||
      existingSegments.some((s) => Boolean(s && (s.audioUrl || s.audioPath || s.audioFile || s.audioGenerated)))
    );
    const finalSegments = rawFinalSegments.map((seg) => {
      if (!seg || typeof seg !== "object" || isSegmentSkipTts(seg) || seg.ttsStatus === "empty_text") return seg;
      const nextText = getSegmentKhmerText(seg);
      if (!nextText) return seg;
      const idKey = String(seg.segmentId ?? seg.id ?? "");
      const prevText = prevTextById.get(idKey) || "";
      const hasAudioRef = Boolean(seg.audioUrl || seg.audioPath || seg.audioFile);
      const changed = !prevText || prevText !== nextText;
      if (epHadPriorAudio || hasAudioRef || changed) {
        return {
          ...seg,
          audioOutdated: true,
          audioGenerated: false,
          ttsStatus: hasAudioRef ? "outdated" : (seg.ttsStatus === "ready" ? "outdated" : (seg.ttsStatus || "pending")),
        };
      }
      return seg;
    });
    const updatedAt = Date.now();
    const effectiveProviderUsed = scriptResult.providerUsed || providerUsed;
    const translationSource = effectiveProviderUsed === "openai"
      ? "openai_gpt"
      : (effectiveProviderUsed === "muse4ai" || effectiveProviderUsed === "muse4ai+gemini_fallback" ? "muse4ai" : "gemini_stage6");

    await withSeriesMetadataLock(seriesId, () =>
      updateSeriesMetadata(seriesId, (freshSeries) => {
        if (!freshSeries) return false;
        const freshEp = (freshSeries.episodes || []).find((e) => String(e.id) === String(episodeId));
        if (!freshEp) return false;
        freshEp.scriptData = {
          ...(freshEp.scriptData || {}),
          ocrOnly: false,
          hasScript: finalSegments.length > 0,
          generationMode: "fast_ocr",
          source: translationSource,
          translationSource,
          translationProvider: providerUsed,
          modelUsed: scriptResult.modelUsed || resolvedModel,
          segments: finalSegments,
          script: finalSegments,
          speakers: syncRes.speakers || freshEp.scriptData?.speakers || [],
          speakerRegistry: syncRes.speakerRegistry || freshEp.scriptData?.speakerRegistry || {},
          updatedAt,
        };
        freshEp.scriptSegments = finalSegments;
        freshEp.speakerRegistry = syncRes.speakerRegistry || freshEp.speakerRegistry;
        freshEp.generationMode = "fast_ocr";
        freshEp.status = "translated";
        freshEp.audioOutdated = true;
        freshEp.isAudioOutdated = true;
        freshEp.audioGenerated = false;
        freshEp.hasAudio = false;
        freshEp.fullAudioPath = null;
        freshEp.fullAudioUrl = null;
        freshEp.updatedAt = updatedAt;
        return true;
      })
    );

    const translatedCount = finalSegments.filter((s) =>
      Boolean(String(s.khmerTranslatedText || s.khmerText || s.khmer || "").trim())
    ).length;

    return res.json({
      success: true,
      providerUsed: effectiveProviderUsed,
      requestedProvider: providerUsed,
      fallbackUsed: Boolean(scriptResult.fallbackUsed),
      fallbackReasons: scriptResult.fallbackReasons || [],
      museStats: scriptResult.museStats || null,
      modelUsed: scriptResult.modelUsed || resolvedModel,
      translatedCount,
      totalSegments: finalSegments.length,
      segments: finalSegments,
      audioOutdated: true,
      message: `បកប្រែស្វ័យប្រវត្តិ (${effectiveProviderUsed === "openai" ? `OpenAI ${scriptResult.modelUsed || resolvedModel}` : (effectiveProviderUsed.startsWith("muse4ai") ? `Muse4AI @translator${scriptResult.fallbackUsed ? " → Gemini Fallback" : ""}` : "Gemini")}) ជោគជ័យ ${translatedCount}/${finalSegments.length} ឃ្លា!`,
    });
  } catch (err) {
    console.error("[API] /api/scripts/translate-ocr-episode error:", err);
    return res.status(500).json({
      success: false,
      error: `បកប្រែស្វ័យប្រវត្តិបរាជ័យ: ${err.message}`,
    });
  }
});

module.exports = router;

