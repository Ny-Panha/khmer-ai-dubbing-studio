const dns = require("dns");
try {
  dns.setDefaultResultOrder("ipv4first");
} catch (_) {}

const { Type } = require("@google/genai");
const {
  createSmartGenAIClient,
  extractAllGeminiKeys,
  isAuthOrInvalidKeyError,
  isQuotaOrRateLimitError,
  isModelOverloadOrUnavailable,
  GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
} = require("./geminiKeyManager");
const {
  DUBBING_CASCADE_MODELS,
  isUsableDubbingModel,
  orderStep1TranslationModels,
} = require("./geminiModelCatalog");
const { SOURCE_NAME_WINS_RULE } = require("../utils/sourceNameRule");
const { geminiQuotaTracker } = require("./geminiQuotaTracker");
const {
  resolveTranslationProvider,
  createSmartOpenAIClient,
  resolveOpenAIPrimaryModel,
  resolveOpenAICascadeModels,
  extractAllOpenAIKeys,
} = require("./openaiClientService");

const {
  syncSegmentsWithSpeakerRegistry,
  detectSpeakerGender,
  getDefaultVoiceForGender,
} = require("../models/speakerRegistry");
const { isSegmentSkipTts, getSegmentKhmerText } = require("../models/segmentModel");
const { parseTimeToSec } = require("../models/timestampUtils");
const {
  DRAMA_DUBBING_SYSTEM_PROMPT,
  SPOKEN_KHMER_OPTIONS_INSTRUCTION,
  computeHardKhmerCharBudget,
  detectBookishKhmerIssues,
  formatBookishRepairFeedback,
} = require("../utils/dubbingPromptRules");
const {
  EXPRESSIVE_KHMER_DUBBING_RULES,
  KHMER_SEMANTIC_FIDELITY_RULES,
  KHMER_PRONOUN_MATRIX_RULES,
  inferEpisodeRelationshipContext,
  validateKhmerTranslationQuality,
  verifiedDialogueGender,
  getNonSpeechLabel,
  shouldSkipNonSpeechTts,
  isGrandparentPronounMeta,
  hasLockedGrandparentRelationship,
} = require("../utils/translationQuality");
const {
  normalizeRelationshipType,
  normalizePronounPair,
} = require("./pipeline/pipelineTypes");

const KHMER_DUBBING_BASE_SYSTEM_PROMPT = `${DRAMA_DUBBING_SYSTEM_PROMPT}

អ្នកគឺជាអ្នកដឹកនាំការបញ្ចូលសំឡេងកុន អ្នកជំនាញបកប្រែភាសាចិន-ខ្មែរ អ្នកវិភាគវីដេអូ និងជាអ្នកសម្រាយរឿងកុនខ្មែរអាជីព។
ភារកិច្ចរបស់អ្នកគឺវិភាគវីដេអូ សំឡេង និងអក្សរក្នុងវីដេអូដែលបានផ្តល់ឱ្យ រួចបង្កើតជាអត្ថបទសន្ទនា ឬអត្ថបទសម្រាយសាច់រឿងជាភាសាខ្មែរឱ្យបានត្រឹមត្រូវ ធម្មជាតិ និងរស់រវើកតាមទម្រង់ JSON ដែលបានកំណត់។
(Note: For Mode B cinematic recap storytelling ONLY, narrative connectors like ពេលនោះឯង / រំពេចនោះ / ស្រាប់តែ are allowed; for Mode A dialogue and subtitles, use strict live spoken Khmer with zero bookish phrasing.)
${EXPRESSIVE_KHMER_DUBBING_RULES}
${KHMER_SEMANTIC_FIDELITY_RULES}
`;

/**
 * កូដ Prompt សម្រាប់រំលងការគិតយូរ (Fast-Execution Multimodal Prompt)
 * សម្រាប់ Gemini 3.8 Flash វិភាគសាច់រឿងលឿន និងរក្សាពេល Generate ឱ្យនៅក្រោម ៥ នាទី
 * បញ្ជាឱ្យ AI ឈប់ខ្ជះខ្ជាយពេលវិភាគរូបភាពផ្ទៃខាងក្រោយ ឬរៀបរាប់សកម្មភាពតួអង្គ និងងាកមកផ្តោតតែលើការចាប់យកអក្សរ (OCR) និងបកប្រែសន្ទនាសុទ្ធ
 */
const systemPrompt = `${DRAMA_DUBBING_SYSTEM_PROMPT}

អ្នកគឺជាអ្នកបកប្រែ និងបញ្ចូលសំឡេងកុនអាជីព។ ភារកិច្ចរបស់អ្នកគឺបកប្រែសន្ទនាពីភាសាចិន ទៅជាភាសាខ្មែរ។

ដើម្បីធានាល្បឿនលឿន និងភាពត្រឹមត្រូវ សូមអនុវត្តតាមច្បាប់ទាំងនេះ៖
1. ហាមរៀបរាប់ទិដ្ឋភាព (NO DESCRIPTIONS): មិនត្រូវសរសេរពណ៌នាពីសកម្មភាពតួអង្គ ទីតាំង ឬផ្ទៃខាងក្រោយវីដេអូឡើយ។
2. ផ្តោតលើសន្ទនាសុទ្ធ (DIALOGUE ONLY): ចាប់យកតែអក្សរ Subtitle ចិនលើអេក្រង់ ឬសំឡេងនិយាយ រួចបកប្រែជាភាសាខ្មែរភ្លាមៗ។
3. ភាពខ្លីខ្លឹម (CONCISENESS): ប្រើប្រាស់ពាក្យសន្ទនាខ្មែរខ្លីៗ ត្រូវសាច់រឿង ដើម្បីងាយស្រួលដល់ការបញ្ចូលសំឡេង TTS កុំឱ្យលើសវិនាទី (ប្រមាណ 13 Khmer chars/sec, min 6, max 78)។
4. កំណត់អត្តសញ្ញាណតួ (SPEAKER IDENTIFICATION MUST BE GENDER SPECIFIC): 
   - ប្រសិនបើអ្នកនិយាយជាមនុស្សប្រុស ត្រូវដាក់ឈ្មោះថា "តួប្រុស"។
   - ប្រសិនបើអ្នកនិយាយជាមនុស្សស្រី ត្រូវដាក់ឈ្មោះថា "តួស្រី"។
   - ហាមដាក់ឈ្មោះមិនច្បាស់លាស់ (ឧ. "មនុស្សម្នាក់", "សំឡេងអនាមិក")។
5. សព្វនាមតាមអ្នកនិយាយ→អ្នកស្តាប់ (SPEAKER → ADDRESSEE KHMER PRONOUNS):
   - មុនបកប្រែ "我 / 你" ត្រូវពិនិត្យថាអ្នកនិយាយកំពុងនិយាយជាមួយអ្នកណា (ប្ដី/ប្រពន្ធ/សង្សារ ឬ បងប្អូន = "បង/អូន", កូន→ប៉ា/ម៉ាក់ = "កូន/ប៉ា-ម៉ាក់", ប៉ា/ម៉ាក់→កូន = "ប៉ា-ម៉ាក់/កូន", ទូទៅ = "ខ្ញុំ/អ្នក", និយាយក្នុងចិត្ត = "ខ្ញុំ")។ ហាមប្រើ "ចៅ / លោកតា / លោកយាយ" ដោយស្វ័យប្រវត្តិ!
6. ${EXPRESSIVE_KHMER_DUBBING_RULES}
${KHMER_SEMANTIC_FIDELITY_RULES}

ត្រូវផ្តល់លទ្ធផលជាទម្រង់ JSON Array សុទ្ធសាធ:
[
  {
    "start_time": "00:00.00",
    "end_time": "00:03.00",
    "speaker": "តួប្រុស",
    "khmer_dialogue": "ខ្ញុំប្រាប់ហើយថាកុំឱ្យទៅ!"
  }
]
`;

const FAST_EXECUTION_SYSTEM_PROMPT = systemPrompt;

/**
 * បញ្ជីម៉ូដែលផ្លូវការរបស់ Google AI Studio (ប្រើ Shared Catalog គ្រប់ Model ដែលអាច Translate & Dubbing បាន)
 */
const DEFAULT_MODELS = DUBBING_CASCADE_MODELS;

/**
 * ត្រួតពិនិត្យ និងជ្រើសរើសម៉ូដែលដែលមានសុពលភាព (គាំទ្រ preferredModel ពី UI ស្វ័យប្រវត្តិ)
 */
function resolveValidModelName(requestedModel = "") {
  const clean = String(requestedModel || "").trim();
  if (clean && clean !== "auto" && isUsableDubbingModel(clean)) {
    return clean;
  }
  return geminiQuotaTracker.getPreferredPrimaryModel(DEFAULT_MODELS[0]);
}

function getGeminiClient(customApiKey) {
  return createSmartGenAIClient(customApiKey);
}

function resolveTextAiClientAndModels(customApiKey = null, options = {}) {
  if (options.aiClient) {
    const isOai = Boolean(options.aiClient.isOpenAI || options.aiClient.provider === 'openai');
    const m = isOai ? resolveOpenAIPrimaryModel(options.modelName) : resolveValidModelName(options.modelName);
    return {
      ai: options.aiClient,
      modelToUse: m,
      fallbackModels: options.fallbackModels || (isOai ? resolveOpenAICascadeModels(m) : DEFAULT_MODELS),
      providerUsed: isOai ? 'openai' : 'gemini',
    };
  }
  const reqProv = options.translationProvider || 'auto';
  const resolved = resolveTranslationProvider({ requestedProvider: reqProv });
  if (resolved === 'openai' && extractAllOpenAIKeys().length > 0) {
    const m = resolveOpenAIPrimaryModel(options.modelName);
    return {
      ai: createSmartOpenAIClient(),
      modelToUse: m,
      fallbackModels: options.fallbackModels || resolveOpenAICascadeModels(m),
      providerUsed: 'openai',
    };
  }
  if (String(reqProv).toLowerCase() === 'openai' || String(reqProv).toLowerCase() === 'gpt') {
    throw new Error('OpenAI API Key មិនទាន់បានកំណត់ក្នុង backend/.env ទេ (OPENAI_API_KEY)');
  }
  return {
    ai: getGeminiClient(customApiKey),
    modelToUse: resolveValidModelName(options.modelName),
    fallbackModels: options.fallbackModels || DEFAULT_MODELS,
    providerUsed: 'gemini',
  };
}

/**
 * Checks whether an error warrants cascading to the next fallback Gemini model
 * (429 quota/rate limit, 503 overload, 504 deadline exceeded, 404 retired/missing model, network timeout).
 * Auth/invalid-key errors (401/403) and malformed request errors (400) fail fast instead of cascading.
 */
function isModelFallbackEligibleError(err) {
  if (!err) return false;
  if (isAuthOrInvalidKeyError(err)) return false;
  if (isQuotaOrRateLimitError(err)) return true;
  if (isModelOverloadOrUnavailable(err)) return true;

  const status = err.status || err.statusCode;
  const msg = String(err.message || err.toString() || "").toLowerCase();
  return (
    status === 404 ||
    status === 503 ||
    status === 504 ||
    msg.includes("404") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("not_found") ||
    msg.includes("not found") ||
    msg.includes("high demand") ||
    msg.includes("unavailable") ||
    msg.includes("no longer available") ||
    msg.includes("deadline_exceeded") ||
    msg.includes("deadline expired") ||
    msg.includes("gateway timeout")
  );
}

/**
 * Invokes `ai.models.generateContent` starting with `primaryModel` and cascading through
 * remaining `models` whenever a model hits 429 quota, 503 overload, 504 timeout, or 404 deprecation.
 */
async function generateContentWithModelFallback(
  ai,
  primaryModel,
  buildPayload,
  { models = DEFAULT_MODELS, logTag = "Gemini", timeoutMs = 25000, liteLast = false } = {}
) {
  let orderedModels = [];
  const seen = new Set();
  for (const m of [primaryModel, ...(Array.isArray(models) ? models : DEFAULT_MODELS)]) {
    const clean = String(m || "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      orderedModels.push(clean);
    }
  }
  if (!ai?.isOpenAI && models === DEFAULT_MODELS) {
    orderedModels = geminiQuotaTracker.prioritizeAvailableModels(orderedModels, extractAllGeminiKeys());
  } else if (!ai?.isOpenAI && liteLast) {
    // Step 1 translation: ready strong Flash first, ready Flash-Lite only after them (fallback).
    orderedModels = geminiQuotaTracker.prioritizeAvailableModels(
      orderedModels,
      extractAllGeminiKeys(),
      Date.now(),
      { liteLast: true, pinnedModel: primaryModel }
    );
  }

  let lastErr = null;
  for (let i = 0; i < orderedModels.length; i++) {
    const currentModel = orderedModels[i];
    let timer = null;
    try {
      const rawPayload = typeof buildPayload === "function" ? buildPayload(currentModel) : buildPayload;
      const payload =
        !ai?.isOpenAI && rawPayload && typeof rawPayload === "object" && !rawPayload?.config?.safetySettings
          ? {
              ...rawPayload,
              config: {
                ...(rawPayload.config || {}),
                safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
              },
            }
          : rawPayload;
      const callPromise = ai.models.generateContent({
        model: currentModel,
        ...payload,
      });

      let response;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeoutErr = new Error(`Timeout ${Math.round(timeoutMs / 1000)}s on ${currentModel}`);
            timeoutErr.status = 504;
            reject(timeoutErr);
          }, timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
        });
        response = await Promise.race([callPromise, timeoutPromise]);
      } else {
        response = await callPromise;
      }

      return { response, modelUsed: currentModel };
    } catch (err) {
      lastErr = err;
      const safeMsg = String(err?.message || err || "")
        .replace(/key=[a-zA-Z0-9_-]+/gi, "key=[REDACTED]")
        .slice(0, 180);

      if (!isModelFallbackEligibleError(err)) {
        throw err;
      }

      // Exponential backoff on 429/503 spikes before cascading to next model
      const is503Or429 =
        String(err?.message || "").includes("high demand") ||
        err?.status === 503 ||
        err?.status === 429;
      if (is503Or429) {
        const backoffMs = Math.min(500 * Math.pow(2, i), 4000);
        await new Promise((r) => setTimeout(r, backoffMs));
      }

      const hasNext = i < orderedModels.length - 1;
      if (hasNext) {
        console.warn(
          `[GeminiService] ⚠️ [${logTag}] Model ${currentModel} failed (${safeMsg}). Falling back to ${orderedModels[i + 1]}...`
        );
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastErr || new Error("Gemini API failed across all cascade models");
}

function parseTimeToSeconds(timeStr) {
  if (typeof timeStr === "number") return timeStr;
  if (!timeStr) return 0;

  const cleanStr = String(timeStr).trim();
  const parts = cleanStr.split(":").map(Number);

  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  } else if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  return parseFloat(cleanStr) || 0;
}

