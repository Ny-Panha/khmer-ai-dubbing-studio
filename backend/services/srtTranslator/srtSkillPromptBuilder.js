'use strict';

/**
 * SRT-Khmer Skill Prompt Builder
 * Embeds the live .agent/skills/srt-khmer/SKILL.md & .agents/agents/srt-khmer-dubbing-translator.md
 * standards directly into the 3-stage API pipeline:
 *   Stage 1: Story Analysis, Genre Lock, Cast Voice Sheet & Locked Glossary
 *   Stage 2: Context-Aware Spoken Khmer Dubbing Chunk Translation
 *   Stage 3: Targeted Quality-Gate Auto-Repair
 */

const fs = require('fs');
const path = require('path');
const {
  DRAMA_DUBBING_SYSTEM_PROMPT,
  computeHardKhmerCharBudget,
} = require('../../utils/dubbingPromptRules');
const { SOURCE_NAME_WINS_RULE } = require('../../utils/sourceNameRule');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SKILL_MD_PATH = path.join(REPO_ROOT, '.agent', 'skills', 'srt-khmer', 'SKILL.md');
const AGENT_MD_PATH = path.join(REPO_ROOT, '.agents', 'agents', 'srt-khmer-dubbing-translator.md');

function getSkillFilesStatus() {
  const skillExists = fs.existsSync(SKILL_MD_PATH);
  const agentExists = fs.existsSync(AGENT_MD_PATH);
  return {
    skillLoaded: skillExists,
    agentLoaded: agentExists,
    skillPath: '.agent/skills/srt-khmer/SKILL.md',
    agentPath: '.agents/agents/srt-khmer-dubbing-translator.md',
  };
}

const ENGLISH_HINT_STOPWORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'what', 'when', 'where', 'why', 'how', 'who', 'which',
  'you', 'your', 'we', 'our', 'they', 'them', 'their', 'there', 'here', 'he', 'him', 'his', 'she', 'her', 'it', 'its', 'my', 'me',
  'yes', 'no', 'not', 'but', 'and', 'or', 'for', 'so', 'if', 'as', 'at', 'by', 'in', 'of', 'on', 'to', 'up', 'out',
  'are', 'is', 'am', 'was', 'were', 'be', 'have', 'has', 'had', 'do', 'does', 'did',
  'can', 'could', 'will', 'would', 'should', 'may', 'might', 'must', 'don', 'didn', 'doesn', 'won', 'let',
  'just', 'now', 'then', 'well', 'only', 'also', 'even', 'still', 'back', 'down', 'over', 'after', 'before',
  'because', 'while', 'until', 'since', 'though', 'about', 'into', 'from', 'with', 'without',
  'look', 'come', 'stop', 'wait', 'please', 'sorry', 'thank', 'thanks', 'hello', 'hey', 'okay', 'sure', 'right',
  'good', 'great', 'nice', 'fine', 'really', 'never', 'always', 'maybe', 'nothing', 'something', 'everything', 'everyone', 'someone',
  'all', 'one', 'two', 'three', 'some', 'many', 'much', 'more', 'most', 'very', 'every',
  'get', 'got', 'go', 'going', 'know', 'think', 'want', 'need', 'take', 'make', 'see', 'say', 'tell',
  'oh', 'ah', 'uh', 'um', 'hmm', 'whoa', 'wow', 'yeah', 'sir', 'god',
]);

function extractChineseProperNounHints(cues = []) {
  const freq = new Map();
  const pattern = /[\u4e00-\u9fff]{1,2}(?:将军|王爷|王府|世子|小姐|夫人|公子|大人|殿下|公主|皇后|太后|皇上|太子|丞相|尚书|侍郎|郡主|侧妃|姨娘|丫鬟|嬷嬷|公公|副尉|统领|师兄|师姐|师父|长老|宗主|掌门|总裁|先生|女士|同学|老师|教授|医生|队长|老板|哥|姐|弟|妹|府|殿|宫|楼|阁|山|城|军|宗|派|帮)/g;

  for (const cue of cues) {
    const matches = String(cue.text || '').match(pattern) || [];
    for (const token of matches) {
      freq.set(token, (freq.get(token) || 0) + 1);
    }
  }

  return [...freq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 65)
    .map(([term, count]) => `${term}(${count})`);
}

function extractEnglishProperNounHints(cues = []) {
  const freq = new Map();
  const pattern = /\b(?:(?:Mr|Mrs|Ms|Miss|Dr|Professor|Captain|Detective|Officer|Agent|Chief|Lord|Lady)\.?\s+)?[A-Z][a-z]{1,18}(?:\s+[A-Z][a-z]{1,18})?\b/g;

  for (const cue of cues) {
    const matches = String(cue.text || '').match(pattern) || [];
    for (const raw of matches) {
      const candidate = raw.trim();
      const parts = candidate.split(/\s+/);
      const meaningful = parts.filter((p) => !ENGLISH_HINT_STOPWORDS.has(p.replace(/\.$/, '').toLowerCase()));
      if (meaningful.length === 0) continue;
      const normalized = parts.length > 1 && ENGLISH_HINT_STOPWORDS.has(parts[0].toLowerCase())
        ? parts.slice(1).join(' ')
        : candidate;
      if (!normalized || ENGLISH_HINT_STOPWORDS.has(normalized.toLowerCase())) continue;
      freq.set(normalized, (freq.get(normalized) || 0) + 1);
    }
  }

  const minCount = cues.length <= 30 ? 1 : 2;
  return [...freq.entries()]
    .filter(([term, count]) => count >= minCount || (cues.length <= 30 && term.includes(' ')))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 65)
    .map(([term, count]) => `${term}(${count})`);
}

/**
 * Extract recurring proper noun / title candidates from the full SRT so Stage 1
 * sees EVERY major character across even 7,000+ cues.
 */
function extractProperNounHints(cues = [], sourceLanguage = 'zh') {
  if (sourceLanguage === 'en') {
    return extractEnglishProperNounHints(cues).join(', ');
  }
  if (sourceLanguage === 'mixed') {
    const combined = [
      ...extractChineseProperNounHints(cues).slice(0, 35),
      ...extractEnglishProperNounHints(cues).slice(0, 35),
    ];
    return combined.join(', ');
  }
  return extractChineseProperNounHints(cues).join(', ');
}

/**
 * Sample cues evenly across the entire movie (opening, early, mid, climax, finale)
 * so Stage 1 deeply understands the entire story arc without blowing token limits.
 */
function buildStorySampleExcerpt(cues = [], maxSampleCues = 190) {
  if (cues.length <= maxSampleCues) {
    return cues.map((c) => `${c.index}: ${c.text}`).join('\n');
  }
  const windows = [
    { label: 'OPENING', start: 0, len: 55 },
    { label: 'ACT 1 MID', start: Math.floor(cues.length * 0.22), len: 30 },
    { label: 'ACT 2 MID', start: Math.floor(cues.length * 0.48), len: 35 },
    { label: 'ACT 3 CLIMAX', start: Math.floor(cues.length * 0.74), len: 35 },
    { label: 'FINALE', start: Math.max(0, cues.length - 35), len: 35 },
  ];
  const parts = [];
  for (const w of windows) {
    const slice = cues.slice(w.start, Math.min(cues.length, w.start + w.len));
    if (slice.length === 0) continue;
    parts.push(`[${w.label} cues ${slice[0].index}-${slice[slice.length - 1].index}]`);
    for (const c of slice) {
      parts.push(`${c.index}: ${c.text}`);
    }
  }
  return parts.join('\n');
}

