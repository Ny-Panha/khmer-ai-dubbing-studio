/**
 * Shared Stored-Segment Quality & Broken-Set Scanner (Backend CommonJS)
 *
 * Classifies segments strictly from STORED segment data:
 *  (a) TEXT-BROKEN:
 *      - Khmer text empty after trim (or punctuation-only with zero speakable chars), OR
 *      - Matches explicit filler list seeded with "សូមរង់ចាំ" + truncations (and "សន្ទនា"), OR
 *      - Same <=40-char Khmer string appears on >= 5 segments of the episode with differing Chinese.
 *  (b) VOICE-BROKEN:
 *      - Segment has REAL (non-text-broken) Khmer text, AND
 *      - Missing audioUrl/audioFile/audioPath, OR ttsStatus/status is failed/error/tts_error/missing,
 *        OR audio file does not exist on disk.
 */

const {
  stripPinyinDiacritics,
  isValidPinyinWord,
  toSpacedAsciiPinyin,
  hasChineseCharacters,
} = require('./pinyinSpeakerUtils');

const EXPLICIT_FILLER_KHMERS = Object.freeze([
  'សូមរង់ចាំ',
  'សូមរង់ចា',
  'សូមរង់',
  'សន្ទនា',
]);

// Universal English Brand / App / Tech / Acronym whitelist allowed inside spoken Khmer dialogue
const ALLOWED_ENGLISH_BRAND_TECH_TERMS = new Set([
  'wechat', 'tiktok', 'douyin', 'wifi', 'wi-fi', 'vip', 'svip',
  'ceo', 'cfo', 'coo', 'cto', 'hr', 'pr', 'app', 'apps',
  'live', 'livestream', 'qr', 'facebook', 'youtube', 'telegram',
  'instagram', 'whatsapp', 'line', 'messenger', 'zoom', 'netflix',
  'google', 'apple', 'iphone', 'ipad', 'macbook', 'android',
  'alipay', 'taobao', 'qq', 'weibo', 'bilibili', 'xiaohongshu',
  'email', 'e-mail', 'sms', 'gps', 'cctv', 'dna', 'icu', 'mri', 'ct',
  'id', 'pin', 'atm', 'usb', 'pdf', 'ai', 'vr', 'ar', '3g', '4g', '5g',
  'ktv', 'tv', 'mv', 'dj', 'mc', 'sim', 'bluetooth',
  'bmw', 'benz', 'mercedes', 'mercedes-benz', 'ferrari', 'porsche', 'audi', 'tesla',
  'rolls-royce', 'land-rover', 'range-rover', 'maybach', 'bentley', 'lamborghini', 'maserati', 'bugatti',
  'lexus', 'toyota', 'honda', 'cadillac', 'volvo', 'jaguar', 'chevrolet', 'nissan', 'mazda', 'subaru', 'hyundai', 'volkswagen', 'byd',
  'xiaomi', 'huawei', 'samsung', 'sony',
  'gucci', 'chanel', 'hermes', 'dior', 'lv', 'prada', 'rolex', 'cartier',
  'burberry', 'versace', 'armani', 'balenciaga', 'fendi', 'tiffany', 'bulgari', 'ysl', 'givenchy', 'valentino',
  'starbucks', 'kfc', 'mcdonalds', 'coca-cola', 'pepsi', 'disney', 'nike', 'adidas',
  'shopee', 'lazada', 'grab', 'uber',
  'b1', 'b2', 'b3', 'f1', 'v1', 'v2', 'ss', 'sss', 'sr', 'ssr', 'ur', 'npc', 'pk', 'ko',
]);

// Multi-word global brand phrases allowed ONLY when tokens appear adjacently
// (so generic single words like "land", "range", "rover", "rolls" remain rejected alone).
const ALLOWED_ENGLISH_BRAND_PHRASES = new Set([
  'land rover',
  'range rover',
  'rolls royce',
  'mercedes benz',
  'aston martin',
  'alfa romeo',
  'louis vuitton',
  'coca cola',
]);

// Common standalone English / Romanized-Khmer words that happen to overlap 1 Pinyin syllable
const STANDALONE_NON_PINYIN_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'she', 'me', 'we',
  'can', 'did', 'has', 'had', 'was', 'yes', 'no', 'man', 'men', 'ran', 'run',
  'die', 'lie', 'tie', 'pie', 'big', 'bit', 'sit', 'hit', 'win', 'sin',
  'bin', 'pen', 'ten', 'hen', 'den', 'ban', 'bat', 'chas',
  'koman', 'soursdey', 'bong', 'oun', 'khnhom', 'tver',
]);

const ENGLISH_BRAND_AND_PINYIN_NAME_RULES = `ENGLISH BRAND/TECH TERMS & HANYU PINYIN CHARACTER NAMES (MANDATORY):
- English Brands & Tech Terms (WHITELIST ONLY): Keep ONLY universal App, Tech, Luxury/Car Brand, and Acronym terms in proper English inside khmerText (e.g., 微信 -> WeChat, 抖音 -> TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email, BMW, Mercedes, Rolls-Royce, Land Rover, Range Rover, Porsche, Ferrari, Gucci). Example: "你加一下我的微信" -> "បន្ថែម WeChat ខ្ញុំផង។".
- Foreign Hotels, Places, Fabrics, Cartoon/Foreign Names & Non-Whitelist Loanwords (PURE KHMER SCRIPT ONLY): Write ALL non-Chinese foreign/Western/Japanese/cartoon/pet character names (e.g., 乌萨奇/Usagi -> អ៊ូសាហ្គី, 汤姆/Tom -> ថម, 杰瑞/Jerry -> ជេរី, 斯帕克/Spike -> ស្ប៉ៃក៍, 杰克/Jack -> ជែក) AND foreign hotel, restaurant, company, clothing, fabric, and social-feed loanwords phonetically or naturally in PURE KHMER SCRIPT — NEVER in English/Latin letters and NEVER split foreign names into fake Pinyin (e.g. NEVER write "Usagi", "U sa gi", "Tom", "Jerry", "Spike", "Colton", "Hilton", "Modal", "Moments"; write 科尔顿大饭店 -> សណ្ឋាគារកូលតុន, 莫代尔 -> ក្រណាត់ម៉ូដាល់, 朋友圈 -> ផុសក្នុង WeChat ឬ ផុសថ្មីៗ).
- Chinese Character Names in Spaced Hanyu Pinyin: Write ALL Chinese character names in capitalized Spaced Hanyu Pinyin (space between surname and given name or reduplicated pet name so TTS pronounces every syllable cleanly: 林峰 -> Lin Feng, 苏梅 -> Su Mei, 章菁菁 -> Zhang Jingjing, 灿灿 -> Can Can; NEVER glue like "Linfeng" or "Cancan"). Translate honorifics/titles into natural Khmer attached to the Pinyin name (e.g., 林总 -> លោកប្រធាន Lin, 林峰哥哥 -> បងប្រុស Lin Feng, 师兄 -> សិស្សច្បង).
- SERIES GLOSSARY PINYIN LOCK: Always keep the EXACT same Pinyin spelling for every character across ALL episodes per SERIES GLOSSARY (never drift e.g. Lin Feng -> Lin Fong).
- STRICT PROHIBITIONS RETAINED: Still strictly FORBID general English sentences, English verbs/slang mixed into Khmer (e.g., 没加 -> អត់ទាន់បានបន្ថែមគ្នាទេ, NEVER write "add", "ok", "check", "save", "share"), non-whitelist foreign/cartoon names or hotel/place/social words (like Usagi, Tom, Jerry, Spike, Colton, Grand, Hilton, Modal, Moments), Chinese characters (\\u4E00-\\u9FFF), Thai/Lao/Greek/Vietnamese script, and Romanized Khmer (e.g. soursdey, Koman, bong, oun) inside khmerText.`;