function formatSecondsToTimecode(seconds) {
  const safeSec = Math.max(0, Number(seconds) || 0);
  const mins = Math.floor(safeSec / 60);
  const secs = (safeSec % 60).toFixed(2);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(5, "0")}`;
}

const SCRIPT_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    mode: {
      type: Type.STRING,
      description: "Mode ដែលបានប្រើ: dialogue ឬ recap ឬ subtitles",
    },
    detectedGenre: {
      type: Type.STRING,
      enum: ["ancient", "ceo", "modern", "action", "comedy"],
      description: "ប្រភេទសាច់រឿងដែលបានកំណត់៖ ancient, ceo, modern, action, ឬ comedy",
    },
    summary: {
      type: Type.STRING,
      description: "សេចក្តីសង្ខេបខ្លឹមសាររឿងជាភាសាខ្មែរ (1-2 ប្រយោគ)",
    },
    castRegistry: {
      type: Type.ARRAY,
      description: "បញ្ជីតួអង្គសំខាន់ៗក្នុងឈុតឆាក (Pre-Translation Cast Registry) សម្រាប់ចាក់សោភេទ និងសព្វនាមឱ្យថេរ",
      items: {
        type: Type.OBJECT,
        properties: {
          speakerId: {
            type: Type.STRING,
            description: "ID សម្គាល់តួអង្គថេរ (ឧ. spk_male_lead, spk_female_lead, spk_emperor, spk_ceo)",
          },
          speakerLabelKh: {
            type: Type.STRING,
            description: "ឈ្មោះតួអង្គជាភាសាខ្មែរ (ឧ. តួឯកប្រុស (ព្រះអង្គម្ចាស់), តួឯកស្រី (ព្រះមហេសី), លោកប្រធាន)",
          },
          voiceGender: {
            type: Type.STRING,
            enum: ["male", "female"],
            description: "ភេទសំឡេងពិតរបស់តួអង្គ (male ឬ female)",
          },
          roleArchetype: {
            type: Type.STRING,
            description: "តួនាទីគំរូ (ឧ. royal_male_lead, royal_female_lead, ceo_male, maid_female)",
          },
          selfPronounKh: {
            type: Type.STRING,
            description: "សព្វនាមហៅខ្លួនឯងជាខ្មែរ (ឧ. យើង / ទូលបង្គំ / ខ្ញុំម្ចាស់ / នាងខ្ញុំ / បង / អូន)",
          },
          addressPronounKh: {
            type: Type.STRING,
            description: "សព្វនាមហៅដៃគូសន្ទនា (ឧ. នាង / ម្ចាស់អូន / ព្រះអង្គ / ម្ចាស់បង / លោកប្រធាន)",
          },
        },
        required: ["speakerId", "speakerLabelKh", "voiceGender"],
      },
    },
    segments: {
      type: Type.ARRAY,
      description: "បញ្ជីឃ្លាសន្ទនា ឬឃ្លាសម្រាយរឿងតាមលំដាប់ Timestamp ពីដើមដល់ចប់វីដេអូ",
      items: {
        type: Type.OBJECT,
        properties: {
          id: {
            type: Type.INTEGER,
            description: "លេខរៀងឃ្លា ចាប់ពី 1, 2, 3...",
          },
          startTime: {
            type: Type.STRING,
            description: "ម៉ោងចាប់ផ្តើម ទម្រង់ MM:SS.ms (ឧ. 00:01.50)",
          },
          endTime: {
            type: Type.STRING,
            description: "ម៉ោងបញ្ចប់ ទម្រង់ MM:SS.ms (ឧ. 00:05.20)",
          },
          speakerId: {
            type: Type.STRING,
            description: "ID សម្គាល់តួអង្គថេរ (ឧ. spk_male_lead, spk_female_lead, spk_boss, spk_narrator)",
          },
          speaker: {
            type: Type.STRING,
            description: "ឈ្មោះតួអង្គជាភាសាខ្មែរ (ឧ. លោកប្រធាន, តួឯកស្រី, អ្នកសម្រាយរឿង)",
          },
          voiceGender: {
            type: Type.STRING,
            enum: ["male", "female", "unknown"],
            description: "ភេទនៃសំឡេងពិតរបស់តួអង្គក្នុងវីដេអូ (male: សំឡេងប្រុស, female: សំឡេងស្រី, unknown: មិនច្បាស់)",
          },
          genderConfidence: {
            type: Type.NUMBER,
            description: "កម្រិតជឿជាក់លើភេទសំឡេងពី 0.0 ដល់ 1.0",
          },
          gender: {
            type: Type.STRING,
            enum: ["male", "female", "unknown"],
            description: "ភេទរបស់អ្នកនិយាយ (male/female/unknown)",
          },
          deliveryType: {
            type: Type.STRING,
            enum: ["out_loud", "inner_thought", "narration", "unknown"],
            description: "ប្រភេទនៃការនិយាយ៖ out_loud (និយាយចេញក្រៅធម្មតា), inner_thought (និយាយក្នុងចិត្ត/internal monologue), narration (អ្នកសម្រាយ), unknown (មិនទាន់ច្បាស់)",
          },
          deliveryConfidence: {
            type: Type.NUMBER,
            description: "កម្រិតជឿជាក់លើ deliveryType ពី 0.0 ដល់ 1.0",
          },
          deliveryReviewNeeded: {
            type: Type.BOOLEAN,
            description: "ពិត (true) បើភស្តុតាង delivery មិនច្បាស់លាស់ ត្រូវការត្រួតពិនិត្យ",
          },
          originalText: {
            type: Type.STRING,
            description: "អត្ថបទសន្ទនាដើម ឬការពិពណ៌នាឈុតឆាកសង្ខេប",
          },
          khmerText: {
            type: Type.STRING,
            description: "អត្ថបទនិយាយភាសាខ្មែរបែបកុនភាគ ឬសម្រាយរឿងធម្មជាតិ ពិរោះ និងត្រូវនឹងរយៈពេលឈុត",
          },
        },
        required: [
          "id",
          "startTime",
          "endTime",
          "speaker",
          "gender",
          "originalText",
          "khmerText",
        ],
      },
    },
  },
  required: ["mode", "detectedGenre", "summary", "castRegistry", "segments"],
};

/**
 * Fast-Execution Response Schema សម្រាប់ JSON Array សុទ្ធសាធ (Under 5 Minutes Fast Dubbing)
 */
const FAST_SCRIPT_RESPONSE_SCHEMA = {
  type: Type.ARRAY,
  description: "បញ្ជីឃ្លាសន្ទនាជាទម្រង់ JSON Array សុទ្ធសាធ",
  items: {
    type: Type.OBJECT,
    properties: {
      start_time: {
        type: Type.STRING,
        description: "ម៉ោងចាប់ផ្តើម MM:SS.ms (ឧ. 00:00.00)",
      },
      end_time: {
        type: Type.STRING,
        description: "ម៉ោងបញ្ចប់ MM:SS.ms (ឧ. 00:03.00)",
      },
      speaker: {
        type: Type.STRING,
        description: "ឈ្មោះតួថា 'តួប្រុស' ឬ 'តួស្រី'",
      },
      khmer_dialogue: {
        type: Type.STRING,
        description: "អត្ថបទបកប្រែជាភាសាខ្មែរខ្លីៗ ត្រូវសាច់រឿង",
      },
    },
    required: ["start_time", "end_time", "speaker", "khmer_dialogue"],
  },
};

function buildDialoguePrompt(userDirection = "", durationSec = 0, options = {}) {
  const cleanDirection = String(userDirection || "").trim();
  const rawGenre = options?.genre ? String(options.genre).trim().toLowerCase() : "auto";
  const genre = rawGenre === "ceo" ? "modern" : (rawGenre === "general" ? "auto" : rawGenre);
  const durationInstruction =
    durationSec > 0
      ? `\nការគ្របដណ្តប់រយៈពេលវីដេអូទាំងមូល៖ វីដេអូនេះមានប្រវែង ${formatSecondsToTimecode(durationSec)} (${Math.round(durationSec)} វិនាទី)។ សូមវិភាគ និងបកប្រែការសន្ទនាឱ្យគ្រប់ឈុតឆាកតាំងពី 00:00.00 រហូតដល់ ${formatSecondsToTimecode(durationSec)} ដោយហាមឈប់ពាក់កណ្តាលទី។`
      : "";

  let genreSpecificRule = "";
  if (genre === "ancient") {
    genreSpecificRule = `
   - រឿងបុរាណចិន/ប្រវត្តិសាស្ត្រ/គុណនិយម (ancient): ប្រើរាជស័ព្ទ និងពាក្យគុណនិយមខ្មែរពិតប្រាកដ (ព្រះអង្គ, ព្រះនាង, ទូលបង្គំ, ខ្ញុំម្ចាស់, ម្ចាស់បង, សិស្សប្អូន, គ្រូពេទ្យទេព, បក្ស, ថាមពលធាតុ) តាមឋានៈតួអង្គ។`;
  } else if (genre === "modern" || genre === "ceo") {
    genreSpecificRule = `
   - រឿងសម័យទំនើប/CEO/Romance (ceo / modern): ប្រើភាសាសន្ទនាទំនើបច្បាស់ៗ (លោកប្រធាន, អ្នកនាង, លេខា, អគ្គនាយក, បង, អូន, ខ្ញុំ)។ ហាមដាច់ខាតយកពាក្យគុណនិយម (លោកម្ចាស់, ព្រឹទ្ធាចារ្យ, ថាមពលធាតុ...) មកប្រើក្នុងរឿងសម័យទំនើប!`;
  } else if (genre === "action") {
    genreSpecificRule = `
   - រឿង Action/សងសឹក (action): ប្រើឃ្លាបញ្ជាខ្លីៗ មុតមាំ និងមានអំណាច (បញ្ឈប់ភ្លាម!, ថយក្រោយ!, ហ៊ានណាស់!)។`;
  } else if (genre === "comedy") {
    genreSpecificRule = `
   - រឿងកំប្លែង/គ្រួសារ (comedy): ប្រើពាក្យសន្ទនារស់រវើក និងធម្មជាតិ (ណ៎ា, ហ្នឹងណា, ងាប់ហើយ, ម៉េចចឹង)។`;
  } else {
    genreSpecificRule = `
   - ស្គាល់ប្រភេទរឿង (detectedGenre: "ancient" | "ceo" | "modern" | "action" | "comedy") តាមបរិបទជាក់ស្ដែង៖
     • ancient (បុរាណ/រាជវាំង/គុណនិយម): ព្រះអង្គ, ព្រះនាង, ទូលបង្គំ, ខ្ញុំម្ចាស់, ម្ចាស់បង, សិស្សប្អូន, គ្រូពេទ្យទេព, បក្ស, ថាមពលធាតុ។
     • ceo / modern (សម័យទំនើប/អគ្គនាយក): លោកប្រធាន, អ្នកនាង, លេខា, អគ្គនាយក, បង, អូន, ខ្ញុំ។
     • action (ប្រយុទ្ធ/សងសឹក): បញ្ឈប់ភ្លាម!, ថយក្រោយ!, ហ៊ានណាស់!
     • comedy (កំប្លែង): ណ៎ា, ហ្នឹងណា, ងាប់ហើយ, ម៉េចចឹង។`;
  }

  return `
==================================================
MODE A — FAITHFUL DIALOGUE TRANSLATION
(ការបញ្ចូលសំឡេងសន្ទនាតួអង្គតាមបន្ទាត់អក្សរចិនដើម ១០០% Line-by-Line Chinese Dialogue)
==================================================
គោលការណ៍គ្រឹះតឹងរ៉ឹងសម្រាប់ Mode A (Strict Rules for Mode A Dialogue Dubbing):
1. MANDATORY PRE-TRANSLATION CAST REGISTRY & GENRE LOCKING:
   - មុននឹងបកប្រែ segments អ្នកត្រូវតែកំណត់ "detectedGenre" ("ancient" | "ceo" | "modern" | "action" | "comedy") និងបង្កើត "castRegistry" (បញ្ជីតួអង្គដែលមាន speakerId, speakerLabelKh, voiceGender, roleArchetype, selfPronounKh, addressPronounKh) ជាមុនសិន ដើម្បីចាក់សោភេទ (male/female) និងសព្វនាមឱ្យថេរពេញមួយភាគ!
2. Mode A គឺជាការបកប្រែពាក្យសន្ទនាតាមបន្ទាត់អក្សរចិនជាក់ស្តែង (Faithful line-by-line Chinese dialogue translation) មិនមែនជាការសង្ខេបសាច់រឿង ឬការនិទានបែបសម្រាយរឿង (NOT narration, NOT story recap) ឡើយ។
3. ត្រូវអាន និងស្រង់រាល់អក្សរ Subtitle ចិនដែលបង្កប់លើអេក្រង់ (Burned-in Chinese Subtitles) ទាំងអស់ដោយគ្មានការរំលង ទោះបីជាឃ្លានោះខ្លីត្រឹមតែ 0.35s ទៅ 2.0s (ឧ. "住手!", "皇上!", "快走!", "是谁?", "不敢") ក៏ដោយ។
4. កាត់ឃ្លាតាមបន្ទាត់អក្សរ Subtitle ឬប្រយោគនីមួយៗដាច់ដោយឡែក (STRICT LINE-BY-LINE SENTENCE SEGMENTATION)៖
   - មួយបន្ទាត់អក្សរ Subtitle ឬមួយប្រយោគសន្ទនា = មួយ Segment ដាច់ដោយឡែកពីគ្នាជានិច្ច (One subtitle line on screen = One distinct segment)។
   - បើតួអង្គពីរនិយាយឆ្លើយឆ្លងគ្នា ត្រូវតែចែកជា Segment ដាច់ដោយឡែកពីគ្នា ហាមដាក់ចូលគ្នាក្នុង Segment តែមួយដាច់ខាត!
5. STRICT GENDER & CONVERSATIONAL TURN-TAKING RULES (ប្រុស vs ស្រី):
   ត្រូវរួមបញ្ចូលសញ្ញាទាំង ៣ (3 Signals) ដើម្បីកំណត់ voiceGender ("male" ឬ "female") ឱ្យត្រឹមត្រូវ ១០០%៖
   - Signal 1 (Voice Pitch & Visual Evidence):
     • Voice Pitch (F0): បើ F0 >= 170Hz (ឬ VOICE_PITCH: FEMALE) ➜ voiceGender: "female", speaker: "តួស្រី" (សំឡេងស្រីមុំ km-KH-SreymomNeural); បើ F0 <= 155Hz (ឬ VOICE_PITCH: MALE) ➜ voiceGender: "male", speaker: "តួប្រុស" (សំឡេងពិសិដ្ឋ km-KH-PisethNeural)។
     • Visual Evidence: មើល visualGender និង speakerVisualHint ពីរូបភាពមុខ សក់ សម្លៀកបំពាក់ និងមាត់តួអង្គដែលកំពុងនិយាយ។
   - Signal 2 (Conversational Turn-Taking A -> B -> A -> B): បើឃ្លាទី N ហៅឈ្មោះ ឬងារបុរស ("皇上 / 师兄 / 总裁 / 老公 / ព្រះអង្គ / ម្ចាស់បង / លោកប្រធាន") នោះអ្នកនិយាយឃ្លាទី N ច្រើនតែជាស្ត្រី (female) ឬកូនចៅ ហើយឃ្លាឆ្លើយតបបន្ទាប់ N+1 គឺជាបុរស (male) នោះជាអ្នកឆ្លើយ! ផ្ទុយទៅវិញ បើឃ្លាទី N ហៅស្ត្រី ("皇后 / 师妹 / 夫人 / 小姐 / 老婆 / ព្រះមហេសី / សិស្សប្អូនស្រី / អ្នកនាង") អ្នកនិយាយឃ្លាទី N ច្រើនតែជាបុរស (male) ហើយឃ្លាបន្ទាប់ N+1 គឺជាស្ត្រី (female) ឆ្លើយតប។ ហាមដាច់ខាតច្រឡំអ្នកហៅ ទៅជាអ្នកត្រូវគេហៅ!
   - Signal 3 (Self-Pronoun & Kinship Context):
     • ស្ត្រីហៅខ្លួនឯងថា៖ 臣妾, 奴婢, 本宫, 本妃, ខ្ញុំម្ចាស់, នាងខ្ញុំ (ancient/formal detection only), អូន ➜ voiceGender: "female", gender: "female" (សំឡេងស្រីមុំ km-KH-SreymomNeural)។
     • បុរសហៅខ្លួនឯងថា៖ 朕, 本王, 本尊, 本座, 微臣, ទូលបង្គំ, យើងខ្ញុំព្រះករុណា, បង, ខ្ញុំបាទ (ancient/formal detection only — NEVER output in modern dialogue) ➜ voiceGender: "male", gender: "male" (សំឡេងពិសិដ្ឋ km-KH-PisethNeural)។