const SHARED_CORE_DUBBING_RULES_ZH = `NON-OVERRIDABLE CORE DUBBING RULES (ALWAYS TAKE PRECEDENCE OVER LEGACY STYLE NOTES):
1. SHORT SPOKEN KHMER FITTING CUE DURATION:
   - Keep every line short, punchy, and natural for live dubbing; a 1-2s cue should be about 3-8 Khmer words (~13 Khmer chars/sec, max 78 chars). Each cue's maxKhmerChars value is a HARD MAX — never exceed it; a 0.4s cue fits only a few words. Cut filler and wordy explanations first, never meaning.
   - Example: 你们来老太太都难得这么开心 => អ្នកមក យាយសប្បាយចិត្តណាស់
2. MEANING & EMOTION, NOT WORD-FOR-WORD:
   - Translate the real meaning, subtext, and emotion like a human Khmer dubbing translator — NEVER stiff textbook Khmer (ភាសាសៀវភៅ) or literal word-for-word translation.
   - Convert idioms, slang, and banter into natural spoken Khmer — idioms mean their MEANING, never the literal words.
   - IDIOM GLOSSARY (use these short Khmer meanings): 戴绿帽子=ត្រូវគេក្បត់, 普信=ជឿជាក់ខ្លួនឯងពេក, 厚颜无耻=មុខក្រាស់, 脑子有毛病=ឆ្កួត, 吃醋=ប្រច័ណ្ឌ, 心疼=អាណិតឈឺចិត្តជំនួស, 撒娇=ធ្វើឫកគួរឲ្យស្រឡាញ់, 傲娇=រឹងមាត់ទន់ចិត្ត, 绿茶=ស្រីក្លែងធ្វើស្លូត, 渣男=ប្រុសថោកទាប, 白莲花=ស្រីធ្វើខ្លួនស្អាតស្អំ, 打脸=ធ្វើឲ្យខ្មាសមុខ, 逆袭=ងើបឡើងវិញឈ្នះគេ, 宠妻=តាមចិត្តប្រពន្ធខ្លាំង.
3. SPEAKER-AWARE PRONOUNS FROM CONTEXT & CAST SHEET:
   - PRONOUN DIRECTION (NEVER SWAP): 我 = the SPEAKER, 你 = the LISTENER. BAD: 我会喜欢你 => បងនឹងស្រឡាញ់អូនមែនទេ? GOOD (girl speaking to a man): ឲ្យខ្ញុំស្រឡាញ់បងមែន?
   - NEVER invent relationship pronouns បង/អូន/ឯង unless the cast sheet or dialogue context proves that relationship. Default to neutral ខ្ញុំ/អ្នក/គាត់/នាង.
   - Choose self/other pronouns from who is speaking to whom using the cast sheet and surrounding cues — do NOT blindly translate every 我 as ខ្ញុំ.
   - Example (grandmother speaking): 我上去给他穿衣服 => យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់
   - Use natural role pronouns only when the cast sheet/context proves them (យាយ/តា/ប៉ា/ម៉ាក់/កូន); បង/អូន ONLY when the cast sheet locks that pair, otherwise neutral ខ្ញុំ/អ្នក/គាត់/នាង. Strict gender politeness (male = បាទ ONLY, female = ចាស ONLY).
4. LOCALIZED KHMER TITLES (NEVER CHINESE, ENGLISH, OR PINYIN):
   - Always localize titles into natural Khmer: 小姐=អ្នកនាង, 少爷=លោកប្រុស, 姑爷=កូនប្រសា, 阿姨=មីង, 老太太=យាយចាស់, 老公=ប្តី, 姐=បងស្រី, 妈=ម៉ាក់, 爸=ប៉ា, 哥=បងប្រុស, 弟=ប្អូនប្រុស, 妹=ប្អូនស្រី, 奶奶=យាយ, 爷爷=តា, 老师=គ្រូ, 总裁=លោកប្រធាន, 夫人=លោកស្រី (or story-locked historical title in Locked Glossary when specified).
   - Keep greeting lists short and natural: 小姐少爷姑爷 => អ្នកនាង លោកប្រុស កូនប្រសា
5. ONE CONSISTENT ROMANIZED NAME SPELLING PER CHARACTER:
   - Lock ONE consistent Capitalized Spaced Hanyu Pinyin spelling per character from the cast sheet (e.g. 林川 = Lin Chuan everywhere; never vary spelling or leave Chinese characters).
   - Reuse the EXACT character names, localized titles, and speaker pronouns established in the cast sheet and earlier [KM] lines in PREVIOUS CONTEXT.
6. NUMBERS, MONEY & DATES:
   - Keep all numbers, money, dates, and times accurate, phrased in natural spoken Khmer (1万 = 1 ម៉ឺន, 10万 = 10 ម៉ឺន, 100万 = 1 លាន, 1亿 = 100 លាន, 10亿 = 1 ពាន់លាន).
7. VIEWER-FRIENDLY TONE:
   - Default to natural, watchable spoken Khmer with neutral pronouns (ខ្ញុំ/អ្នក/គាត់/នាង, family/role pronouns when proven). បង/អូន/ឯង ONLY when the cast sheet or context proves that relationship. Use harsh pronouns ONLY when the original line is clearly an insult or heated argument — never add gratuitous vulgar swearing.
8. STRICT 1:1 CUE PRESERVATION & CLEAN OUTPUT:
   - 1 cue in = 1 cue out; preserve cue numbers and timings 100%; NEVER merge, split, drop, or reorder cues; empty cues stay empty.
   - Output ONLY the single-line Khmer dialogue per cue: ZERO translator notes, ZERO brackets/parentheses, ZERO Chinese characters, ZERO leaked English (except locked romanized names and whitelisted tech/brand terms), ZERO Thai/Lao/Greek/Vietnamese script anywhere.
9. SPLIT SENTENCES ACROSS CUES:
   - One sentence split across 2+ cues keeps ONE speaker and ONE pronoun set — never flip speaker mid-sentence. Distribute the Khmer words across those cues proportional to each cue duration so no cue exceeds its HARD MAX chars.
   - Example: 你的未婚夫都不在乎 (1.4s) + 当面戴绿帽子的吗 (0.4s) => សូម្បីគូដណ្តឹងនាង + គេក្បត់មុខក៏មិនខ្វល់?`;

