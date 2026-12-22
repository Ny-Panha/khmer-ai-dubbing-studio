/**
 * Shared Stored-Segment Quality & Broken-Set Scanner (Frontend ESM)
 *
 * Mirrors backend/utils/translationQuality.js exactly so frontend and backend
 * compute identical broken-segment counts from stored episode data.
 */

export const EXPLICIT_FILLER_KHMERS = Object.freeze([
  'សូមរង់ចាំ',
  'សូមរង់ចា',
  'សូមរង់',
  'សន្ទនា',
]);

// Universal English Brand / App / Tech / Acronym whitelist allowed inside spoken Khmer dialogue
export const ALLOWED_ENGLISH_BRAND_TECH_TERMS = new Set([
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
export const ALLOWED_ENGLISH_BRAND_PHRASES = new Set([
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

// Complete official Mandarin Hanyu Pinyin syllable table (incl. nv/lv ASCII forms for nü/lü)
export const VALID_PINYIN_SYLLABLES = new Set([
  'a','ai','an','ang','ao',
  'ba','bai','ban','bang','bao','bei','ben','beng','bi','bian','biao','bie','bin','bing','bo','bu',
  'ca','cai','can','cang','cao','ce','cen','ceng','cha','chai','chan','chang','chao','che','chen','cheng','chi','chong','chou','chu','chua','chuai','chuan','chuang','chui','chun','chuo','ci','cong','cou','cu','cuan','cui','cun','cuo',
  'da','dai','dan','dang','dao','de','dei','den','deng','di','dia','dian','diao','die','ding','diu','dong','dou','du','duan','dui','dun','duo',
  'e','ei','en','eng','er',
  'fa','fan','fang','fei','fen','feng','fiao','fo','fou','fu',
  'ga','gai','gan','gang','gao','ge','gei','gen','geng','gong','gou','gu','gua','guai','guan','guang','gui','gun','guo',
  'ha','hai','han','hang','hao','he','hei','hen','heng','hong','hou','hu','hua','huai','huan','huang','hui','hun','huo',
  'ji','jia','jian','jiang','jiao','jie','jin','jing','jiong','jiu','ju','juan','jue','jun',
  'ka','kai','kan','kang','kao','ke','kei','ken','keng','kong','kou','ku','kua','kuai','kuan','kuang','kui','kun','kuo',
  'la','lai','lan','lang','lao','le','lei','leng','li','lia','lian','liang','liao','lie','lin','ling','liu','lo','long','lou','lu','lv','luan','lue','lve','lun','luo',
  'ma','mai','man','mang','mao','me','mei','men','meng','mi','mian','miao','mie','min','ming','miu','mo','mou','mu',
  'na','nai','nan','nang','nao','ne','nei','nen','neng','ni','nian','niang','niao','nie','nin','ning','niu','nong','nou','nu','nv','nuan','nue','nve','nuo',
  'o','ou',
  'pa','pai','pan','pang','pao','pei','pen','peng','pi','pian','piao','pie','pin','ping','po','pou','pu',
  'qi','qia','qian','qiang','qiao','qie','qin','qing','qiong','qiu','qu','quan','que','qun',
  'ran','rang','rao','re','ren','reng','ri','rong','rou','ru','rua','ruan','rui','run','ruo',
  'sa','sai','san','sang','sao','se','sen','seng','sha','shai','shan','shang','shao','she','shei','shen','sheng','shi','shou','shu','shua','shuai','shuan','shuang','shui','shun','shuo','si','song','sou','su','suan','sui','sun','suo',
  'ta','tai','tan','tang','tao','te','tei','teng','ti','tian','tiao','tie','ting','tong','tou','tu','tuan','tui','tun','tuo',
  'wa','wai','wan','wang','wei','wen','weng','wo','wu',
  'xi','xia','xian','xiang','xiao','xie','xin','xing','xiong','xiu','xu','xuan','xue','xun',
  'ya','yan','yang','yao','ye','yi','yin','ying','yo','yong','you','yu','yuan','yue','yun',
  'za','zai','zan','zang','zao','ze','zei','zen','zeng','zha','zhai','zhan','zhang','zhao','zhe','zhei','zhen','zheng','zhi','zhong','zhou','zhu','zhua','zhuai','zhuan','zhuang','zhui','zhun','zhuo','zi','zong','zou','zu','zuan','zui','zun','zuo',
]);

export function stripPinyinDiacritics(text = '') {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Checks whether a single Latin word (plain or tone-marked, e.g. "Lin", "Feng",
 * "Jingjing", "Zhāng", "Ouyang") cleanly segments into 1..4 valid Mandarin Hanyu Pinyin syllables.
 * Rejects non-Pinyin words like "Koman", "Hello", "Soursdey", "Bong", "World".
 */
export function isValidPinyinWord(rawToken = '') {
  const cleaned = stripPinyinDiacritics(String(rawToken || '').trim())
    .replace(/ü/gi, 'v')
    .replace(/'/g, '')
    .toLowerCase();
  if (!cleaned || cleaned.length > 20 || !/^[a-z]+$/.test(cleaned)) return false;

  const n = cleaned.length;
  const dp = new Array(n + 1).fill(Infinity);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    if (dp[i] >= 4) continue;
    const maxLen = Math.min(6, n - i);
    for (let len = 1; len <= maxLen; len++) {
      const sub = cleaned.slice(i, i + len);
      if (len === 1 && (sub === 'm' || sub === 'n')) continue;
      if (VALID_PINYIN_SYLLABLES.has(sub)) {
        if (dp[i] + 1 < dp[i + len]) {
          dp[i + len] = dp[i] + 1;
        }
      }
    }
  }
  return dp[n] <= 4;
}

export const ENGLISH_BRAND_AND_PINYIN_NAME_RULES = `ENGLISH BRAND/TECH TERMS & HANYU PINYIN CHARACTER NAMES (MANDATORY):
- English Brands & Tech Terms (WHITELIST ONLY): Keep ONLY universal App, Tech, Luxury/Car Brand, and Acronym terms in proper English inside khmerText (e.g., 微信 -> WeChat, 抖音 -> TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email, BMW, Mercedes, Rolls-Royce, Land Rover, Range Rover, Porsche, Ferrari, Gucci). Example: "你加一下我的微信" -> "បន្ថែម WeChat ខ្ញុំផង។".
- Foreign Hotels, Places, Fabrics, Cartoon/Foreign Names & Non-Whitelist Loanwords (PURE KHMER SCRIPT ONLY): Write ALL non-Chinese foreign/Western/Japanese/cartoon/pet character names (e.g., 乌萨奇/Usagi -> អ៊ូសាហ្គី, 汤姆/Tom -> ថម, 杰瑞/Jerry -> ជេរី, 斯帕克/Spike -> ស្ប៉ៃក៍, 杰克/Jack -> ជែក) AND foreign hotel, restaurant, company, clothing, fabric, and social-feed loanwords phonetically or naturally in PURE KHMER SCRIPT — NEVER in English/Latin letters and NEVER split foreign names into fake Pinyin (e.g. NEVER write "Usagi", "U sa gi", "Tom", "Jerry", "Spike", "Colton", "Hilton", "Modal", "Moments"; write 科尔顿大饭店 -> សណ្ឋាគារកូលតុន, 莫代尔 -> ក្រណាត់ម៉ូដាល់, 朋友圈 -> ផុសក្នុង WeChat ឬ ផុសថ្មីៗ).
- Chinese Character Names in Spaced Hanyu Pinyin: Write ALL Chinese character names in capitalized Spaced Hanyu Pinyin (space between surname and given name or reduplicated pet name so TTS pronounces every syllable cleanly: 林峰 -> Lin Feng, 苏梅 -> Su Mei, 章菁菁 -> Zhang Jingjing, 灿灿 -> Can Can; NEVER glue like "Linfeng" or "Cancan"). Translate honorifics/titles into natural Khmer attached to the Pinyin name (e.g., 林总 -> លោកប្រធាន Lin, 林峰哥哥 -> បងប្រុស Lin Feng, 师兄 -> សិស្សច្បង).
- SERIES GLOSSARY PINYIN LOCK: Always keep the EXACT same Pinyin spelling for every character across ALL episodes per SERIES GLOSSARY (never drift e.g. Lin Feng -> Lin Fong).
- STRICT PROHIBITIONS RETAINED: Still strictly FORBID general English sentences, English verbs/slang mixed into Khmer (e.g., 没加 -> អត់ទាន់បានបន្ថែមគ្នាទេ, NEVER write "add", "ok", "check", "save", "share"), non-whitelist foreign/cartoon names or hotel/place/social words (like Usagi, Tom, Jerry, Spike, Colton, Grand, Hilton, Modal, Moments), Chinese characters (\\u4E00-\\u9FFF), Thai/Lao/Greek/Vietnamese script, and Romanized Khmer (e.g. soursdey, Koman, bong, oun) inside khmerText.`;

export const EXPRESSIVE_KHMER_DUBBING_RULES = `EXPRESSIVE SOUNDS, INTERJECTIONS & NATURAL DUBBING RULES:
- Understand the original audio emotion, speaker tone, character relationship, and surrounding dialogue before translating.
- Choose EXACTLY ONE final, natural, concise Khmer line per sourceCueId (balancing natural spoken dialogue, lip-sync pacing, and emotional delivery — never output multiple alternatives).
- Translate spoken dialogue and meaningful replies into natural Khmer. For a cue containing ONLY sounds or universal interjections/exclamations anyone understands directly from the original actor's voice (laughter like 哈哈/哈哈哈/呵呵/嘿嘿/嘻嘻/Hah/Haha/Ha/Heh/Hoho/hahaha and any laugh spelling, universal exclamations like 哇/哇哦/哦/喔/噢/哈/啊/呀/哎/哎呀/哎呦/唉/嗯/哼/呃/咦/诶/嘘/啧/嘶/wow/ohh/orr/haa/huh, coughs, sneezes, breathing, crying, yawning, groaning, or explicit environmental sound labels), use the local non-speech category (សំឡេងសើច, សំឡេងឧទាន, សំឡេងក្អក, etc.), never phonetic imitation or spoken narration; these cues skip TTS (skipTts=true, keepOriginal=true, Step 4 Smart original 100%) so the original actor's real voice is preserved. Do NOT skip genuine spoken replies or words such as 喂, 是, 好, 行, 嗯好, 哎好, 好啊, 是啊, or mixed cues like 咳咳，我没事 / 哇，好漂亮 / 哈哈哈你真有趣 — for mixed cues, translate the actual spoken dialogue cleanly and preserve negation and every spoken fact.
- Preserve meaningful spoken repetitions, hesitation, and emotional intensity in real dialogue. Do not imitate standalone non-speech effects.
- Use descriptive sound labels only for standalone non-speech or universal interjection cues, never for actual spoken dialogue.
- Context-aware examples:
  * 哈哈 / 哈哈哈 / 呵呵 / 嘿嘿 / 嘻嘻 / Hah / Haha / Ha / Heh / Hoho / hahaha -> សំឡេងសើច (laughter; skipTts=true, keepOriginal=true, keep original voice 100%)
  * 哇 / 哇哦 / 哦 / 喔 / 哈？ / 啊 / 嗯 / 哼 / 呃 / 咦 / 嘘 / 哎呀 / 哎呦 -> សំឡេងឧទាន (universal interjection; skip TTS & keep original voice)
  * 咳咳咳 -> សំឡេងក្អក (non-speech; skip TTS)
  * 喂 / 嗯好 / 哎好 / 好啊 / 是啊 -> translate naturally into spoken Khmer (NEVER skip)
  * 哇，好漂亮 / 哈哈哈你真有趣 -> translate the spoken dialogue naturally into Khmer (NEVER skip)
- Do not leave untranslated general English sentences, Chinese Hanzi, Thai/Lao script, or Romanized Khmer in spoken Khmer dialogue (ONLY whitelisted English Brand/Tech terms like WeChat/TikTok/WiFi/VIP/CEO/App/Live/QR/Facebook/YouTube/Telegram and capitalized Spaced Hanyu Pinyin character names like Lin Feng / Zhang Jingjing are allowed).
- ROMANTIC / COUPLE PRONOUN RULE (សព្វនាមសង្សារ/ប្ដីប្រពន្ធ/មនុស្សស្រឡាញ់គ្នា): When two characters are lovers, dating, engaged, married, or speaking affectionately as a romantic couple in Chinese (我/你), ALWAYS use natural Khmer "បង / អូន" (male ➜ female: self="បង", partner="អូន"; female ➜ male: self="អូន", partner="បង"). NEVER use generic/cold "ខ្ញុំ / អ្នក" between lovers unless the scene is an explicit breakup, cold estrangement, or bitter fight (e.g. female to boyfriend "我哪说什么了你怕啥" ➜ "អូននិយាយអីទៅ? បងខ្លាចស្អីគេ?").
- Preserve strict 1:1 sourceCueId mapping, character identity, and assigned voice; match original cue duration closely.`;

const EXPLICIT_FILLER_SET = new Set(EXPLICIT_FILLER_KHMERS);
const EXPLICIT_FILLER_REGEX = /^សូមរង់(?:ចា(?:ំ)?)?[\s.…។!?,:;~'"«»()\-–—]*$/u;
const CHINESE_HANZI_REGEX = /[\u3400-\u4dbf\u4e00-\u9fa5]/;
const FOREIGN_SCRIPT_LEAK_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\u0370-\u03FF\u1F00-\u1FFF\u0590-\u06FF\u0900-\u0DFF\u0E00-\u0EFF\u1000-\u109F\u0400-\u04FF\u3040-\u30FF\uAC00-\uD7AF\u1E00-\u1EFF]/;
const KHMER_LETTER_REGEX = /[\u1780-\u17B3]/;
const KHMER_LETTER_GLOBAL_REGEX = /[\u1780-\u17B3]/g;
const ANY_DIGIT_REGEX = /[0-9\u17E0-\u17E9\uFF10-\uFF19]/;
const NUMERIC_AND_PUNCT_ONLY_REGEX = /^[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,!?;:\-–—…%$€¥£+*/=()[\]{}"'«»។៕៖ៗ៘~～、，。！？：；]+$/u;
const MALFORMED_NUMERIC_FRAGMENT_REGEX = /^\s*[,،.]+\s*[0-9\u17E0-\u17E9\uFF10-\uFF19]+|^[\s!?;:។៕]+[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,]+[\s!?;:។៕]+$/u;
const LATIN_WORD_REGEX = /[A-Za-z\u00C0-\u024F0-9]+(?:-[A-Za-z\u00C0-\u024F0-9]+)*/g;
const NON_NAME_SENTENCE_HANZI_REGEX = /[我你他她它们們吗嗎呢吧的了不没沒这這什什么麼怎谁誰]/u;

export function isAllowedBrandOrTechTerm(token = '') {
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
    const ascii = stripPinyinDiacritics(String(name));
    for (const part of ascii.split(/[^A-Za-z]+/).filter((p) => p.length >= 2)) {
      allowed.add(part.toLowerCase());
    }
  }
  return allowed;
}

/**
 * Returns an array of disallowed Latin tokens inside khmerText.
 * Mirrors backend/utils/translationQuality.js findDisallowedLatinWords() exactly.
 */
export function findDisallowedLatinWords(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC');
  const rawMatches = [...km.matchAll(LATIN_WORD_REGEX)];
  if (rawMatches.length === 0) return [];

  const contextTokens = extractAllowedContextNameTokens(speaker);

  const tokens = [];
  for (const m of rawMatches) {
    const raw = m[0];
    const ascii = stripPinyinDiacritics(raw);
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

  const inPinyinPair = new Array(tokens.length).fill(false);
  const sourceForPair = String(sourceText || '');
  const sourceHasReduplicatedHanzi = /([\u3400-\u4DBF\u4E00-\u9FFF])\1/u.test(sourceForPair);
  const khmerHasLettersForPair = KHMER_LETTER_REGEX.test(km);
  for (let i = 0; i < tokens.length - 1; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const between = km.slice(a.end, b.start);
    if (/^\s+$/.test(between) && a.isValidPy && b.isValidPy) {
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

/**
 * Checks whether a Khmer-less translation for a short Chinese cue is legitimately
 * a pure English Brand/Tech term (e.g., "微信" -> "WeChat", "WiFi", "路虎攬勝" -> "Range Rover") or a pure
 * Spaced Hanyu Pinyin character-name callout (e.g., "沈念" -> "Shen Nian",
 * "林峰！" -> "Lin Feng!", "章菁菁" -> "Zhang Jingjing").
 * Mirrors backend/utils/translationQuality.js isValidPureAllowedLatinCue() exactly.
 */
export function isValidPureAllowedLatinCue(khmerText = '', sourceText = '', speaker = {}) {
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
const EXPRESSIVE_CHINESE_VOCALIZATION_REGEX =
  /^(?:[\s啊哦喔噢嗯哈呵呀哇哎咦诶欸哼咳嘘噓嘿嘻嘎呜唉呃唔呐嘛嗨哟呦喂嗷嘶哧咻嗚啧嘖呸切]+|[\s呢]{2,})[啊哦喔噢嗯哈呵呀哇哎咦诶欸哼咳嘘噓嘿嘻嘎呜唉呃唔呐嘛嗨哟呦喂嗷嘶哧咻嗚啧嘖呸切呢\s!！?？.。…~～、，,\-—]*$/u;
const EXPRESSIVE_LATIN_VOCALIZATION_REGEX =
  /^(?:(?:ha){2,}h*|(?:he){2,}h*|(?:hi){2,}|(?:ho){2,}h*|w+o+w+|wh?o+a+h*|h+u+h+|h+m+p+h+|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|o+r{2,}|o+o+h+|h+a+h*|h+e+h+|h+o+h+|s+h{2,}|p+f{2,}t*|t+s+k+|ahem+|a+r+g+h+|o+u+c+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|haha+|hehe+)(?:[\s,!?.…~\-—]+(?:(?:ha){2,}h*|(?:he){2,}h*|(?:hi){2,}|(?:ho){2,}h*|w+o+w+|wh?o+a+h*|h+u+h+|h+m+p+h+|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|o+r{2,}|o+o+h+|h+a+h*|h+e+h+|h+o+h+|e+r+|s+h{2,}|p+f{2,}t*|t+s+k+|ahem+|a+r+g+h+|o+u+c+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|haha+|hehe+))*[\s!?.…~\-—]*$|^(?:uh|ah|oh|eh|hm|um)+[\s,!?.…~\-—]+(?:uh|ah|oh|eh|hm|um)+[\s!?.…~\-—]*$/i;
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
  ['សំឡេងក្អក', /^(?:[嗯呃唔啊哦哎欸诶]*(?:咳+|咳嗽(?:声|聲)?|清嗓(?:子)?(?:声|聲)?|干咳|乾咳|轻咳|輕咳|咳嗽声|咳嗽聲)[嗯呃唔]*(?:咳+)?|cough(?:ing|s)?|ahem|សំឡេងក្អក)$/iu],
  ['សំឡេងកណ្ដាស់', /^(?:[嗯呃]*(?:打)?[喷噴]嚏(?:声|聲)?|阿嚏+|啊嚏+|sneeze|sneezing|សំឡេងកណ្ដាស់)$/iu],
  ['សំឡេងដកដង្ហើម', /^(?:喘息(?:声|聲)?|喘气声|喘氣聲|呼吸声|呼吸聲|倒吸一口凉气|倒吸一口涼氣|breathing|សំឡេងដកដង្ហើម)$/iu],
  ['សំឡេងសើច', /^(?:哈{2,}|呵{2,}|嘿{2,}|嘻{2,}|嘎{2,}|噗[嗤哧]|噗哈+|笑声|笑聲|大笑声|大笑聲|轻笑声|輕笑聲|laughter|laughing|laughs|(?:ha){2,}h*|(?:he){2,}h*|(?:hi){2,}|(?:ho){2,}h*|h+a+h*|h+e+h+|h+o+h+|haha+|hehe+|សំឡេងសើច)$/iu],
  ['សំឡេងយំ', /^(?:哭声|哭聲|抽泣(?:声|聲)?|啜泣(?:声|聲)?|呜咽(?:声|聲)?|嗚咽(?:声|聲)?|[呜嗚]{2,}|cry|crying|sobbing|weeping|សំឡេងយំ)$/iu],
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气声|嘆氣聲|叹息声|嘆息聲|sigh|sighing|សំឡេងដកដង្ហើមធំ)$/iu],
  ['សំឡេងស្រូបសំបោរ', /^(?:吸鼻涕(?:声|聲)?|吸鼻子(?:声|聲)?|抽鼻子(?:声|聲)?|擤鼻涕(?:声|聲)?|sniffing|សំឡេងស្រូបសំបោរ)$/iu],
  ['សំឡេងស្ងាប', /^(?:打哈欠(?:声|聲)?|打呵欠(?:声|聲)?|哈欠声|哈欠聲|yawning|សំឡេងស្ងាប)$/iu],
  ['សំឡេងថ្ងូរ', /^(?:呻吟声|呻吟聲|groaning|សំឡេងថ្ងូរ)$/iu],
  ['សំឡេងពោះរូស', /^(?:(?:咕[噜嚕])+|肚子(?:咕[噜嚕]|叫|响|響)(?:声|聲)?|胃(?:咕[噜嚕]|叫)(?:声|聲)?|stomach\s*(?:growl(?:ing)?|rumbl(?:e|ing))|សំឡេងពោះ(?:រូស|កូរ|រ៉ូស))$/iu],
  ['សំឡេងបរិយាកាស', /^(?:敲门声|敲門聲|门铃声|門鈴聲|电话铃声|電話鈴聲|脚步声|腳步聲|掌声|掌聲|鼓掌声|鼓掌聲|犬吠声|犬吠聲|狗叫声|狗叫聲|雷声|雷聲|雨声|雨聲|风声|風聲|爆炸声|爆炸聲|枪声|槍聲|玻璃碎裂声|玻璃碎裂聲|背景音乐|背景音樂|音效|打嗝(?:声|聲)?|打呼[噜嚕]?(?:声|聲)?|呼[噜嚕](?:声|聲)?|鼾(?:声|聲)|咽口水(?:声|聲)?|吞咽(?:声|聲)?|吞嚥(?:声|聲)?|心跳(?:声|聲)|扑通(?:扑通)?|撲通(?:撲通)?|咔[嚓擦]|哗啦(?:哗啦)?|嘩啦(?:嘩啦)?|叮咚|叮[铃鈴]|哐当|哐當|咣当|嘎吱|吱呀|巴掌(?:声|聲)|耳光(?:声|聲)|马蹄(?:声|聲)|馬蹄(?:声|聲)|水流(?:声|聲)|钟声|鐘聲|铃声|鈴聲|手机响|手機響|砰+|啪+|咚+|唰+|嗖+|咻+|សំឡេងបរិយាកាស)$/iu],
  ['សំឡេងឧទាន', /^(?:[哇哦喔噢嗷哈啊呀哎唉哟呦嗯哼呃咦诶欸唔嘿嘘噓啧嘖嘶呸切]+|w+o+w+|wh?o+a+h*|o+h+|o+r{2,}|o{3,}|o+o+h+|h+a+|a+h+|h+u+h+|h+m+|u+h+|u+m+|e+h+|h+m+p+h+|s+h{2,}|t+s+k+|p+f{2,}t*|o+u+c+h+|a+r+g+h+|u+g+h+|o+o+f+|s+i+g+h+|a+i+y+[ao]+|gasp(?:ing)?|scream(?:ing)?|សំឡេងឧទាន)$/iu],
];
const BRACKETED_SOUND_RULES = [
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气|嘆氣|叹息|嘆息|sighs?)$/iu],
  ['សំឡេងដកដង្ហើម', /^(?:喘气|喘氣|深呼吸|呼吸|喘息|pant(?:s|ing)?)$/iu],
  ['សំឡេងសើច', /^(?:笑|大笑|轻笑|輕笑|冷笑|苦笑|laughs?|chuckl(?:e|es|ing)|giggl(?:e|es|ing))$/iu],
  ['សំឡេងយំ', /^(?:哭|哭泣|哭笑|大哭|sobs?|weeps?|cries)$/iu],
  ['សំឡេងឧទាន', /^(?:gasps?|screams?)$/iu],
  ['សំឡេងថ្ងូរ', /^(?:呻吟|痛苦呻吟|groans?)$/iu],
  ['សំឡេងស្ងាប', /^(?:yawns?)$/iu],
  ['សំឡេងស្រូបសំបោរ', /^(?:sniffs?)$/iu],
  ['សំឡេងកណ្ដាស់', /^(?:sneezes?)$/iu],
  ['សំឡេងពោះរូស', /^(?:(?:咕[噜嚕])+|肚子叫|肚子响|肚子響|肚子咕[噜嚕])$/u],
  ['សំឡេងបរិយាកាស', /^(?:敲门|敲門|门铃|門鈴|电话铃响|電話鈴響|鼓掌|狗叫|雷鸣|雷鳴|音乐|音樂|玻璃碎裂|沉默|安静|安靜|打嗝|打呼[噜嚕]?|咽口水|吞咽|吞嚥|心跳)$/u],
];

export function getNonSpeechLabel(source = '') {
  const raw = String(source || '').normalize('NFKC').trim();
  if (!raw) return '';
  const bracketed = /^(?:\[.*\]|\(.*\)|【.*】)$/su.test(raw);
  const inner = raw.replace(/[\]】)]\s*[[【(]/gu, ' ').replace(/[[\]【】()]/gu, '');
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

const SHORT_ENGLISH_DIALOGUE_CUES = new Set([
  'yeah', 'yep', 'yup', 'yes', 'no', 'nope', 'okay', 'ok', 'sure', 'right', 'alright', 'all right',
]);

export function isShortEnglishDialogueCue(text = '') {
  const normalized = String(text || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/^[^a-z]+|[^a-z]+$/g, '')
    .replace(/\s+/g, ' ');
  return SHORT_ENGLISH_DIALOGUE_CUES.has(normalized);
}

export function shouldSkipNonSpeechTts(seg = {}) {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') return false;
  const source = getSegmentChineseText(seg) || String(seg.spokenAudioText || '').trim();
  if (isShortEnglishDialogueCue(source)) return false;
  if (seg.keepOriginal === true) return true;
  if (getNonSpeechLabel(source)) return true;
  if (source) return false;
  const km = getSegmentKhmerText(seg);
  return Boolean(km && getNonSpeechLabel(km));
}

const MIXED_BRACKET_SOUND_BODY =
  '(?:[\\p{L}\\p{M}\\p{N}]{1,12}的)?(?:笑声|笑聲|大笑声|大笑聲|轻笑声|輕笑聲|冷笑|苦笑|大笑|轻笑|輕笑|笑|哭声|哭聲|大哭|哭泣|哭|叹气声|嘆氣聲|叹息声|嘆息聲|叹气|嘆氣|叹息|嘆息|咳嗽声|咳嗽聲|咳嗽|轻咳|輕咳|干咳|乾咳|咳+|喘气声|喘氣聲|喘气|喘氣|喘息|深呼吸|吸鼻涕|打哈欠|打呵欠|呻吟|喷嚏|噴嚏|阿嚏|啊嚏|咽口水|抽泣|啜泣|呜咽|嗚咽|laughs?|laughing|laughter|chuckl(?:e|es|ing)|giggl(?:e|es|ing)|snick(?:er|ers|ering)|sigh(?:s|ing)?|cr(?:y|ies|ying)|sobs?|sobbing|weep(?:s|ing)?|gasp(?:s|ing)?|cough(?:s|ing)?|ahem|pant(?:s|ing)?|groan(?:s|ing)?|scream(?:s|ing)?|yawn(?:s|ing)?|sniff(?:s|ing)?|sneez(?:e|es|ing))';

const MIXED_VOCAL_TOKEN_REGEX = new RegExp(
  `(?:【\\s*${MIXED_BRACKET_SOUND_BODY}\\s*】|（\\s*${MIXED_BRACKET_SOUND_BODY}\\s*）|\\(\\s*${MIXED_BRACKET_SOUND_BODY}\\s*\\)|\\[\\s*${MIXED_BRACKET_SOUND_BODY}\\s*\\]|哈{2,}|呵{2,}|嘿{2,}|嘻{2,}|嘎{2,}|噗[嗤哧]|噗哈+|[呜嗚]{2,}|咳{2,}|哼{2,}|\\b(?:a+(?:ha){2,}h*|(?:ha){2,}h*|(?:he){2,}h*|(?:hi){2,}h*|(?:ho){2,}h*)\\b)`,
  'giu'
);
const MIXED_LEADING_SINGLE_HENG_REGEX = /^([\s，。！？、,.!?…~～\-—：:；;]*)(哼)(?=[\s，。！？、,.!?…~～\-—：:；;]+)/u;
const MIXED_TRAILING_SINGLE_HENG_REGEX = /([\s，。！？、,.!?…~～\-—：:；;]+)(哼)([\s，。！？、,.!?…~～\-—：:；;]*)$/u;
const MIXED_TRIM_PUNCT_REGEX = /^[\s，。！？、,.!?…~～\-—：:；;]+|[\s，。！？、,.!?…~～\-—：:；;]+$/gu;
const MIXED_HAS_CONTENT_REGEX = /[\p{L}\p{N}]/u;

function resolveMixedCueSourceText(segOrText) {
  if (typeof segOrText === 'string') return segOrText;
  if (!segOrText || typeof segOrText !== 'object') return '';
  return String(
    segOrText.originalChineseText ||
      segOrText.chineseText ||
      segOrText.sourceText ||
      segOrText.source ||
      segOrText.text ||
      ''
  );
}

function countMixedVocalUnits(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return 1;
  if (/^[[(（【].*[\])）】]$/su.test(clean)) return 2;
  const hanziCount = (clean.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  if (hanziCount > 0) return Math.min(6, Math.max(1, hanziCount));
  const latinLetters = clean.replace(/[^A-Za-z]/g, '').length;
  if (latinLetters > 0) return Math.min(6, Math.max(2, Math.round(latinLetters / 2)));
  return 2;
}

function countMixedDialogueUnits(text = '') {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  const cjkAndKhmer = (clean.match(/[\u3400-\u4DBF\u4E00-\u9FFF\u1780-\u17FF]/g) || []).length;
  const latinWords = (clean.match(/[A-Za-z0-9]+/g) || []).length;
  const units = cjkAndKhmer + latinWords * 2;
  return units > 0 ? units : 1;
}

export function detectMixedVocalizationCue(segOrText = '') {
  const empty = { isMixed: false, kind: null, vocalPart: '', dialoguePart: '', tokens: [] };
  const raw = resolveMixedCueSourceText(segOrText).normalize('NFKC').trim();
  if (!raw) return empty;
  if (isShortEnglishDialogueCue(raw)) return empty;
  if (getNonSpeechLabel(raw)) return empty;
  if (isExpressiveVocalizationSource(raw)) return empty;

  const matches = [];
  MIXED_VOCAL_TOKEN_REGEX.lastIndex = 0;
  let m;
  while ((m = MIXED_VOCAL_TOKEN_REGEX.exec(raw)) !== null) {
    matches.push({ start: m.index, end: m.index + m[0].length, text: m[0] });
  }

  const overlapsExisting = (start, end) =>
    matches.some((existing) => start < existing.end && end > existing.start);

  const leadHeng = raw.match(MIXED_LEADING_SINGLE_HENG_REGEX);
  if (leadHeng) {
    const start = leadHeng[1].length;
    const end = start + leadHeng[2].length;
    if (!overlapsExisting(start, end)) {
      matches.push({ start, end, text: leadHeng[2] });
    }
  }

  const trailHeng = raw.match(MIXED_TRAILING_SINGLE_HENG_REGEX);
  if (trailHeng) {
    const end = raw.length - trailHeng[3].length;
    const start = end - trailHeng[2].length;
    if (!overlapsExisting(start, end)) {
      matches.push({ start, end, text: trailHeng[2] });
    }
  }

  if (matches.length === 0) return empty;
  matches.sort((a, b) => a.start - b.start);

  const tokens = matches.map((hit) => hit.text);
  const firstStart = matches[0].start;
  const lastEnd = matches[matches.length - 1].end;
  const beforeFirst = raw.slice(0, firstStart).replace(MIXED_TRIM_PUNCT_REGEX, '');
  const afterLast = raw.slice(lastEnd).replace(MIXED_TRIM_PUNCT_REGEX, '');
  const allContiguous = matches.every((hit, idx) =>
    idx === 0 || !raw.slice(matches[idx - 1].end, hit.start).replace(MIXED_TRIM_PUNCT_REGEX, '')
  );

  let kind = 'embedded';
  let vocalPart = tokens.join(' ');
  let dialoguePart = '';
  if (allContiguous && !beforeFirst && afterLast) {
    kind = 'leading';
    vocalPart = raw.slice(firstStart, lastEnd).trim();
    dialoguePart = raw
      .slice(lastEnd)
      .replace(/^[\s，。！？、,.!?…~～\-—：:；;]+/u, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  } else if (allContiguous && beforeFirst && !afterLast) {
    kind = 'trailing';
    vocalPart = raw.slice(firstStart, lastEnd).trim();
    dialoguePart = raw
      .slice(0, firstStart)
      .replace(/[\s，、,;：:~～\-—]+$/u, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  } else {
    let dialogueRaw = '';
    let cursor = 0;
    for (const hit of matches) {
      dialogueRaw += raw.slice(cursor, hit.start);
      if (cursor > 0 && hit.start > cursor) dialogueRaw += ' ';
      cursor = hit.end;
    }
    dialogueRaw += raw.slice(cursor);
    dialoguePart = dialogueRaw
      .replace(/^[\s，、,;：:~～\-—]+|[\s，、,;：:~～\-—]+$/gu, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  if (!dialoguePart || !MIXED_HAS_CONTENT_REGEX.test(dialoguePart)) return empty;
  if (getNonSpeechLabel(dialoguePart)) return empty;

  return {
    isMixed: true,
    kind,
    vocalPart,
    dialoguePart,
    tokens,
  };
}

export function splitMixedVocalizationCue(text = '', startSec = 0, endSec = 0, opts = {}) {
  const detection = detectMixedVocalizationCue(text);
  if (!detection.isMixed) {
    return { split: false, reason: 'not_mixed', isMixed: false };
  }
  if (detection.kind === 'embedded') {
    return { split: false, reason: 'embedded_not_splittable', isMixed: true };
  }
  const start = Number(startSec);
  const end = Number(endSec);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { split: false, reason: 'invalid_duration', isMixed: true };
  }

  const minSpanSec = Number.isFinite(Number(opts.minSpanSec)) ? Number(opts.minSpanSec) : 0.35;
  const totalDur = end - start;
  const vocalUnits = countMixedVocalUnits(detection.vocalPart);
  const dialogueUnits = countMixedDialogueUnits(detection.dialoguePart);
  const totalUnits = vocalUnits + dialogueUnits;
  const vocalRatio = totalUnits > 0
    ? Math.min(0.55, Math.max(0.15, vocalUnits / totalUnits))
    : 0.25;
  const vocalDur = Number((totalDur * vocalRatio).toFixed(3));
  const dialogueDur = Number((totalDur - vocalDur).toFixed(3));

  if (vocalDur < minSpanSec || dialogueDur < minSpanSec) {
    return { split: false, reason: 'span_too_short', isMixed: true };
  }

  if (detection.kind === 'leading') {
    const splitPoint = Number((start + vocalDur).toFixed(3));
    return {
      split: true,
      kind: 'leading',
      vocalSpan: { startSec: start, endSec: splitPoint, text: detection.vocalPart },
      dialogueSpan: { startSec: splitPoint, endSec: end, text: detection.dialoguePart },
      tokens: detection.tokens,
    };
  }

  const splitPoint = Number((end - vocalDur).toFixed(3));
  return {
    split: true,
    kind: 'trailing',
    vocalSpan: { startSec: splitPoint, endSec: end, text: detection.vocalPart },
    dialogueSpan: { startSec: start, endSec: splitPoint, text: detection.dialoguePart },
    tokens: detection.tokens,
  };
}

export function isExpressiveVocalizationSource(text = '') {
  const norm = String(text || '').normalize('NFC').trim();
  if (!norm) return false;
  return (
    EXPRESSIVE_CHINESE_VOCALIZATION_REGEX.test(norm) ||
    EXPRESSIVE_LATIN_VOCALIZATION_REGEX.test(norm)
  );
}

export function isPureDescriptiveSoundLabel(khmerText = '') {
  const norm = String(khmerText || '')
    .normalize('NFC')
    .replace(/^[[(（【]+|[\])）】]+$/g, '')
    .replace(/[\s.…។!?,:;~'"«»\-–—]+$/gu, '')
    .trim();
  if (!norm) return false;
  return DESCRIPTIVE_SOUND_LABELS.has(norm);
}

export function containsChineseHanzi(text = '') {
  return CHINESE_HANZI_REGEX.test(String(text || '').normalize('NFC'));
}

export function containsForeignScriptLeak(text = '') {
  return FOREIGN_SCRIPT_LEAK_REGEX.test(String(text || '').normalize('NFC'));
}

export function isNumericOnlySource(sourceText = '') {
  const norm = String(sourceText || '').normalize('NFC').trim();
  if (!norm) return false;
  if (containsChineseHanzi(norm)) return false;
  if (/[A-Za-z]{2,}/.test(norm)) return false;
  return ANY_DIGIT_REGEX.test(norm) && NUMERIC_AND_PUNCT_ONLY_REGEX.test(norm);
}

export function verifiedDialogueGender(segment = {}) {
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
export function validateKhmerAcknowledgment(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').replace(/[\s\u200B-\u200D\uFEFF។៕!?？！，,.\u2026៖:;/|]+/gu, '');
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

/**
 * When a user switches a clip's voice/gender between male and female on a standalone
 * acknowledgment cue (e.g. 是 / 好的 / 嗯 -> បាទ។ <-> ចាស។), return an immutable text
 * patch aligning បាទ <-> ចាស to the target gender while preserving punctuation.
 */
export function buildAlignedAcknowledgmentTextPatch(seg, targetGender = '') {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') {
    return null;
  }
  const g = String(targetGender || '').trim().toLowerCase();
  if (g !== 'male' && g !== 'female') return null;
  const cn = String(seg.chineseText || seg.originalChineseText || seg.originalText || seg.original || seg.textZh || '').trim();
  const km = String(seg.khmerText || seg.khmer || seg.khmerTranslatedText || seg.textKh || '').trim();
  if (!cn || !km) return null;
  const ackRes = validateKhmerAcknowledgment(km, cn, {
    ...seg,
    verifiedSpeakerGender: g,
    gender: g,
    voiceGender: g,
    speakerGender: g === 'female' ? 'FEMALE' : 'MALE',
    speakerReviewNeeded: false,
    unverifiedSpeaker: false,
    characterVoiceConflict: false,
    speakerStatus: 'verified',
  });
  if (ackRes.valid || ackRes.code !== 'ACKNOWLEDGMENT_GENDER_MISMATCH') return null;
  const trail = km.match(/([.…។!?？！]+)$/)?.[1] || '។';
  const aligned = g === 'male' ? `បាទ${trail}` : `ចាស${trail}`;
  if (aligned === km) return null;
  return {
    khmer: aligned,
    khmerText: aligned,
    khmerTranslatedText: aligned,
    ...(seg.textKh !== undefined ? { textKh: aligned } : {}),
    ...(seg.translationWarning === 'ACKNOWLEDGMENT_GENDER_MISMATCH' ? { translationWarning: null } : {}),
    _ackGenderAutoAligned: true,
  };
}

export function validateKhmerTranslationQuality(khmerText = '', sourceText = '', speaker = {}) {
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

export function getSegmentKhmerText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(seg.khmer || seg.khmerText || seg.khmerTranslatedText || seg.text || '')
    .normalize('NFC')
    .trim();
}

export function getSegmentChineseText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  return String(
    seg.chineseText ||
      seg.originalChineseText ||
      seg.textZh ||
      seg.originalText ||
      seg.original ||
      seg.chinese ||
      ''
  )
    .normalize('NFC')
    .trim();
}

export function stripPunctuationForSpeech(text = '') {
  return String(text || '')
    .normalize('NFC')
    .replace(/[*_~`#<>[\]{}|\\]/g, ' ')
    .replace(/[\s\-–—….:,;!?«»"“”'()។៕៖ៗ៘៙៚]+/gu, '')
    .trim();
}

export function isExplicitFillerKhmer(text = '') {
  const raw = String(text || '').normalize('NFC').trim();
  if (!raw) return false;
  if (EXPLICIT_FILLER_REGEX.test(raw)) return true;
  const strippedTrailing = raw.replace(/[\s.…។!?,:;~'"«»()\-–—]+$/gu, '').trim();
  return EXPLICIT_FILLER_SET.has(strippedTrailing);
}

export function findRepeatedJunkKhmerSet(segments = [], { maxLen = 40, minCount = 5 } = {}) {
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

export function isNonChineseAsrHallucination(seg) {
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
  if (isShortEnglishDialogueCue(sourceText)) return false;

  return !containsChineseHanzi(sourceText);
}

export function isSegmentTextBroken(seg, repeatedJunkSet = null) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return true;
  if (seg.ttsStatus === 'skipped_non_speech' || seg.status === 'skipped_non_speech') return false;
  const km = getSegmentKhmerText(seg);
  const cn = getSegmentChineseText(seg);
  if (!validateKhmerTranslationQuality(km, cn, seg).valid) return true;
  if (repeatedJunkSet && repeatedJunkSet.has(km)) return true;
  return false;
}

export function isSegmentVoiceBroken(seg, { repeatedJunkSet = null, audioExistsOnDisk = null } = {}) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return false;
  if (
    seg.skipTts === true ||
    seg.skipTTS === true ||
    seg.ttsStatus === 'skipped_non_speech' ||
    seg.status === 'skipped_non_speech' ||
    seg.ttsStatus === 'empty_text'
  ) {
    return false;
  }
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

export function scanEpisodeBrokenSegments(ep, { checkAudioFileFn = null } = {}) {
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

export function scanSeriesBrokenSegments(episodes = [], { checkAudioFileFn = null } = {}) {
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

export const KHMER_TRANSLATION_POLICY_VERSION = 'v14_brand_english_pinyin_names';

export function isSuspiciouslyShortKhmerTranslation(source = '', khmer = '') {
  const cn = String(source || '');
  if (isExpressiveVocalizationSource(cn)) return false;
  const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  const kmStr = String(khmer || '');
  const khmerLetterCount = (kmStr.match(KHMER_LETTER_GLOBAL_REGEX) || []).length;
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

