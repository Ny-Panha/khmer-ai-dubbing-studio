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
  'bmw', 'benz', 'mercedes', 'ferrari', 'porsche', 'audi', 'tesla',
  'gucci', 'chanel', 'hermes', 'dior', 'lv', 'prada', 'rolex', 'cartier',
  'starbucks', 'kfc', 'shopee', 'lazada', 'grab', 'uber',
  'b1', 'b2', 'b3', 'f1', 'v1', 'v2', 'ss', 'sss', 'sr', 'ssr', 'ur', 'npc', 'pk', 'ko',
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
- English Brands & Tech Terms: Keep universal App, Brand, and Tech terms in proper English inside khmerText (e.g., 微信 -> WeChat, 抖音 -> TikTok, WiFi, VIP, CEO, App, Live, QR, Facebook, YouTube, Telegram, iPhone, CCTV, ICU, DNA, GPS, ATM, SMS, Email). Example: "你加一下我的微信" -> "បន្ថែម WeChat ខ្ញុំផង។".
- Chinese Character Names in Spaced Hanyu Pinyin: Write ALL Chinese character names in capitalized Spaced Hanyu Pinyin (space between surname and given name so TTS pronounces every syllable cleanly: 林峰 -> Lin Feng, 苏梅 -> Su Mei, 章菁菁 -> Zhang Jingjing; NEVER glue like "Linfeng"). Translate honorifics/titles into natural Khmer attached to the Pinyin name (e.g., 林总 -> លោកប្រធាន Lin, 林峰哥哥 -> បងប្រុស Lin Feng, 师兄 -> សិស្សច្បង).
- SERIES GLOSSARY PINYIN LOCK: Always keep the EXACT same Pinyin spelling for every character across ALL episodes per SERIES GLOSSARY (never drift e.g. Lin Feng -> Lin Fong).
- STRICT PROHIBITIONS RETAINED: Still strictly FORBID general English sentences/words, Chinese characters (\\u4E00-\\u9FFF), Thai/Lao/Greek/Vietnamese script, and Romanized Khmer (e.g. soursdey, Koman, bong, oun) inside khmerText.`;

export const EXPRESSIVE_KHMER_DUBBING_RULES = `EXPRESSIVE SOUNDS, INTERJECTIONS & NATURAL DUBBING RULES:
- Understand the original audio emotion, speaker tone, character relationship, and surrounding dialogue before translating.
- Choose EXACTLY ONE final, natural, concise Khmer line per sourceCueId (balancing natural spoken dialogue, lip-sync pacing, and emotional delivery — never output multiple alternatives).
- Translate spoken dialogue, meaningful interjections and hesitation into natural Khmer. For a cue containing only sounds (including 嗯咳咳, 呃咳咳, cough with sniffing, sneezing, breathing, crying, yawning, groaning, or explicit environmental sound labels), use the local non-speech category, never phonetic imitation or spoken narration. Do not remove genuine replies such as 嗯, 哦, 啊, 哼, 喂, or 嗯好. For mixed cues like 咳咳，我没事, omit the cough and translate the actual dialogue; preserve negation and every spoken fact. For standalone non-speech coughs, sneezes, breathing and pure laughter, return the corresponding Khmer sound label (not a phonetic imitation); these cues must not be synthesized. For mixed dialogue and sound effects, translate only the spoken words.
- Preserve meaningful spoken repetitions, hesitation, and emotional intensity. Do not imitate standalone non-speech effects.
- Use descriptive sound labels only for standalone non-speech cues, never for actual spoken dialogue.
- Context-aware examples (adapt tone & intensity to scene):
  * 哈哈哈 -> សំឡេងសើច (pure laughter; skip TTS)
  * 呵呵 / hehehe -> ហេហេហេ... / ហ៊ីហ៊ី...
  * 呢呢呢 -> អឹ... អឺ... / នែ... នែ... (តាមបរិបទស្ទាក់ស្ទើរ/អង្វរ)
  * 啊 / 呀啊 -> អា៎! / យ៉ា៎! / អូយ! (តាមអារម្មណ៍ភ្ញាក់ផ្អើល ឬឈឺចាប់)
  * 啊啊啊 -> អា៎! អា៎! អា៎!
  * 啊呃啊 -> អា៎... អឺ... អា៎!
  * 咳咳咳 -> សំឡេងក្អក (non-speech; skip TTS)
  * 嗯嗯嗯 -> អ៊ឹម... អ៊ឹម...
  * 哼 -> ហ៊ឹស!
  * 唉 -> ហ៊ឺ...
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
const NUMERIC_AND_PUNCT_ONLY_REGEX = /^[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,!?;:\-–—…%$€¥£+*/=()\[\]{}"'«»។៕៖ៗ៘~～、，。！？：；]+$/u;
const MALFORMED_NUMERIC_FRAGMENT_REGEX = /^\s*[,،.]+\s*[0-9\u17E0-\u17E9\uFF10-\uFF19]+|^[\s!?;:។៕]+[\s0-9\u17E0-\u17E9\uFF10-\uFF19.,]+[\s!?;:។៕]+$/u;
const LATIN_WORD_REGEX = /[A-Za-z\u00C0-\u024F0-9]+(?:-[A-Za-z\u00C0-\u024F0-9]+)*/g;
const NON_NAME_SENTENCE_HANZI_REGEX = /[我你他她它们們吗嗎呢吧的了不没沒这這什什么麼怎谁誰]/u;

export function isAllowedBrandOrTechTerm(token = '') {
  const clean = stripPinyinDiacritics(String(token || '').trim()).toLowerCase();
  if (!clean) return false;
  return ALLOWED_ENGLISH_BRAND_TECH_TERMS.has(clean);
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

  const disallowed = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.isBrand || t.inContext) continue;
    if (inPinyinPair[i]) continue;
    if (t.isValidPy && !t.isStopword) continue;
    disallowed.push(t.raw);
  }
  return disallowed;
}