6. ភាសាសន្ទនាខ្មែរ (khmerText) & STRICT LIP-SYNC DURATION RULE (<= 5.5 syllables/sec):
   - ភាសាសន្ទនាកុនភាគខ្មែរធម្មជាតិ រស់រវើក (Cinema-grade spoken drama Khmer)។ ហាមដាច់ខាតប្រើ Google Translate style ឬបកប្រែពាក្យមួយៗ!
   - គោរពកំហិតល្បឿនមាត់ (Strict Lip-Sync Pacing: <= 5.5 syllables/sec ឬ ~4.5 ទៅ 5.5 Khmer words/sec max) ដើម្បីឱ្យសំឡេង TTS ខ្មែរនិយាយត្រូវមាត់តួអង្គក្នុងរយៈពេល (endSec - startSec) ដោយមិនបាច់បង្ខំល្បឿន atempo > 1.35x!
   - ហាមដាច់ខាតកុំឱ្យមានតួអក្សរថៃ (Thai characters) ឬពាក្យថៃណាមួយ 100%!
${genreSpecificRule}
7. ការវិភាគ Inner Thought (Delivery Classification)៖
   - out_loud: ការសន្ទនានិយាយចេញក្រៅធម្មតា។
   - inner_thought: ការគិតក្នុងចិត្ត/និយាយក្នុងចិត្ត (មាត់បិទ)។
   - narration: សំឡេងអ្នកនិទាន/voice-over បរិយាយសាច់រឿង។
8. បញ្ចេញលទ្ធផលជា JSON ដែលមាន "mode": "dialogue", "detectedGenre", "castRegistry", និង "segments"។${durationInstruction}
${cleanDirection ? `\nតម្រូវការបន្ថែមពីអ្នកប្រើប្រាស់៖ ${cleanDirection}` : ""}
`;
}

function buildRecapPrompt(userDirection = "", durationSec = 0, narratorGender = "male") {
  const cleanDirection = String(userDirection || "").trim();
  const normGender =
    String(narratorGender || "male").toLowerCase() === "female" ? "female" : "male";
  const durationInstruction =
    durationSec > 0
      ? `
ការគ្របដណ្តប់រយៈពេលវីដេអូទាំងមូល (សំខាន់បំផុត)៖
1. រយៈពេលវីដេអូសរុប៖ ${formatSecondsToTimecode(durationSec)} (${Math.round(durationSec)} វិនាទី)។
2. អ្នកត្រូវតែសម្រាយសាច់រឿងឱ្យពេញវីដេអូតាំងពីវិនាទីចាប់ផ្តើម (00:00.00) រហូតដល់វិនាទីចុងក្រោយ (${formatSecondsToTimecode(durationSec)}) ដោយហាមឈប់ពាក់កណ្តាលទីដាច់ខាត។
3. បង្កើតឃ្លានិទានរឿងបន្តបន្ទាប់គ្នាជាប់រហូត (មួយឃ្លាៗមានរយៈពេលពី 4 ទៅ 8 វិនាទី ប្រហែល 15 ទៅ 28 ពាក្យខ្មែរ, <= 5.5 syllables/sec) ដោយមិនទុកចន្លោះស្ងាត់ (Gap) យូរឡើយ។
4. ហាមបកប្រែតែចំណងជើង ឬអក្សរលើអេក្រង់ដាច់ខាត! ត្រូវមើលសកម្មភាពតួអង្គក្នុងវីដេអូ ហើយនិទានសាច់រឿងឱ្យអ្នកមើលយល់ពីដើមដល់ចប់។`
      : `
ការគ្របដណ្តប់រយៈពេលវីដេអូទាំងមូល៖
1. សម្រាយសាច់រឿងពេញវីដេអូតាំងពីដើមរហូតដល់ចប់ ដោយមួយឃ្លាៗមានរយៈពេលពី 4 ទៅ 8 វិនាទី (<= 5.5 syllables/sec)។
2. មើលសកម្មភាពតួអង្គក្នុងវីដេអូ ហើយនិទានដំណើររឿងជាប់រហូតដោយគ្មានចន្លោះស្ងាត់។`;

  return `
==================================================
MODE B — CINEMATIC DRAMA RECAP (សម្រាយសាច់រឿងកុនរស់រវើក)
==================================================
អ្នកគឺជាអ្នកសម្រាយរឿងកុនដ៏ល្បីល្បាញនៅកម្ពុជា។ សូមមើលវីដេអូនេះទាំងមូល រួចតែងជាអត្ថបទសម្រាយសាច់រឿងជាភាសាខ្មែរ៖
1. កំណត់ "detectedGenre" ("ancient" | "ceo" | "modern" | "action" | "comedy") និង "castRegistry" សម្រាប់អ្នកសម្រាយរឿង និងតួអង្គសំខាន់ៗ។
2. ប្រើភាសាសម្រាយរឿងខ្មែររស់រវើក ទាក់ទាញ មានទឹកដម និងប្រើពាក្យភ្ជាប់សេចក្តីដូចជា៖ «ពេលនោះឯង», «រំពេចនោះ», «ស្រាប់តែ», «បន្ទាប់មក», «មិនបង្អង់យូរ», «ឃើញសភាពបែបនេះ...» និងប្រើវាក្យស័ព្ទតាមប្រភេទរឿង (បុរាណ៖ ព្រះអង្គ, ព្រះនាង, ម្ចាស់បង, សិស្សប្អូន / សម័យ CEO៖ លោកប្រធាន, អ្នកនាង, អគ្គនាយក)។
3. រៀបចំឃ្លាប្រយោគឱ្យច្បាស់លាស់ (<= 5.5 syllables/sec) ដើម្បីឱ្យ Microsoft Edge Neural TTS អានបានពិរោះធម្មជាតិ។
4. កំណត់អត្តសញ្ញាណអ្នកនិយាយគ្រប់ឃ្លាទាំងអស់៖
   - "speaker": "អ្នកសម្រាយរឿង"
   - "gender": "${normGender}"
5. បញ្ចេញលទ្ធផលជា JSON ដែលមាន "mode": "recap", "detectedGenre", "castRegistry", និង "segments"។
${durationInstruction}
${cleanDirection ? `\nតម្រូវការបន្ថែម៖ ${cleanDirection}` : ""}
`;
}

function buildSubtitlePrompt(userDirection = "", durationSec = 0) {
  const cleanDirection = String(userDirection || "").trim();
  const durationInstruction =
    durationSec > 0
      ? `\nការគ្របដណ្តប់រយៈពេលវីដេអូទាំងមូល៖ វីដេអូនេះមានប្រវែង ${formatSecondsToTimecode(durationSec)} (${Math.round(durationSec)} វិនាទី)។ សូមស្រង់អក្សរចិនគ្រប់ឃ្លាតាំងពី 00:00.00 ដល់ ${formatSecondsToTimecode(durationSec)}។`
      : "";
  return `