const EXPRESSIVE_KHMER_DUBBING_RULES = `EXPRESSIVE SOUNDS, INTERJECTIONS & NATURAL DUBBING RULES:
- Understand the original audio emotion, speaker tone, character relationship, and surrounding dialogue before translating.
- Choose EXACTLY ONE final, natural, concise Khmer line per sourceCueId (balancing natural spoken dialogue, lip-sync pacing, and emotional delivery — never output multiple alternatives).
- Translate spoken dialogue and meaningful replies into natural Khmer. For a cue containing ONLY sounds or universal interjections/exclamations anyone understands directly from the original actor's voice (laughter like 哈哈/哈哈哈/呵呵/嘿嘿/嘻嘻, universal exclamations like 哇/哇哦/哦/喔/噢/哈/啊/呀/哎/哎呀/哎呦/唉/嗯/哼/呃/咦/诶/嘘/啧/嘶/wow/ohh/orr/haa/huh, coughs, sneezes, breathing, crying, yawning, groaning, or explicit environmental sound labels), use the local non-speech category (សំឡេងសើច, សំឡេងឧទាន, សំឡេងក្អក, etc.), never phonetic imitation or spoken narration; these cues skip TTS so the original actor's real voice is preserved. Do NOT skip genuine spoken replies or words such as 喂, 是, 好, 行, 嗯好, 哎好, 好啊, 是啊, or mixed cues like 咳咳，我没事 / 哇，好漂亮 / 哈哈哈你真有趣 — for mixed cues, translate the actual spoken dialogue cleanly and preserve negation and every spoken fact.
- Preserve meaningful spoken repetitions, hesitation, and emotional intensity in real dialogue. Do not imitate standalone non-speech effects.
- Use descriptive sound labels only for standalone non-speech or universal interjection cues, never for actual spoken dialogue.
- Context-aware examples:
  * 哈哈 / 哈哈哈 / 呵呵 / 嘿嘿 / 嘻嘻 -> សំឡេងសើច (laughter; skip TTS & keep original voice)
  * 哇 / 哇哦 / 哦 / 喔 / 哈？ / 啊 / 嗯 / 哼 / 呃 / 咦 / 嘘 / 哎呀 / 哎呦 -> សំឡេងឧទាន (universal interjection; skip TTS & keep original voice)
  * 咳咳咳 -> សំឡេងក្អក (non-speech; skip TTS)
  * 喂 / 嗯好 / 哎好 / 好啊 / 是啊 -> translate naturally into spoken Khmer (NEVER skip)
  * 哇，好漂亮 / 哈哈哈你真有趣 -> translate the spoken dialogue naturally into Khmer (NEVER skip)
- Do not leave untranslated general English sentences, Chinese Hanzi, Thai/Lao script, or Romanized Khmer in spoken Khmer dialogue (ONLY whitelisted English Brand/Tech terms like WeChat/TikTok/WiFi/VIP/CEO/App/Live/QR/Facebook/YouTube/Telegram and capitalized Spaced Hanyu Pinyin character names like Lin Feng / Zhang Jingjing are allowed).
- ROMANTIC / COUPLE PRONOUN RULE (សព្វនាមសង្សារ/ប្ដីប្រពន្ធ/មនុស្សស្រឡាញ់គ្នា): When two characters are lovers, dating, engaged, married, or speaking affectionately as a romantic couple in Chinese (我/你), ALWAYS use natural Khmer "បង / អូន" (male ➜ female: self="បង", partner="អូន"; female ➜ male: self="អូន", partner="បង"). NEVER use generic/cold "ខ្ញុំ / អ្នក" between lovers unless the scene is an explicit breakup, cold estrangement, or bitter fight (e.g. female to boyfriend "我哪说什么了你怕啥" ➜ "អូននិយាយអីទៅ? បងខ្លាចស្អីគេ?").
- Preserve strict 1:1 sourceCueId mapping, character identity, and assigned voice; match original cue duration closely.`;

const EXPRESSIVE_CHINESE_VOCALIZATION_REGEX =
  /^(?:[\s啊哦喔噢嗯哈呵呀哇哎咦诶欸哼咳嘘噓嘿嘻嘎呜唉呃唔呐嘛嗨哟呦喂嗷嘶哧咻嗚啧嘖呸]+|[\s呢]{2,})[啊哦喔噢嗯哈呵呀哇哎咦诶欸哼咳嘘噓嘿嘻嘎呜唉呃唔呐嘛嗨哟呦喂嗷嘶哧咻嗚啧嘖呸呢\s!！?？.。…~～、，,\-—]*$/u;
const EXPRESSIVE_LATIN_VOCALIZATION_REGEX =
  /^(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|w+o+w+|wh?o+a+h*|h+u+h+|h+m+p+h+|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|o+r{2,}|o+o+h+|h+a+|s+h{2,}|p+f{2,}t*|t+s+k+|ahem+|a+r+g+h+|o+u+c+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|haha+|hehe+)(?:[\s,!?.…~\-—]+(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|w+o+w+|wh?o+a+h*|h+u+h+|h+m+p+h+|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|o+r{2,}|o+o+h+|h+a+|e+r+|s+h{2,}|p+f{2,}t*|t+s+k+|ahem+|a+r+g+h+|o+u+c+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|haha+|hehe+))*[\s!?.…~\-—]*$|^(?:uh|ah|oh|eh|hm|um)+[\s,!?.…~\-—]+(?:uh|ah|oh|eh|hm|um)+[\s!?.…~\-—]*$/i;
const DESCRIPTIVE_SOUND_LABELS = new Set([
  'សើច',
  'សំឡេងសើច',
  'សំឡេងឧទាន',
  'យំ',
  'សំឡេងយំ',
  'ក្អក',
  'សំឡេងក្អក',
  'ស្រែក',
  'សំឡេងស្រែក',
  'ដកដង្ហើមធំ',
  'ថ្ងូរ',
]);

