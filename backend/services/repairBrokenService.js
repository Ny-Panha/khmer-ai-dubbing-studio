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
  EXPRESSIVE_KHMER_DUBBING_RULES,
  KHMER_SEMANTIC_FIDELITY_RULES,
  ENGLISH_BRAND_AND_PINYIN_NAME_RULES,
} = require('../utils/translationQuality');
const {
  toSpacedAsciiPinyin,
  hasChineseCharacters,
} = require('../utils/pinyinSpeakerUtils');
const {
  isPlaceholderSpeakerName,
  isGenericSpeakerName,
  isEpisodicRoleSpeakerName,
} = require('../models/speakerRegistry');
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
  resolveOpenAICascadeModels,
  extractAllOpenAIKeys,
} = require('./openaiClientService');
const {
  DEFAULT_MODELS,
  KHMER_DUBBING_BASE_SYSTEM_PROMPT,
  resolveValidModelName,
  generateContentWithModelFallback,
  safeParseOrRepairJson,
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

function buildSeriesGlossaryPromptForRepair(seriesMeta = null) {
  if (!seriesMeta || typeof seriesMeta !== 'object') return '';
  const entries = new Map();
  const addEntry = (item) => {
    if (!item || typeof item !== 'object') return;
    const raw = String(item.pinyinName || item.name || item.speakerName || item.khmerName || '').trim();
    if (!raw || isPlaceholderSpeakerName(raw) || isGenericSpeakerName(raw) || isEpisodicRoleSpeakerName(raw)) return;
    const canonical = toSpacedAsciiPinyin(raw);
    if (!canonical || isPlaceholderSpeakerName(canonical)) return;
    const key = canonical.toLowerCase();
    const cur = entries.get(key) || { canonical, cnAliases: new Set() };
    for (const al of [item.chineseName, item.chineseAlias, item.name, item.speakerName, ...(Array.isArray(item.aliases) ? item.aliases : [])]) {
      const s = String(al || '').trim();
      if (s && hasChineseCharacters(s)) cur.cnAliases.add(s);
    }
    entries.set(key, cur);
  };
  if (Array.isArray(seriesMeta.glossary?.characters)) seriesMeta.glossary.characters.forEach(addEntry);
  if (seriesMeta.seriesSpeakerMap && typeof seriesMeta.seriesSpeakerMap === 'object') {
    Object.values(seriesMeta.seriesSpeakerMap).forEach(addEntry);
  }
  if (entries.size === 0) return '';
  const list = Array.from(entries.values())
    .map(({ canonical, cnAliases }) => (cnAliases.size > 0 ? `${[...cnAliases].join('/')} -> "${canonical}"` : `"${canonical}"`))
    .join(', ');
  return `\n[SERIES CHARACTER GLOSSARY (LOCKED PINYIN)]: ${list}`;
}

function buildRepairRejectionGuidance(rejectionReason = '') {
  const reason = String(rejectionReason || '').trim();
  if (!reason) return '';
  if (reason.includes('NO_KHMER_LETTERS_FOR_DIALOGUE')) {
    return (
      `CRITICAL: ការបកប្រែលើកមុនជាប់ NO_KHMER_LETTERS_FOR_DIALOGUE ព្រោះគ្មានអក្សរខ្មែរសោះ (មានតែអក្សរឡាតាំង ឧ. "Ye Chen")! ` +
      `ឃ្លាចិនមានពាក្យសន្ទនា ឬពាក្យឧទាន/បញ្ជាក់ (ដូច 呢, 吧, 吗, 喂, 啊, 我, 你) ជាមួយឈ្មោះតួអង្គ — ` +
      `ត្រូវតែបញ្ចូលពាក្យខ្មែរធម្មជាតិយ៉ាងតិច ១ ពាក្យ (ឧ. "呢夜辰" ➜ "នែ! Ye Chen" ឬ "ចុះ Ye Chen?" ឬ "អេ Ye Chen!", "林峰吧" ➜ "គឺ Lin Feng មែនទេ?") ` +
      `ហាមដាច់ខាតបញ្ចេញតែអក្សរឡាតាំងដោយគ្មានអក្សរខ្មែរ!`
    );
  }
  return (
    `CRITICAL: កុំឱ្យជាប់ error នេះម្ដងទៀត — បើជាប់អក្សរឡាតាំងក្រៅ whitelist ដូចជាឈ្មោះសណ្ឋាគារ/ក្រុមហ៊ុន/សាច់ក្រណាត់ ` +
    `ត្រូវសរសេរជាអក្សរខ្មែរសុទ្ធ ១០០% ដូច 科尔顿大饭店 ➜ សណ្ឋាគារកូលតុន, 莫代尔 ➜ ក្រណាត់ម៉ូដាល់ ហាមមានអក្សរ A-Z ដាច់ខាត!`
  );
}

function buildBatchTranslationPrompt(inputLines, glossaryPrompt = '') {
  return `អ្នកគឺជាអ្នកដឹកនាំការបញ្ចូលសំឡេង និងជាអ្នកជំនាញបកប្រែកុនភាគចិន-ខ្មែរអាជីព។
សូមបកប្រែប្រយោគចិនទាំងអស់ខាងក្រោមនេះជាភាសាខ្មែរសម្រាប់បញ្ចូលសំឡេងកុនភាគ (Cinema Drama Spoken Khmer) ឱ្យបានត្រឹមត្រូវន័យដើម ១០០% (ហាមបកខុសចំនួនលេខ, ហាមច្រឡំអត្ថន័យ) ស្របតាមបរិបទជាក់ស្តែងនៃសាច់រឿង។${glossaryPrompt}

ច្បាប់តឹងរ៉ឹង៖
1. 1 Segment = 1 Translation: ឃ្លានីមួយៗត្រូវបកប្រែដាច់ដោយឡែកពីគ្នា ស្របតាម "sourceChineseToTranslate" របស់វា។
2. "prevContext" / "nextContext" (បើមាន) គឺសម្រាប់តែជាបរិបទជួយយល់ន័យឱ្យកាន់តែច្បាស់ប៉ុណ្ណោះ។ ហាមដាច់ខាតកុំយកបរិបទមកបកប្រែជំនួស "sourceChineseToTranslate"!
${EXPRESSIVE_KHMER_DUBBING_RULES}
${KHMER_SEMANTIC_FIDELITY_RULES}
${ENGLISH_BRAND_AND_PINYIN_NAME_RULES}
3. "maxKhmerWords" គឺជាគោលដៅណែនាំទន់ (SOFT TARGET) ប៉ុណ្ណោះ — ត្រូវបកប្រែអត្ថន័យដើមឱ្យពេញលេញ និងត្រឹមត្រូវជាមុន ហាមកាត់ន័យ ឬទុកតែលេខ/សញ្ញាវណ្ណយុត្តិឡើយ។
4. ហាមដាច់ខាតកុំប្រើពាក្យបំពេញទទេដូចជា "សន្ទនា", "សូមរង់ចាំ", "សូមរង់..." ឬ "..." ឱ្យសោះ!
5. ហាមដាច់ខាតកុំបកប្រែចេញអត្ថបទខ្មែរដូចគ្នាលើបន្ទាត់ដែលប្រយោគចិនខុសគ្នា!
6. ហាមមានតួអក្សរចិន (\u4E00-\u9FFF), តួអក្សរថៃ/ឡាវ/វៀតណាម, ប្រយោគអង់គ្លេសទូទៅ ឬ Romanized Khmer (ដូចជា soursdey) នៅក្នុង "khmerText" ដាច់ខាត! អនុញ្ញាតអក្សរឡាតាំងតែ **ពាក្យ Brand/Tech ក្នុង whitelist** (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) និង **ឈ្មោះតួអង្គជា Spaced Hanyu Pinyin** (Lin Feng, Su Mei, Zhang Jingjing) ប៉ុណ្ណោះ។ ពាក្យបច្ចេកទេស/តួនាទីទូទៅក្រៅ whitelist (ដូចជា Hacker, Boss, System, Level, Skill) ត្រូវសរសេរជាអក្សរខ្មែរសុទ្ធ (ឧ. 黑客 ➜ "ហេកឃើ" ឬ "អ្នកលួចចូលប្រព័ន្ធ", 系统 ➜ "ប្រព័ន្ធ") — ហាមទុកជាអក្សរអង់គ្លេសឡើយ! បើមាន "rejectionReason" សូមកែឱ្យផុតពីមូលហេតុនោះ ១០០%។
7. ហាមដាច់ខាតកុំឱ្យ "khmerText" ទទេ មានតែលេខ មានតែសញ្ញាវណ្ណយុត្តិ (ដូចជា ",០០០", "៤៧", "! 47 !", "។", "!", "?") ឬមានតែអក្សរឡាតាំងសុទ្ធពេលឃ្លាចិនមានពាក្យសន្ទនា/ពាក្យឧទានដូច 呢/吧/吗/我/你! បើឃ្លាខ្លីមានពាក្យឧទាន ឬពាក្យសន្ទនាភ្ជាប់ឈ្មោះតួអង្គ (ឧ. "呢夜辰", "夜辰呢", "林峰吧") ត្រូវបញ្ចូលពាក្យខ្មែរផង (ឧ. "នែ! Ye Chen", "ចុះ Ye Chen?", "គឺ Lin Feng មែនទេ?") — ហាមទុកតែ "Ye Chen" ដោយគ្មានអក្សរខ្មែរឡើយ។ គ្រប់ id ទាំងអស់ត្រូវតែមានពាក្យខ្មែរពិតប្រាកដដែលអាចអានជាសំឡេងបាន ១០០%។
8. បើបន្ទាត់ណាមាន "speakerGender": "male" ត្រូវប្រើ "បាទ" (ហាម "ចាស") និងបើ "speakerGender": "female" ត្រូវប្រើ "ចាស" (ហាម "បាទ") សម្រាប់ពាក្យឆ្លើយតប "是/好/对" — ត្រូវគោរពតាម "speakerGender" ជាធំ ទោះបីឈ្មោះ "speaker" សរសេរផ្សេងក៏ដោយ!

បញ្ជីប្រយោគត្រូវបកប្រែ៖
${JSON.stringify(inputLines, null, 2)}

សូមបញ្ចេញលទ្ធផលជា JSON Array នៃវត្ថុដែលមានទម្រង់៖
[
  {
    "id": 1,
    "khmerText": "អត្ថបទខ្មែរដែលបានបកប្រែរួច"
  }
]`;
}

function buildSingleLineRepairPrompt(line, glossaryPrompt = '') {
  return `អ្នកគឺជាអ្នកបកប្រែកុនភាគចិន-ខ្មែរអាជីព។ នេះជាការបកប្រែឃ្លាសន្ទនារឿងភាគសម្រាប់ Dubbing — ទោះបីជាឃ្លាកំហឹង/ជេរប្រមាថក្នុងរឿង ពាក្យ OCR ខ្លីៗ ឬឃ្លាមិនទាន់ចប់ន័យ ក៏ត្រូវបកប្រែជាភាសាខ្មែរធម្មជាតិ ១០០% ហាមរំលង ឬទុកទទេជាដាច់ខាត។${glossaryPrompt}
- រក្សាពាក្យ Brand/Tech ក្នុង whitelist ជា English (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) និងឈ្មោះតួអង្គចិនជា Spaced Hanyu Pinyin (Lin Feng, Zhang Jingjing) ដោយបកតែគោរមងារជាខ្មែរ (លោកប្រធាន Lin, បងប្រុស Lin Feng) — ហាមអក្សរចិន ថៃ ឡាវ វៀតណាម ពាក្យអង់គ្លេសក្រៅ whitelist (ដូចជា Hacker, Boss, System, Level, Skill ត្រូវសរសេរជាខ្មែរ "ហេកឃើ/អ្នកលួចចូលប្រព័ន្ធ", "មេ", "ប្រព័ន្ធ") ឬ Romanized Khmer!
- ឧទាហរណ៍៖ "都滚蛋吧" -> "នាំគ្នាចេញទៅឱ្យអស់ទៅ!" | "你加一下我的微信" -> "បន្ថែម WeChat ខ្ញុំផង។" | "可能有黑客进化者在监听" -> "ប្រហែលមានអ្នកវិវត្តន៍ហេកឃើកំពុងលួចស្ដាប់"
${EXPRESSIVE_KHMER_DUBBING_RULES}
${KHMER_SEMANTIC_FIDELITY_RULES}
${ENGLISH_BRAND_AND_PINYIN_NAME_RULES}

ឃ្លាត្រូវជួសជុល (#${line.id}):
- sourceChineseToTranslate: ${JSON.stringify(line.sourceChineseToTranslate)}
${line.prevContext ? `- prevContext: ${JSON.stringify(line.prevContext)}` : ''}
${line.nextContext ? `- nextContext: ${JSON.stringify(line.nextContext)}` : ''}
${line.rejectionReason ? `- previousAttemptRejectedBecause: ${JSON.stringify(line.rejectionReason)} (${buildRepairRejectionGuidance(line.rejectionReason)})` : ''}
- speaker: ${JSON.stringify(line.speaker || 'តួអង្គ')}
${line.speakerGender ? `- speakerGender: ${JSON.stringify(line.speakerGender)} (${line.speakerGender === 'male' ? 'MALE voice — for "是/好/对", MUST use "បាទ" or gender-neutral, NEVER "ចាស"' : 'FEMALE voice — for "是/好/对", MUST use "ចាស" or gender-neutral, NEVER "បាទ"'})` : ''}
- maxKhmerWords: ${line.maxKhmerWords}

Return ONE JSON object ONLY (no extra commentary):
{
  "id": ${typeof line.id === 'number' ? line.id : JSON.stringify(line.id)},
  "khmerText": "អត្ថបទខ្មែរពេញលេញ"
}`;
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
 *     text-broken segments via Gemini key pool + model cascade and validates every output.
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
  const repairGlossaryPrompt = buildSeriesGlossaryPromptForRepair(seriesMeta);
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
    const requestedProvider = job?.config?.translationProvider || deps.translationProvider || 'auto';
    const resolvedProvider = resolveTranslationProvider({ requestedProvider });
    const hasOpenAI = resolvedProvider === 'openai' && extractAllOpenAIKeys().length > 0;
    const useOpenAI = !deps.aiClient && hasOpenAI;

    const aiClient = !needAiClient || typeof deps.translateBatchFn === 'function'
      ? null
      : deps.aiClient ||
        (useOpenAI
          ? createSmartOpenAIClient()
          : (() => {
              const availableKeys = extractAllGeminiKeys(transientKey);
              if (!availableKeys || availableKeys.length === 0) {
                const err = new Error('Gemini API Key មិនទាន់បានកំណត់ទេ');
                err.nonRetryable = true;
                throw err;
              }
              return createSmartGenAIClient(availableKeys.join(','));
            })());

    const isOpenAIClient = Boolean(aiClient?.isOpenAI || aiClient?.provider === 'openai');
    const primaryModel = isOpenAIClient
      ? resolveOpenAIPrimaryModel(job?.config?.modelName)
      : resolveValidModelName(job?.config?.modelName || process.env.GEMINI_MODEL);
    const fallbackModels = deps.fallbackModels || (isOpenAIClient ? resolveOpenAICascadeModels(primaryModel) : DEFAULT_MODELS);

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
          const segId = seg.id !== undefined && seg.id !== null ? seg.id : segIdx + 1;
          repairFailureReasons.set(String(segId), 'missing_source_text_and_trusted_audio_provenance');
          continue;
        }

        const rawDur =
          typeof seg.duration === 'number' && seg.duration > 0
            ? seg.duration
            : parseFloat(Math.max(0.6, (seg.endSec || 0) - (seg.startSec || 0)).toFixed(2));
        const reliableSpeechDur =
          Number.isFinite(seg.speechDuration) && seg.speechDuration > 0 ? seg.speechDuration : null;
        const effectiveDur = reliableSpeechDur || Math.min(rawDur, 4.5);
        const maxWords = Math.min(16, Math.max(3, Math.ceil(effectiveDur * 3.2)));

        const prevChinese = segIdx > 0 ? getSegmentChineseText(workingSegments[segIdx - 1]) : '';
        const nextChinese =
          segIdx + 1 < workingSegments.length ? getSegmentChineseText(workingSegments[segIdx + 1]) : '';

        const verifiedGender = verifiedDialogueGender(seg);
        indexBySegId.set(String(segId), segIdx);
        inputLines.push({
          id: segId,
          sourceChineseToTranslate: sourceToTranslate,
          ...(prevChinese ? { prevContext: prevChinese } : {}),
          ...(nextChinese ? { nextContext: nextChinese } : {}),
          speaker: seg.speaker || seg.speakerName || 'តួអង្គ',
          ...(verifiedGender ? { speakerGender: verifiedGender } : {}),
          durationSec: parseFloat(effectiveDur.toFixed(2)),
          maxKhmerWords: maxWords,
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
          const prompt = buildBatchTranslationPrompt(inputLines, repairGlossaryPrompt);
          const { response: res } = await generateContentWithModelFallback(
            aiClient,
            primaryModel,
            () => ({
              contents: [prompt],
              config: {
                systemInstruction: KHMER_DUBBING_BASE_SYSTEM_PROMPT,
                temperature: 0.25,
                responseMimeType: 'application/json',
              },
            }),
            {
              models: fallbackModels,
              logTag: 'repairBrokenSegments',
              timeoutMs: deps.timeoutMs ?? 45000,
            }
          );
          const rawText = typeof res?.text === 'function' ? res.text() : res?.text || '';
          parsedItems = safeParseOrRepairJson(rawText);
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
      const applyParsedRepairItems = (parsedPayload, expectedLines = inputLines) => {
        const matched = resolveRepairBatchMatches(parsedPayload, expectedLines);
        for (let i = 0; i < expectedLines.length; i++) {
          const item = matched[i];
          const line = expectedLines[i];
          if (!item || !line) continue;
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

          const targetIdx = indexBySegId.get(String(line.id));
          if (targetIdx === undefined || resolvedSegIndices.has(targetIdx)) continue;

          const origSeg = workingSegments[targetIdx];
          const origChinese = getSegmentChineseText(origSeg);
          const cleanKhmer = sanitizeKhmerDialogue(String(rawKhmer).trim(), origChinese);
          const candidateSeg = {
            ...origSeg,
            textKh: cleanKhmer,
            khmerTranslatedText: cleanKhmer,
            khmerText: cleanKhmer,
            khmer: cleanKhmer,
          };

          // Re-verify with the junk detector: still-junk stays broken and is logged with exact rejection reason
          if (isSegmentTextBroken(candidateSeg)) {
            const qRes = validateKhmerTranslationQuality(cleanKhmer, origChinese, candidateSeg);
            const reasonText = qRes?.reason || qRes?.code || 'TEXT_BROKEN';
            rejectionBySegId.set(String(line.id), `${qRes?.code || 'TEXT_BROKEN'}: ${reasonText}`);
            repairFailureReasons.set(String(line.id), `${qRes?.code || 'TEXT_BROKEN'}: ${reasonText}`);
            console.warn(
              `[RepairBroken] ⚠️ Rejected candidate for ${seriesId}/${episodeId} seg #${line.id} (${qRes?.code || 'TEXT_BROKEN'}): "${cleanKhmer.slice(0, 80)}" — ${reasonText}`
            );
            continue;
          }

          const prevKhmer = getSegmentKhmerText(origSeg);
          const textActuallyChanged = cleanKhmer !== prevKhmer;
          workingSegments[targetIdx] = applyRepairedTextSegmentState(candidateSeg, {
            isTextOnlyRepair,
            textActuallyChanged,
          });
          repairFailureReasons.delete(String(line.id));
          resolvedSegIndices.add(targetIdx);
          batchFixedCount += 1;
          textFixed += 1;
        }
      };

      applyParsedRepairItems(parsedItems, inputLines);

      // Focused retry + single-line rescue for omitted/punctuation-only lines during live AI translation (or when explicitly enabled)
      const allowRetryPass = typeof deps.translateBatchFn !== 'function' || deps.enableInJobRetry === true;
      if (allowRetryPass && !quotaExhausted) {
        const retryLines = inputLines
          .filter((line) => {
            const idx = indexBySegId.get(String(line.id));
            return idx !== undefined && !resolvedSegIndices.has(idx);
          })
          .map((line) => (
            rejectionBySegId.has(String(line.id))
              ? { ...line, rejectionReason: rejectionBySegId.get(String(line.id)) }
              : line
          ));
        if (retryLines.length > 0) {
          const RETRY_SLICE_SIZE = 10;
          for (let rs = 0; rs < retryLines.length; rs += RETRY_SLICE_SIZE) {
            if (abortSignal?.aborted) {
              throw createAbortError();
            }
            if (quotaExhausted) break;
            const retrySlice = retryLines.slice(rs, rs + RETRY_SLICE_SIZE);
            try {
              let retryParsed = null;
              if (typeof deps.translateBatchFn === 'function') {
                retryParsed = await deps.translateBatchFn(retrySlice, {
                  batchIndex: b,
                  totalBatches,
                  isRetry: true,
                  signal: abortSignal,
                });
              } else {
                const retryPrompt = buildBatchTranslationPrompt(retrySlice, repairGlossaryPrompt);
                const { response: retryRes } = await generateContentWithModelFallback(
                  aiClient,
                  primaryModel,
                  () => ({
                    contents: [retryPrompt],
                    config: {
                      systemInstruction: KHMER_DUBBING_BASE_SYSTEM_PROMPT,
                      temperature: 0.3,
                      responseMimeType: 'application/json',
                    },
                  }),
                  {
                    models: fallbackModels,
                    logTag: 'repairBrokenSegmentsRetry',
                    timeoutMs: deps.timeoutMs ?? 45000,
                  }
                );
                const rawRetryText = typeof retryRes?.text === 'function' ? retryRes.text() : retryRes?.text || '';
                retryParsed = safeParseOrRepairJson(rawRetryText);
              }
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

          // Final 1-by-1 single-line rescue if any line in this batch STILL remained unresolved after batch retry
          const stillUnresolved = inputLines
            .filter((line) => {
              const idx = indexBySegId.get(String(line.id));
              return idx !== undefined && !resolvedSegIndices.has(idx);
            })
            .map((line) => (
              rejectionBySegId.has(String(line.id))
                ? { ...line, rejectionReason: rejectionBySegId.get(String(line.id)) }
                : line
            ));
          if (stillUnresolved.length > 0 && !quotaExhausted) {
            const singleTargets = stillUnresolved.slice(0, 15);
            for (const singleLine of singleTargets) {
              if (abortSignal?.aborted) {
                throw createAbortError();
              }
              if (quotaExhausted) break;
              const targetIdx = indexBySegId.get(String(singleLine.id));
              const maxSingleAttempts = 2;
              for (let singleAttempt = 0; singleAttempt < maxSingleAttempts; singleAttempt++) {
                if (abortSignal?.aborted) {
                  throw createAbortError();
                }
                if (quotaExhausted) break;
                const latestReason = rejectionBySegId.get(String(singleLine.id)) || singleLine.rejectionReason || null;
                const attemptLine = latestReason ? { ...singleLine, rejectionReason: latestReason } : singleLine;
                try {
                  let singleParsed = null;
                  if (typeof deps.translateBatchFn === 'function') {
                    singleParsed = await deps.translateBatchFn([attemptLine], {
                      batchIndex: b,
                      totalBatches,
                      isRetry: true,
                      isSingleLine: true,
                      singleAttempt,
                      signal: abortSignal,
                    });
                  } else {
                    const singlePrompt = buildSingleLineRepairPrompt(attemptLine, repairGlossaryPrompt);
                    const { response: singleRes } = await generateContentWithModelFallback(
                      aiClient,
                      primaryModel,
                      () => ({
                        contents: [singlePrompt],
                        config: {
                          systemInstruction: KHMER_DUBBING_BASE_SYSTEM_PROMPT,
                          temperature: singleAttempt > 0 ? 0.1 : 0.25,
                          responseMimeType: 'application/json',
                        },
                      }),
                      {
                        models: fallbackModels,
                        logTag: 'repairBrokenSegmentsSingleLine',
                        timeoutMs: deps.timeoutMs ?? 45000,
                      }
                    );
                    const rawSingleText = typeof singleRes?.text === 'function' ? singleRes.text() : singleRes?.text || '';
                    singleParsed = safeParseOrRepairJson(rawSingleText);
                  }
                  applyParsedRepairItems(singleParsed, [attemptLine]);
                  if (targetIdx !== undefined && resolvedSegIndices.has(targetIdx)) {
                    break;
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