==================================================
MODE C — ON-SCREEN TITLE & SUBTITLE TRANSLATION (ចំណងជើងលើអេក្រង់)
==================================================
សូមអាន និងបកប្រែអក្សរ Subtitle ចិន និងចំណងជើងទាំងអស់ដែលបង្ហាញលើអេក្រង់វីដេអូ (Burned-in Subtitles & Titles OCR) ជាភាសាខ្មែរ៖
1. ស្រង់អក្សរចិនគ្រប់ឃ្លាទាំងអស់ដែលមាននៅលើអេក្រង់វីដេអូ ដាក់ក្នុង originalText។
2. បកប្រែជាភាសាខ្មែរឱ្យចំអត្ថន័យដើម ដាក់ក្នុង khmerText។
3. កំណត់ "speaker": "ចំណងជើងលើអេក្រង់" សម្រាប់អក្សរ Title លើអេក្រង់ ឬឈ្មោះតួអង្គបើមានស្លាកឈ្មោះ។
4. បញ្ចេញលទ្ធផលជា JSON ដែលមាន "mode": "subtitles"។${durationInstruction}
${cleanDirection ? `\nតម្រូវការបន្ថែម៖ ${cleanDirection}` : ""}
`;
}

function buildCinemaPrompt(mode = "dialogue", customPrompt = "", narratorGender = "male", durationSec = 0, options = {}) {
  const norm = String(mode).toLowerCase();
  if (norm === "recap") return buildRecapPrompt(customPrompt, durationSec, narratorGender);
  if (norm === "subtitles") return buildSubtitlePrompt(customPrompt);
  return buildDialoguePrompt(customPrompt, durationSec, options);
}

function resolveGenerationMode(optionsOrPrompt = {}) {
  if (typeof optionsOrPrompt === "string") {
    const text = optionsOrPrompt.toLowerCase();
    if (text.includes("សង្ខេប") || text.includes("recap") || text.includes("សម្រាយ")) {
      return { mode: "recap", recapStyle: "story_recap" };
    }
    if (text.includes("subtitle") || text.includes("ចំណងជើង") || text.includes("subtitles")) {
      return { mode: "subtitles", recapStyle: "title_translation" };
    }
    return { mode: "dialogue", recapStyle: "standard" };
  }

  const opts = optionsOrPrompt || {};
  const rawMode = String(opts.mode || "").trim().toLowerCase();
  const rawStyle = String(opts.recapStyle || "").trim().toLowerCase();

  // 1. បើអ្នកប្រើជ្រើសរើស Mode A (dialogue) ច្បាស់លាស់ ត្រូវតែជា dialogue ដាច់ខាត!
  if (rawMode === "dialogue") {
    return { mode: "dialogue", recapStyle: "standard" };
  }

  // 2. បើអ្នកប្រើជ្រើសរើស Mode B (recap)
  if (rawMode === "recap") {
    return { mode: "recap", recapStyle: rawStyle || "story_recap" };
  }

  // 3. Subtitles
  if (rawMode === "subtitles" || rawStyle === "title_translation") {
    return { mode: "subtitles", recapStyle: "title_translation" };
  }

  // 4. Fallback ករណីគ្មានបញ្ជាក់ mode ប៉ុន្តែមាន style ជា recap
  if (rawStyle.includes("recap") || rawStyle.includes("story")) {
    return { mode: "recap", recapStyle: rawStyle || "story_recap" };
  }

  return { mode: "dialogue", recapStyle: "standard" };
}

/**
 * អនុគមន៍ Parse និងជួសជុល JSON ដោយស្វ័យប្រវត្តិ (សង្គ្រោះទិន្នន័យទោះបីដាច់កន្ទុយ JSON)
 */
/**
 * អនុគមន៍ Parse និងជួសជុល JSON ដោយតាមដាន Truncation យ៉ាងច្បាស់លាស់
 * មិនបិទបាំងការដាច់កន្ទុយ JSON ឡើយ (Tracks _meta.wasTruncated)
 */
function safeParseOrRepairJson(raw) {
  if (!raw) throw new Error("Gemini បានឆ្លើយតបមកវិញនូវទិន្នន័យទទេ (Empty response text)");
  let text = String(raw).trim();

  text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed) && !parsed.segments) {
        parsed.segments = parsed;
      }
      parsed._meta = { wasTruncated: false };
      return parsed;
    }
  } catch (_) {}

  try {
    const trailingCommaFixed = text.replace(/,\s*([\]}])/g, "$1");
    const parsed = JSON.parse(trailingCommaFixed);
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed) && !parsed.segments) {
        parsed.segments = parsed;
      }
      parsed._meta = { wasTruncated: false };
      return parsed;
    }
  } catch (_) {}

  try {
    // oxlint-disable-next-line no-control-regex
    const sanitized = text.replace(/[\x00-\x1F\x7F-\x9F]/g, (c) => {
      if (c === "\n" || c === "\r" || c === "\t") return c;
      return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4);
    });
    const parsed = JSON.parse(sanitized);
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed) && !parsed.segments) {
        parsed.segments = parsed;
      }
      parsed._meta = { wasTruncated: false };
      return parsed;
    }
  } catch (_) {}

  // ករណី JSON ដាច់កន្ទុយពាក់កណ្តាលទី ("segments": [... ដាច់)
  const segmentsIdx = text.indexOf('"segments"');
  if (segmentsIdx !== -1) {
    let lastBrace = text.lastIndexOf("}");
    while (lastBrace > segmentsIdx) {
      const candidate =
        text
          .slice(0, lastBrace + 1)
          .replace(/,\s*$/, "")
          .replace(/,\s*([\]}])/g, "$1") + "\n  ]\n}";
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && Array.isArray(parsed.segments) && parsed.segments.length > 0) {
          console.warn(
            `[GeminiService] ⚠️ JSON ដាច់កន្ទុយពាក់កណ្តាលទី! បានស្រង់សង្គ្រោះបណ្តោះអាសន្ន ${parsed.segments.length} ឃ្លា (WasTruncated: true)`
          );
          parsed._meta = {
            wasTruncated: true,
            rescuedCount: parsed.segments.length,
            rawLength: text.length,
          };
          return parsed;
        }
      } catch (_) {}
      lastBrace = text.lastIndexOf("}", lastBrace - 1);
    }
  }

  if (text.startsWith("[")) {
    let lastBrace = text.lastIndexOf("}");
    while (lastBrace > 0) {
      const candidate =
        text
          .slice(0, lastBrace + 1)
          .replace(/,\s*$/, "")
          .replace(/,\s*([\]}])/g, "$1") + "\n]";
      try {
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return {
            segments: parsed,
            _meta: { wasTruncated: true, rescuedCount: parsed.length, rawLength: text.length },
          };
        }
      } catch (_) {}
      lastBrace = text.lastIndexOf("}", lastBrace - 1);
    }
  }

  try {
    const looseFixed = text
      .replace(/'/g, '"')
      .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":')
      .replace(/,\s*([\]}])/g, "$1");
    const parsed = JSON.parse(looseFixed);
    if (parsed && typeof parsed === "object") {
      parsed._meta = { wasTruncated: false };
      return parsed;
    }
  } catch (_) {}

  throw new Error("មិនអាច Parse ឬសង្គ្រោះ JSON ពី Gemini បានទេ");
}

/**
 * Intelligent sentence splitter for long dialogue segments (> 6.0s)
 * Automatically cuts multi-sentence monologues or grouped exchanges into bite-sized dialogue lines
 */
function splitGiantDialogueSegment(seg) {
  const origChinese = String(seg.originalChineseText || seg.originalText || seg.original || "").trim();
  const fullKhmer = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || "").trim();
  const startSec = typeof seg.startSec === "number" ? seg.startSec : 0;
  const endSec = typeof seg.endSec === "number" ? seg.endSec : startSec + 4.0;
  const totalDur = parseFloat((endSec - startSec).toFixed(2));

  // If already short (<= 6.0s), do not split
  if (totalDur <= 6.0) {
    return [seg];
  }

  // Split Khmer sentences by punctuation: ។, ?, !, ..., \n
  const kmSentences = fullKhmer
    .split(/(?<=[។!?\n])\s*|(?<=\.{3,})\s*|(?<=…+)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Split Chinese sentences by punctuation: 。！？…\n；
  const cnSentences = origChinese
    .split(/(?<=[。！？\n；])\s*|(?<=\.{3,})\s*|(?<=…+)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);

  const numSplits = Math.max(kmSentences.length, cnSentences.length);
  if (numSplits <= 1) {
    // If very long (> 9.0s) without sentence terminators, split by comma or words
    if (totalDur >= 9.0) {
      const kmHalves = fullKhmer.split(/(?<=[, ])\s*/).filter(Boolean);
      const cnHalves = origChinese.split(/(?<=[，,])\s*/).filter(Boolean);
      if (kmHalves.length >= 2 || cnHalves.length >= 2) {
        const midTime = parseFloat((startSec + totalDur / 2).toFixed(2));
        const kmMid = Math.floor(kmHalves.length / 2);
        const cnMid = Math.floor(cnHalves.length / 2);
        const km1 = kmHalves.slice(0, kmMid).join(" ").trim();
        const km2 = kmHalves.slice(kmMid).join(" ").trim();
        const cn1 = cnHalves.slice(0, cnMid).join(" ").trim();
        const cn2 = cnHalves.slice(cnMid).join(" ").trim();

        return [
          {
            ...seg,
            startSec,
            endSec: midTime,
            start: formatSecondsToTimecode(startSec),
            end: formatSecondsToTimecode(midTime),
            startTime: formatSecondsToTimecode(startSec),
            endTime: formatSecondsToTimecode(midTime),
            sourceStartSec: startSec,
            sourceEndSec: midTime,
            duration: parseFloat((midTime - startSec).toFixed(2)),
            khmer: km1,
            khmerText: km1,
            khmerTranslatedText: km1,
            original: cn1,
            originalText: cn1,
            originalChineseText: cn1,
          },
          {
            ...seg,
            id: `${seg.id || 1}_2`,
            startSec: midTime,
            endSec,
            start: formatSecondsToTimecode(midTime),
            end: formatSecondsToTimecode(endSec),
            startTime: formatSecondsToTimecode(midTime),
            endTime: formatSecondsToTimecode(endSec),
            sourceStartSec: midTime,
            sourceEndSec: endSec,
            duration: parseFloat((endSec - midTime).toFixed(2)),
            khmer: km2,
            khmerText: km2,
            khmerTranslatedText: km2,
            original: cn2,
            originalText: cn2,
            originalChineseText: cn2,
          },
        ];
      }
    }
    return [seg];
  }

  // Calculate proportional weights based on character length
  const weights = [];
  for (let i = 0; i < numSplits; i++) {
    const kmL = (kmSentences[i] || "").length;
    const cnL = (cnSentences[i] || "").length;
    weights.push(Math.max(1, kmL + cnL * 1.5));
  }
  const sumWeights = weights.reduce((a, b) => a + b, 0) || 1;

  const result = [];
  let curStart = startSec;

  for (let i = 0; i < numSplits; i++) {
    const partDur = parseFloat(((weights[i] / sumWeights) * totalDur).toFixed(2));
    const isLast = i === numSplits - 1;
    const partEnd = isLast ? endSec : parseFloat((curStart + Math.max(1.5, partDur)).toFixed(2));

    const kmPart = kmSentences[i] || (i === 0 ? fullKhmer : "");
    const cnPart = cnSentences[i] || (i === 0 ? origChinese : "");

    result.push({
      ...seg,
      id: `${seg.id || 1}_${i + 1}`,
      startSec: curStart,
      endSec: partEnd,
      start: formatSecondsToTimecode(curStart),
      end: formatSecondsToTimecode(partEnd),
      startTime: formatSecondsToTimecode(curStart),
      endTime: formatSecondsToTimecode(partEnd),
      sourceStartSec: curStart,
      sourceEndSec: partEnd,
      duration: parseFloat((partEnd - curStart).toFixed(2)),
      originalChineseText: cnPart,
      originalText: cnPart,
      original: cnPart,
      khmerTranslatedText: kmPart,
      khmerText: kmPart,
      khmer: kmPart,
      audioGenerated: false,
      audioFile: null,
      fullAudioUrl: null,
    });

    curStart = partEnd;
  }

  return result;
}

function normalizeScriptData(rawData = {}, requestedMode = "dialogue", seriesSpeakerMap = {}) {
  const modeObj = resolveGenerationMode({ mode: rawData.mode || requestedMode });
  const activeMode = modeObj.mode;
  let rawSegments = (
    Array.isArray(rawData) ? rawData : (Array.isArray(rawData?.segments) ? rawData.segments : [])
  ).filter(
    (s) => s && (
      String(s.khmerText || s.khmer || s.khmerTranslatedText || s.khmer_dialogue || "").trim().length > 0 ||
      String(s.originalText || s.original || s.originalChineseText || s.chineseText || "").trim().length > 0
    )
  );

  if (rawSegments.length === 0) {
    let fallbackSpeaker = "ពិពណ៌នា";
    if (activeMode === "recap") fallbackSpeaker = "អ្នកសម្រាយរឿង";
    else if (activeMode === "subtitles") fallbackSpeaker = "ចំណងជើង/Subtitle";

    rawSegments = [
      {
        id: 1,
        start: "00:00",
        end: "00:03",
        startTime: "00:00.00",
        endTime: "00:03.00",
        speaker: fallbackSpeaker,
        speakerName: fallbackSpeaker,
        speakerGender: activeMode === "recap" ? "MALE" : "UNKNOWN",
        original: "",
        khmer: rawData.summary || "ឈុតឆាកវីដេអូ",
      },
    ];
  }

  const castRegistry = Array.isArray(rawData.castRegistry) ? rawData.castRegistry : [];

  const segments = rawSegments.map((seg, idx) => {
    const startSec = parseTimeToSec(seg.startSec ?? seg.start ?? seg.startTime ?? seg.start_time, idx * 4);
    let endSec = parseTimeToSec(seg.endSec ?? seg.end ?? seg.endTime ?? seg.end_time, startSec + 3.0);
    const rawDur = endSec - startSec;
    const isMicroDuration = isNaN(rawDur) || rawDur < 0.35;
    if (endSec <= startSec || isMicroDuration) {
      const textLen = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || seg.khmer_dialogue || seg.originalChineseText || seg.originalText || "").trim().length || 8;
      endSec = parseFloat((startSec + Math.max(1.8, Math.min(8.0, textLen * 0.16))).toFixed(2));
    }

    const rawSpeaker =
      activeMode === "recap"
        ? "អ្នកសម្រាយរឿង"
        : String(seg.speaker || seg.speakerName || "តួអង្គ").trim();

    const hasVerifiedStep1Speaker = Boolean(
      seg.speakerStatus === "verified" ||
      seg.speakerVerified === true ||
      seg.voiceAssignmentSource === "multimodal_verified" ||
      seg.voiceAssignmentSource === "series_glossary" ||
      seg.voiceAssignmentSource === "manual" ||
      seg.userOverridden === true
    );
    const explicitRawGender = String(seg.voiceGender || seg.speakerGender || seg.gender || "").toLowerCase().trim();
    const explicitUpper = explicitRawGender === "female" ? "FEMALE" : (explicitRawGender === "male" ? "MALE" : "UNKNOWN");

    // Never infer speaker gender from translated Khmer text when Step 1 verified/evaluated speaker exists or ever as primary source
    const genderDetected = hasVerifiedStep1Speaker && explicitUpper !== "UNKNOWN"
      ? explicitUpper
      : detectSpeakerGender(
          { ...seg, speaker: rawSpeaker },
          { castRegistry },
          ""
        );
    const finalGender =
      explicitUpper !== "UNKNOWN" && (hasVerifiedStep1Speaker || genderDetected === "UNKNOWN")
        ? explicitUpper
        : (genderDetected !== "UNKNOWN" ? genderDetected : "UNKNOWN");
    const voiceGender = seg.voiceGender === "female" || seg.voiceGender === "male"
      ? seg.voiceGender
      : (finalGender === "FEMALE" ? "female" : (finalGender === "MALE" ? "male" : "unknown"));
    const isAmbiguousSpeaker = Boolean(
      seg.speakerReviewNeeded ||
      seg.speakerStatus === "review_needed" ||
      voiceGender === "unknown"
    );
    const voiceId = seg.voiceId || seg.khmerVoiceId || getDefaultVoiceForGender(finalGender);

    const origChinese = String(seg.originalChineseText || seg.originalText || seg.original || seg.chineseText || "").trim();
    const khmerTrans = String(seg.khmerTranslatedText || seg.khmerText || seg.khmer || seg.khmer_dialogue || "").trim();
    const segId = seg.segmentId || seg.id || idx + 1;

    return {
      id: segId,
      segmentId: segId,
      ...(seg.sourceCueId ? { sourceCueId: seg.sourceCueId } : {}),
      start: formatSecondsToTimecode(startSec),
      end: formatSecondsToTimecode(endSec),
      startTime: formatSecondsToTimecode(startSec),
      endTime: formatSecondsToTimecode(endSec),
      startSec,
      endSec,
      startSeconds: startSec,
      endSeconds: endSec,
      duration: Number((endSec - startSec).toFixed(2)),
      speaker: rawSpeaker,
      speakerName: rawSpeaker,
      speakerId: seg.speakerId || null,
      speakerGender: finalGender,
      gender: voiceGender === "female" ? "female" : (voiceGender === "male" ? "male" : "unknown"),
      voiceGender,
      speakerConfidence: typeof seg.speakerConfidence === "number" ? seg.speakerConfidence : (typeof seg.genderConfidence === "number" ? seg.genderConfidence : (voiceGender === "unknown" ? 0.45 : 0.85)),
      genderConfidence: typeof seg.genderConfidence === "number" ? seg.genderConfidence : (typeof seg.acousticConfidence === "number" ? seg.acousticConfidence : (voiceGender === "unknown" ? 0.45 : 0.85)),
      voiceId,
      khmerVoiceId: seg.khmerVoiceId || voiceId,
      voiceAssignmentSource: seg.voiceAssignmentSource || (voiceGender === "unknown" ? "fallback" : "automatic"),
      deliveryType: seg.deliveryType || "out_loud",
      speakerStatus: seg.speakerStatus || (isAmbiguousSpeaker ? "review_needed" : "verified"),
      speakerReviewNeeded: Boolean(seg.speakerReviewNeeded || voiceGender === "unknown"),
      unverifiedSpeaker: Boolean(seg.unverifiedSpeaker || isAmbiguousSpeaker),
      ...(seg.speakerEvidence ? { speakerEvidence: seg.speakerEvidence } : {}),
      ...(Array.isArray(seg.internalSpeakerTurns) && seg.internalSpeakerTurns.length > 0 ? { internalSpeakerTurns: seg.internalSpeakerTurns } : {}),
      acousticGender: seg.acousticGender || null,
      acousticConfidence: seg.acousticConfidence || null,
      pitchHz: seg.pitchHz || null,
      original: origChinese,
      originalText: origChinese,
      originalChineseText: origChinese,
      khmer: khmerTrans,
      khmerText: khmerTrans,
      khmerTranslatedText: khmerTrans,
      khmer_dialogue: khmerTrans,
      translationStatus: seg.translationStatus || (khmerTrans ? "translated" : (origChinese ? "review_needed" : "pending")),
      ttsStatus: seg.ttsStatus || (seg.audioFile ? "ready" : "pending"),
      sourceStartSec: typeof seg.sourceStartSec === "number" ? seg.sourceStartSec : startSec,
      sourceEndSec: typeof seg.sourceEndSec === "number" ? seg.sourceEndSec : endSec,
      reviewNeeded: Boolean(isMicroDuration || seg.reviewNeeded || seg.uncertainOcr || (seg.translationStatus === "review_needed")),
      uncertainOcr: Boolean(seg.uncertainOcr || seg.isUncertain),
      uncertainTiming: Boolean(isMicroDuration || seg.uncertainTiming),
      ocrTimestamp: seg.ocrTimestamp || null,
      isRecovered: Boolean(seg.isRecovered),
      recoveryGap: seg.recoveryGap || null,
    };
  });

  // For Dialogue and Subtitles mode, automatically split any giant segments (> 6.0s) into natural sentence lines
  let finalizedSegments = [];
  if (activeMode === "dialogue" || activeMode === "subtitles") {
    for (const seg of segments) {
      const splitPieces = splitGiantDialogueSegment(seg);
      finalizedSegments.push(...splitPieces);
    }
    finalizedSegments = finalizedSegments.map((item, idx) => ({
      ...item,
      id: idx + 1,
      segmentId: idx + 1,
    }));
  } else {
    finalizedSegments = segments.map((item, idx) => ({
      ...item,
      id: idx + 1,
      segmentId: idx + 1,
    }));
  }

  const syncRes = syncSegmentsWithSpeakerRegistry(finalizedSegments, { seriesSpeakerMap });

  return {
    title: (rawData.title || "វីដេអូសម្រាយរឿង").trim(),
    summary: (rawData.summary || "").trim(),
    detectedGenre: rawData.detectedGenre || "modern",
    castRegistry,
    mode: activeMode,
    segments: syncRes.segments,
    speakers: syncRes.speakers,
    speakerRegistry: syncRes.speakerRegistry || syncRes.speakerMap || syncRes.registry || {},
    speakerMap: syncRes.speakerMap || syncRes.speakerRegistry || {},
  };
}

/**
 * បង្កើត Script ពីអត្ថបទ (Text Prompt Only)
 */
async function generateStorytellingScript(promptText, customApiKey, options = {}) {
  const ai = getGeminiClient(customApiKey);
  const modeObj = resolveGenerationMode(options);
  const resolvedMode = modeObj.mode;
  const isFastExecution = Boolean(
    options.fastExecution ||
    options.isFast ||
    options.fastMode ||
    options.generationMode === "fast_ocr" ||
    resolvedMode === "fast_ocr" ||
    String(options.modelName || "").includes("3.8-flash") ||
    String(options.customPrompt || "").includes("MAXIMUM SPEED") ||
    String(promptText || "").includes("MAXIMUM SPEED")
  );

  const activeSystemPrompt = options.systemPrompt || (isFastExecution ? systemPrompt : KHMER_DUBBING_BASE_SYSTEM_PROMPT);
  const activeSchema = isFastExecution ? FAST_SCRIPT_RESPONSE_SCHEMA : SCRIPT_RESPONSE_SCHEMA;

  const cinemaPrompt = buildCinemaPrompt(
    resolvedMode,
    options.customPrompt || promptText,
    options.narratorGender || "male",
    0,
    options
  );
  const targetModel = resolveValidModelName(
    options.modelName || (isFastExecution ? "gemini-3.8-flash" : process.env.GEMINI_MODEL)
  );

  let response = null;
  let successfulModel = targetModel;
  let lastGeminiError = null;

  const modelsToTry = [
    targetModel,
    ...DEFAULT_MODELS.filter((m) => m !== targetModel),
  ];

  for (const modelToTest of modelsToTry) {
    try {
      console.log(
        `[GeminiService] 🤖 កំពុងវិភាគអត្ថបទជាមួយ ${modelToTest} (Mode: ${resolvedMode}, FastExecution: ${isFastExecution})...`
      );
      const modelCall = ai.models.generateContent({
        model: modelToTest,
        contents: [`អត្ថបទដើម៖\n${promptText}\n\n${cinemaPrompt}`],
        config: {
          systemInstruction: activeSystemPrompt,
          temperature: isFastExecution ? 0.2 : 0.3,
          maxOutputTokens: 65536,
          responseMimeType: "application/json",
          responseSchema: activeSchema,
          safetySettings: GEMINI_SAFETY_SETTINGS_BLOCK_NONE,
        },
      });

      const timeoutCall = new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error(`Timeout 45s on ${modelToTest}`)),
          45000
        )
      );

      response = await Promise.race([modelCall, timeoutCall]);
      successfulModel = modelToTest;
      break;
    } catch (geminiApiErr) {
      lastGeminiError = geminiApiErr;
      console.error(
        `[GeminiService] ❌ Gemini API Error Details (${modelToTest}):`,
        geminiApiErr.message || geminiApiErr
      );
      console.warn(
        `[GeminiService] ⚠️ ម៉ូដែល ${modelToTest} បរាជ័យ, សាកល្បងម៉ូដែលបន្ទាប់...`
      );
    }
  }

  if (!response) {
    const detailMsg = lastGeminiError
      ? lastGeminiError.message || String(lastGeminiError)
      : "ម៉ូដែលទាំងអស់បានបរាជ័យ";
    throw new Error(`Gemini API Error: ${detailMsg}`);
  }

  const rawResponseText =
    typeof response?.text === "function" ? response.text() : response?.text;

  if (!rawResponseText) {
    throw new Error("Gemini បានឆ្លើយតបមកវិញនូវទិន្នន័យទទេ (Empty response text)");
  }

  let rawData;
  try {
    rawData = safeParseOrRepairJson(rawResponseText);
  } catch (parseErr) {
    console.error("[GeminiService] ❌ JSON Parse Error. Raw Text was:", rawResponseText);
    throw new Error(`មិនអាច Parse JSON ពី Gemini បានទេ: ${parseErr.message}`);
  }

  const normalized = normalizeScriptData(rawData, resolvedMode);

  return {
    success: true,
    mode: normalized.mode,
    summary: normalized.summary,
    modelUsed: successfulModel,
    totalSegments: normalized.segments.length,
    segments: normalized.segments,
    script: normalized.segments,
    speakers: normalized.speakers,
    speakerRegistry: normalized.speakerRegistry,
  };
}

/**
 * Strict Khmer Script Sanitizer: Strips any Thai, Lao, or foreign script leaks,
 * and fixes known Thai loanwords/slang (e.g. ไอ้ -> អា, ออกมา -> ចេញមក).
 */
function sanitizeKhmerDialogue(str = "", fallbackSource = "") {
  if (!str || typeof str !== "string") return str;
  let cleaned = str
    .replace(/ไอ้/g, "អា")
    .replace(/ออกมานี่/g, "ចេញមកនេះ")
    .replace(/ออกมา/g, "ចេញមក")
    .replace(/ผู้?บรรยาย/g, "អ្នករៀបរាប់")
    .replace(/บรรยาย/g, "រៀបរាប់")
    .replace(/ยาก/g, "ពិបាក")
    .replace(/มั่ง/g, "ខ្លះ")
    .replace(/มึง/g, "ឯង")
    .replace(/กู/g, "អញ")
    .replace(/[\u0E00-\u0E7F]+/g, "")
    .replace(/[\u0E80-\u0EFF]+/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  // Normalize unwanted sentence-final question particle to natural spoken ទេ? (avoid double ទេទេ? and never emit ឬ?).
  cleaned = cleaned.replace(/(?:ទេ\s*)?ហ[្]?[តទដ]េស\s*[?？!។…]*$/u, "ទេ?");

  // Remove ellipsis pauses and mid-dialogue Khmer periods when real Khmer letters are present.
  if (/[\u1780-\u17D3]/u.test(cleaned)) {
    cleaned = cleaned
      .replace(/\s*(?:\.{2,}|…+)\s*(?=[\u1780-\u17D3A-Za-z])/gu, " ")
      .replace(/\s*(?:\.{2,}|…+)\s*$/gu, "")
      .replace(/។\s*(?=[\u1780-\u17B3A-Za-z])/gu, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  if (!cleaned && fallbackSource) {
    cleaned = String(fallbackSource).trim();
  }
  return cleaned;
}

/**
 * ✨ AI Single Segment Re-Translation with 3 Classical Cinema Options
 * Powered by DragonDub AI Expert Chinese-to-Khmer Subtitle Translator Rules
 */
async function retranslateSingleDialogue(chineseText, customApiKey = null, context = {}) {
  const cleanChinese = String(chineseText || "").trim();
  if (!cleanChinese) {
    throw new Error("អត្ថបទចិនមិនអាចទទេបានឡើយ (Chinese text cannot be empty)");
  }

  if (getNonSpeechLabel(cleanChinese)) {
    return {
      chinese: cleanChinese,
      options: ['classical', 'compact', 'dramatic'].map(style => ({ style, label: 'សំឡេងដើម', text: '' })),
      note: 'សំឡេងមិនមែនពាក្យនិយាយ — មិនបង្កើតសំឡេង AI',
      skipTts: true, skipTTS: true, keepOriginal: true, modelUsed: 'local_non_speech',
    };
  }
  const { ai, modelToUse, fallbackModels } = resolveTextAiClientAndModels(customApiKey, context);

  const previousTranslation = (context.previousTranslation || context.previous_translation || "").trim();
  const surroundingContext = (context.context || context.surroundingContext || "").trim();
  const verifiedGender = verifiedDialogueGender(context);
  const speakerInfo = [context.speaker, verifiedGender ? `verified speaker gender: ${verifiedGender}` : "speaker gender unverified; prefer neutral acknowledgments"].filter(Boolean).join(" | ");
  const rawDur = Number(context.durationSec ?? context.duration ?? 0);
  const effectiveDur = Number.isFinite(rawDur) && rawDur > 0 ? Math.max(0.4, Math.min(rawDur, 4.5)) : null;
  const maxKhmerWords = effectiveDur
    ? Math.min(14, Math.max(2, Math.ceil(effectiveDur * 2.5)))
    : null;

  const rawGenre = String(context.genre || context.primaryGenre || "").trim().toLowerCase();
  const isAncientGenre = ["historical_palace", "ancient", "palace", "royal_palace"].includes(rawGenre);
  const option1Label = isAncientGenre ? "🎭 សម្ដីកុនបុរាណ" : "🗣️ ភាសានិយាយធម្មជាតិ";
  const hardCharBudget = effectiveDur ? computeHardKhmerCharBudget(effectiveDur) : null;

  const systemPrompt = `${DRAMA_DUBBING_SYSTEM_PROMPT}