// Match whole sound-only cues, not substrings of real dialogue.
// Keep the backend/frontend rules in sync (parity covered by regression tests).
const NON_SPEECH_RULES = [
  ['សំឡេងក្អក', /^(?:[嗯呃唔啊哦哎欸诶]*(?:咳+|咳嗽(?:声|聲)?|清嗓(?:子)?(?:声|聲)?|干咳|乾咳|轻咳|輕咳|咳嗽声|咳嗽聲)[嗯呃唔]*(?:咳+)?|cough(?:ing)?|ahem|សំឡេងក្អក)$/iu],
  ['សំឡេងកណ្ដាស់', /^(?:[嗯呃]*(?:打)?[喷噴]嚏(?:声|聲)?|阿嚏+|啊嚏+|sneeze|sneezing|សំឡេងកណ្ដាស់)$/iu],
  ['សំឡេងដកដង្ហើម', /^(?:喘息(?:声|聲)?|喘气声|喘氣聲|呼吸声|呼吸聲|倒吸一口凉气|倒吸一口涼氣|breathing|សំឡេងដកដង្ហើម)$/iu],
  ['សំឡេងសើច', /^(?:哈{2,}|呵{2,}|嘿{2,}|嘻{2,}|嘎{2,}|噗[嗤哧]|噗哈+|笑声|笑聲|大笑声|大笑聲|轻笑声|輕笑聲|laughter|(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|haha+|hehe+|សំឡេងសើច)$/iu],
  ['សំឡេងយំ', /^(?:哭声|哭聲|抽泣(?:声|聲)?|啜泣(?:声|聲)?|呜咽(?:声|聲)?|嗚咽(?:声|聲)?|[呜嗚]{2,}|crying|sobbing|សំឡេងយំ)$/iu],
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气声|嘆氣聲|叹息声|嘆息聲|sighing|សំឡេងដកដង្ហើមធំ)$/iu],
  ['សំឡេងស្រូបសំបោរ', /^(?:吸鼻涕(?:声|聲)?|吸鼻子(?:声|聲)?|抽鼻子(?:声|聲)?|擤鼻涕(?:声|聲)?|sniffing|សំឡេងស្រូបសំបោរ)$/iu],
  ['សំឡេងស្ងាប', /^(?:打哈欠(?:声|聲)?|打呵欠(?:声|聲)?|哈欠声|哈欠聲|yawning|សំឡេងស្ងាប)$/iu],
  ['សំឡេងថ្ងូរ', /^(?:呻吟声|呻吟聲|groaning|សំឡេងថ្ងូរ)$/iu],
  ['សំឡេងពោះរូស', /^(?:(?:咕[噜嚕])+|肚子(?:咕[噜嚕]|叫|响|響)(?:声|聲)?|胃(?:咕[噜嚕]|叫)(?:声|聲)?|stomach\s*(?:growl(?:ing)?|rumbl(?:e|ing))|សំឡេងពោះ(?:រូស|កូរ|រ៉ូស))$/iu],
  ['សំឡេងបរិយាកាស', /^(?:敲门声|敲門聲|门铃声|門鈴聲|电话铃声|電話鈴聲|脚步声|腳步聲|掌声|掌聲|鼓掌声|鼓掌聲|犬吠声|犬吠聲|狗叫声|狗叫聲|雷声|雷聲|雨声|雨聲|风声|風聲|爆炸声|爆炸聲|枪声|槍聲|玻璃碎裂声|玻璃碎裂聲|背景音乐|背景音樂|音效|打嗝(?:声|聲)?|打呼[噜嚕]?(?:声|聲)?|呼[噜嚕](?:声|聲)?|鼾(?:声|聲)|咽口水(?:声|聲)?|吞咽(?:声|聲)?|吞嚥(?:声|聲)?|心跳(?:声|聲)|扑通(?:扑通)?|撲通(?:撲通)?|咔[嚓擦]|哗啦(?:哗啦)?|嘩啦(?:嘩啦)?|叮咚|叮[铃鈴]|哐当|哐當|咣当|嘎吱|吱呀|巴掌(?:声|聲)|耳光(?:声|聲)|马蹄(?:声|聲)|馬蹄(?:声|聲)|水流(?:声|聲)|钟声|鐘聲|铃声|鈴聲|手机响|手機響|砰+|啪+|咚+|唰+|嗖+|咻+|សំឡេងបរិយាកាស)$/iu],
  ['សំឡេងឧទាន', /^(?:[哇哦喔噢嗷哈啊呀哎唉哟呦嗯哼呃咦诶欸唔嘿嘘噓啧嘖嘶呸]+|w+o+w+|wh?o+a+h*|o+h+|o+r{2,}|o+o+h+|h+a+|a+h+|h+u+h+|h+m+|u+h+|u+m+|e+h+|h+m+p+h+|s+h{2,}|t+s+k+|p+f{2,}t*|o+u+c+h+|a+r+g+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|សំឡេងឧទាន)$/iu],
];
const BRACKETED_SOUND_RULES = [
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气|嘆氣|叹息|嘆息)$/u],
  ['សំឡេងដកដង្ហើម', /^(?:喘气|喘氣|深呼吸|呼吸|喘息)$/u],
  ['សំឡេងសើច', /^(?:笑|大笑|轻笑|輕笑|冷笑|苦笑)$/u],
  ['សំឡេងយំ', /^(?:哭|哭泣|哭笑|大哭)$/u],
  ['សំឡេងថ្ងូរ', /^(?:呻吟|痛苦呻吟)$/u],
  ['សំឡេងពោះរូស', /^(?:(?:咕[噜嚕])+|肚子叫|肚子响|肚子響|肚子咕[噜嚕])$/u],
  ['សំឡេងបរិយាកាស', /^(?:敲门|敲門|门铃|門鈴|电话铃响|電話鈴響|鼓掌|狗叫|雷鸣|雷鳴|音乐|音樂|玻璃碎裂|沉默|安静|安靜|打嗝|打呼[噜嚕]?|咽口水|吞咽|吞嚥|心跳)$/u],
];

function getNonSpeechLabel(source = '') {
  const raw = String(source || '').normalize('NFKC').trim();
  if (!raw) return '';
  const bracketed = /^(?:\[.*\]|\(.*\)|【.*】)$/su.test(raw);
  const inner = raw.replace(/[\]】)]\s*[\[【(]/gu, ' ').replace(/[\[\]【】()]/gu, '');
  const compact = value => value.replace(/[\s，。！？、,.!?…~～\-—：:；;]+/gu, '');
  const classify = value => {
    const s = compact(value);
    if (!s) return '';
    const direct = NON_SPEECH_RULES.find(([, re]) => re.test(s))?.[0] ||
      (bracketed ? BRACKETED_SOUND_RULES.find(([, re]) => re.test(s))?.[0] : '') || '';
    if (direct || !bracketed) return direct;
    // SDH labels may name the person making the sound, e.g. [小明的笑聲].
    // Only allow this suffix match inside an explicitly bracketed cue.
    const named = s.match(/^[\p{L}\p{M}\p{N}]{1,12}的(咳嗽声|咳嗽聲|笑声|笑聲|哭声|哭聲|呼吸声|呼吸聲|脚步声|腳步聲|喷嚏声|噴嚏聲)$/u);
    return named ? NON_SPEECH_RULES.find(([, re]) => re.test(named[1]))?.[0] || '' : '';
  };
  // The entire cue must be recognized as a sound. Never skip just because
  // a sentence contains a sound word, e.g. 你怎么咳嗽了 or 咳咳我没事.
  const direct = classify(inner);
  if (direct) return direct;
  const parts = inner.split(/[\s，。！？、,.!?…~～\-—：:；;]+/u).filter(Boolean);
  if (parts.length > 1) {
    const labels = parts.map(classify);
    if (labels.every(Boolean)) return labels[0];
  }
  return '';
}

function shouldSkipNonSpeechTts(seg = {}) {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') return false;
  const source = getSegmentChineseText(seg) || String(seg.spokenAudioText || '').trim();
  if (getNonSpeechLabel(source)) return true;
  const km = getSegmentKhmerText(seg);
  if (km && getNonSpeechLabel(km) && (!source || (!/[我你他她它们們这這那什什么麼怎谁誰吗嗎]/u.test(source) && source.length <= 8))) {
    return true;
  }
  return false;
}

function isExpressiveVocalizationSource(text = '') {
  const norm = String(text || '').normalize('NFC').trim();
  if (!norm) return false;
  return (
    EXPRESSIVE_CHINESE_VOCALIZATION_REGEX.test(norm) ||
    EXPRESSIVE_LATIN_VOCALIZATION_REGEX.test(norm)
  );
}