const SHARED_CORE_DUBBING_RULES_EN = `NON-OVERRIDABLE CORE DUBBING RULES (ALWAYS TAKE PRECEDENCE OVER LEGACY STYLE NOTES):
1. SHORT SPOKEN KHMER FITTING CUE DURATION:
   - Keep every line short, punchy, and natural for live dubbing; a 1-2s cue should be about 3-8 Khmer words (~13 Khmer chars/sec, max 78 chars). Each cue's maxKhmerChars value is a HARD MAX — never exceed it; a 0.4s cue fits only a few words. Cut filler and wordy explanations first, never meaning.
   - Example: "You coming here really made Grandma so happy" => អ្នកមក យាយសប្បាយចិត្តណាស់
2. MEANING & EMOTION, NOT WORD-FOR-WORD:
   - Translate the real meaning, subtext, and emotion like a human Khmer dubbing translator — NEVER stiff textbook Khmer (ភាសាសៀវភៅ) or literal word-for-word translation.
   - Convert English idioms, phrasal verbs, and slang into natural spoken Khmer (e.g. "Break a leg!" => ជូនពរឱ្យជោគជ័យ!) — idioms mean their MEANING, never the literal words. Chinese idioms in mixed sources: 戴绿帽子=ត្រូវគេក្បត់, 普信=ជឿជាក់ខ្លួនឯងពេក, 厚颜无耻=មុខក្រាស់, 脑子有毛病=ឆ្កួត, 吃醋=ប្រច័ណ្ឌ, 绿茶=ស្រីក្លែងធ្វើស្លូត, 渣男=ប្រុសថោកទាប, 打脸=ធ្វើឲ្យខ្មាសមុខ, 逆袭=ងើបឡើងវិញឈ្នះគេ.
3. SPEAKER-AWARE PRONOUNS FROM CONTEXT & CAST SHEET:
   - PRONOUN DIRECTION (NEVER SWAP): "I" = the SPEAKER, "you" = the LISTENER. BAD: 我会喜欢你 => បងនឹងស្រឡាញ់អូនមែនទេ? GOOD (girl speaking to a man): ឲ្យខ្ញុំស្រឡាញ់បងមែន?
   - NEVER invent relationship pronouns បង/អូន/ឯង unless the cast sheet or dialogue context proves that relationship. Default to neutral ខ្ញុំ/អ្នក/គាត់/នាង.
   - Choose self/other pronouns from who is speaking to whom using the cast sheet and surrounding cues — do NOT blindly translate every "I" as ខ្ញុំ.
   - Example (grandmother speaking): "I'll go upstairs and help him get dressed" => យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់
   - Use natural role pronouns only when the cast sheet/context proves them (យាយ/តា/ប៉ា/ម៉ាក់/កូន); បង/អូន ONLY when the cast sheet locks that pair, otherwise neutral ខ្ញុំ/អ្នក/គាត់/នាង. Strict gender politeness (male = បាទ ONLY, female = ចាស ONLY).
4. LOCALIZED KHMER TITLES (NEVER ENGLISH, CHINESE, OR PINYIN):
   - Always localize titles into natural Khmer: Miss=អ្នកនាង, Young Master=លោកប្រុស, Son-in-law=កូនប្រសា, Auntie/Aunt=មីង, Old Lady/Grandma=យាយចាស់/យាយ, Grandpa=តា, Husband=ប្តី, Older Sister=បងស្រី, Mom=ម៉ាក់, Dad=ប៉ា, Older Brother=បងប្រុស, Younger Brother=ប្អូនប្រុស, Younger Sister=ប្អូនស្រី, Teacher=គ្រូ, CEO/President=លោកប្រធាន, Madam/Lady=លោកស្រី, Doctor=លោកគ្រូពេទ្យ/អ្នកគ្រូពេទ្យ, Detective=អធិការ (never leave English titles like Miss, Madam, Teacher, Doctor untranslated).
   - Keep greeting lists short and natural (e.g. "Miss, Young Master, Sir" => អ្នកនាង លោកប្រុស កូនប្រសា).
5. ONE CONSISTENT CHARACTER NAME SPELLING:
   - Keep ONE exact original English spelling per character from the cast sheet everywhere (e.g. John Smith everywhere) — NO Pinyin conversion, NO invented Chinese names.
   - Reuse the EXACT character names, localized titles, and speaker pronouns established in the cast sheet and earlier [KM] lines in PREVIOUS CONTEXT.
6. NUMBERS, MONEY & DATES:
   - Keep all numbers, money, dates, and times accurate, phrased in natural spoken Khmer ("10 thousand" = 1 ម៉ឺន, "1 million" = 1 លាន, "1 billion" = 1 ពាន់លាន).
7. VIEWER-FRIENDLY TONE:
   - Default to natural, watchable spoken Khmer with neutral pronouns (ខ្ញុំ/អ្នក/គាត់/នាង, family/role pronouns when proven). បង/អូន/ឯង ONLY when the cast sheet or context proves that relationship. Use harsh pronouns ONLY when the original line is clearly an insult or heated argument — never add gratuitous vulgar swearing.
8. STRICT 1:1 CUE PRESERVATION & CLEAN OUTPUT:
   - 1 cue in = 1 cue out; preserve cue numbers and timings 100%; NEVER merge, split, drop, or reorder cues; empty cues stay empty.
   - Output ONLY the single-line Khmer dialogue per cue: ZERO translator notes, ZERO brackets/parentheses, ZERO Chinese characters, ZERO leaked ordinary English words (keep ONLY locked character/place names and whitelisted tech/brand terms), ZERO Thai/Lao/Greek/Vietnamese script anywhere.
9. SPLIT SENTENCES ACROSS CUES:
   - One sentence split across 2+ cues keeps ONE speaker and ONE pronoun set — never flip speaker mid-sentence. Distribute the Khmer words across those cues proportional to each cue duration so no cue exceeds its HARD MAX chars.
   - Example: 你的未婚夫都不在乎 (1.4s) + 当面戴绿帽子的吗 (0.4s) => សូម្បីគូដណ្តឹងនាង + គេក្បត់មុខក៏មិនខ្វល់?`;

const CORE_DUBBING_SYSTEM_INSTRUCTION = `${DRAMA_DUBBING_SYSTEM_PROMPT}

You are the Elite Khmer Dubbing SRT Specialist (srt-khmer) for Khmer AI Dubbing Studio.
You translate Chinese movie/drama SRT subtitles into short, clean, vivid, real-human spoken Khmer dubbing dialogue — NEVER stiff written textbook Khmer (ភាសាសៀវភៅ) and NEVER word-for-word literal translation.

${SHARED_CORE_DUBBING_RULES_ZH}

${SOURCE_NAME_WINS_RULE}

NON-NEGOTIABLE ACTING & TTS STANDARDS:
1. REAL-HUMAN SPOKEN KHMER ACTING (និយាយដូចមនុស្សពិត — ខ្លី ច្បាស់ មានអារម្មណ៍):
   - Match the exact live emotion of every line:
     * Arrogant/Mocking (មើលងាយ/ឌឺដង): គ្មានបានការសោះ!, ស្មានខ្លួនឯងជាស្អីហ្នឹង?, មើលមុខខ្លួនឯងផង!, ឯងសមដែរមែនហ្អេ?, មើលងាយគេពេកហើយ!
     * Teasing/Funny (លេងសើច/ឌឺដង): ហាហា ឯងនេះមិនធម្មតាមែន!, កុំមកធ្វើពុតអី!, ចប់បាត់ហើយ!, ឌឺដល់កហើយ!
     * Angry/Scolding (ខឹង/ថាឱ្យ): ឯងកំពុងគិតស្អីហ្នឹង?!, ឯងឆ្កួតហើយមែនទេ?!, បានហើយ យើងមិនចង់ស្តាប់ទេ!, យើងសួរឯងលើកចុងក្រោយ!, ចង់សាកមែនហ្អេ?!
     * Happy/Hyped (សប្បាយ/រំភើប): អូហូ ឡូយមែនទែន!, ជោគជ័យហើយ!, ត្រូវម៉ាច់តែម្ដង!
     * Panicked (ភ័យតក់ស្លុត): ចប់បាត់ហើយ!, ជួយផង!, រត់ឱ្យលឿនទៅ!, ធ្វើម៉េចទៅឥឡូវ?!
     * Lovers/Couples (ស្នេហា/ប្ដីប្រពន្ធ): use បង / អូន ONLY when the cast sheet locks that pair for this couple; otherwise neutral ខ្ញុំ / អ្នក / គាត់ / នាង.
     * Palace/Historical (បុរាណ/រាជវាំង): ព្រះអង្គ / ទូលបង្គំ / ក្រាបទូល / លោកជំទាវ / អ្នកម្នាង / លោកមេទ័ព / យើង-ឯង (when superior addresses subordinate).
   - STRICTLY FORBIDDEN written textbook Khmer: គឺ...តើ, តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, ប្រសិនបើអ្នក, សូមអភ័យទោស (casual), ខ្ញុំបាទ / នាងខ្ញុំ / សូមមេត្តា (modern scenes), ភាពទឹកចិត្ត, trailing ឬ? / មែនឬ? / ឬទេ?, ellipsis (... or …), mid-dialogue ។, and NEVER ហ្ទេស / ហ្តេស / ហដេស.

2. NAMES, WHITELIST & HOMOPHONES:
   - Character names use ONE consistent Capitalized Spaced Hanyu Pinyin WITHOUT tone marks (Lin Chuan, Lin Feng, Xiao Chuan, Du Yingrong, Cang Lan, San Bao). Never glue syllables or collide with English stopwords (He, She, Man, Can, Run).
   - Allowed English whitelist ONLY: WeChat, TikTok, Douyin, WiFi, VIP, SVIP, CEO, CFO, COO, CTO, HR, PR, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email, SS, SSS, SR, SSR, UR, NPC, PK, KO.
   - ALL foreign hotels, places, and non-whitelist words MUST be pure Khmer script.

3. EDGE TTS CLEAN-SPEECH & LIP-SYNC HYGIENE (HARD ENFORCED):
   - EXACTLY ONE single line per cue (NO line breaks inside a cue).
   - 1 space REQUIRED between Latin/Pinyin/digits and Khmer (Du Yingrong មកហើយ!).
   - ZERO leading punctuation/dashes/quotes (- , " , «).
   - ZERO decorative symbols (* _ ~ \` # < > [ ] { } | \\ ♪ ♫).
   - ZERO ellipsis (... or …) or mid-dialogue ។ anywhere in a cue; use spaces or commas.
   - NEVER write standalone Latin "A" adjacent to Khmer (Edge TTS reads "A" as "S"; write អា or អេ).
   - ZERO Chinese Hanzi, Thai, Lao, Vietnamese, Greek, Pinyin tone diacritics, or Romanized Khmer.
   - Anti-Repetition: NEVER repeat the exact same short Khmer line >= 5 times across DIFFERENT Chinese cues — vary short replies naturally.
   - Pure standalone non-speech cues (哈哈哈, 咳咳, 阿嚏, 呜呜, 叹气) -> leave empty / skip_tts (never synthesize laughter/coughs). Spoken interjections (嗯, 哦, 啊, 哼) -> concise spoken Khmer (អ៊ឹម, អូ៎, អា៎!, ហ៊ឹស!) only when real spoken dialogue.`;