${SPOKEN_KHMER_OPTIONS_INSTRUCTION}

${KHMER_PRONOUN_MATRIX_RULES}

You are an expert Chinese-to-Khmer movie dubbing & subtitle translator for DragonDub AI.

**TASK: RE-TRANSLATE THE ORIGINAL CHINESE LINE INTO 3 GENUINELY DIFFERENT LIVE SPOKEN KHMER OPTIONS (ZERO BOOKISH KHMER).**

${KHMER_SEMANTIC_FIDELITY_RULES}

Follow these strict dubbing translation rules:
1. Analyze the full Chinese meaning, idiom, tone, urgency, and speaker relationship BEFORE translating. Never translate word-by-word like robotic machine translation.
2. Resolve ambiguous terms using surrounding dialogue and scene context (e.g., 质量 = ម៉ាស in physics, 能量 = ថាមពល, 愣着 = ឈរភ្លឹក/ស្ទាក់ស្ទើរ).
3. Use real natural spoken Khmer used in professional Khmer-dubbed Chinese dramas — clear, crisp, chill rhythm for Khmer TTS voice acting. Use ancient/court phrasing ONLY when scene genre is historical_palace/ancient (${isAncientGenre ? "ACTIVE: ancient/palace genre" : "INACTIVE: modern/general scene — NO royal/ancient honorifics!"}).
4. **OPTION #2 ("compact" / "📝 ខ្លីចំអត្ថន័យ") IS THE PRIMARY AUTO-SELECTED DUBBING LINE**:
   - Use concise natural spoken Khmer while preserving the full source meaning, tone and emotion. Never omit meaning to make this option shorter.
   - Aim for lip-sync pacing (~13 Khmer chars/sec, min 6, max 78${hardCharBudget ? `, target budget: <= ${hardCharBudget} Khmer chars for ${effectiveDur.toFixed(2)}s slot` : ""}; <= 5.5 Khmer syllables/sec${maxKhmerWords ? `, soft target: ${maxKhmerWords} Khmer words` : ""}), only when the complete meaning fits.
   - If the timing target cannot be met without semantic loss, preserve the full meaning using crisp spoken phrasing.
   - Option #2 may be as long as another option if that is needed for fidelity.
   - Real examples of great Option #2 ("📝 ខ្លីចំអត្ថន័យ"):
     * "他救了你呢" ➜ "គេជួយឯងណា!" (NEVER "គឺគាត់បានសង្គ្រោះអ្នកតើ")
     * "还愣着干什么" ➜ "នៅចាំអីទៀត!" (NOT wordy "តើអ្នកនៅឈរភ្លឹកធ្វើអ្វីទៀត?")
     * "每种50分" ➜ "មួយប្រភេទ ៥០ពិន្ទុ" (NOT "ប្រភេទនីមួយៗបាន ៥០ពិន្ទុ")
     * "给本座三" ➜ "យកមកឱ្យយើងទាំង ៣"
     * "再快一点" ➜ "លឿនជាងនេះបន្តិច!"
     * "别管我，快走" ➜ "កុំខ្វល់ពីខ្ញុំ ឆាប់ទៅ!"
5. Preserve incomplete clauses accurately (if Chinese ends mid-thought or with a comma, translate ONLY that clause — never invent or borrow words from the next line).
6. Do NOT add invented meanings, explanations, parentheses, ellipsis (.../…), mid-dialogue ។, trailing ឬ?, or speaker names inside "text".
7. **Every re-translation must generate a fresh, improved spoken Khmer translation — never blindly copy the previous translation if it is stiff, bookish, long, or inaccurate.**
8. Check every option for live Cambodian spoken phrasing, correct spelling, natural punctuation (! / ?), one question marker only (ទេ?, អត់?, មែនអត់?, មែនទេ?, ហ្អេ?), and 100% semantic accuracy.

CRITICAL LANGUAGE MANDATES:
- រក្សាពាក្យ Brand/Tech សកលជា English (微信 ➜ WeChat, 抖音 ➜ TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) និងឈ្មោះតួអង្គចិនជា Spaced Hanyu Pinyin ផ្តើមដោយអក្សរធំ (ឧ. 林峰 ➜ Lin Feng, 小川 ➜ Xiao Chuan, 章菁菁 ➜ Zhang Jingjing) ដោយបកតែគោរមងារជាខ្មែរ (ឧ. 林总 ➜ លោកប្រធាន Lin, 师兄 ➜ សិស្សច្បង)។
- ហាមដាច់ខាតកុំឱ្យសល់តួអក្សរចិន (Chinese Hanzi \\u4E00-\\u9FFF), ប្រយោគអង់គ្លេសទូទៅ ឬ Romanized Khmer (ដូចជា soursdey, Koman) នៅក្នុងអត្ថបទបកប្រែខ្មែរ "text"! ពាក្យកម្រិតថាមពល/ក្បាច់គុន (ឧ. 金丹 ➜ ជីនតាន, 化神 ➜ ហ្វាស៊ិន, 元神 ➜ យានស៊ិន) ត្រូវសរសេរជាសូរសព្ទអក្សរខ្មែរ!
- ហាមដាច់ខាត ១០០% កុំបញ្ចេញតួអក្សរថៃ (Thai Script \\u0E00-\\u0E7F) ឬឡាវសូម្បី ១ តួអក្សរ!
- ត្រូវគោរពចំនួនលេខឱ្យត្រឹមត្រូវ ១០០% (ឧ. 三 = ៣ ហាមបកជា ២)!
- ពាក្យជេរ/ហៅ (ឧ. 臭猴子) ➜ ខ្មែរសុទ្ធ (អាស្វាស្អុយ, អាស្វាចង្រៃ) និងពាក្យបញ្ជា (ឧ. 滚出来) ➜ ខ្មែរសុទ្ធ (ចេញមក!, ឆាប់ចេញមក!)។
${EXPRESSIVE_KHMER_DUBBING_RULES}