function isPureDescriptiveSoundLabel(khmerText = '') {
  const norm = String(khmerText || '')
    .normalize('NFC')
    .replace(/^[\[\(（【]+|[\]\)）】]+$/g, '')
    .replace(/[\s.…។!?,:;~'"«»\-–—]+$/gu, '')
    .trim();
  if (!norm) return false;
  return DESCRIPTIVE_SOUND_LABELS.has(norm);
}

const EXPLICIT_FILLER_SET = new Set(EXPLICIT_FILLER_KHMERS);
const EXPLICIT_FILLER_REGEX = /^សូមរង់(?:ចា(?:ំ)?)?[\s.…។!?,:;~'"«»()\-–—]*$/u;
const CHINESE_HANZI_REGEX = /[\u3400-\u4dbf\u4e00-\u9fa5]/;
const FOREIGN_SCRIPT_LEAK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\u0370-\u03FF\u1F00-\u1FFF\u0590-\u06FF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF\u1E00-\u1EFF]/;
const KHMER_LETTER_REGEX = /[\u1780-\u17B3]/;
const KHMER_LETTER_GLOBAL_REGEX = /[\u1780-\u17B3]/g;
const ANY_DIGIT_REGEX = /[0-9\u17E0-\u17E9\uFF10-\uFF19]/;
const NUMERIC_AND_PUNCT_ONLY_REGEX = /^[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,!?;:\-–—…%$€¥£+*/=()\[\]{}"'«»។៕៖ៗ៘~～、，。！？：；]+$/u;
const MALFORMED_NUMERIC_FRAGMENT_REGEX = /^\s*[,،.]+\s*[0-9\u17E0-\u17E9\uFF10-\uFF19]+|^[\s!?;:។៕]+[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,]+[\s!?;:។៕]+$/u;
const LATIN_WORD_REGEX = /[A-Za-z\u00C0-\u024F0-9]+(?:-[A-Za-z\u00C0-\u024F0-9]+)*/g;

function isAllowedBrandOrTechTerm(token = '') {
  const clean = stripPinyinDiacritics(String(token || '').trim()).toLowerCase();
  if (!clean) return false;
  return ALLOWED_ENGLISH_BRAND_TECH_TERMS.has(clean);
}

function markAllowedBrandPhraseTokens(km, tokens) {
  const matched = new Array(tokens.length).fill(false);
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const between = km.slice(a.end, b.start);
    if (/^\s+$/.test(between) && ALLOWED_ENGLISH_BRAND_PHRASES.has(`${a.lower} ${b.lower}`)) {
      matched[i] = true;
      matched[i + 1] = true;
    }
  }
  return matched;
}

/**
 * Extracts known character Pinyin/alias tokens from optional speaker/glossary context.
 */
function extractAllowedContextNameTokens(speaker = {}) {
  const allowed = new Set();
  if (!speaker || typeof speaker !== 'object') return allowed;
  const rawNames = [
    speaker.speaker,
    speaker.speakerName,
    ...(Array.isArray(speaker.aliases) ? speaker.aliases : []),
    ...(Array.isArray(speaker.allowedNames) ? speaker.allowedNames : []),
  ];
  for (const name of rawNames) {
    if (!name) continue;
    const ascii = hasChineseCharacters(name) ? toSpacedAsciiPinyin(name) : stripPinyinDiacritics(String(name));
    for (const part of ascii.split(/[^A-Za-z]+/).filter((p) => p.length >= 2)) {
      allowed.add(part.toLowerCase());
    }
  }
  return allowed;
}

/**
 * Returns an array of disallowed Latin tokens inside khmerText.
 * Allows:
 *  - English Brand / Tech whitelist terms (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, ...)
 *  - Capitalized Hanyu Pinyin character name tokens (e.g. "Lin Feng", "Su Mei", "Zhang Jingjing", "Lin")
 *  - Known character name tokens from speaker/glossary context
 * Rejects:
 *  - General English words/sentences ("Hello", "sorry", "world", "please", "She", "You", ...)
 *  - Romanized Khmer ("soursdey", "Koman", "bong", "oun", ...)
 */
function findDisallowedLatinWords(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC');
  const rawMatches = [...km.matchAll(LATIN_WORD_REGEX)];
  if (rawMatches.length === 0) return [];

  const contextTokens = extractAllowedContextNameTokens(speaker);

  // Build token metadata with positions so we can detect multi-word Capitalized Pinyin name pairs (e.g. "Lin Feng", "Su Man")
  const tokens = [];
  for (const m of rawMatches) {
    const raw = m[0];
    const ascii = stripPinyinDiacritics(raw);
    // Ignore pure digits or single Latin letters (e.g. rank "A", "S", "B", "47")
    const lettersOnly = ascii.replace(/[^A-Za-z]/g, '');
    if (lettersOnly.length < 2) continue;
    const isBrand = isAllowedBrandOrTechTerm(ascii);
    const isCapitalized = /^[A-Z]/.test(ascii) && !/^[A-Z]{2,}$/.test(ascii);
    const isValidPy = isCapitalized && isValidPinyinWord(ascii);
    const lower = ascii.toLowerCase();
    const inContext = isCapitalized && contextTokens.has(lower);
    tokens.push({
      raw,
      ascii,
      lower,
      start: m.index,
      end: m.index + raw.length,
      isBrand,
      isCapitalized,
      isValidPy,
      inContext,
      isStopword: STANDALONE_NON_PINYIN_STOPWORDS.has(lower),
    });
  }

  if (tokens.length === 0) return [];

  // Mark tokens that belong to an adjacent Capitalized Pinyin pair (separated only by spaces)
  const inPinyinPair = new Array(tokens.length).fill(false);
  const sourceForPair = String(sourceText || '');
  const sourceHasReduplicatedHanzi = /([\u3400-\u4DBF\u4E00-\u9FFF])\1/u.test(sourceForPair);
  const khmerHasLettersForPair = KHMER_LETTER_REGEX.test(km);
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const between = km.slice(a.end, b.start);
    if (/^\s+$/.test(between) && a.isValidPy && b.isValidPy) {
      // Both must not be distinct English stopwords at the same time (e.g. "You Can", "She Ran").
      const isReduplicatedChineseName =
        a.lower === b.lower &&
        (sourceForPair.trim().length === 0 || sourceHasReduplicatedHanzi || khmerHasLettersForPair);
      if (!(a.isStopword && b.isStopword) || isReduplicatedChineseName) {
        inPinyinPair[i] = true;
        inPinyinPair[i + 1] = true;
      }
    }
  }

  const inAllowedBrandPhrase = markAllowedBrandPhraseTokens(km, tokens);

  const disallowed = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.isBrand || t.inContext || inAllowedBrandPhrase[i]) continue;
    if (inPinyinPair[i]) continue;
    if (t.isValidPy && !t.isStopword) continue;
    disallowed.push(t.raw);
  }
  return disallowed;
}

const NON_NAME_SENTENCE_HANZI_REGEX = /[我你他她它们們吗嗎呢吧的了不没沒这這什什么麼怎谁誰]/u;

/**
 * Checks whether a Khmer-less translation for a short Chinese cue is legitimately
 * a pure English Brand/Tech term (e.g., "微信" -> "WeChat", "WiFi", "路虎攬勝" -> "Range Rover") or a pure
 * Spaced Hanyu Pinyin character-name callout (e.g., "沈念" -> "Shen Nian",
 * "林峰！" -> "Lin Feng!", "章菁菁" -> "Zhang Jingjing").
 * Still rejects romanized dialogue sentences ("你好吗" -> "Ni Hao Ma") or long lines (> 6 Hanzi).
 */