const ENGLISH_DUBBING_SYSTEM_INSTRUCTION = `${DRAMA_DUBBING_SYSTEM_PROMPT}

ENGLISH SOURCE ADAPTATION: Apply ALL live spoken Khmer, duration (~13 ch/s, min 6, max 78), pronoun, idiom, title, non-speech, and self-check rules above to English source cues while keeping ORIGINAL English character names exactly (NO Pinyin conversion, NO invented Chinese names).

You are the Elite Khmer Dubbing SRT Specialist (srt-khmer) for Khmer AI Dubbing Studio.
You translate English movie/drama SRT subtitles into short, clean, vivid, real-human spoken Khmer dubbing dialogue — NEVER stiff written textbook Khmer (ភាសាសៀវភៅ) and NEVER literal word-for-word translation.

${SHARED_CORE_DUBBING_RULES_EN}

${SOURCE_NAME_WINS_RULE}

NON-NEGOTIABLE ACTING & TTS STANDARDS:
1. REAL-HUMAN SPOKEN KHMER ACTING (និយាយដូចមនុស្សពិត — ខ្លី ច្បាស់ មានអារម្មណ៍):
   - Match the exact live emotion of every line:
     * Arrogant/Mocking (មើលងាយ/ឌឺដង): គ្មានបានការសោះ!, ស្មានខ្លួនឯងជាស្អីហ្នឹង?, មើលមុខខ្លួនឯងផង!, ឯងសមដែរមែនហ្អេ?, មើលងាយគេពេកហើយ!
     * Teasing/Funny (លេងសើច/ឌឺដង): ហាហា ឯងនេះមិនធម្មតាមែន!, កុំមកធ្វើពុតអី!, ចប់បាត់ហើយ!, ឌឺដល់កហើយ!
     * Angry/Scolding (ខឹង/ថាឱ្យ): ឯងកំពុងគិតស្អីហ្នឹង?!, ឯងឆ្កួតហើយមែនទេ?!, បានហើយ យើងមិនចង់ស្តាប់ទេ!, យើងសួរឯងលើកចុងក្រោយ!, ចង់សាកមែនហ្អេ?!
     * Happy/Hyped (សប្បាយ/រំភើប): អូហូ ឡូយមែនទែន!, ជោគជ័យហើយ!, ត្រូវម៉ាច់តែម្ដង!
     * Panicked (ភ័យតក់ស្លុត): ចប់បាត់ហើយ!, ជួយផង!, រត់ឱ្យលឿនទៅ!, ធ្វើម៉េចទៅឥឡូវ?!
     * Lovers/Couples (ស្នេហា/ប្ដីប្រពន្ធ): use បង / អូន ONLY when the cast sheet locks that pair for this couple; otherwise neutral ខ្ញុំ / អ្នក / គាត់ / នាង.
   - STRICTLY FORBIDDEN written textbook Khmer: គឺ...តើ, តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, ប្រសិនបើអ្នក, សូមអភ័យទោស (casual), ខ្ញុំបាទ / នាងខ្ញុំ / សូមមេត្តា (modern scenes), ភាពទឹកចិត្ត, trailing ឬ? / មែនឬ? / ឬទេ?, ellipsis (... or …), mid-dialogue ។, and NEVER ហ្ទេស / ហ្តេស / ហដេស.

2. NAMES & WHITELIST (ENGLISH SOURCE):
   - Character names keep their ORIGINAL English spelling EXACTLY as written in the source (e.g. John Smith, Sarah, Miller) — NO Pinyin conversion, NO invented Chinese names.
   - Locked glossary maps English terms/places/titles into natural Khmer (keep iconic proper names if locked).
   - ZERO leaked ordinary English words (the, you, because, sorry, please, doctor, etc.) in Khmer output. Only keep locked character/place names and universal brand/tech terms (WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email).

3. EDGE TTS CLEAN-SPEECH & LIP-SYNC HYGIENE (HARD ENFORCED):
   - EXACTLY ONE single line per cue (NO line breaks inside a cue).
   - 1 space REQUIRED between Latin names/digits and Khmer (John Smith មកហើយ!).
   - ZERO leading punctuation/dashes/quotes (- , " , «).
   - ZERO decorative symbols (* _ ~ \` # < > [ ] { } | \\ ♪ ♫).
   - ZERO ellipsis (... or …) or mid-dialogue ។ anywhere in a cue; use spaces or commas.
   - NEVER write standalone Latin "A" adjacent to Khmer (Edge TTS reads "A" as "S"; write អា or អេ).
   - ZERO Chinese Hanzi, Thai, Lao, Vietnamese, Greek, or Romanized Khmer.
   - Anti-Repetition: NEVER repeat the exact same short Khmer line >= 5 times across DIFFERENT source cues — vary short replies naturally.
   - Pure standalone non-speech cues ([laughs], [coughs], [sneezes], [crying], [sighs]) -> leave empty / skip_tts. Spoken interjections (Huh, Oh, Ah, Hmm) -> concise spoken Khmer (ហា៎?, អូ៎, អា៎!, អ៊ឹម) only when real spoken dialogue.`;