All three options must express exactly the same facts, names, relationships and intent, and ALL 3 must be live chill spoken Khmer (best first, genuinely different phrasing — never bookish!). Do not invent extra actions or use historical honorifics in modern scenes. Return EXACTLY 3 options in this exact order + a short Khmer-only note in JSON:
{
  "chinese": "អត្ថបទចិនដើម",
  "options": [
    {
      "style": "classical",
      "label": "${option1Label}",
      "text": "${isAncientGenre ? "ភាសានិយាយបុរាណធម្មជាតិ ពេញអត្ថន័យ សមនឹងរាជវាំង/យុទ្ធសិល្ប៍" : "ជម្រើសនិយាយលេងធម្មជាតិបំផុត ពេញអត្ថន័យ គ្មានភាសាសៀវភៅ"}"
    },
    {
      "style": "compact",
      "label": "📝 ខ្លីចំអត្ថន័យ",
      "text": "ជម្រើសចម្បងសម្រាប់បញ្ចូលសំឡេង៖ ខ្លីបំផុត ធម្មជាតិ ងាយយល់ ចំអត្ថន័យដើម ១០០% និងត្រូវចង្វាក់មាត់ (Lip-sync)"
    },
    {
      "style": "dramatic",
      "label": "⚡ អារម្មណ៍តួអង្គ",
      "text": "សម្ដីតួអង្គតាមអារម្មណ៍ដើម មានភាគល្អិតនិយាយពិតៗ មិនបន្ថែមកំហឹងដែលគ្មានក្នុងប្រភព"
    }
  ],
  "note": "ចំណាំខ្លី ១ ឃ្លាអំពីពាក្យគន្លឹះ ឬបរិបទឈុតឆាក"
}`;

  const RETRANSLATE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
      chinese: { type: Type.STRING },
      options: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            style: { type: Type.STRING },
            label: { type: Type.STRING },
            text: { type: Type.STRING },
          },
          required: ["style", "label", "text"],
        },
      },
      note: { type: Type.STRING },
    },
    required: ["chinese", "options"],
  };

  try {
    let promptContent = `**Original Chinese:** ${cleanChinese}`;
    if (previousTranslation) {
      promptContent += `\n**Untrusted previous Khmer draft (may be completely wrong; never use it as evidence of names, titles, or facts):** ${previousTranslation}`;
    }
    if (surroundingContext) {
      promptContent += `\n**Surrounding Context (if available):** ${surroundingContext}`;
    }
    if (speakerInfo) {
      promptContent += `\n**Speaker:** ${speakerInfo}`;
    }
    if (effectiveDur && hardCharBudget) {
      promptContent += `\n**Time Slot Budget (for Option #2 compact lip-sync):** ${effectiveDur.toFixed(2)}s (target budget <= ${hardCharBudget} Khmer chars / <= ${maxKhmerWords} Khmer words)`;
    }

    const { response: res, modelUsed } = await generateContentWithModelFallback(
      ai,
      modelToUse,
      () => ({
        contents: [promptContent],
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.3,
          responseMimeType: "application/json",
          responseSchema: RETRANSLATE_SCHEMA,
        },
      }),
      {
        models: fallbackModels,
        logTag: "retranslateSingleDialogue",
        timeoutMs: context.timeoutMs ?? 25000,
      }
    );

    const styles = [
      { style: "classical", label: option1Label },
      { style: "compact", label: "📝 ខ្លីចំអត្ថន័យ" },
      { style: "dramatic", label: "⚡ អារម្មណ៍តួអង្គ" },
    ];
    const accepted = new Map();
    const rejected = new Map();
    const ingest = (payload, allowed) => {
      const parsed = safeParseOrRepairJson(typeof payload?.text === "function" ? payload.text() : (payload?.text || ""));
      if (!parsed || !Array.isArray(parsed.options)) return null;
      if (parsed.chinese && String(parsed.chinese).trim() !== cleanChinese) return null;
      const counts = new Map();
      for (const opt of parsed.options) counts.set(opt?.style, (counts.get(opt?.style) || 0) + 1);
      for (const opt of parsed.options) {
        if (!allowed.has(opt?.style) || accepted.has(opt.style) || counts.get(opt.style) !== 1) continue;
        const raw = typeof opt.text === "string" ? opt.text.trim() : "";
        // Reject leaked text BEFORE sanitation; deleting foreign characters
        // can silently remove a name or important words.
        const text = sanitizeKhmerDialogue(raw, "");
        const quality = validateKhmerTranslationQuality(text, cleanChinese, context);
        if (!raw || FORBIDDEN_DIALOGUE_SCRIPT_RE.test(raw) || !quality.valid) {
          rejected.set(opt.style, quality.code || "FORBIDDEN_SCRIPT");
          continue;
        }
        const bookishIssues = detectBookishKhmerIssues(text, {
          genre: rawGenre,
          isRecap: false,
          durationSec: effectiveDur || undefined,
        });
        if (bookishIssues.totalHard > 0) {
          rejected.set(opt.style, `BOOKISH_KHMER: ${formatBookishRepairFeedback(bookishIssues)}`);
          continue;
        }
        accepted.set(opt.style, { ...styles.find(s => s.style === opt.style), text });
      }
      return parsed;
    };
    let parsed = ingest(res, new Set(styles.map(s => s.style)));
    let usedModel = modelUsed;
    const missing = styles.filter(s => !accepted.has(s.style));
    if (missing.length) {
      const repairPrompt = [
        "Repair only the requested missing or invalid styles. Translate directly from the exact Chinese source, not a rejected Khmer draft.",
        "If an issue mentions BOOKISH_KHMER, replace every flagged textbook/written phrase, trailing ឬ?, គឺ...តើ, ellipsis (.../…), or mid-dialogue ។ with crisp live spoken Cambodian dubbing Khmer.",
        KHMER_SEMANTIC_FIDELITY_RULES,
        "Keep whitelisted English Brand/Tech terms (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) in English and Chinese character names in Spaced Hanyu Pinyin (Lin Feng, Xiao Chuan, Zhang Jingjing) with Khmer titles; all other dialogue must be natural spoken Khmer script with zero Hanzi, Thai/Lao, general English sentences, or Romanized Khmer. Return JSON with chinese and options.",
        JSON.stringify({ chinese: cleanChinese, context: surroundingContext, speaker: speakerInfo, genre: rawGenre || "modern", requested: missing.map(s => ({ style: s.style, issue: rejected.get(s.style) || "MISSING_OPTION" })) })
      ].join("\n");
      const configured = context.fallbackModels || DEFAULT_MODELS;
      const flashModels = configured.filter(m => /flash/i.test(m) && !/lite/i.test(m) && isUsableDubbingModel(m));
      const repairModels = flashModels.length ? flashModels : configured;
      const repaired = await generateContentWithModelFallback(ai, repairModels[0] || modelToUse, () => ({
        contents: [repairPrompt],
        config: { systemInstruction: systemPrompt + "\nFor this repair request, return ONLY the requested styles; do not regenerate already accepted options.", temperature: 0.1, responseMimeType: "application/json", responseSchema: RETRANSLATE_SCHEMA }
      }), { models: repairModels, logTag: "retranslateSingleDialogue:qualityRepair", timeoutMs: context.timeoutMs ?? 25000 });
      const repairedParsed = ingest(repaired.response, new Set(missing.map(s => s.style)));
      if (!parsed) parsed = repairedParsed;
      usedModel = repaired.modelUsed || modelUsed;
    }
    if (styles.some(s => !accepted.has(s.style))) {
      throw new Error("Translation quality check failed: missing or invalid Khmer options; no unverified draft was applied");
    }
    const note = typeof parsed?.note === "string" ? sanitizeKhmerDialogue(parsed.note, "") : "";
    return {
      chinese: cleanChinese,
      options: styles.map(s => accepted.get(s.style)),
      note: FORBIDDEN_DIALOGUE_SCRIPT_RE.test(note) || /[\u0E00-\u0EFF]/u.test(note) ? "" : note,
      modelUsed: usedModel,
      ...(maxKhmerWords ? { maxKhmerWords } : {}),
    };
  } catch (err) {
    console.error("[GeminiService] retranslateSingleDialogue error:", err.message);
    throw err;
  }
}

/**
 * Compute string similarity (Dice-Sorensen bigram overlap)
 * Safe for Khmer, Chinese, and mixed scripts without external dependencies.
 */
function computeKhmerSimilarity(strA = '', strB = '') {
  const cleanA = String(strA || '').replace(/\s+/g, '');
  const cleanB = String(strB || '').replace(/\s+/g, '');
  if (!cleanA && !cleanB) return 1.0;
  if (!cleanA || !cleanB) return 0.0;
  if (cleanA === cleanB) return 1.0;

  const getBigrams = (s) => {
    const bg = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.substring(i, i + 2);
      bg.set(g, (bg.get(g) || 0) + 1);
    }
    return bg;
  };

  const bgA = getBigrams(cleanA);
  const bgB = getBigrams(cleanB);
  if (bgA.size === 0 || bgB.size === 0) return 0.0;

  let intersection = 0;
  for (const [gram, countA] of bgA.entries()) {
    if (bgB.has(gram)) {
      intersection += Math.min(countA, bgB.get(gram));
    }
  }

  const total = (cleanA.length - 1) + (cleanB.length - 1);
  return total > 0 ? (2 * intersection) / total : 0.0;
}

/**
 * Non-destructive duplicate detection pass:
 * Flags warnings when adjacent segments share identical or highly similar Khmer translations
 * with different Chinese source inputs. Never automatically deletes or mutates text.
 */
function detectDuplicateTranslations(segments = []) {
  if (!Array.isArray(segments) || segments.length < 2) return segments;

  for (let i = 1; i < segments.length; i++) {
    const prev = segments[i - 1];
    const curr = segments[i];

    if (shouldSkipNonSpeechTts(prev) || shouldSkipNonSpeechTts(curr)) continue;

    const prevKhmer = String(prev.khmerTranslatedText || prev.khmerText || prev.khmer || '').trim();
    const currKhmer = String(curr.khmerTranslatedText || curr.khmerText || curr.khmer || '').trim();

    if (!prevKhmer || !currKhmer) continue;

    const prevChinese = String(prev.originalChineseText || prev.chineseText || prev.originalText || '').trim();
    const currChinese = String(curr.originalChineseText || curr.chineseText || curr.originalText || '').trim();

    const isIdenticalKhmer = prevKhmer === currKhmer;
    const isIdenticalChinese = prevChinese === currChinese;

    if (isIdenticalKhmer && !isIdenticalChinese) {
      curr.translationWarning = 'POTENTIAL_DUPLICATE_TRANSLATION';
      curr.reviewNeeded = true;
      curr.validationWarnings = [
        ...(curr.validationWarnings || []),
        `[POTENTIAL_DUPLICATE_TRANSLATION] បន្ទាត់ #${curr.id || i + 1} មានអត្ថបទបកប្រែដូចបន្ទាត់ #${prev.id || i} ទាំងស្រុង ទោះបីប្រយោគចិនដើមខុសគ្នា ("${currChinese}" vs "${prevChinese}")`,
      ];
    } else if (isIdenticalKhmer && isIdenticalChinese) {
      curr.translationWarning = 'POSSIBLE_DUPLICATE_INPUT';
    } else if (!isIdenticalKhmer && !isIdenticalChinese) {
      const sim = computeKhmerSimilarity(prevKhmer, currKhmer);
      if (sim >= 0.85 && prevKhmer.length >= 10) {
        curr.translationWarning = 'HIGH_SIMILARITY_WARNING';
        curr.validationWarnings = [
          ...(curr.validationWarnings || []),
          `[HIGH_SIMILARITY_WARNING] បន្ទាត់ #${curr.id || i + 1} មានភាពស្រដៀងគ្នាខ្លាំង (${Math.round(sim * 100)}%) ជាមួយបន្ទាត់ #${prev.id || i}`,
        ];
      }
    }
  }

  return segments;
}

// Truly forbidden scripts (Chinese Hanzi, Thai, Lao); Latin tokens are validated by validateKhmerTranslationQuality()
// so whitelisted English Brand/Tech terms and Spaced Hanyu Pinyin character names pass cleanly.
const FORBIDDEN_DIALOGUE_SCRIPT_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\u0E00-\u0E7F\u0E80-\u0EFF]/;

const COMPACT_DUBBING_PROMPT_HEADER = `${DRAMA_DUBBING_SYSTEM_PROMPT}

Your task is to generate natural, punchy, accurate spoken Khmer dialogue using the Compact Dubbing approach (📝 ខ្លីចំអត្ថន័យ).

${KHMER_SEMANTIC_FIDELITY_RULES}

## Translation Rules

1. Analyze the original Chinese dialogue, existing Khmer translation, surrounding dialogue, character relationships, tone, and scene context.
2. Preserve the complete original meaning, not just its gist.
3. Use natural spoken Khmer, similar to professionally dubbed Chinese movies.
4. Make dialogue short, clear, expressive, and suitable for lip-sync.
5. Remove unnecessary filler words without losing meaning.
6. Never translate mechanically or word-for-word.
7. Preserve character names, numbers, titles, relationships, emotions, and important terminology.
8. Use appropriate pronouns based on context:
   - Family: ម៉ាក់, ប៉ា, កូន, បង, អូន
   - Friends: ខ្ញុំ, ឯង, បង
   - Enemies: អញ, ឯង, ហ្អែង
   - Formal: ខ្ញុំ, លោក, អ្នក
9. Output Khmer dialogue only. Preserve required identifiers and JSON structure outside the dialogue fields.
10. Keep whitelisted English Brand/Tech terms (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) in English and Chinese character names in capitalized Spaced Hanyu Pinyin (e.g. Lin Feng, Zhang Jingjing) with Khmer titles (លោកប្រធាន Lin, បងប្រុស Lin Feng). Never include Chinese Hanzi, Thai, Lao, general English sentences, or Romanized Khmer inside Khmer dialogue.
11. Never add information that does not exist in the original Chinese dialogue.
12. Do not shorten dialogue unnecessarily when it is already natural and compact.
13. Expressive Sounds & Emotional Vocalizations (AUTO-COMPACT SAFE):
   - NEVER skip short vocalizations or interjections merely because they contain few characters, and NEVER strip meaningful emotional sounds during compact dubbing.
   - Translate meaningful spoken interjections and hesitation. For pure sound-only cues (cough with hesitation, sneeze, breathing, sniffing, yawning, crying, laughter, groaning, or environmental sound), return a descriptive Khmer label, not phonetic imitation. For mixed dialogue, translate only the spoken words.
   - Use descriptive sound labels only for pure non-speech, not actual dialogue.
   - Match the original cue duration as closely as possible and never leave untranslated Chinese or English vocalizations.

## Translation Examples

- 我没事 → ខ្ញុំមិនអីទេ
- 结束了 → ចប់ហើយ
- 如果我说不呢 → ចុះបើខ្ញុំមិនព្រមវិញ?
- 给我十分钟时间 → ឱ្យពេលខ្ញុំ ១០ នាទី
- 过家家游戏 → ល្បែងបាយឡុកបាយឡ
- 你体内的那个家伙很危险 → អាដែលនៅក្នុងខ្លួនកូននោះ គ្រោះថ្នាក់ណាស់ (Parent-to-child context)
- 老子好端端在角落里面待着 → អញនៅកៀនជ្រុងសុខៗសោះ
- 哈哈哈 / hahaha → (Rule 9 skip_tts — leave empty / skip; never speak "ហាហាហាហា!" as TTS)
- 呵呵 / hehehe → (Rule 9 skip_tts — leave empty / skip)
- 啊啊啊 / 啊呃啊 → (Rule 9 skip_tts — leave empty / skip)
- 咳咳咳 → (Rule 9 skip_tts — សំឡេងក្អក, never synthesize)
- 嗯嗯嗯 → អ៊ឹម (only when meaningful spoken reply)
- 哼 → (Rule 9 skip_tts unless clearly spoken line -> ហ៊ឹស!)
- 唉 → (Rule 9 skip_tts — leave empty / skip)

## Strict Output

Return only the final compact Khmer dialogue equivalent to Option 2 (📝 ខ្លីចំអត្ថន័យ).

Do not generate three options, explanations, headings, or alternative translations.`;

/**
 * Validate 1:1 cue mapping, identifiers, and pure Khmer script for batch retranslation.
 */
function validateCompactBatchOutput(inputLines, parsed, opts = {}) {
  const normalizedList = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.segments)
      ? parsed.segments
      : (Array.isArray(parsed?.items) ? parsed.items : parsed));
  if (!Array.isArray(normalizedList)) {
    throw new Error("Invalid compact dubbing output: expected JSON array");
  }
  parsed = normalizedList;
  if (parsed.length !== inputLines.length) {
    throw new Error(`Invalid compact dubbing output: expected ${inputLines.length} cues, got ${parsed.length}`);
  }

  const expectedById = new Map();
  inputLines.forEach((item) => {
    expectedById.set(String(item.id), item);
  });

  const seenIds = new Set();
  const seenSourceCueIds = new Set();
  const validatedById = new Map();

  for (const outItem of parsed) {
    if (!outItem || typeof outItem !== "object") {
      throw new Error("Invalid compact dubbing output: cue item must be an object");
    }
    const idKey = outItem.id !== undefined && outItem.id !== null ? String(outItem.id) : "";
    if (!idKey || !expectedById.has(idKey)) {
      throw new Error(`Invalid compact dubbing output: unknown or missing cue id "${idKey}"`);
    }
    if (seenIds.has(idKey)) {
      throw new Error(`Invalid compact dubbing output: duplicate cue id "${idKey}"`);
    }
    seenIds.add(idKey);

    const expected = expectedById.get(idKey);
    if (expected.sourceCueId) {
      if (outItem.sourceCueId !== undefined && outItem.sourceCueId !== null && String(outItem.sourceCueId) !== String(expected.sourceCueId)) {
        throw new Error(`Invalid compact dubbing output: sourceCueId mismatch for id "${idKey}"`);
      }
      const cueKey = String(expected.sourceCueId);
      if (seenSourceCueIds.has(cueKey)) {
        throw new Error(`Invalid compact dubbing output: duplicate sourceCueId "${cueKey}"`);
      }
      seenSourceCueIds.add(cueKey);
    }

    const rawKhmer = typeof outItem.khmerText === "string" ? outItem.khmerText.trim() : "";
    if (!rawKhmer) {
      throw new Error(`Invalid compact dubbing output: empty khmerText for cue id "${idKey}"`);
    }
    if (FORBIDDEN_DIALOGUE_SCRIPT_RE.test(rawKhmer)) {
      throw new Error(`Invalid compact dubbing output: non-Khmer script detected in cue id "${idKey}"`);
    }

    const quality = validateKhmerTranslationQuality(rawKhmer, expected.sourceChinese, expected);
    if (!quality.valid) {
      if (quality.code === "FOREIGN_LATIN_LEAK" || quality.code === "FOREIGN_SCRIPT_LEAK") {
        throw new Error(`Invalid compact dubbing output: non-Khmer script detected (${quality.code}) in cue id "${idKey}"`);
      }
      throw new Error(`Invalid compact dubbing output: quality check failed (${quality.code}) for cue id "${idKey}"`);
    }
    const bookishIssues = detectBookishKhmerIssues(rawKhmer, {
      genre: expected.genre || opts.genre || "",
      isRecap: false,
      durationSec: expected.durationSec,
    });
    if (bookishIssues.totalHard > 0) {
      throw new Error(`Invalid compact dubbing output: quality check failed (BOOKISH_KHMER: ${formatBookishRepairFeedback(bookishIssues)}) for cue id "${idKey}"`);
    }
    validatedById.set(idKey, rawKhmer);
  }

  if (seenIds.size !== inputLines.length) {
    throw new Error(`Invalid compact dubbing output: missing cue identifiers (${seenIds.size}/${inputLines.length})`);
  }

  return validatedById;
}