/**
 * Checks whether a Khmer-less translation for a short Chinese cue is legitimately
 * a pure English Brand/Tech term (e.g., "微信" -> "WeChat", "WiFi") or a pure
 * Spaced Hanyu Pinyin character-name callout (e.g., "沈念" -> "Shen Nian",
 * "林峰！" -> "Lin Feng!", "章菁菁" -> "Zhang Jingjing").
 * Mirrors backend/utils/translationQuality.js isValidPureAllowedLatinCue() exactly.
 */
export function isValidPureAllowedLatinCue(khmerText = '', sourceText = '', speaker = {}) {
  const km = String(khmerText || '').normalize('NFC').trim();
  const cn = String(sourceText || '').normalize('NFC').trim();
  if (!km || !cn) return false;

  const rawMatches = [...km.matchAll(LATIN_WORD_REGEX)];
  const meaningfulTokens = rawMatches
    .map((m) => stripPinyinDiacritics(m[0]))
    .filter((tok) => tok.replace(/[^A-Za-z]/g, '').length >= 2);
  if (meaningfulTokens.length === 0) return false;

  if (findDisallowedLatinWords(km, cn, speaker).length > 0) return false;

  const hanziCount = (cn.match(/[\u3400-\u4DBF\u4E00-\u9FFF]/g) || []).length;
  if (meaningfulTokens.every((tok) => isAllowedBrandOrTechTerm(tok))) {
    return hanziCount <= 6;
  }

  if (hanziCount > 6) return false;
  if (NON_NAME_SENTENCE_HANZI_REGEX.test(cn)) return false;
  if (meaningfulTokens.length > 6) return false;
  return true;
}
const EXPRESSIVE_CHINESE_VOCALIZATION_REGEX =
  /^(?:[\s啊哦嗯哈呵呀哇哎咦哼咳嘘嘿嘎呜唉呃唔呐嘛嗨哟喂嗷嘶哧咻嗚]+|[\s呢]{2,})[啊哦嗯哈呵呀哇哎咦哼咳嘘嘿嘎呜唉呃唔呐嘛嗨哟喂嗷嘶哧咻嗚呢\s!！?？.。…~～、，,\-—]*$/u;
const EXPRESSIVE_LATIN_VOCALIZATION_REGEX =
  /^(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|h+m{2,}|u+m{2,}|u+h{2,}|a+h{2,}|e+h{2,}|o+h{2,}|sh{2,}|pfft+|tsk+|ahem+|argh+|ouch+|sigh+|haha+|hehe+)(?:[\s,!?.…~\-—]+(?:(?:ha){2,}|(?:he){2,}|(?:hi){2,}|(?:ho){2,}|h+m+|u+m+|u+h+|a+h+|e+h+|o+h+|e+r+|sh+|pfft+|tsk+|ahem+|argh+|ouch+|sigh+|haha+|hehe+))*[\s!?.…~\-—]*$|^(?:uh|ah|oh|eh|hm|um)+[\s,!?.…~\-—]+(?:uh|ah|oh|eh|hm|um)+[\s!?.…~\-—]*$/i;