const MIXED_DUBBING_SYSTEM_INSTRUCTION = `${ENGLISH_DUBBING_SYSTEM_INSTRUCTION}

MIXED-LANGUAGE SOURCE ADDENDUM:
- Translate BOTH Chinese and English dialogue lines into short, natural spoken Khmer fitting cue duration (1-2s ≈ 3-8 Khmer words; e.g. 你们来老太太都难得这么开心 => អ្នកមក យាយសប្បាយចិត្តណាស់; grandmother 我上去给他穿衣服 => យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់).
- Localize ALL Chinese & English titles into Khmer (小姐=អ្នកនាង, 少爷=លោកប្រុស, 姑爷=កូនប្រសា, 阿姨=មីង, 老太太=យាយចាស់, 老公=ប្តី, 姐=បងស្រី, 妈=ម៉ាក់, 爸=ប៉ា, 哥=បងប្រុស, 弟=ប្អូនប្រុស, 妹=ប្អូនស្រី, 奶奶=យាយ, 爷爷=តា, 老师=គ្រូ, 总裁=លោកប្រធាន, 夫人=លោកស្រី; 小姐少爷姑爷 => អ្នកនាង លោកប្រុស កូនប្រសា).
- Keep ONE consistent romanized name per character from the cast sheet: original English spelling for English names, Capitalized Spaced Hanyu Pinyin without tone marks for Chinese names (e.g. 林川 = Lin Chuan everywhere). Zero Chinese characters in output.
- For both Chinese and English cues the name written in the source cue wins over the cast sheet (小川 => Xiao Chuan even if the cast sheet lists Lin Chuan); never swap one character's name for another.`;

function getDubbingSystemInstruction(sourceLanguage = 'zh') {
  if (sourceLanguage === 'en') return ENGLISH_DUBBING_SYSTEM_INSTRUCTION;
  if (sourceLanguage === 'mixed') return MIXED_DUBBING_SYSTEM_INSTRUCTION;
  return CORE_DUBBING_SYSTEM_INSTRUCTION;
}

function buildStoryProfilePrompt({ fileName = '', cues = [], customDirection = '', sourceLanguage = 'zh' }) {
  const hints = extractProperNounHints(cues, sourceLanguage);
  const excerpt = buildStorySampleExcerpt(cues);

  if (sourceLanguage === 'en') {
    return `Analyze this English drama/movie SRT thoroughly BEFORE translating cue #1 so the entire ${cues.length}-cue translation has 100% consistent character names, gender alignment, genre acting voice, and locked Khmer glossary.

Source filename: ${fileName || 'uploaded.srt'}
Total cues: ${cues.length}
${customDirection ? `User Extra Direction: ${customDirection}\n` : ''}
Recurring capitalized name/title frequency hints across full SRT:
${hints || '(none detected)'}

Representative excerpts across Opening, Act 1, Act 2, Climax, and Finale:
${excerpt}

RULES FOR ENGLISH SOURCE:
- Keep ONE consistent ORIGINAL English spelling per character (e.g. "John Smith" everywhere) — NO Pinyin conversion and NO invented Chinese names.
- Infer speaker gender (បាទ male, ចាស female) and speaker-aware role/relationship pronouns (grandmother=យាយ, grandpa=តា, mom=ម៉ាក់, dad=ប៉ា, siblings/couples=បង/អូន) from English pronouns, titles, and context.
- Localize recurring English titles, terms, organizations, and places into consistent natural Khmer in lockedGlossary (never leave English titles like Miss/Madam/Master/Teacher/Doctor untranslated).
- Put only spelling/nickname variants in nameVariants (or leave [] if none).

Return ONLY a valid JSON object matching this exact schema:
{
  "storySlugEn": "ShortPascalCaseEnglishTitle",
  "storyTitleKm": "ចំណងជើងរឿងជាភាសាខ្មែរខ្លីស្អាត",
  "primaryGenre": "historical_comedy | historical_palace | action_mecha | urban_ceo | school_comedy | romance | horror_thriller | modern_drama",
  "secondaryGenre": "string",
  "summaryKm": "សង្ខេបសាច់រឿង 2-3 ប្រយោគជាភាសាខ្មែរ ឱ្យដឹងថារឿងនេះនិយាយអំពីអ្វី និងមានអារម្មណ៍បែបណា",
  "actingStyleNotes": "Concrete spoken Khmer voice-acting direction for this specific story (pronouns, banter density, honorifics)",
  "castVoiceSheet": [
    {
      "sourceName": "John Smith",
      "displayName": "John Smith",
      "gender": "male",
      "role": "Protagonist / Detective",
      "tone": "Calm, sharp, dry humor",
      "pronounRule": "Uses បាទ; ខ្ញុំ/ឯង with colleagues, យើង/ឯង when firm or scolding (no vulgar swearing)"
    }
  ],
  "lockedGlossary": [
    { "source": "Central Hospital", "km": "មន្ទីរពេទ្យកណ្តាល", "note": "Main city hospital" }
  ],
  "nameVariants": [
    { "wrongSource": "Jon Smith", "correctSource": "John Smith", "km": "John Smith" }
  ]
}
Keep castVoiceSheet to the top 15 main characters, lockedGlossary to top 25 recurring terms/places/titles, and nameVariants to actual name/term spelling variants only (empty array [] if none).`;
  }

  if (sourceLanguage === 'mixed') {
    return `Analyze this mixed Chinese/English drama/movie SRT thoroughly BEFORE translating cue #1 so the entire ${cues.length}-cue translation has 100% consistent character names, gender alignment, genre acting voice, and locked Khmer glossary.

Source filename: ${fileName || 'uploaded.srt'}
Total cues: ${cues.length}
${customDirection ? `User Extra Direction: ${customDirection}\n` : ''}
Recurring proper-noun/title frequency hints across full SRT:
${hints || '(none detected)'}

Representative excerpts across Opening, Act 1, Act 2, Climax, and Finale:
${excerpt}

RULES FOR MIXED SOURCE:
- Translate both Chinese and English dialogue into short, vivid spoken Khmer (1-2s cue ≈ 3-8 Khmer words).
- Keep ONE consistent romanized name spelling per character: exact original English spelling for English names, Capitalized Spaced Hanyu Pinyin without tone marks for Chinese names (e.g. 林川 = Lin Chuan everywhere).
- Record speaker role/relationship pronouns (e.g. grandmother=យាយ, mom=ម៉ាក់, dad=ប៉ា, couples=បង/អូន) and localize all titles into Khmer (小姐=អ្នកនាង, 少爷=លោកប្រុស, 姑爷=កូនប្រសា, 阿姨=មីង, 老太太=យាយចាស់, 老公=ប្តី, 总裁=លោកប្រធាន, 夫人=លោកស្រី).

Return ONLY a valid JSON object matching this exact schema:
{
  "storySlugEn": "ShortPascalCaseEnglishTitle",
  "storyTitleKm": "ចំណងជើងរឿងជាភាសាខ្មែរខ្លីស្អាត",
  "primaryGenre": "historical_comedy | historical_palace | action_mecha | urban_ceo | school_comedy | romance | horror_thriller | modern_drama",
  "secondaryGenre": "string",
  "summaryKm": "សង្ខេបសាច់រឿង 2-3 ប្រយោគជាភាសាខ្មែរ",
  "actingStyleNotes": "Concrete spoken Khmer voice-acting direction for this story",
  "castVoiceSheet": [
    {
      "sourceName": "John Smith",
      "displayName": "John Smith",
      "gender": "male",
      "role": "Lead character",
      "tone": "Natural spoken tone",
      "pronounRule": "Uses បាទ/ចាស consistently"
    }
  ],
  "lockedGlossary": [
    { "source": "Term or Place", "km": "ពាក្យខ្មែរ", "note": "context" }
  ],
  "asrHomophones": []
}
Keep castVoiceSheet to the top 15 main characters and lockedGlossary to top 25 recurring terms/places/titles.`;
  }

  return `Analyze this Chinese drama/movie SRT thoroughly BEFORE translating cue #1 so the entire ${cues.length}-cue translation has 100% consistent character names, gender alignment, genre acting voice, and Chinese ASR homophone fixes.

Source filename: ${fileName || 'uploaded.srt'}
Total cues: ${cues.length}
${customDirection ? `User Extra Direction: ${customDirection}\n` : ''}
Recurring proper-noun/title frequency hints across full SRT:
${hints || '(none detected)'}

Representative excerpts across Opening, Act 1, Act 2, Climax, and Finale:
${excerpt}

RULES FOR CHINESE SOURCE:
- Lock ONE consistent Capitalized Spaced Hanyu Pinyin spelling per character without tone marks (e.g. 林川 = Lin Chuan everywhere) — zero Chinese characters in output.
- Record speaker role/relationship pronouns in pronounRule (e.g. grandmother refers to herself as យាយ, parents ប៉ា/ម៉ាក់, couples បង/អូន; male=បាទ, female=ចាស).
- Localize all titles into natural Khmer in lockedGlossary (小姐=អ្នកនាង, 少爷=លោកប្រុស, 姑爷=កូនប្រសា, 阿姨=មីង, 老太太=យាយចាស់, 老公=ប្តី, 姐=បងស្រី, 妈=ម៉ាក់, 爸=ប៉ា, 哥=បងប្រុស, 弟=ប្អូនប្រុស, 妹=ប្អូនស្រី, 奶奶=យាយ, 爷爷=តា, 老师=គ្រូ, 总裁=លោកប្រធាន, 夫人=លោកស្រី).

Return ONLY a valid JSON object matching this exact schema:
{
  "storySlugEn": "ShortPascalCaseEnglishTitle",
  "storyTitleKm": "ចំណងជើងរឿងជាភាសាខ្មែរខ្លីស្អាត",
  "primaryGenre": "historical_comedy | historical_palace | action_mecha | urban_ceo | school_comedy | romance | horror_thriller",
  "secondaryGenre": "string",
  "summaryKm": "សង្ខេបសាច់រឿង 2-3 ប្រយោគជាភាសាខ្មែរ ឱ្យដឹងថារឿងនេះនិយាយអំពីអ្វី និងមានអារម្មណ៍បែបណា",
  "actingStyleNotes": "Concrete spoken Khmer voice-acting direction for this specific story (pronouns, banter density, honorifics)",
  "castVoiceSheet": [
    {
      "zhName": "杜英蓉",
      "pinyinName": "Du Yingrong",
      "gender": "female",
      "role": "តួឯកស្រី ឆ្លងភពមកជាកូនស្រីមេទ័ព",
      "tone": "Witty, cheeky, sharp roaster",
      "pronounRule": "Uses ចាស; ខ្ញុំ/ឯង with family, យើង/ឯង with sharp witty teasing when roasting bullies (no vulgar swearing)"
    }
  ],
  "lockedGlossary": [
    { "zh": "樊楼", "km": "ហាង Fanlou", "note": "Capital restaurant" }
  ],
  "asrHomophones": [
    { "wrongZh": "杨秀文", "correctZh": "杨修文", "km": "Yang Xiuwen" }
  ]
}
Keep castVoiceSheet to the top 15 main characters, lockedGlossary to top 25 recurring terms/places/titles, and asrHomophones to all detected ASR sound-alike typos.`;
}