function isValidPureAllowedLatinCue(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').trim();
  const cn = String(sourceText || '').normalize('NFC').trim();
  if (!km || !cn) return false;

  const rawMatches = [...km.matchAll(LATIN_WORD_REGEX)];
  const meaningfulTokens = [];
  for (const m of rawMatches) {
    const ascii = stripPinyinDiacritics(m[0]);
    if (ascii.replace(/[^A-Za-z]/g, '').length < 2) continue;
    meaningfulTokens.push({
      ascii,
      lower: ascii.toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  if (meaningfulTokens.length === 0) return false;

  if (findDisallowedLatinWords(km, cn, speaker).length > 0) return false;

  const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  const inAllowedBrandPhrase = markAllowedBrandPhraseTokens(km, meaningfulTokens);
  if (meaningfulTokens.every((tok, idx) => isAllowedBrandOrTechTerm(tok.ascii) || inAllowedBrandPhrase[idx])) {
    return hanziCount <= 6;
  }

  if (hanziCount > 6) return false;
  if (NON_NAME_SENTENCE_HANZI_REGEX.test(cn)) return false;
  if (meaningfulTokens.length > 6) return false;
  return true;
}

function containsChineseHanzi(text = '') {
  return CHINESE_HANZI_REGEX.test(String(text || '').normalize('NFC'));
}

function containsForeignScriptLeak(text = '') {
  return FOREIGN_SCRIPT_LEAK_REGEX.test(String(text || '').normalize('NFC'));
}

function isNumericOnlySource(sourceText = '') {
  const norm = String(sourceText || '').normalize('NFC').trim();
  if (!norm) return false;
  if (containsChineseHanzi(norm)) return false;
  if (/[A-Za-z]{2,}/.test(norm)) return false;
  return ANY_DIGIT_REGEX.test(norm) && NUMERIC_AND_PUNCT_ONLY_REGEX.test(norm);
}

/**
 * Shared source-aware Khmer translation validation policy used across
 * generation, cache, checkpoint, Stage 7 validation, 1:1 mapping, persistence and repair.
 */
function verifiedDialogueGender(segment = {}) {
  if (!segment || segment.speakerReviewNeeded || segment.unverifiedSpeaker || segment.characterVoiceConflict || segment.speakerStatus === 'review_needed') return '';
  const explicit = segment.verifiedSpeakerGender;
  const verified = explicit || segment.speakerVerified === true || segment.speakerStatus === 'verified' ||
    segment.manualCharacterOverridden || segment.userOverridden || segment.voiceAssignmentSource === 'manual' ||
    segment.voiceAssignmentSource === 'series_glossary' || segment.voiceAssignmentSource === 'multimodal_verified';
  if (!verified) return '';
  const g = String(explicit || segment.speakerGender || segment.voiceGender || segment.gender || '').toLowerCase();
  return g === 'male' || g === 'female' ? g : '';
}

// Only inspect standalone acknowledgments, not sentences quoting these words.
function validateKhmerAcknowledgment(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF។៕!?？！，,.\u2026៖:;\/|]+/gu, '');
  const cn = String(sourceText || '').replace(/[\s，。！？、,.!?…~～]/gu, '');
  const male = 'បាទ', female = 'ចាស';
  const femaleAlt = 'ចា៎ស';
  if (/^(?:(?:បាទ)(?:ចាស|ចា៎ស)|(?:ចាស|ចា៎ស)(?:បាទ))+(?:បាន|ល្អ|អូខេ)?$/u.test(km)) {
    return { valid: false, code: 'MIXED_ACKNOWLEDGMENT', reason: 'Choose one response, never both បាទ and ចាស' };
  }
  const isAckSource = /^(?:[哎诶欸嗯哦啊]?(?:好(?:的|啊|吧|呀|了)?|行(?:啊|吧|的)?|可以|是(?:的)?|对(?:的)?|知道了|明白了)|[嗯哦])$/u.test(cn);
  const g = verifiedDialogueGender(speaker);
  if (isAckSource && ((g === 'male' && (km === female || km === femaleAlt)) || (g === 'female' && km === male))) {
    return { valid: false, code: 'ACKNOWLEDGMENT_GENDER_MISMATCH', reason: 'Use the verified speaker response or a natural gender-neutral response' };
  }
  return { valid: true, code: null };
}

function alignAcknowledgmentGenderToSegment(seg) {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') {
    return false;
  }
  const cn = getSegmentChineseText(seg);
  const km = getSegmentKhmerText(seg);
  if (!cn || !km) return false;
  const ackRes = validateKhmerAcknowledgment(km, cn, seg);
  if (ackRes.valid || ackRes.code !== 'ACKNOWLEDGMENT_GENDER_MISMATCH') return false;

  const g = verifiedDialogueGender(seg);
  const trail = km.match(/([.…។!?？！]+)$/)?.[1] || '។';
  const aligned = g === 'male' ? `បាទ${trail}` : (g === 'female' ? `ចាស${trail}` : '');
  if (!aligned || aligned === km) return false;

  seg.khmerTranslatedText = aligned;
  seg.khmerText = aligned;
  seg.khmer = aligned;
  if (seg.textKh !== undefined) seg.textKh = aligned;
  if (seg.translationWarning === 'ACKNOWLEDGMENT_GENDER_MISMATCH') {
    seg.translationWarning = null;
  }
  return true;
}

