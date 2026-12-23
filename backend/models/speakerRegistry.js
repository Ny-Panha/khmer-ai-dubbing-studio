/**
 * Speaker Registry & Gender-to-Voice Auto-Detection
 * Multi-character drama dialogue voice assignments & Majority-Vote consistency
 */

const {
  chineseNameToPinyin,
  stripPinyinDiacritics,
  toAsciiPinyinSlug,
  hasChineseCharacters,
} = require("../utils/pinyinSpeakerUtils");

const FEMALE_KEYWORDS = [
  // ភាសាខ្មែរ (ងារ, តួនាទី, សាច់ញាតិ)
  "ស្រី", "នារី", "ស្ត្រី", "កញ្ញា", "អ្នកនាង", "អ្នកនាងតូច", "អ្នកស្រី", "លោកស្រី", "ជំទាវ",
  "ម្តាយ", "ម្ដាយ", "ម៉ែ", "ម៉ាក់", "យាយ", "លោកយាយ", "អ្នកមីង", "លោកមីង", "មីងតូច", "មីង", "អ៊ំស្រី",
  "បងស្រី", "ប្អូនស្រី", "កូនស្រី", "ក្មួយស្រី", "ចៅស្រី", "ប្រពន្ធ", "ភរិយា",
  "ព្រះមហេសី", "មហេសី", "ព្រះនាង", "ម្ចាស់ក្សត្រី", "ម្ចាស់បងស្រី", "សិស្សប្អូនស្រី", "សិស្សច្បងស្រី", "ស្នំ", "អ្នកម្នាង",
  "តួស្រី", "តួឯកស្រី", "តួរងស្រី", "មិត្តស្រី", "សង្សារស្រី", "លេខាស្រី", "គិលានុបដ្ឋាយិកា",
  "អ្នកគ្រូ", "ដូនជី", "ស្រីមុំ", "នាង", "កុមារី", "មាតា", "ធីតា", "ម្ចាស់ស្រី", "ម្ចាស់អូន",
  "ខ្ញុំម្ចាស់", "នាងខ្ញុំ",
  // AI System / ប្រព័ន្ធ (Default Female / Sreymom)
  "ប្រព័ន្ធ", "ប្រព័ន្ធ ai", "ប្រព័ន្ធជំនួយ", "ប្រព័ន្ធណែនាំ", "ប្រព័ន្ធសំឡេង",
  "system", "ai system", "系统", "系统提示",
  // ភាសាចិន (Chinese Drama Cues)
  "女", "女主", "女主角", "女配", "女孩", "女人", "女生", "女士", "小姐", "姑娘",
  "夫人", "太太", "妈妈", "母亲", "娘", "妈", "奶奶", "外婆", "婆婆", "阿姨", "姑姑",
  "姐姐", "妹妹", "姐", "妹", "女儿", "妻子", "老婆", "闺蜜", "媳妇", "公主", "皇后", "皇太后", "太后",
  "王妃", "妃", "贵妃", "娘娘", "丫鬟", "婢女", "师姐", "师妹", "师太", "仙子", "仙女", "侍女", "医女",
  "臣妾", "奴婢", "本宫", "本妃",
  // Pinyin Titles / Kinship Cues (matched after diacritic stripping)
  "xiaojie", "xiao jie", "daxiaojie", "da xiao jie", "furen", "fu ren", "taitai", "tai tai",
  "jiejie", "jie jie", "meimei", "mei mei", "mama", "ayi", "a yi", "nainai", "nai nai",
  "waipo", "wai po", "popo", "po po", "gugu", "gu gu", "gongzhu", "gong zhu",
  "huanghou", "huang hou", "taihou", "tai hou", "wangfei", "wang fei", "guifei", "gui fei",
  "niangniang", "niang niang", "guniang", "gu niang", "yahuan", "ya huan",
  "shijie", "shi jie", "shimei", "shi mei", "nuzhu", "nvzhu", "nu zhu", "nv zhu", "nushi", "nvshi",
  // ភាសាអង់គ្លេស (English Cues)
  "female", "woman", "girl", "lady", "miss", "ms", "mrs", "madam", "ma'am",
  "mother", "mom", "mum", "grandma", "grandmother", "aunt", "sister", "daughter",
  "wife", "girlfriend", "bride", "princess", "queen", "empress", "concubine",
  "maid", "actress", "heroine", "she", "her", "sreymom"
];

const MALE_KEYWORDS = [
  // ភាសាខ្មែរ (ងារ, តួនាទី, សាច់ញាតិ)
  "ប្រុស", "បុរស", "លោក", "ឧកញ៉ា", "ឯកឧត្តម", "លោកប្រធាន", "ប្រធាន", "ថៅកែ",
  "ឪពុក", "ពុក", "ប៉ា", "តា", "លោកតា", "ពូ", "លោកពូ", "អ៊ំប្រុស", "មា",
  "បងប្រុស", "ប្អូនប្រុស", "កូនប្រុស", "ក្មួយប្រុស", "ចៅប្រុស", "ប្តី", "ប្ដី", "ស្វាមី",
  "ព្រះអង្គ", "ព្រះអង្គម្ចាស់", "ព្រះរាជា", "ស្តេច", "ស្ដេច", "ព្រះបុត្រា", "រាជបុត្រ", "ម្ចាស់បង", "សិស្សច្បង", "លោកម្ចាស់",
  "ទូលបង្គំ", "យើងខ្ញុំព្រះករុណា", "ខ្ញុំបាទ",
  "មេទ័ព", "អង្គរក្ស", "កងការពារ", "តួប្រុស", "តួឯកប្រុស", "តួរងប្រុស", "មិត្តប្រុស",
  "លោកគ្រូ", "ព្រះសង្ឃ", "លោកគ្រូពេទ្យ", "អ្នកសម្រាយរឿង", "ពិសិដ្ឋ", "គាត់", "ចៅហ្វាយ", "កំលោះ",
  // ភាសាចិន (Chinese Drama Cues)
  "男", "男主", "男主角", "男配", "男孩", "男人", "男生", "先生", "公子", "少爷",
  "总裁", "老板", "董事长", "总", "爸爸", "父亲", "爹", "爸", "爷爷", "外公", "叔叔", "伯伯",
  "哥哥", "弟弟", "大哥", "哥", "弟", "儿子", "丈夫", "老公", "殿下", "太子", "皇上", "皇帝", "王爷", "陛下",
  "将军", "侍卫", "保镖", "师兄", "师弟", "师尊", "师父", "大师", "旁白", "太监", "掌柜", "刺客", "大人",
  "朕", "本王", "本尊", "本座", "微臣", "老夫",
  // Pinyin Titles / Kinship Cues (matched after diacritic stripping)
  "xiansheng", "xian sheng", "zongcai", "zong cai", "laoban", "lao ban", "dongshizhang",
  "shaoye", "shao ye", "gongzi", "gong zi", "wangye", "wang ye", "huangshang", "huang shang",
  "huangdi", "huang di", "taizi", "tai zi", "gege", "ge ge", "didi", "di di", "dage", "da ge",
  "baba", "shushu", "shu shu", "yeye", "ye ye", "waigong", "wai gong", "bofu", "bo fu",
  "jiangjun", "jiang jun", "daren", "da ren", "shiwei", "shi wei",
  "shixiong", "shi xiong", "shidi", "shi di", "shifu", "shi fu", "shizun", "shi zun",
  "nanzhu", "nan zhu", "laoye", "lao ye",
  // ភាសាអង់គ្លេស (English Cues)
  "male", "man", "boy", "gentleman", "mr", "sir", "boss", "ceo", "president", "chairman",
  "father", "dad", "grandpa", "grandfather", "uncle", "brother", "son", "husband",
  "boyfriend", "groom", "prince", "king", "emperor", "general", "guard", "bodyguard",
  "actor", "hero", "narrator", "he", "him", "his", "piseth"
];

// Unambiguous 1st-person self-references only (NOT 2nd or 3rd person addressed titles like ព្រះអង្គ, 皇上, នាង, លោក)
const KHMER_FEMALE_PRONOUNS = ["នាងខ្ញុំ", "ខ្ញុំម្ចាស់", "臣妾", "奴婢", "本宫", "本妃"];
const KHMER_MALE_PRONOUNS = ["ខ្ញុំបាទ", "ទូលបង្គំ", "យើងខ្ញុំព្រះករុណា", "朕", "微臣", "本王", "本尊", "本座", "老夫"];

const VOICE_PROFILES = {
  female: {
    voiceId: "km-KH-SreymomNeural",
    voiceLabel: "ស្រីមុំ (Sreymom)",
    avatar: "👩",
    badgeColor: "#ec4899",
  },
  male: {
    voiceId: "km-KH-PisethNeural",
    voiceLabel: "ពិសិដ្ឋ (Piseth)",
    avatar: "👨",
    badgeColor: "#3b82f6",
  },
  unknown: {
    voiceId: "km-KH-PisethNeural",
    voiceLabel: "ពិសិដ្ឋ (Piseth - Fallback)",
    avatar: "👤",
    badgeColor: "#64748b",
  },
};

const AMBIGUOUS_SHORT_KHMER_MALE_TOKENS = new Set(["មា", "តា", "ពូ"]);
const AMBIGUOUS_PREFIX_KHMER_FEMALE_TOKENS = new Set(["មីង"]);

/**
 * Detect if a speaker name is a generic/broadcast identity that should NOT
 * inherit gender from series map. These are transient identities that change
 * voice actors between episodes or scenes.
 * 
 * Generic identities: system announcements, narrators, world broadcasts
 * Non-generic: recurring named characters discovered from the current video
 * 
 * @param {string} speakerName - The speaker name to check
 * @returns {boolean} - True if generic identity, false if recurring character
 */
function isGenericSpeakerName(speakerName = "") {
  if (!speakerName || typeof speakerName !== "string") return false;
  
  const cleanName = speakerName.toLowerCase().trim();
  
  // Generic system/broadcast identities (Khmer)
  const genericKhmerKeywords = [
    "ប្រព័ន្ធ",
    "ប្រព័ន្ធ ai",
    "ប្រព័ន្ធជំនួយ",
    "ប្រព័ន្ធណែនាំ",
    "ប្រព័ន្ធសំឡេង",
    "ឧទ្ទេសក",
    "អ្នកសម្រាយរឿង",
    "អ្នកនិទាន",
    "ពិធីករ",
  ];
  
  // Generic system/broadcast identities (Chinese)
  const genericChineseKeywords = [
    "system",
    "ai system",
    "系统",
    "系统提示",
    "旁白",
    "解说",
    "播音",
    "主持人",
    "恭喜玩家",
    "规则",
    "规则警告",
    "世界公告",
    "公告",
    "提示",
  ];
  
  // Check if speaker name contains any generic keywords
  for (const kw of genericKhmerKeywords) {
    if (cleanName.includes(kw.toLowerCase())) {
      return true;
    }
  }
  
  for (const kw of genericChineseKeywords) {
    if (cleanName.includes(kw.toLowerCase())) {
      return true;
    }
  }
  
  // Check for narrator patterns (but not character names)
  const narratorPatterns = [
    /^narrator/i,
    /^system/i,
    /^announcer/i,
    /^voice\s*over/i,
    /^v\.o\./i,
  ];
  
  for (const pattern of narratorPatterns) {
    if (pattern.test(cleanName)) {
      return true;
    }
  }
  
  return false;
}