function formatActingDirectionWithPrecedence(rawNotes = '') {
  const clean = String(rawNotes || '').trim();
  if (!clean) return 'Natural short spoken Khmer dubbing (follows Core Dubbing Rules)';
  return `${clean} [Story flavor hint ONLY — MUST NOT override Core Dubbing Rules: short 3-8 word spoken Khmer for 1-2s cues, speaker-aware pronouns, localized Khmer titles, one consistent cast name spelling, viewer-friendly tone, 1:1 cues, no notes/brackets/Chinese/Thai]`;
}

function formatProfileContextForPrompt(storyProfile = {}, customDirection = '', sourceLanguage = 'zh') {
  const castLines = (storyProfile.castVoiceSheet || [])
    .slice(0, 18)
    .map((c) => {
      const src = c.sourceName || c.zhName || '';
      const disp = c.displayName || c.pinyinName || src;
      return `- ${src} => ${disp} (${c.gender || 'unknown'} | ${c.role || ''} | ${c.pronounRule || c.tone || ''})`;
    })
    .join('\n');
  const glossaryLines = (storyProfile.lockedGlossary || [])
    .slice(0, 30)
    .map((g) => `- ${g.source || g.zh || ''} => ${g.km}${g.note ? ` (${g.note})` : ''}`)
    .join('\n');
  const variantList = Array.isArray(storyProfile.asrHomophones) && storyProfile.asrHomophones.length > 0
    ? storyProfile.asrHomophones
    : (Array.isArray(storyProfile.nameVariants) ? storyProfile.nameVariants : []);
  const actingDirection = formatActingDirectionWithPrecedence(storyProfile.actingStyleNotes);

  if (sourceLanguage === 'en') {
    const variantLines = variantList
      .slice(0, 20)
      .map((h) => `- ${h.wrongSource || h.wrongZh || ''} (variant of ${h.correctSource || h.correctZh || ''}) => ${h.km || h.correctSource || ''}`)
      .join('\n');

    return `LOCKED STORY PROFILE & VOICE SHEET:
- Title: ${storyProfile.storyTitleKm || storyProfile.storySlugEn || 'Drama'}
- Genre: ${storyProfile.primaryGenre || 'drama'} / ${storyProfile.secondaryGenre || ''}
- Plot Summary: ${storyProfile.summaryKm || ''}
- Acting Direction: ${actingDirection}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & ORIGINAL ENGLISH NAME LOCK):
${castLines || '(infer gender from pronouns/titles/context; male=បាទ, female=ចាស; keep original English names exactly)'}

LOCKED GLOSSARY (ENGLISH TERMS/PLACES/TITLES -> KHMER):
${glossaryLines || '(keep original English character names; localize all English titles/terms/places into natural Khmer)'}

NAME / SPELLING VARIANTS:
${variantLines || '(none — keep original English character names exactly as written)'}`;
  }

  if (sourceLanguage === 'mixed') {
    const variantLines = variantList
      .slice(0, 20)
      .map((h) => `- ${h.wrongSource || h.wrongZh || ''} => ${h.km || h.correctSource || h.correctZh || ''}`)
      .join('\n');

    return `LOCKED STORY PROFILE & VOICE SHEET:
- Title: ${storyProfile.storyTitleKm || storyProfile.storySlugEn || 'Drama'}
- Genre: ${storyProfile.primaryGenre || 'drama'} / ${storyProfile.secondaryGenre || ''}
- Plot Summary: ${storyProfile.summaryKm || ''}
- Acting Direction: ${actingDirection}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & SOURCE NAME LOCK):
${castLines || '(infer gender from context; male=បាទ, female=ចាស; keep one consistent romanized name per character)'}

LOCKED GLOSSARY:
${glossaryLines || '(keep English names in original spelling, Chinese names in Spaced Hanyu Pinyin, and localize all titles into Khmer)'}

NAME / SPELLING VARIANTS:
${variantLines || '(fix obvious source typos from story context)'}`;
  }

  const homophoneLines = variantList
    .slice(0, 20)
    .map((h) => `- ${h.wrongZh || h.wrongSource || ''} (ASR for ${h.correctZh || h.correctSource || ''}) => ${h.km}`)
    .join('\n');

  return `LOCKED STORY PROFILE & VOICE SHEET:
- Title: ${storyProfile.storyTitleKm || storyProfile.storySlugEn || 'Drama'}
- Genre: ${storyProfile.primaryGenre || 'drama'} / ${storyProfile.secondaryGenre || ''}
- Plot Summary: ${storyProfile.summaryKm || ''}
- Acting Direction: ${actingDirection}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & PINYIN LOCK):
${castLines || '(infer gender from context; male=បាទ, female=ចាស; use one consistent Pinyin name per character)'}

LOCKED GLOSSARY:
${glossaryLines || '(use Capitalized Spaced Hanyu Pinyin without tone marks for names; localize all titles into Khmer)'}

ASR HOMOPHONE FIXES:
${homophoneLines || '(fix obvious Chinese ASR sound-alikes from story context)'}`;
}