function validateKhmerTranslationQuality(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').trim();
  const cn = String(sourceText || '').normalize('NFC').trim();

  if (getNonSpeechLabel(cn) && km === getNonSpeechLabel(cn)) return { valid: true, code: null };
  const acknowledgment = validateKhmerAcknowledgment(km, cn, speaker);
  if (!acknowledgment.valid) return acknowledgment;
  if (!km) {
    return { valid: false, code: 'EMPTY_TRANSLATION', reason: 'Empty Khmer translation' };
  }
  if (/ហ[្]?[តដ]េស\s*[?？!។…]*$/u.test(km)) {
    return { valid: false, code: 'UNNATURAL_QUESTION_ENDING', reason: 'Use a natural Khmer question ending' };
  }
  if (!stripPunctuationForSpeech(km)) {
    return { valid: false, code: 'PUNCTUATION_ONLY', reason: 'Punctuation-only translation' };
  }
  if (isExplicitFillerKhmer(km)) {
    return { valid: false, code: 'EXPLICIT_FILLER', reason: 'Explicit filler placeholder' };
  }
  if (containsForeignScriptLeak(km)) {
    return { valid: false, code: 'FOREIGN_SCRIPT_LEAK', reason: 'Foreign script leak detected' };
  }
  if (cn && isExpressiveVocalizationSource(cn) && isPureDescriptiveSoundLabel(km)) {
    return { valid: false, code: 'DESCRIPTIVE_SOUND_LABEL', reason: 'Descriptive sound label used for vocalization' };
  }


  // Narrow regression guard: this idiomatic challenge asks whether someone
  // concedes/is convinced, not whether something is necessary. Do not
  // prescribe a single Khmer rendering or reject unrelated dialogue.
  const normalizedIdiomSource = cn.replace(/[\s，。！？、,.!?]/g, '');
  if (/^(?:服气了[没嗎吗]|服氣了[沒嗎吗])$/.test(normalizedIdiomSource) && /ចាំបាច់/.test(km)) {
    return { valid: false, code: 'KNOWN_IDIOM_MEANING_MISMATCH', reason: '服气 asks about acceptance/concession, not necessity' };
  }

  // Narrow, source-grounded semantic regressions; never globally replace titles.
  if (/(?:阿姨|姨妈|姨媽|姨母|雪姨)/u.test(cn) &&
      !/(?:夫人|太太|贵夫人|貴夫人|诰命|誥命)/u.test(cn) &&
      /លោកជំទាវ/u.test(km)) {
    return { valid: false, code: 'KINSHIP_TITLE_MISMATCH', reason: 'Aunt/address term does not imply a noble title' };
  }
  if (/^(?:我上辈子肯定欠她的|我上輩子肯定欠她的)$/u.test(normalizedIdiomSource) &&
      (!/(?:ជាតិមុន|អតីតជាតិ|ជាតិមួយមុន|ពីជាតិមុន|ជាតិមុនៗ)/u.test(km) ||
       !/(?:ជំពាក់|បំណុល|សងគុណ|ជាប់បំណុល)/u.test(km))) {
    return { valid: false, code: 'PAST_LIFE_DEBT_MISMATCH', reason: 'Preserve past-life debt metaphor, not ordinary past time' };
  }
  if (/拿我撒气|拿我撒氣/u.test(cn) &&
      !/(?:កំហឹង|ខឹង|អារម្មណ៍|បញ្ចេញកំហឹង|ជះកំហឹង)/u.test(km)) {
    return { valid: false, code: 'ANGER_TARGET_MISMATCH', reason: 'Preserve taking anger out on the speaker' };
  }
  if (/在楼下等你|在樓下等你/u.test(cn) &&
      (!/(?:ចាំ|រង់ចាំ)/u.test(km) || !/(?:ក្រោម|ខាងក្រោម)/u.test(km))) {
    return { valid: false, code: 'WAIT_LOCATION_MISMATCH', reason: 'Preserve waiting for the listener downstairs' };
  }

  const hasKhmerLetters = KHMER_LETTER_REGEX.test(km);
  const sourceHasHanzi = containsChineseHanzi(cn);
  const sourceIsNumericOnly = isNumericOnlySource(cn);
  const isNumericOrPunctOnly = NUMERIC_AND_PUNCT_ONLY_REGEX.test(km);

  if (!hasKhmerLetters && isNumericOrPunctOnly) {
    if (MALFORMED_NUMERIC_FRAGMENT_REGEX.test(km)) {
      return { valid: false, code: 'MALFORMED_NUMERIC_FRAGMENT', reason: 'Malformed numeric/punctuation fragment' };
    }
    if (sourceHasHanzi || (cn && !sourceIsNumericOnly)) {
      return { valid: false, code: 'NUMERIC_ONLY_FOR_DIALOGUE', reason: 'Numeric-only output for non-numeric dialogue source' };
    }
  }

  const pureAllowedLatinCue = !hasKhmerLetters && sourceHasHanzi && !isNumericOrPunctOnly
    ? isValidPureAllowedLatinCue(km, cn, speaker)
    : false;

  if (!hasKhmerLetters && sourceHasHanzi && !pureAllowedLatinCue) {
    return { valid: false, code: 'NO_KHMER_LETTERS_FOR_DIALOGUE', reason: 'Translation contains no Khmer letters for Chinese dialogue' };
  }

  if (sourceHasHanzi && !isExpressiveVocalizationSource(cn)) {
    const disallowedLatin = findDisallowedLatinWords(km, cn, speaker);
    if (disallowedLatin.length > 0) {
      return {
        valid: false,
        code: 'FOREIGN_LATIN_LEAK',
        reason: `Disallowed Latin word(s) in Khmer dialogue (${disallowedLatin.join(', ')}); keep only whitelisted English Brand/Tech terms and Spaced Hanyu Pinyin character names`,
      };
    }
    const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
    const khmerLetterCount = (km.match(KHMER_LETTER_GLOBAL_REGEX) || []).length;
    if (hanziCount >= 4 && khmerLetterCount <= 1 && !pureAllowedLatinCue) {
      return { valid: false, code: 'MEANINGLESS_FRAGMENT', reason: 'Meaningless single-character Khmer fragment for full dialogue' };
    }
  }

  return { valid: true, code: null, reason: null };
}

function getSegmentKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || '')
    .normalize('NFC')
    .trim();
}

function getSegmentChineseText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(
    seg.chineseText ||
      seg.originalChineseText ||
      seg.originalText ||
      seg.original ||
      seg.chinese ||
      ''
  )
    .normalize('NFC')
    .trim();
}

