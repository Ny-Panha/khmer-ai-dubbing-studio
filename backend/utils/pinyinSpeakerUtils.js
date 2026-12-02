'use strict';

let pinyinFn = null;
try {
  ({ pinyin: pinyinFn } = require('pinyin-pro'));
} catch (_) {
  pinyinFn = null;
}

const HANZI_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const PURE_HANZI_RE = /^[\u3400-\u4dbf\u4e00-\u9fff]+$/;

// Generic/role labels that already have canonical Khmer equivalents in speakerRegistry.js
const GENERIC_CHINESE_ROLES = new Set([
  '旁白', '解说', '播音', '主持人', '系统', '系统提示',
  '女主', '女主角', '男主', '男主角', '总裁', '夫人', '小姐',
]);

function capitalizeSyllable(syl = '') {
  const s = String(syl || '').trim();
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/**
 * Universally converts any Chinese character name into clean, tone-marked Pinyin
 * for speaker/character display across ALL series (e.g. "林川" -> "Lín Chuān",
 * "章菁菁" -> "Zhāng Jīngjīng", "姜薇" -> "Jiāng Wēi").
 * Preserves Khmer/English names and generic role titles untouched.
 */
function chineseNameToPinyin(rawName = '') {
  const trimmed = String(rawName || '').trim();
  if (!trimmed || !HANZI_RE.test(trimmed)) return trimmed;
  if (GENERIC_CHINESE_ROLES.has(trimmed)) return trimmed;
  if (!pinyinFn) return trimmed;

  if (PURE_HANZI_RE.test(trimmed)) {
    const syllables = pinyinFn(trimmed, { toneType: 'symbol', type: 'array', mode: 'surname' });
    if (!Array.isArray(syllables) || syllables.length === 0) return trimmed;
    if (syllables.length === 1) {
      return capitalizeSyllable(syllables[0]);
    }
    if (syllables.length === 2) {
      // Standard 2-character name: Surname + GivenName -> "Lín Chuān"
      return `${capitalizeSyllable(syllables[0])} ${capitalizeSyllable(syllables[1])}`;
    }
    if (syllables.length === 3) {
      // Standard 3-character name: Surname + 2-char GivenName -> "Zhāng Jīngjīng"
      return `${capitalizeSyllable(syllables[0])} ${capitalizeSyllable(syllables[1])}${syllables[2]}`;
    }
    // 4+ character names or titles (e.g. "姜大小姐" -> "Jiāng Dà Xiǎo Jiě")
    return syllables.map(capitalizeSyllable).join(' ');
  }

  // Mixed string containing Chinese spans: convert each contiguous Hanzi run to Pinyin
  return trimmed.replace(/[\u3400-\u4dbf\u4e00-\u9fff]+/g, (span) => chineseNameToPinyin(span));
}

/**
 * Removes Latin combining tone diacritics (e.g. "Lín Chuān" -> "Lin Chuan")
 * while keeping Khmer Unicode (\u1780-\u17ff) intact.
 */
function stripPinyinDiacritics(text = '') {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Returns ASCII-safe slug from Pinyin/name for stable cross-episode character IDs
 * (e.g. "林川" / "Lín Chuān" / "Lin Chuan" -> "lin_chuan", "ស៊ូ មីង" -> "ស៊ូ_មីង").
 */
function toAsciiPinyinSlug(rawName = '') {
  const py = chineseNameToPinyin(rawName);
  return stripPinyinDiacritics(py)
    .toLowerCase()
    .replace(/[^a-z0-9\u1780-\u17ff]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function hasChineseCharacters(text = '') {
  return HANZI_RE.test(String(text || ''));
}

// Complete official Mandarin Hanyu Pinyin syllable table (incl. nv/lv ASCII forms for nü/lü)
const VALID_PINYIN_SYLLABLES = new Set([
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

/**
 * Checks whether a single Latin word (plain or tone-marked, e.g. "Lin", "Feng",
 * "Jingjing", "Zhāng", "Ouyang") cleanly segments into 1..4 valid Mandarin Hanyu Pinyin syllables.
 * Rejects non-Pinyin words like "Koman", "Hello", "Soursdey", "Bong", "World".
 */
function isValidPinyinWord(rawToken = '') {
  const cleaned = stripPinyinDiacritics(String(rawToken || '').trim())
    .replace(/ü/gi, 'v')
    .replace(/'/g, '')
    .toLowerCase();
  if (!cleaned || cleaned.length > 20 || !/^[a-z]+$/.test(cleaned)) return false;

  const n = cleaned.length;
  // dp[i] stores minimum number of Pinyin syllables covering cleaned[0..i-1], or Infinity
  const dp = new Array(n + 1).fill(Infinity);
  dp[0] = 0;
  for (let i = 0; i < n; i++) {
    if (dp[i] >= 4) continue;
    const maxLen = Math.min(6, n - i);
    for (let len = 1; len <= maxLen; len++) {
      const sub = cleaned.slice(i, i + len);
      // Avoid single-letter non-initial 'm'/'n' unless whole token is longer and valid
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

/**
 * Converts Chinese characters into TTS-friendly spaced plain ASCII Hanyu Pinyin
 * (e.g. "林峰" -> "Lin Feng", "章菁菁" -> "Zhang Jingjing", "Lín Chuān" -> "Lin Chuan").
 */
function toSpacedAsciiPinyin(rawName = '') {
  const py = chineseNameToPinyin(rawName);
  return stripPinyinDiacritics(py).replace(/\s+/g, ' ').trim();
}

module.exports = {
  chineseNameToPinyin,
  stripPinyinDiacritics,
  toAsciiPinyinSlug,
  toSpacedAsciiPinyin,
  hasChineseCharacters,
  isValidPinyinWord,
  VALID_PINYIN_SYLLABLES,
  GENERIC_CHINESE_ROLES,
};