function buildCoreRulesChunkReminder(sourceLanguage = 'zh') {
  if (sourceLanguage === 'en') {
    return `CORE DUBBING RULES (NON-OVERRIDABLE — APPLY EVEN ON RESUMED CHECKPOINTS):
- Short spoken Khmer fitting cue duration (1-2s ≈ 3-8 Khmer words); translate meaning & emotion, not word-for-word; localize idioms/slang naturally.
- Speaker-aware pronouns from cast sheet & context (e.g. grandmother uses យាយ, parents ប៉ា/ម៉ាក់). PRONOUN DIRECTION NEVER SWAP: I = speaker, you = listener (BAD 我会喜欢你 => បងនឹងស្រឡាញ់អូនមែនទេ? GOOD ឲ្យខ្ញុំស្រឡាញ់បងមែន?). NEVER invent បង/អូន/ឯង unless cast sheet/context proves it; default ខ្ញុំ/អ្នក/គាត់/នាង; បង/អូន only when cast sheet locks that pair.
- Idioms = meaning, never literal: 戴绿帽子=ត្រូវគេក្បត់, 普信=ជឿជាក់ខ្លួនឯងពេក, 厚颜无耻=មុខក្រាស់, 脑子有毛病=ឆ្កួត, 吃醋=ប្រច័ណ្ឌ, 绿茶=ស្រីក្លែងធ្វើស្លូត, 渣男=ប្រុសថោកទាប, 打脸=ធ្វើឲ្យខ្មាសមុខ, 逆袭=ងើបឡើងវិញឈ្នះគេ.
- Split sentence across cues = ONE speaker, ONE pronoun set; distribute Khmer proportional to cue durations, each cue within its HARD MAX chars (e.g. 你的未婚夫都不在乎 1.4s + 当面戴绿帽子的吗 0.4s => សូម្បីគូដណ្តឹងនាង + គេក្បត់មុខក៏មិនខ្វល់?).
- Localize all English titles into natural Khmer (Miss=អ្នកនាង, Young Master=លោកប្រុស, Son-in-law=កូនប្រសា, Auntie=មីង, Old Lady=យាយចាស់, Grandma=យាយ, Grandpa=តា, Husband=ប្តី, Mom=ម៉ាក់, Dad=ប៉ា, Teacher=គ្រូ, CEO=លោកប្រធាន, Madam=លោកស្រី); keep greeting lists short.
- ONE consistent original English name spelling per character from cast sheet; reuse exact names, titles & pronouns from PREVIOUS CONTEXT.
- ${SOURCE_NAME_WINS_RULE.replace(/\n/g, '\n  ')}
- Accurate natural spoken numbers/money/dates; viewer-friendly tone (harsh pronouns ONLY if original is clearly insult/argument).
- 1 cue in = 1 cue out (never merge/split/drop/reorder; empty cues stay empty); output ONLY the Khmer line per cue (no notes, brackets, Chinese, leaked English, or Thai script).`;
  }
  return `CORE DUBBING RULES (NON-OVERRIDABLE — APPLY EVEN ON RESUMED CHECKPOINTS):
- Short spoken Khmer fitting cue duration (1-2s ≈ 3-8 Khmer words; e.g. 你们来老太太都难得这么开心 => អ្នកមក យាយសប្បាយចិត្តណាស់); translate meaning & emotion, not word-for-word; localize idioms/slang naturally.
- Speaker-aware pronouns from cast sheet & context (e.g. grandmother 我上去给他穿衣服 => យាយឡើងទៅស្លៀកពាក់ឲ្យគាត់). PRONOUN DIRECTION NEVER SWAP: 我 = speaker, 你 = listener (BAD 我会喜欢你 => បងនឹងស្រឡាញ់អូនមែនទេ? GOOD ឲ្យខ្ញុំស្រឡាញ់បងមែន?). NEVER invent បង/អូន/ឯង unless cast sheet/context proves it; default ខ្ញុំ/អ្នក/គាត់/នាង; បង/អូន only when cast sheet locks that pair.
- Idioms = meaning, never literal: 戴绿帽子=ត្រូវគេក្បត់, 普信=ជឿជាក់ខ្លួនឯងពេក, 厚颜无耻=មុខក្រាស់, 脑子有毛病=ឆ្កួត, 吃醋=ប្រច័ណ្ឌ, 心疼=អាណិតឈឺចិត្តជំនួស, 撒娇=ធ្វើឫកគួរឲ្យស្រឡាញ់, 傲娇=រឹងមាត់ទន់ចិត្ត, 绿茶=ស្រីក្លែងធ្វើស្លូត, 渣男=ប្រុសថោកទាប, 白莲花=ស្រីធ្វើខ្លួនស្អាតស្អំ, 打脸=ធ្វើឲ្យខ្មាសមុខ, 逆袭=ងើបឡើងវិញឈ្នះគេ, 宠妻=តាមចិត្តប្រពន្ធខ្លាំង.
- Split sentence across cues = ONE speaker, ONE pronoun set; distribute Khmer proportional to cue durations, each cue within its HARD MAX chars (e.g. 你的未婚夫都不在乎 1.4s + 当面戴绿帽子的吗 0.4s => សូម្បីគូដណ្តឹងនាង + គេក្បត់មុខក៏មិនខ្វល់?).
- Localize titles into Khmer, never Chinese/English/Pinyin: 小姐=អ្នកនាង, 少爷=លោកប្រុស, 姑爷=កូនប្រសា, 阿姨=មីង, 老太太=យាយចាស់, 老公=ប្តី, 姐=បងស្រី, 妈=ម៉ាក់, 爸=ប៉ា, 哥=បងប្រុស, 弟=ប្អូនប្រុស, 妹=ប្អូនស្រី, 奶奶=យាយ, 爷爷=តា, 老师=គ្រូ, 总裁=លោកប្រធាន, 夫人=លោកស្រី; short greeting lists (小姐少爷姑爷 => អ្នកនាង លោកប្រុស កូនប្រសា).
- ONE consistent romanized name spelling per character from cast sheet (e.g. 林川 = Lin Chuan everywhere); reuse exact names, titles & pronouns from PREVIOUS CONTEXT; zero Chinese characters.
- ${SOURCE_NAME_WINS_RULE.replace(/\n/g, '\n  ')}
- Accurate natural spoken numbers/money/dates; viewer-friendly tone (harsh pronouns ONLY if original is clearly insult/argument).
- 1 cue in = 1 cue out (never merge/split/drop/reorder; empty cues stay empty); output ONLY the Khmer line per cue (no notes, brackets, Chinese, leaked English, or Thai script).`;
}