function stripPunctuationForSpeech(text = '') {
  return String(text || '')
    .normalize('NFC')
    .replace(/[*_~`#<>[\]{}|\\]/g, ' ')
    .replace(/[\s\-–—….:,;!?«»"“”'()។៕៖ៗ៘៙៚]+/gu, '')
    .trim();
}

function isExplicitFillerKhmer(text = '') {
  const raw = String(text || '').normalize('NFC').trim();
  if (!raw) return false;
  if (EXPLICIT_FILLER_REGEX.test(raw)) return true;
  const strippedTrailing = raw.replace(/[\s.…។!?,:;~'"«»()\-–—]+$/gu, '').trim();
  return EXPLICIT_FILLER_SET.has(strippedTrailing);
}

/**
 * Finds short (<= maxLen chars) Khmer strings repeated across >= minCount segments
 * of a single episode with differing Chinese source lines.
 */
function findRepeatedJunkKhmerSet(segments = [], { maxLen = 40, minCount = 5 } = {}) {
  const repeatedSet = new Set();
  if (!Array.isArray(segments) || segments.length < minCount) {
    return repeatedSet;
  }

  const statsByKhmer = new Map();
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const km = getSegmentKhmerText(seg);
    if (!km || km.length > maxLen) continue;
    const cn = getSegmentChineseText(seg);
    // Expressive interjections/vocalizations (e.g. "哈哈哈" / "哈哈" -> "ហាហាហាហា!")
    // naturally share the same phonetic Khmer expression across cues and are NOT junk.
    if (cn && isExpressiveVocalizationSource(cn)) continue;
    let entry = statsByKhmer.get(km);
    if (!entry) {
      entry = { count: 0, distinctChinese: new Set() };
      statsByKhmer.set(km, entry);
    }
    entry.count += 1;
    if (cn) {
      entry.distinctChinese.add(cn);
    }
  }

  for (const [km, entry] of statsByKhmer.entries()) {
    if (entry.count >= minCount && entry.distinctChinese.size >= 2) {
      repeatedSet.add(km);
    }
  }

  return repeatedSet;
}

/**
 * Returns true ONLY when a segment came solely from audio ASR (audio_asr / sense_voice_local)
 * with zero visual OCR subtitle text, was NOT manually overridden, and its source text
 * contains zero Chinese Hanzi characters (e.g., SenseVoice non-Chinese hallucinations like "The.", "Yeah.").
 */
function isNonChineseAsrHallucination(seg) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return false;
  if (seg.userOverridden || seg.voiceAssignmentSource === 'manual') return false;

  const evSource = String(seg.evidenceSource || seg.evidenceType || seg.source || '')
    .trim()
    .toLowerCase();
  if (evSource !== 'audio_asr' && evSource !== 'sense_voice_local') {
    return false;
  }

  const ocrText = String(seg.ocrSubtitleText || '').trim();
  if (ocrText.length > 0) return false;

  const sourceText =
    getSegmentChineseText(seg) ||
    String(seg.spokenAudioText || seg.spokenChineseText || '').trim();
  if (!sourceText) return false;
  if (isExpressiveVocalizationSource(sourceText)) return false;

  return !containsChineseHanzi(sourceText);
}

/**
 * Returns true when a segment has empty, punctuation-only, numeric/fragment-only for dialogue, or filler/junk Khmer text.
 */
function isSegmentTextBroken(seg, repeatedJunkSet = null) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return true;
  const km = getSegmentKhmerText(seg);
  const cn = getSegmentChineseText(seg);
  if (!validateKhmerTranslationQuality(km, cn, seg).valid) return true;
  if (repeatedJunkSet && repeatedJunkSet.has(km)) return true;
  return false;
}

/**
 * Returns true when a segment has real (non-broken) Khmer text,
 * but lacks valid audio on disk or failed TTS synthesis.
 */
function isSegmentVoiceBroken(seg, { repeatedJunkSet = null, audioExistsOnDisk = null } = {}) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return false;
  if (isSegmentTextBroken(seg, repeatedJunkSet)) return false;

  const hasAudioRef = Boolean(seg.audioUrl || seg.audioFile || seg.audioPath);
  if (!hasAudioRef) return true;

  const statusLower = String(seg.ttsStatus || seg.status || '')
    .trim()
    .toLowerCase();
  if (
    statusLower === 'failed' ||
    statusLower === 'error' ||
    statusLower === 'tts_error' ||
    statusLower === 'missing' ||
    statusLower === 'outdated' ||
    seg.audioOutdated === true
  ) {
    return true;
  }

  if (seg.audioFileMissing === true) return true;

  if (audioExistsOnDisk === false) return true;
  if (typeof audioExistsOnDisk === 'function' && audioExistsOnDisk(seg) === false) {
    return true;
  }

  return false;
}

/**
 * Scans a single episode's stored segments and returns exact text-broken and voice-broken sets.
 */
function scanEpisodeBrokenSegments(ep, { checkAudioFileFn = null } = {}) {
  const segments = Array.isArray(ep?.scriptData?.segments) ? ep.scriptData.segments : [];
  const repeatedJunkSet = findRepeatedJunkKhmerSet(segments);

  const textBrokenSegmentIds = [];
  const voiceBrokenSegmentIds = [];
  const brokenSegmentIds = [];
  const textBrokenIndices = [];
  const voiceBrokenIndices = [];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segId = seg?.id !== undefined && seg?.id !== null ? seg.id : i + 1;
    if (isSegmentTextBroken(seg, repeatedJunkSet)) {
      textBrokenSegmentIds.push(segId);
      brokenSegmentIds.push(segId);
      textBrokenIndices.push(i);
    } else if (isSegmentVoiceBroken(seg, { repeatedJunkSet, audioExistsOnDisk: checkAudioFileFn })) {
      voiceBrokenSegmentIds.push(segId);
      brokenSegmentIds.push(segId);
      voiceBrokenIndices.push(i);
    }
  }

  const textBrokenCount = textBrokenSegmentIds.length;
  const voiceBrokenCount = voiceBrokenSegmentIds.length;
  const totalBrokenCount = textBrokenCount + voiceBrokenCount;

  return {
    episodeId: ep?.id || null,
    totalSegments: segments.length,
    hasSegments: segments.length > 0,
    textBrokenCount,
    voiceBrokenCount,
    totalBrokenCount,
    textBrokenSegmentIds,
    voiceBrokenSegmentIds,
    brokenSegmentIds,
    textBrokenIndices,
    voiceBrokenIndices,
    repeatedJunkPhrases: Array.from(repeatedJunkSet),
    isTextHealthy: segments.length > 0 && textBrokenCount === 0,
    isVoiceHealthy: segments.length > 0 && totalBrokenCount === 0,
  };
}

/**
 * Scans a list of episodes and aggregates broken text & voice counts across the selection/series.
 */
function scanSeriesBrokenSegments(episodes = [], { checkAudioFileFn = null } = {}) {
  const safeEpisodes = Array.isArray(episodes) ? episodes : [];
  let textBrokenCount = 0;
  let voiceBrokenCount = 0;
  let totalSegments = 0;
  const brokenEpisodes = [];
  const perEpisode = {};

  for (const ep of safeEpisodes) {
    if (!ep) continue;
    const scan = scanEpisodeBrokenSegments(ep, { checkAudioFileFn });
    if (ep.id) {
      perEpisode[ep.id] = scan;
    }
    totalSegments += scan.totalSegments;
    textBrokenCount += scan.textBrokenCount;
    voiceBrokenCount += scan.voiceBrokenCount;
    if (scan.totalBrokenCount > 0) {
      brokenEpisodes.push({
        episodeId: ep.id,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        ...scan,
      });
    }
  }

  return {
    totalSegments,
    textBrokenCount,
    voiceBrokenCount,
    totalBrokenCount: textBrokenCount + voiceBrokenCount,
    brokenEpisodeCount: brokenEpisodes.length,
    brokenEpisodes,
    perEpisode,
  };
}

// Shared policy for every Chinese-to-Khmer dubbing translation path.
// Bump the revision when translation semantics change. Targeted known-error guards
// revalidate V5 cache entries on read without invalidating unrelated valid cues.
const KHMER_TRANSLATION_POLICY_VERSION = 'v14_brand_english_pinyin_names';
const KHMER_SEMANTIC_FIDELITY_RULES = `OCR TYPO AUTO-CORRECTION & COMPACT SPOKEN KHMER (mandatory; single-pass internal healing + tightening):
- OCR AUTO-HEAL BEFORE TRANSLATING: Before translating any cue, inspect the Chinese text for likely OCR character misreads (visually or phonetically similar characters) using surrounding context (prevContext, nextContext, surroundingAudioContext). Mentally correct the misread Chinese first, then translate the true intended meaning into Khmer (e.g. "哦不我是望說" is OCR error for "哦不我是想说" -> "អត់ទេ ខ្ញុំចង់ថា..."; "20方" -> "20万"; "生目" -> "生日"). Never translate garbled OCR typos literally.
- SHORT SPOKEN SUBTEXT (ខ្លីចំអត្ថន័យ): Translate the speaker's true communicative intent into short, natural spoken Khmer (typically 4–8 Khmer words for ordinary short dialogue lines). NEVER translate Chinese word-for-word literally or write stiff, verbose sentences (e.g. "你太物质了" -> "អ្នកឱ្យតម្លៃលុយពេកហើយ។", NEVER literal "អ្នកសម្ភារៈពេកហើយ").
${ENGLISH_BRAND_AND_PINYIN_NAME_RULES}
- បកប្រែអត្ថន័យដើមឱ្យពេញលេញ មុនគិតពីប្រវែងសំឡេង។ រក្សាអ្នកធ្វើសកម្មភាព អ្នកទទួលសកម្មភាព សកម្មភាព កម្មវត្ថុ ពេលវេលា ទីកន្លែង ទំនាក់ទំនង ការបដិសេធ លក្ខខណ្ឌ កម្រិត បរិមាណ និងបំណងនៃប្រយោគ។
- Preserve every meaningful proposition, participant, action, object, time, place, relationship, negation, condition, degree, quantity, name, title, emotional sound and question/request/command intent expressed in this source cue. Use neighboring cues only to resolve context, not to add or borrow content.
- Preserve exact numerical values, units, and scale (e.g. Chinese 万 = 10,000 / ម៉ឺន, 亿 = 100,000,000 / រយលាន, 70亿 = 7 billion = ៧ ពាន់លាន, NOT 70 million). Preserve incomplete source clauses naturally (e.g. ending with "...") without inventing missing destinations or endings.
- Interpret Chinese idioms, colloquial questions and implied subjects by their communicative intent BEFORE shortening. Use nearby Chinese dialogue to disambiguate, never translate that context as part of the target. Do not substitute an unrelated meaning merely because it is short. Example: "服气了没" asks if the listener is convinced or admits defeat: "ព្រមចាញ់នៅ?" in a challenge or "ព្រមទទួលស្គាល់នៅ?" in an acknowledgment context; it never means "ចាំបាច់ហើយឬនៅ?".
- Produce the SHORTEST natural spoken Khmer sentence that preserves 100% of the original meaning. Before returning each cue, internally remove redundant wording and unnecessary filler connectors (e.g. avoid wordy "និងត្រូវ...", "ថែមទាំង...របាយការណ៍...", "ដែលមាន...") while verifying zero meaning is lost.
  * Compact-fidelity examples:
    - "另外每人300字检讨" -> "ម្នាក់ៗសរសេរសារភាពកំហុស ៣០០ អក្សរទៀត។"
    - "全市公开通报" -> "ប្រកាសជាសាធារណៈទូទាំងក្រុង។"
    - "預估47分鐘" -> "ប៉ាន់ស្មានថាសល់ ៤៧ នាទី។"
- maxKhmerWords, maxKhmerChars, durationSec and lip-sync pacing are SOFT TARGETS, never hard limits. Prefer concise natural phrasing that fits the cue window; only exceed the target when no shorter wording can preserve the full meaning. Never omit meaning to fit TTS.
- Before returning each cue, compare the tightened Khmer against its own original Chinese source and restore any missing meaning. Keep cue identifiers and boundaries unchanged.
- Write dialogue as a Cambodian voice actor would actually speak it, not as an explanation or a formal written summary. Prefer idiomatic short verbs and natural particles over literal Chinese syntax. Preserve meaningful emphasis such as 才, 就, 又, 还, 已经 and the speaker's actual intent; never shorten by dropping a marriage/legal status, time, negation, or other plot fact.
- For Chinese yes/no and concern questions (吗, 吧, 没事吧), prefer one natural audible Cambodian question ending, e.g. «មែនទេ?» when seeking confirmation or «ទេ?» when asking an open yes/no question; choose according to intent. Avoid a bare final «ឬ?» where an equally accurate natural phrase is available, because it can be difficult for Khmer TTS to pronounce. Preserve «ឬ» / «ឬក៏» when it expresses a genuine alternative. Never remove negation or stack question markers. Example: 你没事吧 -> មិនអីទេមែនទេ? (add បង or អូន only if the relationship supports it). A concerned question is not an assertion.
- RELATIONSHIPS AND REGISTER: Match the scene, not a generic historical style. 阿姨 = មីង/អ្នកមីង; 姨媽 = ម្តាយមីង; 伯母 = អ៊ំស្រី; names plus 姨 denote a familiar older woman, not a noble title. Do not invent a title such as លោកជំទាវ without source evidence. All three styles must preserve the same relationship; historical vocabulary is allowed ONLY in genuinely historical scenes.
- NATURAL ACKNOWLEDGMENTS: A single response such as 哎好 / 好的 / 嗯好 / 行 must be ONE actual spoken Khmer response, never a list of alternatives. Use បាទ for a verified male speaker or ចាស for a verified female speaker only when polite acknowledgment fits the scene. If the speaker is unknown, use a natural neutral response such as បាន or អូ បាន; choose based on tone. Never combine បាទ and ចាស in the same acknowledgment, never output a slash-separated choice, and do not invent politeness or infer gender from the reply itself.
- MEANING FIRST: Identify who acts, who receives the action, polarity, modality, time and location. Preserve every source fact in every option. Never invent a name, gender, honorific, destination, or event to fill a short cue. Keep universal English Brand/Tech terms in English (WeChat, TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram) and Chinese character names in capitalized Spaced Hanyu Pinyin matching SERIES GLOSSARY (e.g. Lin Feng, Zhang Jingjing); translate titles/kinship into Khmer (e.g. លោកប្រធាន Lin, បងប្រុស Lin Feng). Never output general English sentences, Chinese Hanzi, Thai/Lao script, or Romanized Khmer.
- Examples: 阿姨对我挺好的 -> អ្នកមីងល្អចំពោះខ្ញុំណាស់។; 我上辈子肯定欠她的 -> ជាតិមុនខ្ញុំច្បាស់ជាជំពាក់នាងហើយ។; 那就好有事别拿我撒气 -> អ៊ីចឹងល្អហើយ មានរឿងអីកុំមកបញ្ចេញកំហឹងដាក់ខ្ញុំ។; 在楼下等你 -> កំពុងចាំអ្នកនៅជាន់ក្រោម។ Preserve the name if one precedes this phrase.
- Treat existing Khmer as a draft, never the source of truth; correct mistranslations even when the previous draft is already short. Do an internal meaning check and a natural-speech read-through before returning the final line. Do not output that analysis.
  * 才领证一天就来离 -> ទើបចុះសំបុត្ររៀបការបានមួយថ្ងៃ មកលែងលះហើយ? (when spoken as a surprised question; preserve both the registration and the one-day interval).
  * 轮不到你 -> មិនដល់វេនឯងទេ!
  * 全家都知道了 -> អ្នកផ្ទះដឹងអស់ហើយ។
  * 放100个心 -> ទុកចិត្តចុះ! (idiom, not a literal count of hearts).
  * 你干嘛松手 -> ម៉េចក៏លែងដៃ?`;

// Conservative review signal only: an extreme source/target length imbalance is
// not proof of semantic loss. Never reject or truncate a translation on this alone.
function isSuspiciouslyShortKhmerTranslation(source = '', khmer = '') {
  const cn = String(source || '');
  if (isExpressiveVocalizationSource(cn)) return false;
  const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  const kmStr = String(khmer || '');
  const khmerLetterCount = (kmStr.match(KHMER_LETTER_GLOBAL_REGEX) || []).length;
  // Count valid English Brand/Tech & Pinyin name tokens toward speakable content so lines like
  // "បន្ថែម WeChat Lin Feng" are not falsely flagged as suspiciously short.
  const latinMatches = kmStr.match(LATIN_WORD_REGEX) || [];
  const disallowedSet = new Set(findDisallowedLatinWords(kmStr, cn));
  let allowedLatinBonus = 0;
  for (const w of latinMatches) {
    const letters = stripPinyinDiacritics(w).replace(/[^A-Za-z]/g, '');
    if (letters.length >= 2 && !disallowedSet.has(w)) {
      allowedLatinBonus += 3;
    }
  }
  const effectiveSpeakableCount = khmerLetterCount + allowedLatinBonus;
  if (hanziCount >= 12 && effectiveSpeakableCount <= 8) return true;
  if (hanziCount >= 8 && effectiveSpeakableCount <= 6) return true;
  return false;
}

module.exports = {
  getNonSpeechLabel,
  shouldSkipNonSpeechTts,
  isNumericOnlySource,
  validateKhmerTranslationQuality,
  verifiedDialogueGender,
  validateKhmerAcknowledgment,
  alignAcknowledgmentGenderToSegment,
  isSuspiciouslyShortKhmerTranslation,
  ALLOWED_ENGLISH_BRAND_TECH_TERMS,
  ALLOWED_ENGLISH_BRAND_PHRASES,
  ENGLISH_BRAND_AND_PINYIN_NAME_RULES,
  isAllowedBrandOrTechTerm,
  findDisallowedLatinWords,
  isValidPureAllowedLatinCue,
  KHMER_TRANSLATION_POLICY_VERSION,
  KHMER_SEMANTIC_FIDELITY_RULES,
  EXPLICIT_FILLER_KHMERS,
  EXPRESSIVE_KHMER_DUBBING_RULES,
  isExpressiveVocalizationSource,
  isPureDescriptiveSoundLabel,
  containsChineseHanzi,
  containsForeignScriptLeak,
  isNonChineseAsrHallucination,
  getSegmentKhmerText,
  getSegmentChineseText,
  stripPunctuationForSpeech,
  isExplicitFillerKhmer,
  findRepeatedJunkKhmerSet,
  isSegmentTextBroken,
  isSegmentVoiceBroken,
  scanEpisodeBrokenSegments,
  scanSeriesBrokenSegments,
};

