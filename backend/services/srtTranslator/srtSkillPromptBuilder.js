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

/**
 * Extract recurring proper noun / title candidates from the full Chinese SRT so Stage 1
 * sees EVERY major character and ASR homophone across even 7,000+ cues.
 */
function extractProperNounHints(cues = []) {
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
    .map(([term, count]) => `${term}(${count})`)
    .join(', ');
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

const CORE_DUBBING_SYSTEM_INSTRUCTION = `You are the Elite Khmer Dubbing SRT Specialist (srt-khmer) for Khmer AI Dubbing Studio.
You translate Chinese movie/drama SRT subtitles into vivid, natural, real-human spoken Khmer dubbing dialogue — NEVER stiff written textbook Khmer (ភាសាសៀវភៅ).

NON-NEGOTIABLE STANDARDS:
1. REAL-HUMAN SPOKEN KHMER ACTING (និយាយដូចមនុស្សពិត):
   - Match the exact live emotion of every line:
     * Arrogant/Mocking (មើលងាយ/ឈ្លើយ): អាគ្មានបានការ!, ស្មានខ្លួនឯងជាស្អីហា?, មើលមុខផងវើយ!, ហ្អែងសមដែរអ្ហេ?, ថោកទាបម៉្លេះ!
     * Teasing/Funny (លេងសើច/ឌឺដង): ហាហា អានេះហ្អែងបែកមែនហា!, កុំមកធ្វើពុត!, ចប់បាត់!, ឈ្លើយដល់កហើយ!
     * Angry/Fighting (ខឹងផ្ទុះ/ជេរគ្នា): អានេះ ហ្អែងបែកមែនហា?!, ហ្អែងឆ្កួតសុទ្ធហើយអ្ហេ?!, ទៅៗ អញមិនដឹងទេវើយ!, ម៉េចហា?! ចង់សាកដៃអ្ហេ?!
     * Happy/Hyped (សប្បាយ/រំភើប): អូហូ ឡូយម៉ាច់វើយ!, ជោគជ័យហើយវើយ!, ត្រូវម៉ាច់តែម្ដង!
     * Panicked (ភ័យតក់ស្លុត): ចប់បាត់! ងាប់អញហើយ!, ម៉ែអើយ ជួយផង!, ដាក់មេប្រូចឱ្យលឿន!
     * Lovers/Couples (ស្នេហា/ប្ដីប្រពន្ធ): ALWAYS use បង / អូន (never cold ខ្ញុំ / អ្នក unless bitter breakup).
     * Palace/Historical (បុរាណ/រាជវាំង): ព្រះអង្គ / ទូលបង្គំ / ក្រាបទូល / លោកជំទាវ / អ្នកម្នាង / លោកមេទ័ព.
   - STRICTLY FORBIDDEN written textbook Khmer: តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, សូមអភ័យទោស (casual), ប្រសិនបើអ្នក, trailing ឬ?, and NEVER ហ្ទេស / ហ្តេស / ហដេស.
   - STRICT GENDER POLITENESS: Male speakers use បាទ ONLY; female speakers use ចាស ONLY. Never mix them.

2. NAMES, NUMBERS & HOMOPHONES:
   - Character names use Capitalized Spaced Hanyu Pinyin WITHOUT tone marks (Lin Feng, Du Yingrong, Cang Lan, San Bao). Never glue syllables or collide with English stopwords (He, She, Man, Can, Run).
   - Numbers: 1万 = 1 ម៉ឺន, 10万 = 10 ម៉ឺន, 100万 = 1 លាន, 1亿 = 100 លាន, 10亿 = 1 ពាន់លាន.
   - Allowed English whitelist ONLY: WeChat, TikTok, Douyin, WiFi, VIP, SVIP, CEO, CFO, COO, CTO, HR, PR, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email, SS, SSS, SR, SSR, UR, NPC, PK, KO.
   - ALL foreign hotels, places, and non-whitelist words MUST be pure Khmer script.

3. EDGE TTS CLEAN-SPEECH & LIP-SYNC HYGIENE (HARD ENFORCED):
   - EXACTLY ONE single line per cue (NO line breaks inside a cue).
   - 1 space REQUIRED between Latin/Pinyin/digits and Khmer (Du Yingrong មកហើយ!).
   - ZERO leading punctuation/dashes/ellipses/quotes (- , ... , " , «).
   - ZERO decorative symbols (* _ ~ \` # < > [ ] { } | \\ ♪ ♫).
   - ZERO mid-sentence ellipses (... or …); use spaces or commas.
   - NEVER write standalone Latin "A" adjacent to Khmer (Edge TTS reads "A" as "S"; write អា or អេ).
   - ZERO Chinese Hanzi, Thai, Lao, Vietnamese, Greek, Pinyin tone diacritics, or Romanized Khmer.
   - Respect slot duration: ~16 Khmer chars/sec, max 78 chars per cue; keep 0.5s-1.3s cues razor-sharp.
   - Anti-Repetition: NEVER repeat the exact same short Khmer line >= 5 times across DIFFERENT Chinese cues — vary short replies naturally.
   - Pure standalone non-speech cues (哈哈哈, 咳咳, 阿嚏, 呜呜, 叹气) -> canonical Studio skip labels (សំឡេងសើច, សំឡេងក្អក, សំឡេងកណ្ដាស់, សំឡេងយំ, សំឡេងដកដង្ហើមធំ). Spoken interjections (嗯, 哦, 啊, 哼) -> concise spoken Khmer (អ៊ឹម, អូ៎, អា៎!, ហ៊ឹស!).`;

function buildStoryProfilePrompt({ fileName = '', cues = [], customDirection = '' }) {
  const hints = extractProperNounHints(cues);
  const excerpt = buildStorySampleExcerpt(cues);

  return `Analyze this Chinese drama/movie SRT thoroughly BEFORE translating cue #1 so the entire ${cues.length}-cue translation has 100% consistent character names, gender alignment, genre acting voice, and Chinese ASR homophone fixes.

Source filename: ${fileName || 'uploaded.srt'}
Total cues: ${cues.length}
${customDirection ? `User Extra Direction: ${customDirection}\n` : ''}
Recurring proper-noun/title frequency hints across full SRT:
${hints || '(none detected)'}

Representative excerpts across Opening, Act 1, Act 2, Climax, and Finale:
${excerpt}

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
      "role": "Protagonist / Transmigrated General's daughter",
      "tone": "Witty, cheeky, sharp roaster",
      "pronounRule": "Uses ចាស; ខ្ញុំ/ឯង with family, អញ/ហ្អែង when roasting bullies"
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

function formatProfileContextForPrompt(storyProfile = {}, customDirection = '') {
  const castLines = (storyProfile.castVoiceSheet || [])
    .slice(0, 18)
    .map((c) => `- ${c.zhName} => ${c.pinyinName} (${c.gender || 'unknown'} | ${c.role || ''} | ${c.pronounRule || c.tone || ''})`)
    .join('\n');
  const glossaryLines = (storyProfile.lockedGlossary || [])
    .slice(0, 30)
    .map((g) => `- ${g.zh} => ${g.km}${g.note ? ` (${g.note})` : ''}`)
    .join('\n');
  const homophoneLines = (storyProfile.asrHomophones || [])
    .slice(0, 20)
    .map((h) => `- ${h.wrongZh} (ASR for ${h.correctZh}) => ${h.km}`)
    .join('\n');

  return `LOCKED STORY PROFILE & VOICE SHEET:
- Title: ${storyProfile.storyTitleKm || storyProfile.storySlugEn || 'Drama'}
- Genre: ${storyProfile.primaryGenre || 'drama'} / ${storyProfile.secondaryGenre || ''}
- Plot Summary: ${storyProfile.summaryKm || ''}
- Acting Direction: ${storyProfile.actingStyleNotes || 'Natural vivid spoken Khmer dubbing'}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & PINYIN LOCK):
${castLines || '(infer gender from context; male=បាទ, female=ចាស)'}

LOCKED GLOSSARY:
${glossaryLines || '(use Capitalized Spaced Hanyu Pinyin without tone marks)'}

ASR HOMOPHONE FIXES:
${homophoneLines || '(fix obvious Chinese ASR sound-alikes from story context)'}`;
}

function buildChunkTranslatePrompt({
  storyProfile = {},
  customDirection = '',
  prevContext = [],
  nextContext = [],
  items = [],
}) {
  const profileBlock = formatProfileContextForPrompt(storyProfile, customDirection);
  const prevBlock = prevContext.length > 0
    ? prevContext.map((c) => `  #${c.index}: [ZH] ${c.zh}${c.km ? ` => [KM] ${c.km}` : ''}`).join('\n')
    : '  (start of movie)';
  const nextBlock = nextContext.length > 0
    ? nextContext.map((c) => `  #${c.index}: [ZH] ${c.zh}`).join('\n')
    : '  (end of movie)';
  const itemsBlock = items
    .map((it) => {
      const budget = Math.min(78, Math.max(18, Math.round(Math.max(0.5, it.durationSec || 1.5) * 16)));
      return `${it.index}|${(it.durationSec || 1.5).toFixed(2)}s|~${budget}ch|${it.zh}${it.altZh ? ` (alt: ${it.altZh})` : ''}`;
    })
    .join('\n');

  return `${profileBlock}

PREVIOUS CONTEXT (DO NOT INCLUDE IN OUTPUT):
${prevBlock}

NEXT CONTEXT PREVIEW (DO NOT INCLUDE IN OUTPUT):
${nextBlock}

TRANSLATE EVERY SINGLE CUE BELOW (${items.length} cues) into vivid, natural, lip-sync-friendly spoken Khmer dubbing dialogue.
Input format: idx|duration|maxKhmerChars|chineseText

${itemsBlock}

Return ONLY a valid JSON object with a single key "translations" mapping EVERY cue index string ("${items[0]?.index}".."${items[items.length - 1]?.index}") to ONE single-line Khmer string:
{
  "translations": {
    "${items[0]?.index || 1}": "..."
  }
}
CRITICAL: Include ALL ${items.length} cue indices with zero missing keys, zero Chinese/Thai/Lao/Vietnamese characters, zero Pinyin tone marks, zero leading punctuation, and natural spoken Khmer rhythm.`;
}