const DESCRIPTIVE_SOUND_LABELS = new Set([
  'សើច',
  'សំឡេងសើច',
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
  ['សំឡេងសើច', /^(?:哈{2,}|呵{3,}|嘿嘿嘿+|笑声|笑聲|大笑声|大笑聲|轻笑声|輕笑聲|laughter|(?:ha){2,}|សំឡេងសើច)$/iu],
  ['សំឡេងយំ', /^(?:哭声|哭聲|抽泣(?:声|聲)?|啜泣(?:声|聲)?|呜咽(?:声|聲)?|嗚咽(?:声|聲)?|[呜嗚]{2,}|crying|sobbing|សំឡេងយំ)$/iu],
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气声|嘆氣聲|叹息声|嘆息聲|sighing|សំឡេងដកដង្ហើមធំ)$/iu],
  ['សំឡេងស្រូបសំបោរ', /^(?:吸鼻涕(?:声|聲)?|吸鼻子(?:声|聲)?|抽鼻子(?:声|聲)?|擤鼻涕(?:声|聲)?|sniffing|សំឡេងស្រូបសំបោរ)$/iu],
  ['សំឡេងស្ងាប', /^(?:打哈欠(?:声|聲)?|打呵欠(?:声|聲)?|哈欠声|哈欠聲|yawning|សំឡេងស្ងាប)$/iu],
  ['សំឡេងថ្ងូរ', /^(?:呻吟声|呻吟聲|groaning|សំឡេងថ្ងូរ)$/iu],
  ['សំឡេងបរិយាកាស', /^(?:敲门声|敲門聲|门铃声|門鈴聲|电话铃声|電話鈴聲|脚步声|腳步聲|掌声|掌聲|鼓掌声|鼓掌聲|犬吠声|犬吠聲|狗叫声|狗叫聲|雷声|雷聲|雨声|雨聲|风声|風聲|爆炸声|爆炸聲|枪声|槍聲|玻璃碎裂声|玻璃碎裂聲|背景音乐|背景音樂|音效|សំឡេងបរិយាកាស)$/iu],
];
const BRACKETED_SOUND_RULES = [
  ['សំឡេងដកដង្ហើមធំ', /^(?:叹气|嘆氣|叹息|嘆息)$/u],
  ['សំឡេងដកដង្ហើម', /^(?:喘气|喘氣|深呼吸|呼吸|喘息)$/u],
  ['សំឡេងសើច', /^(?:笑|大笑|轻笑|輕笑|冷笑|苦笑)$/u],
  ['សំឡេងយំ', /^(?:哭|哭泣|哭笑|大哭)$/u],
  ['សំឡេងថ្ងូរ', /^(?:呻吟|痛苦呻吟)$/u],
  ['សំឡេងបរិយាកាស', /^(?:敲门|敲門|门铃|門鈴|电话铃响|電話鈴響|鼓掌|狗叫|雷鸣|雷鳴|音乐|音樂|玻璃碎裂|沉默|安静|安靜)$/u],
];

export function getNonSpeechLabel(source = '') {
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

export function shouldSkipNonSpeechTts(seg = {}) {
  if (!seg || typeof seg !== 'object' || seg.userAdded || seg.manualTextOverridden || seg.translationSource === 'manual') return false;
  const source = getSegmentChineseText(seg) || String(seg.spokenAudioText || '').trim();
  return Boolean(getNonSpeechLabel(source));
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
    .replace(/^[\[\(（【]+|[\]\)）】]+$/g, '')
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

  return !containsChineseHanzi(sourceText);
}

export function isSegmentTextBroken(seg, repeatedJunkSet = null) {
  if (shouldSkipNonSpeechTts(seg)) return false;
  if (!seg || typeof seg !== 'object') return true;
  const km = getSegmentKhmerText(seg);
  const cn = getSegmentChineseText(seg);
  if (!validateKhmerTranslationQuality(km, cn, seg).valid) return true;
  if (repeatedJunkSet && repeatedJunkSet.has(km)) return true;
  return false;
}

export function isSegmentVoiceBroken(seg, { repeatedJunkSet = null, audioExistsOnDisk = null } = {}) {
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