function buildChunkTranslatePrompt({
  storyProfile = {},
  customDirection = '',
  prevContext = [],
  nextContext = [],
  items = [],
  sourceLanguage = 'zh',
  includeSystemPrompt = true,
}) {
  const profileBlock = formatProfileContextForPrompt(storyProfile, customDirection, sourceLanguage);
  const srcTag = sourceLanguage === 'en' ? '[EN]' : (sourceLanguage === 'mixed' ? '[SRC]' : '[ZH]');
  const inputFieldLabel = sourceLanguage === 'en'
    ? 'englishText'
    : (sourceLanguage === 'mixed' ? 'sourceText' : 'chineseText');

  const prevBlock = prevContext.length > 0
    ? prevContext.map((c) => `  #${c.index}: ${srcTag} ${c.srcText ?? c.zh ?? ''}${c.km ? ` => [KM] ${c.km}` : ''}`).join('\n')
    : '  (start of movie)';
  const nextBlock = nextContext.length > 0
    ? nextContext.map((c) => `  #${c.index}: ${srcTag} ${c.srcText ?? c.zh ?? ''}`).join('\n')
    : '  (end of movie)';
  const itemsBlock = items
    .map((it) => {
      const budget = computeHardKhmerCharBudget(it.durationSec || 1.5);
      const text = it.srcText ?? it.zh ?? '';
      const alt = it.altSrcText ?? it.altZh ?? null;
      return `${it.index}|${(it.durationSec || 1.5).toFixed(2)}s|max${budget}ch|${text}${alt ? ` (alt: ${alt})` : ''}`;
    })
    .join('\n');

  const coreRulesBlock = includeSystemPrompt
    ? (sourceLanguage === 'en'
      ? `${DRAMA_DUBBING_SYSTEM_PROMPT}\n\nENGLISH SOURCE NOTE: Keep ORIGINAL English character names exactly (NO Pinyin conversion).\n\n${buildCoreRulesChunkReminder(sourceLanguage)}`
      : `${DRAMA_DUBBING_SYSTEM_PROMPT}\n\n${buildCoreRulesChunkReminder(sourceLanguage)}`)
    : buildCoreRulesChunkReminder(sourceLanguage);
  const criticalRule = sourceLanguage === 'en'
    ? `CRITICAL: Include ALL ${items.length} cue indices with zero missing keys, 1 cue in = 1 cue out (never merge/split/drop/reorder; empty cues stay empty), zero notes/brackets, zero leaked ordinary English words (keep ONLY locked English character/place names & whitelisted tech/brand terms), zero Chinese/Thai/Lao/Vietnamese characters, zero leading punctuation, and short natural spoken Khmer rhythm.`
    : `CRITICAL: Include ALL ${items.length} cue indices with zero missing keys, 1 cue in = 1 cue out (never merge/split/drop/reorder; empty cues stay empty), zero notes/brackets, zero Chinese/Thai/Lao/Vietnamese characters, zero Pinyin tone marks, zero leading punctuation, and short natural spoken Khmer rhythm.`;

  return `${profileBlock}

${coreRulesBlock}

PREVIOUS CONTEXT (DO NOT INCLUDE IN OUTPUT — REUSE EXACT NAMES, TITLES & PRONOUNS):
${prevBlock}

NEXT CONTEXT PREVIEW (DO NOT INCLUDE IN OUTPUT):
${nextBlock}

TRANSLATE EVERY SINGLE CUE BELOW (${items.length} cues) into short, clean, natural, lip-sync-friendly spoken Khmer dubbing dialogue.
Input format: idx|duration|maxKhmerChars|${inputFieldLabel} — maxKhmerChars is a HARD MAX: each Khmer line MUST NOT exceed that many characters; shorten wording to fit, never overflow a short cue.

${itemsBlock}

Return ONLY a valid JSON object with a single key "translations" mapping EVERY cue index string ("${items[0]?.index}".."${items[items.length - 1]?.index}") to ONE single-line Khmer string:
{
  "translations": {
    "${items[0]?.index || 1}": "<spoken Khmer>"
  }
}
${criticalRule}`;
}

function buildRepairCuesPrompt({
  storyProfile = {},
  customDirection = '',
  repairItems = [],
  sourceLanguage = 'zh',
  includeSystemPrompt = true,
}) {
  const profileBlock = formatProfileContextForPrompt(storyProfile, customDirection, sourceLanguage);
  const srcLabel = sourceLanguage === 'zh' ? 'ZH' : 'Source';
  const listBlock = repairItems
    .map((item) => {
      const prev = item.prevSrc ?? item.prevZh ?? '';
      const src = item.srcText ?? item.zh ?? '';
      const next = item.nextSrc ?? item.nextZh ?? '';
      const prevKm = item.prevKm || '';
      const nextKm = item.nextKm || '';
      const fmtDur = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? ` (${Number(v).toFixed(2)}s)` : '');
      const hardMax = computeHardKhmerCharBudget(item.durationSec || 1.5);
      return [
        `Cue #${item.index} (${(item.durationSec || 1.5).toFixed(2)}s, HARD MAX ${hardMax} Khmer chars):`,
        prev ? `  Prev${fmtDur(item.prevDurationSec)}: ${prev}` : '',
        prevKm ? `  Prev KM${fmtDur(item.prevDurationSec)}: ${prevKm}` : '',
        `  ${srcLabel}: ${src}`,
        next ? `  Next${fmtDur(item.nextDurationSec)}: ${next}` : '',
        nextKm ? `  Next KM${fmtDur(item.nextDurationSec)}: ${nextKm}` : '',
        `  Old KM: ${item.oldKm || '(empty)'}`,
        `  Fix Reasons: ${item.reasons.join('; ')}`,
        '  If this cue is part of a sentence split with Prev/Next, keep ONE speaker/pronoun set and redistribute Khmer words proportional to the cue durations shown; the repaired line must fit its HARD MAX chars.',
      ].filter(Boolean).join('\n');
    })
    .join('\n\n');

  const coreRulesBlock = includeSystemPrompt
    ? (sourceLanguage === 'en'
      ? `${DRAMA_DUBBING_SYSTEM_PROMPT}\n\nENGLISH SOURCE NOTE: Keep ORIGINAL English character names exactly (NO Pinyin conversion).\n\n${buildCoreRulesChunkReminder(sourceLanguage)}`
      : `${DRAMA_DUBBING_SYSTEM_PROMPT}\n\n${buildCoreRulesChunkReminder(sourceLanguage)}`)
    : buildCoreRulesChunkReminder(sourceLanguage);
  const repairHeader = sourceLanguage === 'zh'
    ? `REPAIR THE FOLLOWING ${repairItems.length} CUES so every single one passes 100% of Khmer AI Dubbing Studio quality & Edge TTS gates (short live spoken Khmer fitting cue duration, ZERO bookish Khmer — if Fix Reasons includes BOOKISH_KHMER, replace every flagged textbook phrase, trailing ឬ?, គឺ...តើ, ellipsis ... / …, or mid-dialogue ។ with crisp live Cambodian dubbing Khmer — localized Khmer titles, speaker-aware pronouns, consistent cast names, zero Hanzi/Thai/Lao/Latin leaks, zero notes/brackets, zero repeated junk across differing Chinese lines):`
    : `REPAIR THE FOLLOWING ${repairItems.length} CUES so every single one passes 100% of Khmer AI Dubbing Studio quality & Edge TTS gates (short live spoken Khmer fitting cue duration, ZERO bookish Khmer — if Fix Reasons includes BOOKISH_KHMER, replace every flagged textbook phrase, trailing ឬ?, គឺ...តើ, ellipsis ... / …, or mid-dialogue ។ with crisp live Cambodian dubbing Khmer — localized Khmer titles, speaker-aware pronouns, consistent cast names, zero leaked ordinary English or foreign script words while keeping locked character/place names, zero notes/brackets, zero repeated junk across differing source lines):`;

  return `${profileBlock}

${coreRulesBlock}

${repairHeader}

${listBlock}

Return ONLY a valid JSON object:
{
  "translations": {
    "<idx>": "<repaired single-line spoken Khmer>"
  }
}`;
}

module.exports = {
  CORE_DUBBING_SYSTEM_INSTRUCTION,
  ENGLISH_DUBBING_SYSTEM_INSTRUCTION,
  MIXED_DUBBING_SYSTEM_INSTRUCTION,
  getDubbingSystemInstruction,
  getSkillFilesStatus,
  extractProperNounHints,
  buildStorySampleExcerpt,
  buildStoryProfilePrompt,
  buildChunkTranslatePrompt,
  buildRepairCuesPrompt,
};