function matchesSpeakerKeyword(lowerName = "", kw = "") {
  const k = String(kw || "").toLowerCase().trim();
  if (!lowerName || !k) return false;
  if (/^[a-z0-9'.\s-]+$/i.test(k)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z])${escaped}(?:$|[^a-z])`, "i").test(lowerName);
  }
  if (AMBIGUOUS_SHORT_KHMER_MALE_TOKENS.has(k)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[\\s_\\-(\u200b])${escaped}(?=$|[\\s_\\-)0-9\u200b])`, "u").test(lowerName);
  }
  if (AMBIGUOUS_PREFIX_KHMER_FEMALE_TOKENS.has(k)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Match standalone/prefix aunt title ("មីង", "មីង ២") without false-matching personal given names ending in "មីង"
    return new RegExp(`^${escaped}(?=$|[\\s_\\-)0-9\u200b])`, "u").test(lowerName);
  }
  return lowerName.includes(k);
}

/**
 * 1. វិភាគភេទតួអង្គ ("MALE" | "FEMALE" | "UNKNOWN")
 * Supports both `detectSpeakerGender(speakerName, explicitGender, khmerText)`
 * and `detectSpeakerGender(segment, context)`:
 * - Priority 1: Explicit `segment.visualGender` ("male" / "female") when confidence is high.
 * - Priority 2: Explicit `segment.voiceGender` / `segment.gender` / `castRegistry` gender.
 * - Priority 3: Speaker title/name keywords (`FEMALE_KEYWORDS` before `MALE_KEYWORDS`) and
 *   1st-person self-pronouns (`KHMER_FEMALE_PRONOUNS` / `KHMER_MALE_PRONOUNS`),
 *   strictly distinguishing self-pronouns from addressed pronouns.
 */
function detectSpeakerGender(speakerName = "", explicitGender = "", khmerText = "") {
  if (speakerName && typeof speakerName === "object") {
    const seg = speakerName;
    const ctx = (explicitGender && typeof explicitGender === "object") ? explicitGender : {};

    // Priority 1: Explicit voiceGender / castGender from Gemini's castRegistry or segment
    // THIS IS THE VOICE ACTOR TIMBRE - takes priority over visual character gender
    const castList = Array.isArray(ctx.castRegistry)
      ? ctx.castRegistry
      : (Array.isArray(seg.castRegistry) ? seg.castRegistry : []);
    const castEntry = castList.find(
      (c) =>
        c &&
        ((seg.speakerId && c.speakerId === seg.speakerId) ||
          (seg.speaker && (c.speakerLabelKh === seg.speaker || c.speakerId === seg.speaker)))
    );
    const explicitCastGender = String(
      castEntry?.voiceGender ||
      castEntry?.gender ||
      seg.castGender ||
      seg.voiceGender ||
      seg.gender ||
      seg.speakerGender ||
      (typeof explicitGender === "string" ? explicitGender : "") ||
      ""
    ).trim().toLowerCase();

    // Voice actor timbre detection with mismatch tracking
    let voiceActorTimbre = null;
    if (explicitCastGender === "female" || explicitCastGender === "f" || explicitCastGender === "ស្រី" || explicitCastGender === "girl" || explicitCastGender === "woman") {
      voiceActorTimbre = "FEMALE";
    }
    if (explicitCastGender === "male" || explicitCastGender === "m" || explicitCastGender === "ប្រុស" || explicitCastGender === "boy" || explicitCastGender === "man") {
      voiceActorTimbre = "MALE";
    }

    // Priority 2: Visual character gender (only used when no explicit voice timbre)
    const visGender = String(seg.visualGender || ctx.visualGender || "").trim().toLowerCase();
    const visConf = typeof seg.genderConfidence === "number" ? seg.genderConfidence : 0.85;
    let characterGender = null;
    if ((visGender === "female" || visGender === "f") && visConf >= 0.6) {
      characterGender = "FEMALE";
    }
    if ((visGender === "male" || visGender === "m") && visConf >= 0.6) {
      characterGender = "MALE";
    }

    // Detect voice-character mismatch and set metadata flags
    if (voiceActorTimbre && characterGender && voiceActorTimbre !== characterGender) {
      // Voice-character mismatch detected (e.g., female actress voicing male child)
      // Store both for metadata tracking
      if (seg) {
        seg.voiceActorTimbre = voiceActorTimbre;
        seg.characterGender = characterGender;
        seg.voiceCharacterMismatch = true;
      }
    }

    // Return voice actor timbre if available (Priority 1)
    if (voiceActorTimbre) {
      return voiceActorTimbre;
    }

    // Fall back to character visual gender if no voice timbre (Priority 2)
    if (characterGender) {
      return characterGender;
    }

    // Priority 3: Speaker title/name keywords & explicit original Chinese self-reference ONLY (never override with translated Khmer dialogue!)
    const segSpeaker = String(seg.speaker || seg.speakerName || "").trim();
    const isVerifiedOrEvaluated = Boolean(
      seg.speakerStatus === "verified" ||
      seg.speakerReviewNeeded === true ||
      seg.voiceAssignmentSource === "multimodal_verified" ||
      seg.voiceAssignmentSource === "series_glossary" ||
      seg.voiceAssignmentSource === "manual"
    );
    const segDialogue = isVerifiedOrEvaluated
      ? ""
      : [seg.originalChineseText, seg.chineseText, seg.originalText].filter(Boolean).join(" ");
    return detectSpeakerGender(segSpeaker, "", segDialogue);
  }

  const cleanExplicit = String(explicitGender || "").trim().toLowerCase();
  if (cleanExplicit === "female" || cleanExplicit === "f" || cleanExplicit === "ស្រី" || cleanExplicit === "girl" || cleanExplicit === "woman") {
    return "FEMALE";
  }
  if (cleanExplicit === "male" || cleanExplicit === "m" || cleanExplicit === "ប្រុស" || cleanExplicit === "boy" || cleanExplicit === "man") {
    return "MALE";
  }

  const cleanName = String(speakerName || "").toLowerCase().trim();
  if (cleanName) {
    const foldedName = stripPinyinDiacritics(cleanName);
    // 1. ពិនិត្យពាក្យគន្លឹះភេទស្រីមុនគេ (ការពារពាក្យ "លោកស្រី" ឬ "ម្ចាស់បងស្រី" កុំឱ្យច្រឡំជាមួយ "លោក" ឬ "ម្ចាស់បង")
    for (const kw of FEMALE_KEYWORDS) {
      if (matchesSpeakerKeyword(cleanName, kw) || (foldedName !== cleanName && matchesSpeakerKeyword(foldedName, kw))) {
        return "FEMALE";
      }
    }
    // Tone-specific Pinyin kinship suffix (e.g. "Chén Jiě" from 陈姐, avoids "Lǐ Jié" 李杰)
    if (/(?:^|\s)jiě$/u.test(cleanName)) {
      return "FEMALE";
    }

    // 2. ពិនិត្យពាក្យគន្លឹះភេទប្រុស
    for (const kw of MALE_KEYWORDS) {
      if (matchesSpeakerKeyword(cleanName, kw) || (foldedName !== cleanName && matchesSpeakerKeyword(foldedName, kw))) {
        return "MALE";
      }
    }
    // Tone-specific Pinyin title/kinship suffix (e.g. "Lù Zǒng" 陆总, "Zhāng Gē" 张哥, "Wú Shū" 吴叔)
    if (/(?:^|\s)(?:zǒng|gē|shū)$/u.test(cleanName)) {
      return "MALE";
    }
  }

  // 3. វិភាគសព្វនាមបញ្ជាក់ខ្លួនឯងច្បាស់លាស់ក្នុងប្រយោគសន្ទនាខ្មែរ និងចិន (1st-person self-pronouns only)
  const cleanDialogue = String(khmerText || "").trim();
  if (cleanDialogue) {
    for (const pronoun of KHMER_FEMALE_PRONOUNS) {
      if (cleanDialogue.includes(pronoun)) {
        return "FEMALE";
      }
    }
    for (const pronoun of KHMER_MALE_PRONOUNS) {
      if (cleanDialogue.includes(pronoun)) {
        return "MALE";
      }
    }

    // Lookaround ensures ចាស/ច៎ាស is not part of ម្ចាស់ (master) or ចាស់ (old)
    const hasFemaleAffirmative = /(?<!្)ច[៎]?ាស(?!់)/u.test(cleanDialogue);
    const hasMaleAffirmative = /(?<!្)បាទ/u.test(cleanDialogue);

    if (hasFemaleAffirmative && !hasMaleAffirmative) return "FEMALE";
    if (hasMaleAffirmative && !hasFemaleAffirmative) return "MALE";
  }

  return "UNKNOWN";
}

/**
 * 2. បំប្លែងឈ្មោះតួអង្គចិន/អង់គ្លេស ទៅជាឈ្មោះខ្មែរស្តង់ដារសម្រាប់បង្ហាញលើ UI
 */
function normalizeSpeakerName(rawSpeaker = "", gender = "male") {
  let trimmed = String(rawSpeaker || "").trim();
  if (!trimmed) {
    return (gender === "female" || gender === "FEMALE") ? "តួស្រី" : "តួប្រុស";
  }

  const lowerInit = trimmed.toLowerCase();
  if (lowerInit === "unknown" || lowerInit === "n/a" || lowerInit === "none" || lowerInit === "អនាមិក" || lowerInit === "សំឡេងអនាមិក") {
    return "តួអង្គ";
  }

  // Purge any Thai text / Thai narrator loanwords (e.g. ผู้บรรยาย / บรรยาย)
  trimmed = trimmed.replace(/អ្នក?ผู้?บรรยาย/g, 'អ្នករៀបរាប់');
  trimmed = trimmed.replace(/บรรยาย/g, 'រៀបរាប់');
  trimmed = trimmed.replace(/[\u0E00-\u0E7F]+/g, '').replace(/[\u0E80-\u0EFF]+/g, '').trim();
  if (!trimmed || trimmed === 'អ្នក' || trimmed === 'តួ') {
    trimmed = 'អ្នករៀបរាប់';
  }

  const mapDict = {
    narrator: "អ្នករៀបរាប់",
    "旁白": "អ្នករៀបរាប់",
    "អ្នកសម្រាយរឿង": "អ្នករៀបរាប់",
    "អ្នករៀបរាប់": "អ្នករៀបរាប់",
    "女主": "តួឯកស្រី",
    "女主角": "តួឯកស្រី",
    "男主": "តួឯកប្រុស",
    "男主角": "តួឯកប្រុស",
    "总裁": "លោកប្រធាន",
    "夫人": "លោកស្រី",
    "小姐": "កញ្ញា",
  };

  const mapped = mapDict[trimmed.toLowerCase()] || mapDict[trimmed];
  if (mapped) return mapped;

  // Universal Chinese character name -> Tone-marked Pinyin (e.g. "林川" -> "Lín Chuān", "章菁菁" -> "Zhāng Jīngjīng")
  if (hasChineseCharacters(trimmed)) {
    return chineseNameToPinyin(trimmed);
  }
  return trimmed;
}

/**
 * 3. ទាញយក Voice Profile តាមភេទ ឬ Voice ID
 */
function getVoiceProfile(gender = "male", overrideVoiceId = null) {
  if (overrideVoiceId) {
    if (String(overrideVoiceId).includes("Sreymom") || overrideVoiceId === "google-km-standard") {
      return { ...VOICE_PROFILES.female, voiceId: overrideVoiceId };
    }
    if (String(overrideVoiceId).includes("Piseth")) {
      return { ...VOICE_PROFILES.male, voiceId: overrideVoiceId };
    }
  }
  const norm = String(gender || "").toLowerCase();
  if (norm === "female") return VOICE_PROFILES.female;
  if (norm === "male") return VOICE_PROFILES.male;
  return VOICE_PROFILES.unknown;
}

/**
 * 4. Sync Segments ជាមួយ Speaker Registry ដោយប្រើ Majority Vote & Acoustic Evidence
 * Enforces strict consistency: every segment from the same character receives the SAME voice throughout the episode.
 * Preserves manual user voice overrides permanently.
 * 
 * NOTE: This legacy placeholder detection has been replaced by the isGenericSpeakerName
 * function defined earlier (line 91) which handles Bug Condition 1 generic broadcast identities.
 * This function is kept for backward compatibility but is now an alias to isPlaceholderSpeakerName.
 */
function isPositionalSpeakerId(spkId = "") {
  const s = String(spkId || "").trim();
  if (!s) return true;
  return /^(?:spk_ocr_\d+|spk_\d+|spk_1|spk_default|spk|spk_generic(?:_.*)?|spk_review(?:_.*)?|spk_unknown(?:_.*)?|spk_តួអង្គ)$/i.test(s);
}

function buildCharacterId(speakerName = "", speakerId = "", { isGeneric = false, isEpisodic = false } = {}) {
  const cleanName = String(speakerName || "").trim();
  const isUnresolved = !cleanName || isPlaceholderSpeakerName(cleanName);
  if (!isUnresolved && !isGeneric && !isEpisodic) {
    const safeSlug = toAsciiPinyinSlug(cleanName) || cleanName
      .replace(/[^\p{L}\p{M}\p{N}]+/gu, "_")
      .replace(/^_+|_+$/g, "")
      .toLowerCase();
    if (safeSlug) return `char_${safeSlug}`;
  }
  const cleanSpk = String(speakerId || "").trim().replace(/^spk_/, "");
  return cleanSpk ? `char_${cleanSpk}` : "char_unidentified";
}

function isPlaceholderSpeakerName(str = "") {
  if (!str) return true;
  const s = String(str).trim().toLowerCase();
  return (
    s === "តួអង្គ" ||
    s === "តួ" ||
    s === "unknown" ||
    s === "n/a" ||
    s === "none" ||
    s === "speaker" ||
    s === "default" ||
    s === "default speaker" ||
    s === "speaker 1" ||
    s === "speaker_1" ||
    s === "មនុស្សម្នាក់" ||
    s === "សំឡេងអនាមិក" ||
    s === "អនាមិក" ||
    /^speaker[\s_-]*\d+$/i.test(s) ||
    /^spk[\s_-]*\d+$/i.test(s)
  );
}

/**
 * Generic/episodic crowd or numbered descriptors that must NEVER pollute cross-episode seriesSpeakerMap.
 */
const GENERIC_ROLE_SPEAKER_NAME_PATTERNS = [
  /^(?:តួអង្គ|តួ|តួអង្គស្រី|តួអង្គប្រុស|តួស្រី|តួប្រុស|តួឯកស្រី|តួឯកប្រុស|តួរងស្រី|តួរងប្រុស)(?:វ័យក្មេង|ចំណាស់|តូច|ធំ)?(?:\s*(?:ទី)?\s*[\d១២៣៤៥៦៧៨៩០]+)?(?:\s*\((?:male|female|ប្រុស|ស្រី)\))?$/iu,
  /^(?:អ្នករៀបរាប់|អ្នកសម្រាយរឿង|អ្នកនិទាន|ពិធីករ|ប្រព័ន្ធ(?:\s*ai|ជំនួយ|ណែនាំ|សំឡេង)?)$/iu,
  /^(?:អ្នកបម្រើ|អង្គរក្ស|កងការពារ|ទាហាន|អ្នកភូមិ|អ្នកទស្សនា|អ្នកគាំទ្រ|ជំនួយការ|មន្ត្រី|អ្នកលេង|អ៊ំស្រី|អ៊ំប្រុស|មនុស្សប្រុស|មនុស្សស្រី|នារី|ស្ត្រី|បុរស|ក្មេងប្រុស|ក្មេងស្រី|បុរសចំណាស់|យាយចាស់|តាចាស់|មនុស្សម្នាក់|អនាមិក|សំឡេងអនាមិក)(?:\s*(?:ទី)?\s*[\d១២៣៤៥៦៧៨៩០]+)?$/u,
  /^(?:unknown|speaker|default(?:\s+speaker)?|narrator|system|ai\s*system|announcer|crowd|male|female|man|woman|boy|girl|servant|guard|soldier|villager)(?:[\s_-]*\d+)?$/i,
  /^(?:男子|女子|路人|旁白|女鬼|男鬼|老头|老太太|观众|网友|村民|系统|系统提示)\d*$/u,
];

const GENERIC_ROLE_SPEAKER_ID_PATTERNS = [
  /^spk_(?:ocr|review|generic|unknown)_\d+$/i,
  /^spk_\d+$/i,
  /^(?:spk|char)_unnamed_/i,
  /^spk_narrator$/i,
  /^spk_(?:male|female)_(?:តួអង្គប្រុស|តួអង្គស្រី|តួអង្គ|តួប្រុស|តួស្រី|តួឯកប្រុស|តួឯកស្រី|តួរងប្រុស|តួរងស្រី)(?:វ័យក្មេង|ចំណាស់)?(?:_(?:male|female|ប្រុស|ស្រី))?(?:$|_|[\d១២៣៤៥៦៧៨៩០])/iu,
  /^spk_(?:male|female)_(?:អ្នកបម្រើ|អង្គរក្ស|អ៊ំស្រី|អ៊ំប្រុស|មនុស្សប្រុស|មនុស្សស្រី)(?:$|_|[\d១២៣៤៥៦៧៨៩០])/u,
];

/**
 * Returns true for generic/role/unnamed speaker labels that must NEVER be globally
 * voice-locked across episodes in series.glossary.characters or seriesSpeakerMap.
 */
function isNonRecurringSpeakerRole(name = "", id = "") {
  const nm = String(name || "").trim().toLowerCase();
  const sid = String(id || "").trim().toLowerCase();
  if (!nm && !sid) return true;
  if (sid && GENERIC_ROLE_SPEAKER_ID_PATTERNS.some((re) => re.test(sid))) return true;
  if (!nm) return true;
  return GENERIC_ROLE_SPEAKER_NAME_PATTERNS.some((re) => re.test(nm));
}

function isEpisodicRoleSpeakerName(str = "") {
  const s = String(str || "").trim().toLowerCase();
  if (!s) return false;
  return (
    /^(?:ស្ត្រី|នារី|បុរស|ក្មេង|តួ|តួអង្គ)(?:ទី)?\s*[\d១២៣៤៥៦៧៨៩០]+$/u.test(s) ||
    /^(?:អ្នកទស្សនា|អ្នកគាំទ្រ|អ្នកភូមិ|ជំនួយការ|មន្ត្រី|អ្នកលេង|អ្នកអត្ថាធិប្បាយ|អ្នករៀបរាប់|បុរសចំណាស់|យាយចាស់|តាចាស់|ខ្មោច|បិសាច|ឆ្កែ|មនុស្សប្រុស|មនុស្សស្រី|នារី|បុរស|ក្មេងប្រុស|ក្មេងស្រី)/u.test(s) ||
    /^(?:man|woman|girl|boy|old man|old woman|elder|commentator|narrator|spectator|viewer|villager|official|assistant|player|dog|monster|ghost|crowd|female|male)(?:[\s_-]*\d+)?$/i.test(s) ||
    /^(?:男子|女子|路人|旁白|女鬼|男鬼|老头|老太太|观众|网友|村民)\d*$/u.test(s)
  );
}

function syncSegmentsWithSpeakerRegistry(segments = [], customSpeakerVoiceMap = {}, seriesSpeakerMap = {}) {
  let customMap = customSpeakerVoiceMap;
  let seriesMap = seriesSpeakerMap;

  // Support passing options object as 2nd argument: syncSegmentsWithSpeakerRegistry(segments, { seriesSpeakerMap, customSpeakerVoiceMap })
  if (customSpeakerVoiceMap && typeof customSpeakerVoiceMap === "object") {
    if (customSpeakerVoiceMap.seriesSpeakerMap || customSpeakerVoiceMap.customSpeakerVoiceMap) {
      seriesMap = customSpeakerVoiceMap.seriesSpeakerMap || {};
      customMap = customSpeakerVoiceMap.customSpeakerVoiceMap || {};
    }
  }

  const speakerStatsMap = new Map();
  
  // Track previous segment for speaker change detection
  let prevSegmentSpeaker = null;
  let prevSegmentGender = null;

  segments.forEach((seg, idx) => {
    const rawSpeaker = String(seg.speaker || seg.speakerName || "តួអង្គ").trim();
    const explicitId = seg.speakerId || seg.spkId || null;
    const isGenericRaw = isGenericSpeakerName(rawSpeaker);

    // Resolve per-cue gender from verified multimodal decision, reliable acoustic pitch, visual evidence, or explicit gender
    const segF0 = Number(seg.pitchHz || seg.acousticF0 || 0);
    const segAcConf = Number(seg.acousticConfidence || 0);
    const segVis = String(seg.visualGender || "").toLowerCase();
    const segExplicitGender = String(seg.voiceGender || seg.gender || seg.speakerGender || "").toLowerCase();
    const isVerifiedMultimodal = Boolean(
      seg.speakerStatus === "verified" ||
      seg.voiceAssignmentSource === "multimodal_verified" ||
      seg.voiceAssignmentSource === "series_glossary" ||
      seg.voiceAssignmentSource === "manual"
    );
    let perCueGender = "unknown";
    if (isVerifiedMultimodal && (segExplicitGender === "female" || segExplicitGender === "male")) {
      perCueGender = segExplicitGender;
    } else if (seg.acousticGender === "female" && segAcConf >= 0.7 && (segF0 === 0 || (segF0 >= 180 && segF0 <= 325))) {
      perCueGender = "female";
    } else if (seg.acousticGender === "male" && segAcConf >= 0.7 && (segF0 === 0 || (segF0 >= 80 && segF0 <= 152))) {
      perCueGender = "male";
    } else if (segVis === "female" || segVis === "male") {
      perCueGender = segVis;
    } else if (segExplicitGender === "female" || segExplicitGender === "f") {
      perCueGender = "female";
    } else if (segExplicitGender === "male" || segExplicitGender === "m") {
      perCueGender = "male";
    }

    // For generic characters with no distinct speakerId (or generic 'spk_1' / 'spk_តួអង្គ'),
    // keep distinct acoustic clusters separate, and isolate unresolved generic cues instead of collapsing them.
    let spkKey;
    if (explicitId && !['spk_1', 'spk_តួអង្គ', 'spk_default', 'spk'].includes(String(explicitId).trim())) {
      spkKey = String(explicitId).trim();
    } else if (!isGenericRaw && isEpisodicRoleSpeakerName(rawSpeaker) && (perCueGender === 'female' || perCueGender === 'male')) {
      const baseRoleId = getSpeakerId(rawSpeaker).replace(/^spk_/, '');
      spkKey = `spk_${perCueGender}_${baseRoleId}`;
    } else if (!isGenericRaw) {
      spkKey = getSpeakerId(rawSpeaker);
    } else if (seg.acousticClusterId) {
      spkKey = perCueGender === 'female' || perCueGender === 'male'
        ? `spk_${perCueGender}_${seg.acousticClusterId}`
        : `spk_generic_${seg.acousticClusterId}`;
    } else {
      if (perCueGender === 'female') {
        spkKey = 'spk_female';
      } else if (perCueGender === 'male') {
        spkKey = 'spk_male';
      } else {
        spkKey = `spk_generic_${seg.id || seg.segmentId || idx + 1}`;
      }
    }

    const isSegUserOverridden = Boolean(seg.userOverridden);
    const pureNameGender = detectSpeakerGender(rawSpeaker, "", "");
    const tentativeGender = isVerifiedMultimodal && (perCueGender === "female" || perCueGender === "male")
      ? perCueGender.toUpperCase()
      : pureNameGender;
    const displayGender = tentativeGender !== "UNKNOWN"
      ? tentativeGender
      : detectSpeakerGender(rawSpeaker, perCueGender !== "unknown" ? perCueGender : (seg.voiceGender || seg.gender || seg.speakerGender), "");
    const speakerName = normalizeSpeakerName(rawSpeaker, displayGender);

    if (!speakerStatsMap.has(spkKey)) {
      // Check existing manual assignment or series-level persistence
      // isPlaceholderSpeakerName: "Speaker 1", "Unknown", etc. - generic placeholder names
      // isGenericSpeakerName: "ប្រព័ន្ធ", "系统", "旁白" - transient broadcast identities
      const isGenericName = !speakerName || isPlaceholderSpeakerName(speakerName) || isGenericSpeakerName(speakerName);
      const isPlaceholderRaw = !speakerName || isPlaceholderSpeakerName(speakerName);
      const isPositionalId = isPositionalSpeakerId(spkKey);
      
      // Generic/broadcast identities (ប្រព័ន្ធ, narrators, system announcements) & placeholders ('តួអង្គ', spk_ocr_*)
      // must NOT inherit gender/voice blindly from bare-name or positional series map entries.
      const compactSpeakerName = stripPinyinDiacritics(speakerName).replace(/\s+/g, "").toLowerCase();
      const compactRawName = stripPinyinDiacritics(rawSpeaker).replace(/\s+/g, "").toLowerCase();
      const speakerPinyinSlug = toAsciiPinyinSlug(speakerName);
      const rawPinyinSlug = toAsciiPinyinSlug(rawSpeaker);
      const segCharId = String(seg.characterId || "").trim();
      const isValidSeriesEntry = (entry) => {
        if (!entry || typeof entry !== "object") return false;
        const entryName = String(entry.name || entry.speakerName || entry.khmerName || "").trim();
        if (!entryName || isPlaceholderSpeakerName(entryName)) return false;
        if (isPositionalSpeakerId(entry.speakerId || entry.id)) return false;
        return Boolean(entry.khmerVoiceId || entry.voiceId);
      };
      const seriesAliasMatch = (!isGenericName && !isPlaceholderRaw)
        ? Object.values(seriesMap || {}).find((entry) => {
            if (!isValidSeriesEntry(entry)) return false;
            if (isGenericSpeakerName(entry.name || entry.speakerName)) return false;
            if (segCharId && entry.characterId && entry.characterId === segCharId) return true;
            const rawCandidates = [entry.name, entry.speakerName, entry.khmerName, entry.chineseName, ...(Array.isArray(entry.aliases) ? entry.aliases : [])].filter(Boolean);
            const candidates = rawCandidates.map((v) => stripPinyinDiacritics(v).replace(/\s+/g, "").toLowerCase());
            if (candidates.includes(compactSpeakerName) || candidates.includes(compactRawName)) return true;
            if (speakerPinyinSlug || rawPinyinSlug) {
              const slugCandidates = rawCandidates.map((v) => toAsciiPinyinSlug(v)).filter(Boolean);
              if ((speakerPinyinSlug && slugCandidates.includes(speakerPinyinSlug)) || (rawPinyinSlug && slugCandidates.includes(rawPinyinSlug))) {
                return true;
              }
            }
            return false;
          })
        : null;
      
      // Only match explicit gender-qualified generic IDs (e.g. spk_female_ប្រព័ន្ធ), never bare 'ប្រព័ន្ធ' or positional spk_ocr_*
      const isGenderQualifiedGenericId = isGenericSpeakerName(speakerName) && /^spk_(?:female|male)_/i.test(spkKey);
      const canonicalSpkSlugId = (!isGenericName && !isPlaceholderRaw) ? getSpeakerId(speakerName) : null;
      let seriesEntry = null;
      if (!isPlaceholderRaw && !isPositionalId) {
        if (!isGenericName) {
          const directCand = seriesMap[spkKey] || (canonicalSpkSlugId ? seriesMap[canonicalSpkSlugId] : null) || seriesMap[speakerName] || seriesMap[rawSpeaker] || seriesAliasMatch;
          seriesEntry = isValidSeriesEntry(directCand) ? directCand : null;
        } else if (isGenderQualifiedGenericId) {
          const qualifiedCand = seriesMap[spkKey];
          seriesEntry = isValidSeriesEntry(qualifiedCand) ? qualifiedCand : null;
        }
      }
      
      const isSeriesSource = Boolean(seriesEntry && (seriesEntry.khmerVoiceId || seriesEntry.voiceId));
      const customVoice =
        customMap[spkKey] ||
        (canonicalSpkSlugId ? customMap[canonicalSpkSlugId] : null) ||
        (!isGenericName ? (customMap[speakerName] || customMap[rawSpeaker]) : null) ||
        (isSeriesSource ? (seriesEntry.khmerVoiceId || seriesEntry.voiceId) : null) ||
        (!isSegUserOverridden && seg.voiceAssignmentSource === "manual" ? (seg.khmerVoiceId || seg.voiceId || seg.voice) : null) ||
        (!isSegUserOverridden && seg.voiceOverride ? seg.voiceOverride : null);

      const isManual = Boolean((!isSegUserOverridden && (seg.voiceAssignmentSource === "manual" || seg.voiceOverride)) || customMap[spkKey] || (canonicalSpkSlugId && customMap[canonicalSpkSlugId]) || (!isGenericName && (customMap[speakerName] || customMap[rawSpeaker])));
      const assignmentSource = isManual ? "manual" : (isSeriesSource ? (seriesEntry.voiceAssignmentSource || "series_glossary") : "automatic");
      
      // BUGFIX: Generic identities should NOT inherit seriesGender - must be classified per-scene
      const seriesGenderRaw = (isSeriesSource && !isGenericName)
        ? String(seriesEntry.voiceGender || seriesEntry.gender || seriesEntry.speakerGender || "").toLowerCase()
        : "";
      const seriesGender = (seriesGenderRaw === "female" || seriesGenderRaw === "male")
        ? seriesGenderRaw
        : (isSeriesSource && !isGenericName && customVoice ? (String(customVoice).toLowerCase().includes("sreymom") ? "female" : "male") : "");
      
      const resolvedStatId = (isSeriesSource && seriesEntry.speakerId && !isGenericName) ? seriesEntry.speakerId : spkKey;
      const resolvedStatName = (isSeriesSource && seriesEntry.name && !isGenericName) ? seriesEntry.name : speakerName;
      const resolvedCharId = (isSeriesSource && seriesEntry.characterId && !isGenericName)
        ? seriesEntry.characterId
        : (seg.characterId || buildCharacterId(resolvedStatName, resolvedStatId, {
            isGeneric: isGenericName,
            isEpisodic: isEpisodicRoleSpeakerName(resolvedStatName),
          }));
      const mergedAliases = Array.from(new Set([
        ...(Array.isArray(seriesEntry?.aliases) ? seriesEntry.aliases : []),
        ...(Array.isArray(seg.aliases) ? seg.aliases : []),
        ...(resolvedStatName && !isPlaceholderSpeakerName(resolvedStatName) ? [resolvedStatName] : []),
        ...(rawSpeaker && !isPlaceholderSpeakerName(rawSpeaker) ? [rawSpeaker] : []),
      ].filter(Boolean)));

      speakerStatsMap.set(spkKey, {
        id: resolvedStatId,
        speakerId: resolvedStatId,
        characterId: resolvedCharId,
        name: resolvedStatName,
        rawName: rawSpeaker,
        aliases: mergedAliases,
        characterGender: String(seg.characterGender || seriesEntry?.characterGender || "").toUpperCase() || null,
        voiceActorTimbre: String(seg.voiceActorTimbre || seriesEntry?.voiceActorTimbre || "").toUpperCase() || null,
        recognitionEvidence: seg.recognitionEvidence || seg.speakerEvidence || seriesEntry?.recognitionEvidence || null,
        maleScore: 0,
        femaleScore: 0,
        unknownCount: 0,
        acousticObservations: 0,
        lineCount: 0,
        customVoice: customVoice || null,
        seriesGender,
        isManual,
        manualCharacterOverridden: Boolean(seg.manualCharacterOverridden || seriesEntry?.manualCharacterOverridden),
        assignmentSource,
      });
    }

    const entry = speakerStatsMap.get(spkKey);
    entry.lineCount += 1;

    // Do NOT let a per-segment userOverridden segment hijack or skew character-wide voice/gender votes
    if (isSegUserOverridden) {
      return;
    }

    // Check manual override on individual segment
    if ((seg.voiceAssignmentSource === "manual" || seg.voiceOverride) && !entry.customVoice) {
      entry.customVoice = seg.voiceOverride || seg.khmerVoiceId || seg.voiceId || seg.voice;
      entry.isManual = true;
    }

    // 0. SpeakerId Gender Tag Evidence (weight: 1.5 so explicit tags provide evidence without merging distinct speakers)
    if (/(?:^|_)female(?:_|$)/i.test(spkKey)) {
      entry.femaleScore += 1.5;
    } else if (/(?:^|_)male(?:_|$)/i.test(spkKey)) {
      entry.maleScore += 1.5;
    }

    // 1. Acoustic Evidence (High weight: 2.5 when confident & un-ambiguous)
    const segConf = Number(seg.acousticConfidence || seg.genderConfidence || 0);
    if ((seg.acousticGender === "female" || segF0 >= 175) && segConf >= 0.58 && (segF0 === 0 || (segF0 >= 175 && segF0 <= 320))) {
      entry.femaleScore += 2.5 * (segConf || 0.8);
      entry.acousticObservations += 1;
    } else if ((seg.acousticGender === "male" || (segF0 > 0 && segF0 <= 152)) && segConf >= 0.58 && (segF0 === 0 || (segF0 >= 80 && segF0 <= 152))) {
      entry.maleScore += 2.5 * (segConf || 0.8);
      entry.acousticObservations += 1;
    }

    // 1.5. Multimodal Visual Evidence (Weight: 2.0 when confident and on-screen)
    const rawVisualGender = String(seg.visualGender || "").toLowerCase();
    const isOffScreen = Boolean(seg.isOffScreen || seg.speakerSource === 'off_screen' || seg.isVoiceOver);
    if (!isOffScreen) {
      if (rawVisualGender === "female") {
        entry.femaleScore += 2.0;
      } else if (rawVisualGender === "male") {
        entry.maleScore += 2.0;
      }
    }

    // 2. Keyword & Pronoun Evidence (Computed purely from name/pronouns, never stale voiceGender)
    if (pureNameGender === "FEMALE") {
      entry.femaleScore += 4.0;
    } else if (pureNameGender === "MALE") {
      entry.maleScore += 4.0;
    } else if (tentativeGender === "FEMALE") {
      entry.femaleScore += 2.0;
    } else if (tentativeGender === "MALE") {
      entry.maleScore += 2.0;
    }

    // 3. Multimodal / Metadata tag evidence (Step 1 multimodal verified carries authoritative weight over raw noisy F0)
    const isStep1VerifiedSeg = Boolean(
      seg.speakerStatus === "verified" ||
      seg.speakerVerified === true ||
      seg.voiceAssignmentSource === "multimodal_verified" ||
      seg.voiceAssignmentSource === "series_glossary"
    );
    const rawGender = String(seg.voiceGender || seg.gender || seg.speakerGender || "").toLowerCase();
    const metaWeight = isStep1VerifiedSeg ? 5.0 : 1.0;
    if (rawGender === "female" || rawGender === "f") {
      entry.femaleScore += metaWeight;
    } else if (rawGender === "male" || rawGender === "m") {
      entry.maleScore += metaWeight;
    } else {
      entry.unknownCount += 1;
    }
    
    // BUGFIX: Speaker change detection metadata
    // Track if speaker or gender changed from previous segment
    const currentSpeaker = spkKey;
    const currentGender = perCueGender;
    
    if (prevSegmentSpeaker !== null) {
      const speakerChanged = currentSpeaker !== prevSegmentSpeaker;
      const genderChanged = currentGender !== prevSegmentGender && 
                           currentGender !== 'unknown' && 
                           prevSegmentGender !== 'unknown';
      
      if (speakerChanged || genderChanged) {
        // Store change detection metadata on segment for downstream validation
        seg.speakerChangeDetected = true;
        seg.speakerChangedFrom = prevSegmentSpeaker;
        seg.genderChangedFrom = prevSegmentGender;
      }
    }
    
    // Update previous tracking for next iteration
    prevSegmentSpeaker = currentSpeaker;
    prevSegmentGender = currentGender;
  });

  // Unify non-manual votes across split speakerIds sharing the same non-generic named character
  // Never collapse distinct episodic/crowd roles (e.g. male vs female spectators, villagers, ghosts, announcers)
  const namedScoreTotals = new Map();
  for (const [, stats] of speakerStatsMap.entries()) {
    const isGeneric = !stats.name || stats.name === "តួអង្គ" || stats.name.toLowerCase() === "speaker" || isGenericSpeakerName(stats.name) || isEpisodicRoleSpeakerName(stats.name);
    if (isGeneric || stats.isManual || stats.assignmentSource === "series_glossary") continue;
    if (!namedScoreTotals.has(stats.name)) {
      namedScoreTotals.set(stats.name, { femaleScore: 0, maleScore: 0 });
    }
    const agg = namedScoreTotals.get(stats.name);
    agg.femaleScore += stats.femaleScore;
    agg.maleScore += stats.maleScore;
  }

  const finalizedRegistry = {};
  const speakersList = [];
  let unnamedMaleCounter = 0;
  let unnamedFemaleCounter = 0;
  let unnamedOtherCounter = 0;

  for (const [spkKey, stats] of speakerStatsMap.entries()) {
    let resolvedGender = "unknown";
    let genderConfidence = 0.5;

    const isGeneric = !stats.name || stats.name === "តួអង្គ" || stats.name.toLowerCase() === "speaker" || isEpisodicRoleSpeakerName(stats.name);
    const unified = (!isGeneric && !isGenericSpeakerName(stats.name) && !stats.isManual && stats.assignmentSource !== "series_glossary")
      ? namedScoreTotals.get(stats.name)
      : null;
    const fScore = unified ? unified.femaleScore : stats.femaleScore;
    const mScore = unified ? unified.maleScore : stats.maleScore;

    if (fScore > mScore && (fScore >= 1.5 || (fScore >= 1.0 && mScore === 0))) {
      resolvedGender = "female";
      const total = fScore + mScore;
      genderConfidence = parseFloat((fScore / total).toFixed(2));
    } else if (mScore > fScore && (mScore >= 1.5 || (mScore >= 1.0 && fScore === 0))) {
      resolvedGender = "male";
      const total = fScore + mScore;
      genderConfidence = parseFloat((mScore / total).toFixed(2));
    } else if (stats.seriesGender === "female" || stats.seriesGender === "male") {
      resolvedGender = stats.seriesGender;
      genderConfidence = 0.88;
    } else {
      // Ambiguous or low evidence: check explicit character keywords or mark unknown
      const kw = detectSpeakerGender(stats.name);
      if (kw === "FEMALE") {
        resolvedGender = "female";
        genderConfidence = 0.75;
      } else if (kw === "MALE") {
        resolvedGender = "male";
        genderConfidence = 0.75;
      } else {
        resolvedGender = "unknown";
        genderConfidence = null;
      }
    }

    // Map to supported Khmer TTS voice: male -> Piseth, female -> Sreymom, unknown -> Piseth (project default fallback)
    const effectiveGender = resolvedGender === "female" ? "female" : (resolvedGender === "male" ? "male" : "unknown");
    const profile = getVoiceProfile(resolvedGender, stats.customVoice);
    const assignedVoice = profile.voiceId;
    const isManual = stats.isManual || (Boolean(stats.customVoice) && stats.assignmentSource === "manual");
    const isSeries = stats.assignmentSource === "series_glossary";
    const isUnknown = resolvedGender === "unknown";
    const finalSource = stats.assignmentSource || (isManual ? "manual" : (isUnknown ? "fallback" : "automatic"));

    const rawDisplayName = stats.name;
    let displayName = rawDisplayName;
    if (hasChineseCharacters(displayName)) {
      displayName = chineseNameToPinyin(displayName);
    } else if (isPlaceholderSpeakerName(displayName) && /^spk_unnamed_/i.test(spkKey)) {
      if (resolvedGender === "female") {
        unnamedFemaleCounter += 1;
        displayName = `តួស្រី ${unnamedFemaleCounter}`;
      } else if (resolvedGender === "male") {
        unnamedMaleCounter += 1;
        displayName = `តួប្រុស ${unnamedMaleCounter}`;
      } else {
        unnamedOtherCounter += 1;
        displayName = `តួអង្គ ${unnamedOtherCounter}`;
      }
    }
    const mergedAliases = Array.from(new Set([
      ...(Array.isArray(stats.aliases) ? stats.aliases : []),
      ...(hasChineseCharacters(rawDisplayName) ? [rawDisplayName] : []),
      displayName,
    ].filter((a) => a && !isPlaceholderSpeakerName(a))));

    const speakerRecord = {
      id: spkKey,
      speakerId: spkKey,
      characterId: stats.characterId || buildCharacterId(displayName, spkKey, { isGeneric: isGenericSpeakerName(displayName), isEpisodic: isEpisodicRoleSpeakerName(displayName) }),
      name: displayName,
      speaker: displayName,
      speakerName: displayName,
      ...(hasChineseCharacters(rawDisplayName) ? { chineseName: rawDisplayName } : {}),
      aliases: mergedAliases,
      voiceGender: resolvedGender,
      gender: effectiveGender,
      speakerGender: resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN"),
      characterGender: stats.characterGender || (resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN")),
      voiceActorTimbre: stats.voiceActorTimbre || (resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN")),
      genderConfidence,
      recognitionConfidence: genderConfidence,
      recognitionEvidence: stats.recognitionEvidence || null,
      khmerVoiceId: assignedVoice,
      voiceId: assignedVoice,
      voice: assignedVoice,
      voiceAssignmentSource: finalSource,
      userOverridden: isManual,
      manualCharacterOverridden: Boolean(stats.manualCharacterOverridden),
      voiceLabel: (isUnknown && !isManual && !isSeries) ? "ពិសិដ្ឋ (Piseth - Fallback)" : profile.voiceLabel,
      avatar: (isUnknown && !isManual && !isSeries) ? "👤" : profile.avatar,
      badgeColor: (isUnknown && !isManual && !isSeries) ? "#64748b" : profile.badgeColor,
      reviewNeeded: isUnknown && !isManual && !isSeries,
      isFallback: isUnknown && !isManual && !isSeries,
      lineCount: stats.lineCount,
    };

    finalizedRegistry[spkKey] = speakerRecord;
    const isPlaceholderOrPositional = isPlaceholderSpeakerName(stats.name) || isPositionalSpeakerId(spkKey);
    if (!isGeneric && !isPlaceholderOrPositional) {
      for (const lookupName of new Set([displayName, stats.name].filter(Boolean))) {
        const existingNamed = finalizedRegistry[lookupName];
        if (
          !existingNamed ||
          (isManual && existingNamed.voiceAssignmentSource !== "manual") ||
          (stats.lineCount > existingNamed.lineCount && existingNamed.voiceAssignmentSource !== "manual")
        ) {
          finalizedRegistry[lookupName] = speakerRecord;
        }
      }
    }
    speakersList.push(speakerRecord);
  }

  // Enrich segments with strictly consistent character voice assignments
  const enrichedSegments = segments.map((seg, idx) => {
    const rawSpeaker = String(seg.speaker || seg.speakerName || "តួអង្គ").trim();
    const explicitId = seg.speakerId || seg.spkId || null;
    const isGenericRaw = isGenericSpeakerName(rawSpeaker);
    const isPlaceholderRaw = isPlaceholderSpeakerName(rawSpeaker);
    const isGenericOrPlaceholder = isGenericRaw || isPlaceholderRaw;

    const segF0 = Number(seg.pitchHz || seg.acousticF0 || 0);
    const segVis = String(seg.visualGender || "").toLowerCase();
    const segExplicitGender = String(seg.voiceGender || seg.gender || seg.speakerGender || "").toLowerCase();
    const isSegVerifiedStep1 = Boolean(
      seg.speakerStatus === "verified" ||
      seg.speakerVerified === true ||
      seg.voiceAssignmentSource === "multimodal_verified" ||
      seg.voiceAssignmentSource === "series_glossary" ||
      seg.voiceAssignmentSource === "manual"
    );
    let perCueGender = "unknown";
    if (isSegVerifiedStep1 && (segExplicitGender === "female" || segExplicitGender === "male")) {
      perCueGender = segExplicitGender;
    } else if ((seg.acousticGender === "female" || segF0 >= 170) && (segF0 === 0 || (segF0 >= 170 && segF0 <= 320))) {
      perCueGender = "female";
    } else if ((seg.acousticGender === "male" || (segF0 > 0 && segF0 <= 155)) && (segF0 === 0 || (segF0 >= 80 && segF0 <= 155))) {
      perCueGender = "male";
    } else if (segVis === "female") {
      perCueGender = "female";
    } else if (segVis === "male") {
      perCueGender = "male";
    } else if (segExplicitGender === "female" || segExplicitGender === "f") {
      perCueGender = "female";
    } else if (segExplicitGender === "male" || segExplicitGender === "m") {
      perCueGender = "male";
    }

    let spkKey;
    if (explicitId && !['spk_1', 'spk_តួអង្គ', 'spk_default', 'spk'].includes(String(explicitId).trim())) {
      spkKey = String(explicitId).trim();
    } else if (!isGenericOrPlaceholder && isEpisodicRoleSpeakerName(rawSpeaker) && (perCueGender === 'female' || perCueGender === 'male')) {
      const baseRoleId = getSpeakerId(rawSpeaker).replace(/^spk_/, '');
      spkKey = `spk_${perCueGender}_${baseRoleId}`;
    } else if (!isGenericOrPlaceholder) {
      spkKey = getSpeakerId(rawSpeaker);
    } else {
      if (perCueGender === 'female') {
        spkKey = 'spk_female';
      } else if (perCueGender === 'male') {
        spkKey = 'spk_male';
      } else {
        spkKey = `spk_generic_${seg.id || seg.segmentId || idx + 1}`;
      }
    }

    const normSpeaker = normalizeSpeakerName(rawSpeaker);
    const titleKw = detectSpeakerGender(rawSpeaker, "", "");
    const fallbackIsFemale = (isGenericOrPlaceholder && perCueGender === 'female') || titleKw === "FEMALE" || (titleKw !== "MALE" && (seg.voiceGender === "female" || (segF0 >= 170 && segF0 <= 320)));
    const fallbackIsMale = (isGenericOrPlaceholder && perCueGender === 'male') || titleKw === "MALE" || (titleKw !== "FEMALE" && (seg.voiceGender === "male" || (segF0 > 0 && segF0 <= 155)));
    const fallbackGender = fallbackIsFemale ? "female" : (fallbackIsMale ? "male" : "unknown");
    const fallbackVoice = fallbackIsFemale ? "km-KH-SreymomNeural" : "km-KH-PisethNeural";
    const reg = finalizedRegistry[spkKey] ||
      (!isGenericOrPlaceholder ? finalizedRegistry[normSpeaker] : null) ||
      Object.values(finalizedRegistry).find((r) => r && (
        (r.speakerId && (r.speakerId === spkKey || r.speakerId === explicitId)) ||
        (!isGenericOrPlaceholder && (r.speaker === rawSpeaker || r.name === rawSpeaker || r.speakerName === rawSpeaker))
      )) || {
      speakerId: spkKey,
      speaker: rawSpeaker,
      voiceGender: fallbackGender,
      gender: fallbackGender,
      speakerGender: fallbackGender === "female" ? "FEMALE" : (fallbackGender === "male" ? "MALE" : "UNKNOWN"),
      genderConfidence: fallbackGender === "unknown" ? null : 0.6,
      khmerVoiceId: fallbackVoice,
      voiceId: fallbackVoice,
      voice: fallbackVoice,
      voiceAssignmentSource: fallbackGender === "unknown" ? "fallback" : "automatic",
      voiceLabel: fallbackGender === "unknown" ? "ពិសិដ្ឋ (Piseth - Fallback)" : (fallbackIsFemale ? "ស្រីមុំ (Sreymom)" : "ពិសិដ្ឋ (Piseth)"),
      avatar: fallbackGender === "unknown" ? "👤" : (fallbackIsFemale ? "👩" : "👨"),
      badgeColor: fallbackGender === "unknown" ? "#64748b" : (fallbackIsFemale ? "#ec4899" : "#3b82f6"),
      reviewNeeded: fallbackGender === "unknown",
      isFallback: fallbackGender === "unknown",
    };

    const isUserOverridden = Boolean(seg.userOverridden);
    const isSegManual = isUserOverridden || seg.voiceAssignmentSource === "manual" || Boolean(seg.voiceOverride);
    const isRegManual = Boolean(reg.userOverridden) || reg.voiceAssignmentSource === "manual";
    const isManualOverride = isSegManual || isRegManual;

    // A verified identity-level decision or explicit conflict must survive
    // downstream registry enrichment. Only a real manual character assignment
    // for that exact character may supersede it.
    if (!isSegManual && (seg.characterVoiceLocked || seg.characterVoiceConflict) &&
        !(isRegManual && reg.manualCharacterOverridden && reg.characterId === seg.characterId)) {
      const lockedRawName = String(seg.speaker || seg.speakerName || "").trim();
      if (hasChineseCharacters(lockedRawName)) {
        const normalizedLocked = normalizeSpeakerName(lockedRawName, seg.voiceGender || seg.gender || "male");
        if (normalizedLocked && normalizedLocked !== lockedRawName) {
          return {
            ...seg,
            speaker: normalizedLocked,
            speakerName: normalizedLocked,
            aliases: Array.from(new Set([...(Array.isArray(seg.aliases) ? seg.aliases : []), lockedRawName, normalizedLocked].filter(Boolean))),
          };
        }
      }
      return { ...seg };
    }

    // Selection priority:
    // 1. Explicit manual segment voice override
    // 2. Explicit manual character voice assignment
    // 3. Confirmed series-level character voice assignment
    // 4. Reliable detected character gender (male -> Piseth, female -> Sreymom)
    // 5. Existing valid voice assignment
    // 6. Default fallback (Piseth)
    let activeVoice;
    if (isSegManual && (seg.voiceOverride || seg.khmerVoiceId || seg.voiceId || seg.voice)) {
      activeVoice = seg.voiceOverride || seg.khmerVoiceId || seg.voiceId || seg.voice;
    } else if (isRegManual && (reg.khmerVoiceId || reg.voiceId || reg.voice)) {
      activeVoice = reg.khmerVoiceId || reg.voiceId || reg.voice;
    } else if (reg.voiceAssignmentSource === "series_glossary" && (reg.khmerVoiceId || reg.voiceId || reg.voice)) {
      activeVoice = reg.khmerVoiceId || reg.voiceId || reg.voice;
    } else if (reg.voiceGender === "female") {
      activeVoice = "km-KH-SreymomNeural";
    } else if (reg.voiceGender === "male") {
      activeVoice = "km-KH-PisethNeural";
    } else {
      activeVoice = reg.khmerVoiceId || reg.voiceId || fallbackVoice;
    }

    // Keep character gender identity separate from chosen voice
    // For non-overridden segments, character registry majority vote (reg.voiceGender) governs.
    // For user-overridden segments, segment's own gender is preserved.
    const resolvedGender = isUserOverridden
      ? ((seg.voiceGender === "female" || seg.voiceGender === "male") ? seg.voiceGender : (reg.voiceGender || "unknown"))
      : (reg.voiceGender || "unknown");
    const resolvedSpeakerGender = resolvedGender === "female" ? "FEMALE" : (resolvedGender === "male" ? "MALE" : "UNKNOWN");
    const activeProfile = getVoiceProfile(resolvedGender, activeVoice);
    const isNarrator = rawSpeaker.toLowerCase().includes("narrator") || rawSpeaker.includes("អ្នកសម្រាយរឿង") || rawSpeaker.includes("អ្នករៀបរាប់") || rawSpeaker.includes("旁白");
    const safeSpkKey = isNarrator ? "spk_narrator" : (reg.speakerId || spkKey);
    const isSeriesGlossary = reg.voiceAssignmentSource === "series_glossary";
    const isUnknownVoice = resolvedGender === "unknown" && !isManualOverride && !isSeriesGlossary;

    const segId = seg.segmentId || seg.id || idx + 1;
    const origChinese = (seg.originalChineseText || seg.original || seg.originalText || seg.chineseText || "").trim();
    const khmerTrans = (seg.khmerTranslatedText || seg.khmer || seg.khmerText || "").trim();

    return {
      ...seg,
      id: segId,
      segmentId: segId,
      originalChineseText: origChinese,
      chineseText: origChinese,
      originalText: origChinese,
      original: origChinese,
      khmerTranslatedText: khmerTrans,
      khmerText: khmerTrans,
      khmer: khmerTrans,
      speakerId: isUserOverridden && seg.speakerId ? seg.speakerId : (reg.speakerId || safeSpkKey),
      characterId: isUserOverridden && seg.characterId ? seg.characterId : (reg.characterId || seg.characterId || buildCharacterId(isUserOverridden ? (seg.speaker || reg.speaker) : reg.speaker, reg.speakerId || safeSpkKey, { isGeneric: isGenericOrPlaceholder, isEpisodic: isEpisodicRoleSpeakerName(reg.speaker) })),
      speaker: isUserOverridden ? (seg.speaker || reg.speaker) : reg.speaker,
      speakerName: isUserOverridden ? (seg.speakerName || seg.speaker || reg.speaker) : reg.speaker,
      aliases: Array.isArray(seg.aliases) && seg.aliases.length > 0 ? seg.aliases : (Array.isArray(reg.aliases) ? reg.aliases : []),
      voiceGender: resolvedGender,
      gender: resolvedGender,
      speakerGender: resolvedSpeakerGender,
      characterGender: seg.characterGender || reg.characterGender || resolvedSpeakerGender,
      voiceActorTimbre: seg.voiceActorTimbre || reg.voiceActorTimbre || resolvedSpeakerGender,
      speakerConfidence: typeof seg.speakerConfidence === "number"
        ? seg.speakerConfidence
        : (isUserOverridden ? (seg.genderConfidence ?? 0.5) : (reg.genderConfidence ?? (resolvedGender === "unknown" ? 0.45 : 0.85))),
      recognitionConfidence: typeof seg.recognitionConfidence === "number"
        ? seg.recognitionConfidence
        : (typeof seg.speakerConfidence === "number" ? seg.speakerConfidence : (reg.recognitionConfidence ?? reg.genderConfidence ?? (resolvedGender === "unknown" ? 0.45 : 0.85))),
      recognitionEvidence: seg.recognitionEvidence || seg.speakerEvidence || reg.recognitionEvidence || null,
      genderConfidence: isUserOverridden ? (seg.genderConfidence ?? null) : reg.genderConfidence,
      manualCharacterOverridden: Boolean(seg.manualCharacterOverridden || reg.manualCharacterOverridden),
      speakerStatus: seg.speakerStatus || (isUnknownVoice ? "review_needed" : "verified"),
      speakerReviewNeeded: Boolean(seg.speakerReviewNeeded || isUnknownVoice),
      unverifiedSpeaker: Boolean(seg.unverifiedSpeaker || isUnknownVoice),
      khmerVoiceId: activeProfile.voiceId,
      voice: activeProfile.voiceId,
      voiceId: activeProfile.voiceId,
      voiceAssignmentSource: isSegManual
        ? (seg.voiceAssignmentSource || "manual")
        : (isRegManual
            ? "manual"
            : (isSeriesGlossary
                ? "series_glossary"
                : (isUnknownVoice ? "fallback" : (seg.voiceAssignmentSource === "multimodal_verified" ? "multimodal_verified" : (reg.voiceAssignmentSource || "automatic"))))),
      userOverridden: isManualOverride,
      voiceLabel: isUnknownVoice ? "ពិសិដ្ឋ (Piseth - Fallback)" : activeProfile.voiceLabel,
      avatar: isUnknownVoice ? "👤" : activeProfile.avatar,
      badgeColor: isUnknownVoice ? "#64748b" : activeProfile.badgeColor,
      reviewNeeded: isUnknownVoice || Boolean(seg.speakerReviewNeeded) || Boolean(seg.reviewNeeded),
      isFallback: isUnknownVoice,
      translationStatus: seg.translationStatus || (khmerTrans ? "translated" : (origChinese ? "review_needed" : "pending")),
      ttsStatus: seg.ttsStatus || (seg.audioFile ? "ready" : "pending"),
    };
  });

  return {
    segments: enrichedSegments,
    speakers: speakersList,
    speakerMap: finalizedRegistry,
    speakerRegistry: finalizedRegistry,
    registry: finalizedRegistry,
  };
}

/**
 * Backward compatibility helpers
 */
function getSpeakerId(speakerName = "") {
  const clean = String(speakerName || "Speaker").trim();
  if (clean === "អ្នកសម្រាយរឿង" || clean === "អ្នករៀបរាប់" || clean.toLowerCase() === "narrator" || clean === "旁白") {
    return "spk_narrator";
  }
  const safe = toAsciiPinyinSlug(clean) || clean
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return safe ? `spk_${safe}` : "spk_default";
}

function getDefaultVoiceForGender(gender) {
  const norm = String(gender || "").toUpperCase();
  if (norm === "FEMALE" || norm === "GIRL" || norm === "WOMAN") {
    return "km-KH-SreymomNeural";
  }
  return "km-KH-PisethNeural";
}

function buildSpeakerRegistry(segments = [], existingRegistry = {}) {
  const syncRes = syncSegmentsWithSpeakerRegistry(segments, {}, existingRegistry);
  const out = { ...existingRegistry };
  syncRes.speakers.forEach((spk) => {
    const id = spk.speakerId || getSpeakerId(spk.speaker);
    const existing = existingRegistry[id] || {};
    const isManual = Boolean(existing.userOverridden || existing.voiceAssignmentSource === "manual" || spk.voiceAssignmentSource === "manual");
    out[id] = {
      ...existing,
      id,
      speakerId: id,
      characterId: spk.characterId || existing.characterId || buildCharacterId(spk.speaker, id, { isGeneric: isGenericSpeakerName(spk.speaker), isEpisodic: isEpisodicRoleSpeakerName(spk.speaker) }),
      name: spk.speaker,
      speaker: spk.speaker,
      speakerName: spk.speaker,
      aliases: Array.isArray(spk.aliases) && spk.aliases.length > 0 ? spk.aliases : (existing.aliases || []),
      voiceGender: spk.voiceGender || existing.voiceGender || "unknown",
      gender: spk.gender || existing.gender || "unknown",
      speakerGender: spk.speakerGender || existing.speakerGender || "UNKNOWN",
      characterGender: spk.characterGender || existing.characterGender || spk.speakerGender || "UNKNOWN",
      voiceActorTimbre: spk.voiceActorTimbre || existing.voiceActorTimbre || spk.speakerGender || "UNKNOWN",
      genderConfidence: spk.genderConfidence || existing.genderConfidence || 0.8,
      recognitionConfidence: spk.recognitionConfidence ?? spk.genderConfidence ?? existing.recognitionConfidence ?? 0.8,
      recognitionEvidence: spk.recognitionEvidence || existing.recognitionEvidence || null,
      khmerVoiceId: isManual ? (existing.khmerVoiceId || existing.voiceId || spk.khmerVoiceId || spk.voiceId) : (spk.khmerVoiceId || spk.voiceId),
      voiceId: isManual ? (existing.voiceId || existing.khmerVoiceId || spk.voiceId || spk.khmerVoiceId) : (spk.voiceId || spk.khmerVoiceId),
      voiceAssignmentSource: isManual ? "manual" : (existing.voiceAssignmentSource || spk.voiceAssignmentSource || "automatic"),
      userOverridden: isManual,
      manualCharacterOverridden: Boolean(existing.manualCharacterOverridden || spk.manualCharacterOverridden),
      speed: existing.speed || "normal",
      segmentCount: spk.lineCount,
      count: spk.lineCount,
    };
  });
  return out;
}

function applySpeakerVoiceToSegments(segments = [], speakerRegistry = {}) {
  const customVoiceMap = {};
  if (speakerRegistry && typeof speakerRegistry === "object") {
    Object.values(speakerRegistry).forEach((entry) => {
      if (entry && (entry.id || entry.speakerId || entry.name) && (entry.khmerVoiceId || entry.voiceId)) {
        const v = entry.khmerVoiceId || entry.voiceId;
        if (entry.id) customVoiceMap[entry.id] = v;
        if (entry.speakerId) customVoiceMap[entry.speakerId] = v;
        if (entry.name) customVoiceMap[entry.name] = v;
      }
    });
  }
  return syncSegmentsWithSpeakerRegistry(segments, customVoiceMap, speakerRegistry).segments;
}

/**
 * 5. អនុគមន៍ Detect Gender បន្ថែម (detectGender)
 * ស្រង់ភេទ male/female ពីឈ្មោះតួអង្គ ឬ Keyword (Default: male)
 */
function detectGender(speakerName = "") {
  const g = detectSpeakerGender(speakerName);
  if (g === "FEMALE") return "female";
  if (g === "MALE") return "male";
  return "male";
}

/**
 * 6. Map ទៅកាន់សំឡេង (getVoiceForGender)
 * female -> km-KH-SreymomNeural, male -> km-KH-PisethNeural
 */
function getVoiceForGender(gender = "male") {
  const norm = String(gender || "").toLowerCase();
  if (norm === "female" || norm === "ស្រី") return "km-KH-SreymomNeural"; // សំឡេងស្រីមុំ
  return "km-KH-PisethNeural"; // សំឡេងពិសិដ្ឋ
}

// Identity-scoped voice consistency. Never merge generic roles or infer a
// character solely from pitch, gender, a neighboring cue, or a display name.
function reconcileCharacterVoices(segments = [], seriesMap = {}) {
  const out = segments.map(s => ({ ...s }));
  const manual = s => Boolean(s.userOverridden || s.manualCharacterOverridden || s.voiceOverride || s.voiceAssignmentSource === 'manual');
  const gender = s => {
    const g = String(s.voiceGender || s.speakerGender || s.gender || '').toLowerCase();
    return g === 'male' || g === 'female' ? g : '';
  };
  const voice = s => s.voiceOverride || s.khmerVoiceId || s.voiceId || s.voice || '';
  const stableKey = s => {
    const id = String(s.characterId || '').trim();
    const name = String(s.speakerName || s.speaker || s.name || '').trim();
    if (!id || /^(?:spk_review_|char_review_|spk_ocr_|char_ocr_|char_unnamed_|spk_unnamed_|char_unidentified$|char_unknown(?:_|$)|char_generic(?:_|$))/i.test(id)) return '';
    if (!name || isPlaceholderSpeakerName(name) || isGenericSpeakerName(name) || isEpisodicRoleSpeakerName(name)) return '';
    if (s.hasMultipleSpeakers || s.deliveryType === 'narration') return '';
    return id;
  };
  const verified = s => !s.speakerReviewNeeded && !s.unverifiedSpeaker &&
    (s.speakerVerified === true || s.speakerStatus === 'verified' || s.voiceAssignmentSource === 'multimodal_verified' || s.voiceAssignmentSource === 'series_glossary');
  const confidence = s => Number(s.voiceGenderConfidence ?? s.speakerConfidence ?? s.genderConfidence ?? 0);
  const identity = s => Number(s.characterIdentityConfidence ?? 0);
  const groups = new Map();
  for (const s of out) {
    const key = stableKey(s);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  let changedCount = 0, conflictCount = 0;
  for (const [key, group] of groups) {
    const trusted = Object.values(seriesMap || {}).filter(s => s && stableKey(s) === key &&
      (!s.seriesId || group.every(c => !c.seriesId || String(c.seriesId) === String(s.seriesId))) &&
      gender(s) && voice(s) && (s.manualCharacterOverridden || (['series_glossary', 'multimodal_verified'].includes(s.voiceAssignmentSource) && s.hasVerifiedName === true && confidence(s) >= .85 && identity(s) >= .85 && !s.speakerReviewNeeded)));
    const trustedVoices = new Set(trusted.map(voice));
    const trustedGenders = new Set(trusted.map(gender));
    const votes = { male: 0, female: 0 };
    for (const s of group) {
      if (!manual(s) && verified(s) && gender(s) && confidence(s) >= .85 && identity(s) >= .8) votes[gender(s)]++;
    }
    const total = votes.male + votes.female;
    const majority = votes.male > votes.female ? 'male' : 'female';
    const anchor = trustedVoices.size === 1 && trustedGenders.size === 1 ? trusted[0] : null;
    const winner = anchor ? gender(anchor) : total >= 2 && votes[majority] / total >= .75 ? majority : '';
    const contradictory = votes.male > 0 && votes.female > 0;
    for (const s of group) {
      if (manual(s)) continue;
      const g = gender(s);
      // Strong conflicting evidence might mean a wrong character ID. Preserve
      // existing assignment and flag it for focused review instead of forcing it.
      const conflict = (anchor && g && g !== winner) || (contradictory && (!winner || (g && g !== winner))) ||
        (trustedVoices.size > 1 || trustedGenders.size > 1);
      if (conflict && (identity(s) < .8 || confidence(s) >= .8 || !verified(s) || !winner || trustedVoices.size > 1 || trustedGenders.size > 1)) {
        s.characterVoiceConflict = true;
        s.speakerReviewNeeded = true;
        s.speakerVerified = false;
        s.speakerStatus = 'review_needed';
        s.unverifiedSpeaker = true;
        s.reviewNeeded = true;
        conflictCount++;
        continue;
      }
      if (!winner || !verified(s) || identity(s) < .8) continue;
      const target = anchor ? voice(anchor) : getDefaultVoiceForGender(winner);
      const old = voice(s);
      const actual = s.actualVoiceId || s.rawVoiceId || old;
      if (old !== target || (actual && actual !== target)) {
        changedCount++;
        s.audioOutdated = true;
        s.ttsStatus = 'outdated';
      }
      const profile = getVoiceProfile(winner, target);
      Object.assign(s, {
        voiceGender: winner, gender: winner, speakerGender: winner.toUpperCase(),
        voiceId: target, khmerVoiceId: target, voice: target,
        voiceLabel: profile.voiceLabel, avatar: profile.avatar, badgeColor: profile.badgeColor,
        characterVoiceLocked: true, characterVoiceConflict: false,
      });
    }
  }
  return { segments: out, changedCount, conflictCount };
}

const RELATIONSHIP_VALID_TYPES = new Set([
  "couple",
  "parent_child",
  "grandparent_grandchild",
  "sibling",
  "boss_staff",
  "friend",
  "enemy",
  "stranger",
  "self_monologue",
]);

function normalizeRelationshipEntityKey(value = "") {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const slug = toAsciiPinyinSlug(raw);
  if (slug) return slug;
  return stripPinyinDiacritics(raw)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeRelationshipTypeValue(rawType = "") {
  const clean = String(rawType || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!clean) return "stranger";
  if (RELATIONSHIP_VALID_TYPES.has(clean)) return clean;
  const aliasMap = {
    lovers: "couple",
    lover: "couple",
    romantic: "couple",
    spouse: "couple",
    married: "couple",
    husband_wife: "couple",
    parent: "parent_child",
    child: "parent_child",
    family: "parent_child",
    grandparent: "grandparent_grandchild",
    grandchild: "grandparent_grandchild",
    siblings: "sibling",
    brother_sister: "sibling",
    senior_junior: "sibling",
    workplace: "boss_staff",
    boss: "boss_staff",
    colleague: "boss_staff",
    respect: "boss_staff",
    friends: "friend",
    peer: "friend",
    casual: "friend",
    hostile: "enemy",
    rival: "enemy",
    fight: "enemy",
    rude: "enemy",
    public: "stranger",
    unknown: "stranger",
    monologue: "self_monologue",
    inner_thought: "self_monologue",
    alone: "self_monologue",
  };
  return aliasMap[clean] || "stranger";
}

function normalizeRelationships(rawRelationships = []) {
  const sourceList = Array.isArray(rawRelationships)
    ? rawRelationships
    : (rawRelationships && typeof rawRelationships === "object" ? Object.values(rawRelationships) : []);
  const byDirectedKey = new Map();

  for (const item of sourceList) {
    if (!item || typeof item !== "object") continue;
    const from = String(item.from ?? item.speaker ?? "").trim();
    const to = String(item.to ?? item.addressee ?? "").trim();
    if (!from || !to) continue;

    const fromKey = normalizeRelationshipEntityKey(from);
    const toKey = normalizeRelationshipEntityKey(to);
    if (!fromKey || !toKey) continue;

    const relationshipType = normalizeRelationshipTypeValue(
      item.relationshipType ?? item.relationship ?? item.relation ?? "stranger"
    );
    const selfKh = String(item.selfKh ?? item.self ?? item.pronounPair?.self ?? "").trim();
    const otherKh = String(item.otherKh ?? item.other ?? item.pronounPair?.other ?? "").trim();
    const reverseSelfKh = String(item.reverseSelfKh ?? "").trim();
    const reverseOtherKh = String(item.reverseOtherKh ?? "").trim();
    const notes = String(item.notes ?? "").trim();
    const directedKey = `${fromKey}__-> __${toKey}`;
    const id = String(item.id || `rel_${fromKey.replace(/[^a-z0-9\u1780-\u17FF]+/giu, "_")}__${toKey.replace(/[^a-z0-9\u1780-\u17FF]+/giu, "_")}`).trim();

    byDirectedKey.set(directedKey, {
      id,
      from,
      to,
      relationshipType,
      selfKh,
      otherKh,
      ...(reverseSelfKh ? { reverseSelfKh } : {}),
      ...(reverseOtherKh ? { reverseOtherKh } : {}),
      ...(notes ? { notes } : {}),
    });
  }

  return Array.from(byDirectedKey.values());
}

function lookupRelationshipPronounPair(relationships = [], speaker = "", addressee = "") {
  const normalized = normalizeRelationships(relationships);
  if (normalized.length === 0) return null;

  const spkKey = normalizeRelationshipEntityKey(speaker);
  const addrKey = normalizeRelationshipEntityKey(addressee);
  if (!spkKey || !addrKey) return null;

  // 1. Direct forward match: from == speaker && to == addressee
  for (const entry of normalized) {
    const fromKey = normalizeRelationshipEntityKey(entry.from);
    const toKey = normalizeRelationshipEntityKey(entry.to);
    if (fromKey === spkKey && toKey === addrKey) {
      const pronounPair = (entry.selfKh || entry.otherKh)
        ? { self: entry.selfKh, other: entry.otherKh }
        : null;
      return {
        from: entry.from,
        to: entry.to,
        relationshipType: entry.relationshipType,
        pronounPair,
        direction: "forward",
        entry,
      };
    }
  }

  // 2. Reverse match: from == addressee && to == speaker
  for (const entry of normalized) {
    const fromKey = normalizeRelationshipEntityKey(entry.from);
    const toKey = normalizeRelationshipEntityKey(entry.to);
    if (fromKey === addrKey && toKey === spkKey) {
      let revSelf = String(entry.reverseSelfKh || "").trim();
      let revOther = String(entry.reverseOtherKh || "").trim();
      if (!revSelf && !revOther) {
        if (entry.relationshipType === "couple" && entry.selfKh && entry.otherKh) {
          revSelf = entry.otherKh;
          revOther = entry.selfKh;
        } else if (["friend", "enemy", "stranger"].includes(entry.relationshipType) && (entry.selfKh || entry.otherKh)) {
          revSelf = entry.selfKh;
          revOther = entry.otherKh;
        } else if (entry.selfKh && entry.otherKh) {
          revSelf = entry.otherKh;
          revOther = entry.selfKh;
        }
      }
      const pronounPair = (revSelf || revOther)
        ? { self: revSelf, other: revOther }
        : null;
      return {
        from: entry.to,
        to: entry.from,
        relationshipType: entry.relationshipType,
        pronounPair,
        direction: "reverse",
        entry,
      };
    }
  }

  return null;
}

function mergeSeriesRelationships(existing = [], incoming = []) {
  const baseList = normalizeRelationships(existing);
  const nextList = normalizeRelationships(incoming);
  const merged = new Map();

  for (const entry of baseList) {
    const key = `${normalizeRelationshipEntityKey(entry.from)}__->__${normalizeRelationshipEntityKey(entry.to)}`;
    merged.set(key, { ...entry });
  }

  for (const entry of nextList) {
    const key = `${normalizeRelationshipEntityKey(entry.from)}__->__${normalizeRelationshipEntityKey(entry.to)}`;
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { ...entry });
    } else {
      merged.set(key, {
        ...prev,
        ...entry,
        id: prev.id || entry.id,
        from: entry.from || prev.from,
        to: entry.to || prev.to,
        relationshipType: entry.relationshipType || prev.relationshipType,
        selfKh: entry.selfKh || prev.selfKh || "",
        otherKh: entry.otherKh || prev.otherKh || "",
        ...((entry.reverseSelfKh || prev.reverseSelfKh) ? { reverseSelfKh: entry.reverseSelfKh || prev.reverseSelfKh } : {}),
        ...((entry.reverseOtherKh || prev.reverseOtherKh) ? { reverseOtherKh: entry.reverseOtherKh || prev.reverseOtherKh } : {}),
        ...((entry.notes || prev.notes) ? { notes: entry.notes || prev.notes } : {}),
      });
    }
  }

  return Array.from(merged.values());
}

module.exports = {
  reconcileCharacterVoices,
  normalizeRelationships,
  lookupRelationshipPronounPair,
  mergeSeriesRelationships,
  FEMALE_KEYWORDS,
  MALE_KEYWORDS,
  KHMER_FEMALE_PRONOUNS,
  KHMER_MALE_PRONOUNS,
  FEMALE_MARKERS: FEMALE_KEYWORDS,
  MALE_MARKERS: MALE_KEYWORDS,
  VOICE_PROFILES,
  isGenericSpeakerName,
  isPlaceholderSpeakerName,
  isPositionalSpeakerId,
  buildCharacterId,
  detectSpeakerGender,
  detectGender,
  normalizeSpeakerName,
  getVoiceProfile,
  getVoiceForGender,
  syncSegmentsWithSpeakerRegistry,
  getSpeakerId,
  getDefaultVoiceForGender,
  buildSpeakerRegistry,
  applySpeakerVoiceToSegments,
  isEpisodicRoleSpeakerName,
  isNonRecurringSpeakerRole,
};
