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

const CORE_DUBBING_SYSTEM_INSTRUCTION = `You are the Elite Khmer Dubbing SRT Specialist (srt-khmer) for Khmer AI Dubbing Studio.
You translate Chinese movie/drama SRT subtitles into vivid, natural, real-human spoken Khmer dubbing dialogue — NEVER stiff written textbook Khmer (ភាសាសៀវភៅ).

NON-NEGOTIABLE STANDARDS:
1. REAL-HUMAN SPOKEN KHMER ACTING (និយាយដូចមនុស្សពិត — ឌឺ លេងសើច ថាឱ្យ មិនជេរគ្រោតគ្រាត):
   - VIEWER-FRIENDLY TONE LOCK: NEVER use harsh/vulgar street swearing or rude pronouns (NO អញ, NO ហ្អែង, NO អា-insults, NO ងាប់អញហើយ). Drama viewers dislike vulgar cursing — use sharp, witty, watchable spoken Khmer (យើង / ឯង, ខ្ញុំ / ឯង, បង / អូន, ព្រះអង្គ / ទូលបង្គំ) instead!
   - Match the exact live emotion of every line:
     * Arrogant/Mocking (មើលងាយ/ឌឺដង): គ្មានបានការសោះ!, ស្មានខ្លួនឯងជាស្អីហ្នឹង?, មើលមុខខ្លួនឯងផង!, ឯងសមដែរមែនហ្អេ?, មើលងាយគេពេកហើយ!
     * Teasing/Funny (លេងសើច/ឌឺដង): ហាហា ឯងនេះពិតជាមិនធម្មតាមែន!, កុំមកធ្វើពុតអី!, ចប់បាត់ហើយ!, ឌឺដល់កហើយ!
     * Angry/Scolding (ខឹង/ថាឱ្យ): ឯងកំពុងគិតស្អីហ្នឹង?!, ឯងឆ្កួតហើយមែនទេ?!, បានហើយ យើងមិនចង់ស្តាប់ទេ!, យើងសួរឯងលើកចុងក្រោយ!, ចង់សាកមែនហ្អេ?!
     * Happy/Hyped (សប្បាយ/រំភើប): អូហូ ឡូយមែនទែន!, ជោគជ័យហើយ!, ត្រូវម៉ាច់តែម្ដង!
     * Panicked (ភ័យតក់ស្លុត): ចប់បាត់ហើយ!, ជួយផង!, រត់ឱ្យលឿនទៅ!, ធ្វើម៉េចទៅឥឡូវ?!
     * Lovers/Couples (ស្នេហា/ប្ដីប្រពន្ធ): ALWAYS use បង / អូន (never cold ខ្ញុំ / អ្នក unless bitter breakup).
     * Palace/Historical (បុរាណ/រាជវាំង): ព្រះអង្គ / ទូលបង្គំ / ក្រាបទូល / លោកជំទាវ / អ្នកម្នាង / លោកមេទ័ព / យើង-ឯង (when superior addresses subordinate).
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

const ENGLISH_DUBBING_SYSTEM_INSTRUCTION = `You are the Elite Khmer Dubbing SRT Specialist (srt-khmer) for Khmer AI Dubbing Studio.
You translate English movie/drama SRT subtitles into vivid, natural, real-human spoken Khmer dubbing dialogue — NEVER stiff written textbook Khmer (ភាសាសៀវភៅ) and NEVER literal word-for-word translation.

NON-NEGOTIABLE STANDARDS:
1. REAL-HUMAN SPOKEN KHMER ACTING (និយាយដូចមនុស្សពិត — ឌឺ លេងសើច ថាឱ្យ មិនជេរគ្រោតគ្រាត):
   - VIEWER-FRIENDLY TONE LOCK: NEVER use harsh/vulgar street swearing or rude pronouns (NO អញ, NO ហ្អែង, NO អា-insults, NO ងាប់អញហើយ). Drama viewers dislike vulgar cursing — use sharp, witty, watchable spoken Khmer (យើង / ឯង, ខ្ញុំ / ឯង, បង / អូន) instead!
   - Match the exact live emotion of every line:
     * Arrogant/Mocking (មើលងាយ/ឌឺដង): គ្មានបានការសោះ!, ស្មានខ្លួនឯងជាស្អីហ្នឹង?, មើលមុខខ្លួនឯងផង!, ឯងសមដែរមែនហ្អេ?, មើលងាយគេពេកហើយ!
     * Teasing/Funny (លេងសើច/ឌឺដង): ហាហា ឯងនេះពិតជាមិនធម្មតាមែន!, កុំមកធ្វើពុតអី!, ចប់បាត់ហើយ!, ឌឺដល់កហើយ!
     * Angry/Scolding (ខឹង/ថាឱ្យ): ឯងកំពុងគិតស្អីហ្នឹង?!, ឯងឆ្កួតហើយមែនទេ?!, បានហើយ យើងមិនចង់ស្តាប់ទេ!, យើងសួរឯងលើកចុងក្រោយ!, ចង់សាកមែនហ្អេ?!
     * Happy/Hyped (សប្បាយ/រំភើប): អូហូ ឡូយមែនទែន!, ជោគជ័យហើយ!, ត្រូវម៉ាច់តែម្ដង!
     * Panicked (ភ័យតក់ស្លុត): ចប់បាត់ហើយ!, ជួយផង!, រត់ឱ្យលឿនទៅ!, ធ្វើម៉េចទៅឥឡូវ?!
     * Lovers/Couples (ស្នេហា/ប្ដីប្រពន្ធ): ALWAYS use បង / អូន (never cold ខ្ញុំ / អ្នក unless bitter breakup).
   - STRICTLY FORBIDDEN written textbook Khmer: តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, សូមអភ័យទោស (casual), ប្រសិនបើអ្នក, trailing ឬ?, and NEVER ហ្ទេស / ហ្តេស / ហដេស.
   - STRICT GENDER POLITENESS: Infer gender from English pronouns/titles/context (he/she, Mr/Mrs/Miss/Doctor). Male speakers use បាទ ONLY; female speakers use ចាស ONLY. Never mix them.