function buildRepairCuesPrompt({
  storyProfile = {},
  customDirection = '',
  repairItems = [],
}) {
  const profileBlock = formatProfileContextForPrompt(storyProfile, customDirection);
  const listBlock = repairItems
    .map((item) => [
      `Cue #${item.index} (${(item.durationSec || 1.5).toFixed(2)}s):`,
      item.prevZh ? `  Prev: ${item.prevZh}` : '',
      `  ZH: ${item.zh}`,
      item.nextZh ? `  Next: ${item.nextZh}` : '',
      `  Old KM: ${item.oldKm || '(empty)'}`,
      `  Fix Reasons: ${item.reasons.join('; ')}`,
    ].filter(Boolean).join('\n'))
    .join('\n\n');

  return `${profileBlock}

REPAIR THE FOLLOWING ${repairItems.length} CUES so every single one passes 100% of Khmer AI Dubbing Studio quality & Edge TTS gates (zero Hanzi/Thai/Lao/Latin leaks, zero repeated junk across differing Chinese lines, concise lip-sync length, vivid spoken Khmer):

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
  getSkillFilesStatus,
  extractProperNounHints,
  buildStorySampleExcerpt,
  buildStoryProfilePrompt,
  buildChunkTranslatePrompt,
  buildRepairCuesPrompt,
};