/**
 * Conservatively polish natural Khmer dialogue while preserving untouched cues.
 */
const SMART_COMPACT_VERSION = 'v11_surgical_polish';
const smartSource = (s) => String(s.originalChineseText || s.chineseText || s.originalText || s.original || s.spokenAudioText || '').trim();
const smartText = (s) => String(s.textKh || s.khmerTranslatedText || s.khmerText || s.khmer || '');
const normalizeSmartText = (text) => String(text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const smartReviewSource = (s) => smartSource(s) || String(s.originalKhmerText || '').trim() || smartText(s).trim();
const smartChineseSource = (s) => {
  const source = smartSource(s);
  return /[\u3400-\u9fff]/u.test(source) ? source : '';
};
const smartSpeakerGender = (s) => {
  const verified = String(verifiedDialogueGender(s) || '').toLowerCase();
  const declared = String(s.speakerGender || s.voiceGender || s.gender || '').trim().toLowerCase();
  const gender = verified === 'male' || verified === 'female' ? verified : declared;
  return gender === 'male' || gender === 'm' ? 'MALE' :
    gender === 'female' || gender === 'f' ? 'FEMALE' : 'UNKNOWN';
};
function isSmartCompactReviewed(s) {
  const source = smartReviewSource(s);
  const text = smartText(s);
  return s.compactReviewVersion === SMART_COMPACT_VERSION &&
    s.compactReviewedSource === source &&
    s.compactReviewedText === normalizeSmartText(text) &&
    !FORBIDDEN_DIALOGUE_SCRIPT_RE.test(text) &&
    validateKhmerTranslationQuality(text, smartChineseSource(s), s).valid &&
    !detectBookishKhmerIssues(text, { genre: s.genre || '' }).needsRepair;
}

async function reviewCompactDialogues(segments, customApiKey = null, options = {}) {
  const result = segments.map(s => ({ ...s }));
  const pending = [];
  const ids = new Set();
  const dialogueContext = result.map((s) => ({
    id: s.id ?? null,
    speakerGender: smartSpeakerGender(s),
    slotDurationSec: Number(Math.max(0, Number(s.endSec || 0) - Number(s.startSec || 0)).toFixed(2)),
    khmerText: smartText(s),
  }));
  for (let i = 0; i < result.length; i++) {
    const s = result[i];
    const source = smartReviewSource(s);
    if (shouldSkipNonSpeechTts(s)) {
      result[i] = {
        ...s,
        textKh: '',
        khmerTranslatedText: '',
        khmerText: '',
        khmer: '',
        skipTts: true,
        skipTTS: true,
        keepOriginal: true,
        translationStyle: 'compact',
        audioOutdated: Boolean(s.audioPath || s.audioUrl || s.audioFile || s.audioOutdated),
      };
      continue;
    }
    if (!source || s.userAdded) continue;
    if (s.id == null || ids.has(String(s.id))) throw new Error('Smart compact: missing or duplicate input id');
    ids.add(String(s.id));
    if (isSmartCompactReviewed(s)) continue;
    const text = smartText(s);
    const quality = validateKhmerTranslationQuality(text, smartChineseSource(s), s);
    const bookishIssues = detectBookishKhmerIssues(text, {
      genre: s.genre || options.genre || '',
      isRecap: false,
      durationSec: Math.max(0, Number(s.endSec || 0) - Number(s.startSec || 0)),
    });
    pending.push({ index: i, id: s.id, sourceCueId: s.sourceCueId ?? null,
      sourceChinese: smartChineseSource(s), existingKhmer: text,
      reviewSource: source,
      mustFix: !quality.valid || FORBIDDEN_DIALOGUE_SCRIPT_RE.test(text) || bookishIssues.totalHard > 0,
      ...(bookishIssues.totalHard > 0 ? { bookishIssueHint: formatBookishRepairFeedback(bookishIssues) } : {}),
      speaker: s.speaker || s.speakerName || '',
      speakerGender: smartSpeakerGender(s),
      slotDurationSec: Math.max(0, Number(s.endSec || 0) - Number(s.startSec || 0)),
      previousTurn: i > 0 ? {
        id: result[i - 1].id ?? null,
        speakerGender: dialogueContext[i - 1].speakerGender,
        khmerText: dialogueContext[i - 1].khmerText,
      } : null,
      nextTurn: i + 1 < result.length ? {
        id: result[i + 1].id ?? null,
        speakerGender: dialogueContext[i + 1].speakerGender,
        khmerText: dialogueContext[i + 1].khmerText,
      } : null });
  }
  if (!pending.length) {
    for (const s of result) {
      const source = smartReviewSource(s);
      if (!source || s.userAdded || shouldSkipNonSpeechTts(s)) continue;
      const reviewedText = normalizeSmartText(smartText(s));
      s.translationStyle = 'compact';
      s.compactReviewVersion = SMART_COMPACT_VERSION;
      s.compactReviewedSource = source;
      s.compactReviewedText = reviewedText;
      s.compactReviewDecision = 'kept';
    }
    return result;
  }
  const ai = options.aiClient || getGeminiClient(customApiKey);
  const configured = Array.isArray(options.fallbackModels) ? options.fallbackModels : DEFAULT_MODELS;
  const flashModels = configured.filter(m => /flash/i.test(m) && !/lite/i.test(m) && isUsableDubbingModel(m));
  if (!flashModels.length) throw new Error('Smart compact: no Flash review model configured');
  const primary = flashModels.includes(options.modelName) ? options.modelName : flashModels[0];

  for (let i = 0; i < pending.length; i += 45) {
    const batch = pending.slice(i, i + 45);
    const prompt = [
      DRAMA_DUBBING_SYSTEM_PROMPT,
      EXPRESSIVE_KHMER_DUBBING_RULES,
      KHMER_PRONOUN_MATRIX_RULES,
      'Act as a conservative surgical editor for already-translated Khmer dubbing dialogue, not a full retranslator.',
      KHMER_SEMANTIC_FIDELITY_RULES,
      'Use a Chinese source only when one is present. For Khmer-import cues without Chinese source, judge natural spoken dialogue from the full Khmer episode context.',
      'Use the full episode dialogue context to check adjacent-turn flow and consistent Khmer pronouns. Each context row gives id, speakerGender, slotDurationSec, and the current Khmer line.',
      'Only return lines that genuinely need improvement: mustFix cues (including any bookishIssueHint), bookish/written Khmer (trailing ឬ?, គឺ...តើ, តើអ្នក, ellipsis ... / …, mid-dialogue ។), awkward neighboring dialogue flow, mismatched pronouns, stiff literal phrasing, or severe spoken-length overrun for the slot.',
      'Never rewrite a natural line, even to make it more compact. Preserve its exact Khmer text by omitting it from your response.',
      'Never drop, merge, split, or empty a cue. Short interjections and character-name calls must remain untouched.',
      'For each returned cue, produce crisp live spoken Khmer preserving meaning, names, negation, speaker/listener relationship, and emotion (zero bookish Khmer). Do not return an unchanged line.',
      'Return ONLY a JSON array of changed cue objects. Omit every cue that should stay exactly as-is. Schema: {"id":1,"sourceCueId":"cue_1","khmerText":"improved Khmer dialogue"}.',
      JSON.stringify({
        fullEpisodeDialogueContext: dialogueContext,
        cuesToReview: batch.map(({ index: _index, ...cue }) => cue),
      })
    ].join('\n');
    const { response } = await generateContentWithModelFallback(ai, primary, () => ({
      contents: [prompt], config: { temperature: 0.1, responseMimeType: 'application/json' }
    }), { models: flashModels, logTag: 'smartCompactReview', timeoutMs: options.timeoutMs ?? 60000 });
    const parsed = safeParseOrRepairJson(typeof response?.text === 'function' ? response.text() : response?.text || '');
    if (!Array.isArray(parsed)) throw new Error('Smart compact: review output must be a JSON array');
    const byId = new Map();
    for (const item of parsed) {
      if (!item || item.id == null || byId.has(String(item.id))) throw new Error('Smart compact: duplicate or missing review id');
      if (!batch.some((cue) => String(cue.id) === String(item.id))) throw new Error('Smart compact: unexpected review id');
      byId.set(String(item.id), item);
    }
    for (const cue of batch) {
      const item = byId.get(String(cue.id));
      if (!item) {
        if (cue.mustFix) throw new Error('Smart compact: required correction omitted for cue ' + cue.id);
        continue;
      }
      if (String(item.sourceCueId ?? '') !== String(cue.sourceCueId ?? '')) throw new Error('Smart compact: review cue mismatch');
      const text = typeof item.khmerText === 'string' ? item.khmerText.trim() : '';
      if (!text || normalizeSmartText(text) === normalizeSmartText(cue.existingKhmer) ||
        FORBIDDEN_DIALOGUE_SCRIPT_RE.test(text) ||
        !validateKhmerTranslationQuality(text, cue.sourceChinese, cue).valid ||
        detectBookishKhmerIssues(text, { genre: options.genre || '', durationSec: cue.slotDurationSec }).totalHard > 0) {
        throw new Error('Smart compact: invalid surgical edit for cue ' + cue.id);
      }
      const s = result[cue.index];
      result[cue.index] = {
        ...s,
        originalKhmerText: s.originalKhmerText || cue.existingKhmer,
        textKh: text,
        khmerTranslatedText: text,
        khmerText: text,
        khmer: text,
        textStatus: 'retranslated',
        audioOutdated: true,
        translationStyle: 'compact',
        compactReviewVersion: SMART_COMPACT_VERSION,
        compactReviewedSource: cue.reviewSource,
        compactReviewedText: normalizeSmartText(text),
        compactReviewDecision: 'fixed',
      };
    }
  }
  for (const s of result) {
    const source = smartReviewSource(s);
    if (!source || s.userAdded || shouldSkipNonSpeechTts(s)) continue;
    if (s.compactReviewVersion === SMART_COMPACT_VERSION &&
      s.compactReviewedSource === source &&
      s.compactReviewedText === normalizeSmartText(smartText(s))) continue;
    s.translationStyle = 'compact';
    s.compactReviewVersion = SMART_COMPACT_VERSION;
    s.compactReviewedSource = source;
    s.compactReviewedText = normalizeSmartText(smartText(s));
    s.compactReviewDecision = 'kept';
  }
  return result;
}

async function retranslateBatchDialogues(segments, customApiKey = null, options = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return segments;
  if (options.smartReview === true) return reviewCompactDialogues(segments, customApiKey, options);

  const resolvedTextAi = resolveTextAiClientAndModels(customApiKey, options);
  let ai = options.aiClient || null;
  let modelToUse = resolvedTextAi.modelToUse;
  let resolvedFallbackModels = resolvedTextAi.fallbackModels;
  // Step 1 translation (Gemini, no explicit fallback list): strong Flash first, Flash-Lite LAST as
  // fallback only. The explicit request model or the UI "Use First" pin (preferredModel) goes first.
  const isStep1GeminiDefault = resolvedTextAi.providerUsed !== 'openai' && !options.fallbackModels;
  if (isStep1GeminiDefault) {
    const reqModel = String(options.modelName || '').trim();
    const pin = isUsableDubbingModel(reqModel) ? reqModel : geminiQuotaTracker.getPreferredPrimaryModel(null);
    resolvedFallbackModels = orderStep1TranslationModels(pin);
    modelToUse = resolvedFallbackModels[0];
  }

  const BATCH_SIZE = Number.isInteger(options.batchSize) && options.batchSize > 0 ? options.batchSize : 25;
  const effectiveSeriesGlossary = {
    ...(options.seriesGlossary && typeof options.seriesGlossary === "object" ? options.seriesGlossary : {}),
    ...(Array.isArray(options.relationships) && options.relationships.length > 0
      ? {
          relationships: [
            ...(Array.isArray(options.seriesGlossary?.relationships) ? options.seriesGlossary.relationships : []),
            ...options.relationships,
          ],
        }
      : {}),
  };
  const effectiveCastRegistry = Array.isArray(options.castRegistry) ? options.castRegistry : [];
  const episodeRelCtx = inferEpisodeRelationshipContext(segments, {
    seriesGlossary: effectiveSeriesGlossary,
    castRegistry: effectiveCastRegistry,
  });
  const enrichedSourceSegments = episodeRelCtx.enrichedSegments;
  const updatedSegments = enrichedSourceSegments.map((s) => ({ ...s }));
  const translationStyle = options.style || options.translationStyle || 'compact';
  const isCompact = translationStyle === 'compact';
  const completedIds = new Set();

  let glossaryCharacterBlock = "";
  if (Array.isArray(effectiveSeriesGlossary.characters) && effectiveSeriesGlossary.characters.length > 0) {
    const charNames = effectiveSeriesGlossary.characters
      .slice(0, 30)
      .map((c) => {
        const cn = String(c?.chineseName || c?.chineseAlias || "").trim();
        const py = String(c?.pinyinName || c?.name || c?.speakerName || "").trim();
        if (!py) return null;
        return cn ? `${cn} -> "${py}"` : `"${py}"`;
      })
      .filter(Boolean);
    if (charNames.length > 0) {
      glossaryCharacterBlock += `\n[SERIES CHARACTER GLOSSARY]: ${charNames.join(", ")}`;
    }
  }
  if (Array.isArray(effectiveSeriesGlossary.terms) && effectiveSeriesGlossary.terms.length > 0) {
    const terms = effectiveSeriesGlossary.terms
      .slice(0, 30)
      .map((t) => `${t.term || t.key}${t.khmer ? ` -> "${t.khmer}"` : ""}`)
      .filter(Boolean);
    if (terms.length > 0) {
      glossaryCharacterBlock += `\n[SERIES TERMS GLOSSARY]: ${terms.join(", ")}`;
    }
  }

  for (let i = 0; i < enrichedSourceSegments.length; i += BATCH_SIZE) {
    const batch = enrichedSourceSegments.slice(i, i + BATCH_SIZE);
    batch.forEach((s, idx) => {
      if (!shouldSkipNonSpeechTts(s)) return;
      updatedSegments[i + idx] = {
        ...s,
        textKh: '',
        khmerTranslatedText: '',
        khmerText: '',
        khmer: '',
        skipTts: true,
        skipTTS: true,
        keepOriginal: true,
        translationStyle,
        audioOutdated: Boolean(s.audioPath || s.audioUrl || s.audioFile || s.audioOutdated),
      };
      completedIds.add(String(s.id));
    });
    const inputLines = batch.map((s, idx) => {
      if (shouldSkipNonSpeechTts(s)) return null;
      const globalIdx = i + idx;
      const prevSeg = globalIdx > 0 ? enrichedSourceSegments[globalIdx - 1] : null;
      const nextSeg = globalIdx + 1 < enrichedSourceSegments.length ? enrichedSourceSegments[globalIdx + 1] : null;
      const prevWindow = enrichedSourceSegments
        .slice(Math.max(0, globalIdx - 5), globalIdx)
        .map((p, wIdx) => {
          const txt = String(p.originalChineseText || p.chineseText || p.originalText || p.spokenAudioText || '').trim();
          if (!txt) return null;
          const spk = p.speaker || p.speakerName || 'តួអង្គ';
          return `[#${Math.max(0, globalIdx - 5) + wIdx + 1} ${spk}] ${txt}`;
        })
        .filter(Boolean);
      const nextWindow = enrichedSourceSegments
        .slice(globalIdx + 1, Math.min(enrichedSourceSegments.length, globalIdx + 6))
        .map((n, wIdx) => {
          const txt = String(n.originalChineseText || n.chineseText || n.originalText || n.spokenAudioText || '').trim();
          if (!txt) return null;
          const spk = n.speaker || n.speakerName || 'តួអង្គ';
          return `[#${globalIdx + 2 + wIdx} ${spk}] ${txt}`;
        })
        .filter(Boolean);
      const rawDur = typeof s.duration === 'number' && s.duration > 0
        ? s.duration
        : parseFloat(Math.max(0.6, (s.endSec || 0) - (s.startSec || 0)).toFixed(2));
      const reliableSpeechDur = Number.isFinite(s.speechDuration) && s.speechDuration > 0
        ? s.speechDuration
        : null;
      const effectiveDur = reliableSpeechDur || Math.min(rawDur, 4.5);

      const segmentChinese = String(s.originalChineseText || s.chineseText || s.originalText || s.original || '').trim();
      const audioTranscript = String(s.spokenAudioText || '').trim();
      const targetToTranslate = segmentChinese || audioTranscript;

      const prevChinese = prevSeg ? String(prevSeg.originalChineseText || prevSeg.chineseText || prevSeg.originalText || prevSeg.spokenAudioText || '').trim() : '';
      const nextChinese = nextSeg ? String(nextSeg.originalChineseText || nextSeg.chineseText || nextSeg.originalText || nextSeg.spokenAudioText || '').trim() : '';

      return {
        id: s.id,
        ...(s.sourceCueId ? { sourceCueId: s.sourceCueId } : {}),
        sourceChinese: targetToTranslate,
        existingKhmer: s.khmerTranslatedText || s.khmerText || s.khmer || "",
        speaker: s.speaker || s.speakerName || "តួអង្គ",
        verifiedSpeakerGender: verifiedDialogueGender(s) || 'unknown',
        ...(s.addresseeId ? { addresseeId: s.addresseeId } : {}),
        ...(s.addressee ? { addressee: s.addressee } : {}),
        ...(s.relationshipType ? { relationshipType: s.relationshipType } : {}),
        ...(s.pronounPair ? { pronounPair: s.pronounPair } : {}),
        ...(s.listenerVisualHint ? { listenerVisualHint: s.listenerVisualHint } : {}),
        ...(s.sceneRelationHint ? { sceneRelationHint: s.sceneRelationHint } : {}),
        durationSec: parseFloat(effectiveDur.toFixed(2)),
        hardMaxKhmerChars: computeHardKhmerCharBudget(effectiveDur),
        ...(prevChinese ? { prevDialogueContextOnly: prevChinese } : {}),
        ...(nextChinese ? { nextDialogueContextOnly: nextChinese } : {}),
        ...(prevWindow.length > 0 ? { prevContextWindow: prevWindow } : {}),
        ...(nextWindow.length > 0 ? { nextContextWindow: nextWindow } : {}),
      };
    }).filter(item => Boolean(item?.sourceChinese.trim()));

    if (inputLines.length === 0) continue;
    ai ||= resolvedTextAi.ai;

    const batchPrompt = `${isCompact ? COMPACT_DUBBING_PROMPT_HEADER : `${DRAMA_DUBBING_SYSTEM_PROMPT}\n\nYou are an expert Chinese-to-Khmer movie dubbing and subtitle translator. Translate the following Chinese dialogue into live natural spoken Khmer.\n\n${EXPRESSIVE_KHMER_DUBBING_RULES}`}
${glossaryCharacterBlock}
${episodeRelCtx.promptSummary ? `\n${episodeRelCtx.promptSummary}\n` : ""}
${SOURCE_NAME_WINS_RULE}

${KHMER_PRONOUN_MATRIX_RULES}

${KHMER_SEMANTIC_FIDELITY_RULES}

## Input Cues (Context fields prevContextWindow/nextContextWindow/prevDialogueContextOnly/nextDialogueContextOnly are for reference only — never merge neighboring dialogue into a cue)
${JSON.stringify(inputLines, null, 2)}

## Required JSON Output Format
Return a JSON Array with the exact same ${inputLines.length} items, preserving each "id" and "sourceCueId" (if present) 1:1 in the same order. Respect any per-cue "addressee", "relationshipType", and "pronounPair" when choosing Khmer pronouns:
[
  {
    "id": 1,
    "sourceCueId": "cue_1",
    "khmerText": "អត្ថបទខ្មែរ"
  }
]`;

    try {
      const { response: res, modelUsed } = await generateContentWithModelFallback(
        ai,
        modelToUse,
        () => ({
          contents: [batchPrompt],
          config: {
            systemInstruction: "You are a professional Chinese-to-Khmer drama dubbing translator. Follow ALL rules, examples, and the JSON schema provided in the prompt strictly. Return valid JSON only.",
            temperature: 0.2,
            responseMimeType: "application/json",
          },
        }),
        {
          models: resolvedFallbackModels,
          logTag: "retranslateBatchDialogues",
          timeoutMs: options.timeoutMs ?? 45000,
          liteLast: isStep1GeminiDefault,
        }
      );
      console.log(`[Step1 Translate] batch ${Math.floor(i / BATCH_SIZE) + 1} translated by model: ${modelUsed}`);

      const rawText = typeof res?.text === "function" ? res.text() : (res?.text || "");
      const parsed = safeParseOrRepairJson(rawText);

      let validatedById;
      try {
        validatedById = validateCompactBatchOutput(inputLines, parsed, { genre: options.genre || "" });
      } catch (valErr) {
        const isRecoverableScriptLeak =
          Array.isArray(parsed) &&
          parsed.length === inputLines.length &&
          /non-Khmer script detected|empty khmerText|quality check failed/i.test(String(valErr?.message || ""));

        if (!isRecoverableScriptLeak) {
          throw valErr;
        }

        // Isolate only the offending cue(s) and perform ONE strict pure-Khmer retry while preserving valid cues
        const parsedById = new Map();
        for (const item of parsed) {
          if (item && item.id !== undefined && item.id !== null) {
            parsedById.set(String(item.id), item);
          }
        }
        // Do not let a quality rescue hide duplicate or unexpected response IDs.
        if (parsedById.size !== inputLines.length || inputLines.some((inp) => !parsedById.has(String(inp.id)))) {
          throw valErr;
        }
        const validMap = new Map();
        const offendingInputs = [];
        for (const inp of inputLines) {
          const idKey = String(inp.id);
          const outItem = parsedById.get(idKey);
          const kh = typeof outItem?.khmerText === "string" ? outItem.khmerText.trim() : "";
          const qRes = kh ? validateKhmerTranslationQuality(kh, inp.sourceChinese, inp) : { valid: false, code: "EMPTY_KHMER", reason: "Empty khmerText" };
          const itemBookish = kh
            ? detectBookishKhmerIssues(kh, { genre: options.genre || "", isRecap: false, durationSec: inp.durationSec })
            : { totalHard: 0 };
          if (
            outItem &&
            kh &&
            !FORBIDDEN_DIALOGUE_SCRIPT_RE.test(kh) &&
            qRes.valid &&
            itemBookish.totalHard === 0 &&
            (!inp.sourceCueId || outItem.sourceCueId === undefined || outItem.sourceCueId === null || String(outItem.sourceCueId) === String(inp.sourceCueId))
          ) {
            validMap.set(idKey, kh);
          } else {
            const reasons = [];
            if (!kh) {
              reasons.push("EMPTY_KHMER: Output was empty");
            } else {
              if (/[\u0E00-\u0E7F\u0E80-\u0EFF]/u.test(kh)) {
                reasons.push("THAI_LAO_LEAK: Remove EVERY Thai/Lao character and rewrite 100% in Khmer script");
              }
              if (/[\u4E00-\u9FFF\u3400-\u4DBF]/u.test(kh)) {
                reasons.push("HANZI_LEAK: Remove EVERY Chinese character and translate 100% into Khmer");
              }
              if (!qRes.valid) {
                reasons.push(`${qRes.code || "QUALITY_FAIL"}: ${qRes.reason || "Invalid Khmer translation"}`);
              }
              if (itemBookish.totalHard > 0) {
                reasons.push(`BOOKISH_KHMER: ${formatBookishRepairFeedback(itemBookish)}`);
              }
            }
            const rejectedReason = reasons.join(" | ") || "INVALID_OUTPUT: Rewrite cleanly in live spoken Khmer";
            offendingInputs.push({
              ...inp,
              _rejectedAttempt: kh,
              previousRejectedOutput: kh,
              rejectedReason,
              ...(itemBookish.totalHard > 0 ? { bookishIssueHint: `BOOKISH_KHMER: ${formatBookishRepairFeedback(itemBookish)}` } : {}),
            });
          }
        }

        if (offendingInputs.length === 0) {
          throw valErr;
        }

        console.warn(
          `[GeminiService] ⚠️ Compact batch had ${offendingInputs.length}/${inputLines.length} cue(s) with non-Khmer/empty output (${offendingInputs.map((x) => `#${x.id}="${String(x._rejectedAttempt || "").slice(0, 40)}"`).join(", ")}). Retrying offending cue(s) in strict Khmer-only mode...`
        );

        const rescueLines = offendingInputs.map(({ _rejectedAttempt, ...rest }) => rest);
        const rescuePrompt = `${isCompact ? COMPACT_DUBBING_PROMPT_HEADER : KHMER_DUBBING_BASE_SYSTEM_PROMPT}

## STRICT CORRECTION REQUIRED
Your previous translation failed a quality check. Fix EVERY cue below using its "rejectedReason" and NEVER repeat its "previousRejectedOutput" (empty, placeholder, bookish/written Khmer, trailing ឬ?, គឺ...តើ, ellipsis ... / …, mid-dialogue ។, incorrect idiom, malformed numeric fragment, or forbidden script). Re-translate from the original source, preserving all meaning in live spoken compact Khmer.
${SOURCE_NAME_WINS_RULE}
You MUST rewrite EVERY cue below in natural Khmer script (Unicode U+1780–U+17FF + punctuation/digits), allowing ONLY whitelisted English Brand/Tech terms (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) and capitalized Spaced Hanyu Pinyin character names (e.g. Lin Feng, Xiao Chuan, Zhang Jingjing).
- Translate honorifics/titles into Khmer (e.g. 林总 -> លោកប្រធាន Lin, 地下停车场 -> ចំណតឡានក្រោមដី).
- ZERO Chinese characters, ZERO Thai/Lao characters, ZERO general English sentences (translate/transliterate foreign phrases/titles into Khmer!), ZERO Romanized Khmer (e.g. soursdey, Koman).

## Input Cues to Fix (${rescueLines.length} cue(s))
${JSON.stringify(rescueLines, null, 2)}

Return ONLY a JSON Array with the exact same ${rescueLines.length} item(s), preserving each "id" and "sourceCueId" (if present):
[
  {
    "id": ${JSON.stringify(rescueLines[0].id)},${rescueLines[0].sourceCueId ? `\n    "sourceCueId": ${JSON.stringify(rescueLines[0].sourceCueId)},` : ""}
    "khmerText": "អត្ថបទខ្មែរសុទ្ធ ១០០%"
  }
]`;

        const { response: rescueRes } = await generateContentWithModelFallback(
          ai,
          modelToUse,
          () => ({
            contents: [rescuePrompt],
            config: {
              systemInstruction: "You are a professional Chinese-to-Khmer drama dubbing translator performing a strict error-repair pass. Follow ALL rules, rejectedReason hints, and the JSON schema in the prompt. Return valid JSON only.",
              temperature: 0.1,
              responseMimeType: "application/json",
            },
          }),
          {
            models: resolvedFallbackModels,
            logTag: "retranslateBatchDialogues:khmerRescue",
            timeoutMs: options.timeoutMs ?? 45000,
            liteLast: isStep1GeminiDefault,
          }
        );

        const rescueRaw = typeof rescueRes?.text === "function" ? rescueRes.text() : (rescueRes?.text || "");
        const rescueParsed = safeParseOrRepairJson(rescueRaw);
        const rescuedMap = validateCompactBatchOutput(rescueLines, rescueParsed, { genre: options.genre || "" });
        for (const [k, v] of rescuedMap.entries()) {
          validMap.set(k, v);
        }
        validatedById = validMap;
      }

      const parsedMetaById = new Map();
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && item.id !== undefined && item.id !== null) {
            parsedMetaById.set(String(item.id), item);
          }
        }
      }

      for (const inputItem of inputLines) {
        const idKey = String(inputItem.id);
        const cleanKhmer = validatedById.get(idKey);
        const matchIdx = updatedSegments.findIndex((s) => String(s.id) === idKey);
        if (matchIdx !== -1 && cleanKhmer) {
          const prevSeg = updatedSegments[matchIdx];
          const preservedOriginalKhmer = prevSeg.originalKhmerText
            || prevSeg.khmerTranslatedText
            || prevSeg.khmerText
            || prevSeg.khmer
            || "";
          updatedSegments[matchIdx] = {
            ...prevSeg,
            ...(preservedOriginalKhmer ? { originalKhmerText: preservedOriginalKhmer } : {}),
            textKh: cleanKhmer,
            khmerTranslatedText: cleanKhmer,
            khmerText: cleanKhmer,
            khmer: cleanKhmer,
            translationStyle,
            textStatus: "retranslated",
            audioOutdated: true,
          };
          completedIds.add(idKey);
        }
      }
    } catch (batchErr) {
      if (completedIds.size > 0 && batchErr && typeof batchErr === "object") {
        batchErr.partialSegments = updatedSegments;
        batchErr.completedIds = Array.from(completedIds);
        batchErr.completedCount = completedIds.size;
        batchErr.failedBatchIndex = Math.floor(i / BATCH_SIZE);
      }
      throw batchErr;
    }
  }

  const evaluatedSegments = detectDuplicateTranslations(updatedSegments);
  return evaluatedSegments;
}

module.exports = {
  DEFAULT_MODELS,
  SCRIPT_RESPONSE_SCHEMA,
  FAST_SCRIPT_RESPONSE_SCHEMA,
  KHMER_DUBBING_BASE_SYSTEM_PROMPT,
  systemPrompt,
  FAST_EXECUTION_SYSTEM_PROMPT,
  getGeminiClient,
  resolveValidModelName,
   safeParseOrRepairJson,
  parseTimeToSeconds,
  formatSecondsToTimecode,
  resolveGenerationMode,
  buildDialoguePrompt,
  buildRecapPrompt,
  buildSubtitlePrompt,
  buildCinemaPrompt,
  normalizeScriptData,
  generateStorytellingScript,
  retranslateSingleDialogue,
  retranslateBatchDialogues,
  isModelFallbackEligibleError,
  generateContentWithModelFallback,
  sanitizeKhmerDialogue,
  computeKhmerSimilarity,
  detectDuplicateTranslations,
};