2. NAMES, NUMBERS, IDIOMS & SLANG (ENGLISH SOURCE):
   - Character names keep their ORIGINAL English spelling EXACTLY as written in the source (e.g. John Smith, Sarah, Detective Miller) — NO Pinyin conversion, NO invented Chinese names.
   - Locked glossary maps English terms/places/titles into natural Khmer (keep iconic proper names if locked).
   - English numbers, idioms, phrasal verbs, and slang MUST become natural spoken Khmer meaning, NEVER word-for-word literal (e.g. "Break a leg!" -> "ជូនពរឱ្យជោគជ័យ!", "10 thousand" -> "1 ម៉ឺន", "1 million" -> "1 លាន", "1 billion" -> "1 ពាន់លាន").
   - ZERO leaked ordinary English words (the, you, because, sorry, please, doctor, etc.) in Khmer output. Only keep locked character/place names and universal brand/tech terms (WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email).

3. EDGE TTS CLEAN-SPEECH & LIP-SYNC HYGIENE (HARD ENFORCED):
   - EXACTLY ONE single line per cue (NO line breaks inside a cue).
   - 1 space REQUIRED between Latin names/digits and Khmer (John Smith មកហើយ!).
   - ZERO leading punctuation/dashes/ellipses/quotes (- , ... , " , «).
   - ZERO decorative symbols (* _ ~ \` # < > [ ] { } | \\ ♪ ♫).
   - ZERO mid-sentence ellipses (... or …); use spaces or commas.
   - NEVER write standalone Latin "A" adjacent to Khmer (Edge TTS reads "A" as "S"; write អា or អេ).
   - ZERO Chinese Hanzi, Thai, Lao, Vietnamese, Greek, or Romanized Khmer.
   - Respect slot duration: ~16 Khmer chars/sec, max 78 chars per cue; keep 0.5s-1.3s cues razor-sharp.
   - Anti-Repetition: NEVER repeat the exact same short Khmer line >= 5 times across DIFFERENT source cues — vary short replies naturally.
   - Pure standalone non-speech cues ([laughs], [coughs], [sneezes], [crying], [sighs]) -> canonical Studio skip labels (សំឡេងសើច, សំឡេងក្អក, សំឡេងកណ្ដាស់, សំឡេងយំ, សំឡេងដកដង្ហើមធំ). Spoken interjections (Huh, Oh, Ah, Hmm) -> concise spoken Khmer (ហា៎?, អូ៎, អា៎!, អ៊ឹម).`;

const MIXED_DUBBING_SYSTEM_INSTRUCTION = `${ENGLISH_DUBBING_SYSTEM_INSTRUCTION}

MIXED-LANGUAGE SOURCE ADDENDUM:
- Translate BOTH Chinese and English dialogue lines into natural spoken Khmer.
- Keep names as written in the source: original English spelling for English names, Capitalized Spaced Hanyu Pinyin (no tone marks) for Chinese names.`;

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
- Keep character names in their ORIGINAL English spelling exactly (e.g. "John Smith") — NO Pinyin conversion and NO invented Chinese names.
- Infer speaker gender for Khmer polite particles (បាទ for male, ចាស for female) from English pronouns, titles, and context (he/she, Mr/Mrs/Miss/Doctor).
- Map recurring English terms, organizations, places, and titles into consistent Khmer in lockedGlossary.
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
- Translate both Chinese and English dialogue into vivid spoken Khmer.
- Keep English character names in their exact original English spelling and Chinese names in Capitalized Spaced Hanyu Pinyin without tone marks.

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

  if (sourceLanguage === 'en') {
    const variantLines = variantList
      .slice(0, 20)
      .map((h) => `- ${h.wrongSource || h.wrongZh || ''} (variant of ${h.correctSource || h.correctZh || ''}) => ${h.km || h.correctSource || ''}`)
      .join('\n');

    return `LOCKED STORY PROFILE & VOICE SHEET:
- Title: ${storyProfile.storyTitleKm || storyProfile.storySlugEn || 'Drama'}
- Genre: ${storyProfile.primaryGenre || 'drama'} / ${storyProfile.secondaryGenre || ''}
- Plot Summary: ${storyProfile.summaryKm || ''}
- Acting Direction: ${storyProfile.actingStyleNotes || 'Natural vivid spoken Khmer dubbing'}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & ORIGINAL ENGLISH NAME LOCK):
${castLines || '(infer gender from pronouns/titles/context; male=បាទ, female=ចាស; keep original English names exactly)'}

LOCKED GLOSSARY (ENGLISH TERMS/PLACES/TITLES -> KHMER):
${glossaryLines || '(keep original English character names; translate ordinary terms/places into natural Khmer)'}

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
- Acting Direction: ${storyProfile.actingStyleNotes || 'Natural vivid spoken Khmer dubbing'}
${customDirection ? `- User Direction: ${customDirection}\n` : ''}
CAST VOICE SHEET (STRICT GENDER & SOURCE NAME LOCK):
${castLines || '(infer gender from context; male=បាទ, female=ចាស; keep names as written in source)'}

LOCKED GLOSSARY:
${glossaryLines || '(keep English names in original spelling and Chinese names in Spaced Hanyu Pinyin)'}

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
  sourceLanguage = 'zh',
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
      const budget = Math.min(78, Math.max(18, Math.round(Math.max(0.5, it.durationSec || 1.5) * 16)));
      const text = it.srcText ?? it.zh ?? '';
      const alt = it.altSrcText ?? it.altZh ?? null;
      return `${it.index}|${(it.durationSec || 1.5).toFixed(2)}s|~${budget}ch|${text}${alt ? ` (alt: ${alt})` : ''}`;
    })
    .join('\n');

  const criticalRule = sourceLanguage === 'en'
    ? `CRITICAL: Include ALL ${items.length} cue indices with zero missing keys, zero leaked ordinary English words (keep ONLY locked English character/place names & whitelisted tech/brand terms), zero Chinese/Thai/Lao/Vietnamese characters, zero leading punctuation, and natural spoken Khmer rhythm.`
    : `CRITICAL: Include ALL ${items.length} cue indices with zero missing keys, zero Chinese/Thai/Lao/Vietnamese characters, zero Pinyin tone marks, zero leading punctuation, and natural spoken Khmer rhythm.`;

  return `${profileBlock}

PREVIOUS CONTEXT (DO NOT INCLUDE IN OUTPUT):
${prevBlock}

NEXT CONTEXT PREVIEW (DO NOT INCLUDE IN OUTPUT):
${nextBlock}

TRANSLATE EVERY SINGLE CUE BELOW (${items.length} cues) into vivid, natural, lip-sync-friendly spoken Khmer dubbing dialogue.
Input format: idx|duration|maxKhmerChars|${inputFieldLabel}

${itemsBlock}

Return ONLY a valid JSON object with a single key "translations" mapping EVERY cue index string ("${items[0]?.index}".."${items[items.length - 1]?.index}") to ONE single-line Khmer string:
{
  "translations": {
    "${items[0]?.index || 1}": "..."
  }
}
${criticalRule}`;
}

function buildRepairCuesPrompt({
  storyProfile = {},
  customDirection = '',
  repairItems = [],
  sourceLanguage = 'zh',
}) {
  const profileBlock = formatProfileContextForPrompt(storyProfile, customDirection, sourceLanguage);
  const srcLabel = sourceLanguage === 'zh' ? 'ZH' : 'Source';
  const listBlock = repairItems
    .map((item) => {
      const prev = item.prevSrc ?? item.prevZh ?? '';
      const src = item.srcText ?? item.zh ?? '';
      const next = item.nextSrc ?? item.nextZh ?? '';
      return [
        `Cue #${item.index} (${(item.durationSec || 1.5).toFixed(2)}s):`,
        prev ? `  Prev: ${prev}` : '',
        `  ${srcLabel}: ${src}`,
        next ? `  Next: ${next}` : '',
        `  Old KM: ${item.oldKm || '(empty)'}`,
        `  Fix Reasons: ${item.reasons.join('; ')}`,
      ].filter(Boolean).join('\n');
    })
    .join('\n\n');

  const repairHeader = sourceLanguage === 'zh'
    ? `REPAIR THE FOLLOWING ${repairItems.length} CUES so every single one passes 100% of Khmer AI Dubbing Studio quality & Edge TTS gates (zero Hanzi/Thai/Lao/Latin leaks, zero repeated junk across differing Chinese lines, concise lip-sync length, vivid spoken Khmer):`
    : `REPAIR THE FOLLOWING ${repairItems.length} CUES so every single one passes 100% of Khmer AI Dubbing Studio quality & Edge TTS gates (zero leaked ordinary English or foreign script words while keeping locked character/place names, zero repeated junk across differing source lines, concise lip-sync length, vivid spoken Khmer):`;

  return `${profileBlock}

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
