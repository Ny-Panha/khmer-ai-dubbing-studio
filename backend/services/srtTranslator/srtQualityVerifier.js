'use strict';

/**
 * Studio SRT Quality Verifier & Deterministic Sanitizer
 * Mirrors .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs + backend/utils/translationQuality.js
 * so the in-app AI SRT Translator enforces the exact same 0-error quality & Edge TTS rules.
 */

const {
  validateKhmerTranslationQuality,
  findDisallowedLatinWords,
  findRepeatedJunkKhmerSet,
} = require('../../utils/translationQuality');
const {
  computeHardKhmerCharBudget,
  detectBookishKhmerIssues,
  formatBookishRepairFeedback,
} = require('../../utils/dubbingPromptRules');

const TIMESTAMP_RE = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s+-->\s+(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/;
const HANZI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
const HANZI_GLOBAL_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/gu;
const LATIN_WORD_GLOBAL_RE = /[A-Za-z]{2,}/g;
const ENGLISH_COMMON_NON_NAME_WORDS = new Set([
  'the', 'this', 'that', 'these', 'those', 'what', 'when', 'where', 'why', 'how', 'who', 'whom', 'which',
  'you', 'your', 'yours', 'we', 'our', 'ours', 'they', 'them', 'their', 'theirs', 'there', 'here',
  'he', 'him', 'his', 'she', 'her', 'hers', 'it', 'its', 'my', 'mine', 'me', 'us',
  'yes', 'no', 'not', 'but', 'and', 'or', 'for', 'nor', 'so', 'yet', 'if', 'as', 'at', 'by', 'in', 'of', 'on', 'to', 'up', 'out', 'off',
  'are', 'is', 'am', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did',
  'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
  'don', 'didn', 'doesn', 'won', 'wouldn', 'couldn', 'shouldn', 'isn', 'aren', 'wasn', 'weren', 'haven', 'hasn', 'hadn', 'let',
  'just', 'now', 'then', 'well', 'only', 'also', 'even', 'still', 'back', 'down', 'over', 'under', 'after', 'before',
  'because', 'while', 'until', 'since', 'though', 'although', 'however', 'about', 'into', 'from', 'with', 'without', 'through',
  'look', 'come', 'stop', 'wait', 'please', 'sorry', 'thank', 'thanks', 'hello', 'hey', 'okay', 'alright', 'sure', 'right',
  'good', 'great', 'nice', 'fine', 'true', 'false', 'really', 'never', 'always', 'maybe', 'perhaps', 'probably', 'actually',
  'nothing', 'something', 'everything', 'anything', 'someone', 'everyone', 'anyone', 'nobody', 'everybody',
  'all', 'one', 'two', 'three', 'four', 'five', 'some', 'many', 'much', 'more', 'most', 'very', 'every', 'each', 'both', 'few',
  'get', 'got', 'go', 'going', 'gone', 'know', 'think', 'want', 'need', 'take', 'make', 'see', 'say', 'said', 'tell', 'told',
  'man', 'men', 'woman', 'women', 'boy', 'girl', 'kid', 'kids', 'people', 'person', 'time', 'day', 'night', 'today', 'tomorrow', 'yesterday', 'tonight',
  'sir', 'madam', 'ma', 'mr', 'mrs', 'ms', 'miss', 'mister', 'dr', 'doctor', 'professor', 'captain', 'detective', 'officer', 'agent', 'chief', 'king', 'queen', 'prince', 'princess', 'lord', 'lady',
  'general', 'master', 'president', 'chairman', 'young', 'elder', 'duke', 'emperor', 'empress', 'minister', 'secretary', 'manager', 'director', 'boss', 'madame', 'dame', 'sire', 'majesty', 'highness',
  'god', 'oh', 'ah', 'uh', 'um', 'hmm', 'whoa', 'wow', 'yeah', 'yep', 'nope', 'huh',
]);
const THAI_LAO_RE = /[\u0E00-\u0E7F\u0E80-\u0EFF]/u;
const GREEK_RE = /[\u0370-\u03FF]/u;
const VIET_DIACRITIC_RE = /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/u;
const PINYIN_TONE_RE = /[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜĀÁǍÀĒÉĚÈĪÍǏÌŌÓǑÒŪÚǓÙǕǗǙǛ]/u;
const DIRTY_SYMBOL_RE = /[*_~`#<>[\]{}|\\♪♫]/u;
const LEADING_PUNCT_RE = /^[\s\-–—….;:!?«»"“”'‘’()]+/u;
const STANDALONE_RANK_A_RE = /(?:[\u1780-\u17FF]\s+A(?![A-Za-z])|(?<![A-Za-z])A\s+[\u1780-\u17FF])/u;
const GLUED_SCRIPT_RE = /(?:[A-Za-z][\u1780-\u17D3\u17DD]|[\u1780-\u17D3\u17DD][A-Za-z])/u;
const BOOKISH_KHMER_RE = /(?:តើអ្នក|ហេតុអ្វីបានជា|សូមអភ័យទោស|យ៉ាងណាក៏ដោយ|ប្រសិនបើអ្នក|សូមមេត្តា)/u;
const MID_ELLIPSIS_RE = /\S(?:\.{3}|…)\S|\s(?:\.{3}|…)\s/u;
const FORMAL_FINAL_OR_Q_RE = /[\u1780-\u17B3]\s*ឬ\s*[?？]+$/u;

const PINYIN_DIACRITIC_MAP = {
  ā: 'a', á: 'a', ǎ: 'a', à: 'a',
  ē: 'e', é: 'e', ě: 'e', è: 'e',
  ī: 'i', í: 'i', ǐ: 'i', ì: 'i',
  ō: 'o', ó: 'o', ǒ: 'o', ò: 'o',
  ū: 'u', ú: 'u', ǔ: 'u', ù: 'u',
  ǖ: 'u', ǘ: 'u', ǚ: 'u', ǜ: 'u', ü: 'u',
  Ā: 'A', Á: 'A', Ǎ: 'A', À: 'A',
  Ē: 'E', É: 'E', Ě: 'E', È: 'E',
  Ī: 'I', Í: 'I', Ǐ: 'I', Ì: 'I',
  Ō: 'O', Ó: 'O', Ǒ: 'O', Ò: 'O',
  Ū: 'U', Ú: 'U', Ǔ: 'U', Ù: 'U',
  Ǖ: 'U', Ǘ: 'U', Ǚ: 'U', Ǜ: 'U', Ü: 'U',
};

function parseTimestampToSec(tsStr) {
  const m = TIMESTAMP_RE.exec(String(tsStr || '').trim());
  if (!m) return null;
  const startSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  const endSec = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
  return {
    startSec: Number(startSec.toFixed(3)),
    endSec: Number(Math.max(startSec + 0.1, endSec).toFixed(3)),
    durationSec: Number(Math.max(0.1, endSec - startSec).toFixed(3)),
    canonicalTiming: `${m[1]}:${m[2]}:${m[3]},${m[4]} --> ${m[5]}:${m[6]}:${m[7]},${m[8]}`,
  };
}

/**
 * Parse an SRT string into canonical cues preserving exact timestamps and sequential 1..N indices.
 */
function parseRawSrtCues(rawText = '') {
  const clean = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = clean.trim().split(/\n\s*\n+/);
  const cues = [];
  let emptyCount = 0;

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trim());
    const tsIdx = lines.findIndex((l) => l.includes('-->'));
    if (tsIdx === -1) continue;
    const timingInfo = parseTimestampToSec(lines[tsIdx]);
    if (!timingInfo) continue;

    const text = lines
      .slice(tsIdx + 1)
      .filter(Boolean)
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]+\}/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!text) emptyCount++;
    cues.push({
      index: cues.length + 1,
      timing: timingInfo.canonicalTiming,
      startSec: timingInfo.startSec,
      endSec: timingInfo.endSec,
      durationSec: timingInfo.durationSec,
      text,
    });
  }

  return {
    cues,
    totalCues: cues.length,
    emptyCount,
    totalDurationSec: cues.length > 0 ? cues[cues.length - 1].endSec : 0,
  };
}

/**
 * Compare primary (e.g. zh-Hans) vs optional secondary (e.g. zh-Hant) SRT and select the cleanest base.
 */
function selectBestSourceSrt(primaryRaw, secondaryRaw = null) {
  const p = parseRawSrtCues(primaryRaw);
  if (!secondaryRaw || !String(secondaryRaw).trim()) {
    return { base: p, secondary: null, selected: 'primary', comparisonNote: 'Single source SRT' };
  }
  const s = parseRawSrtCues(secondaryRaw);
  if (s.totalCues === 0) {
    return { base: p, secondary: null, selected: 'primary', comparisonNote: 'Secondary SRT empty, using primary' };
  }
  if (p.totalCues === 0 || (p.emptyCount > s.emptyCount && s.totalCues >= p.totalCues)) {
    return {
      base: s,
      secondary: p,
      selected: 'secondary',
      comparisonNote: `Secondary SRT cleaner (empty: ${s.emptyCount} vs ${p.emptyCount})`,
    };
  }
  return {
    base: p,
    secondary: s,
    selected: 'primary',
    comparisonNote: `Primary SRT selected (${p.totalCues} cues, empty: ${p.emptyCount} vs secondary ${s.emptyCount})`,
  };
}

/**
 * Deterministic Edge TTS hygiene cleanup (fixes spacing, diacritics, leading punct, symbols, rank A).
 */
function sanitizeKhmerCueForTts(rawText = '') {
  let out = String(rawText || '').replace(/\r?\n+/g, ' ').trim();
  if (!out) return '';

  out = out.replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜüĀÁǍÀĒÉĚÈĪÍǏÌŌÓǑÒŪÚǓÙǕǗǙǛÜ]/g, (ch) => PINYIN_DIACRITIC_MAP[ch] || ch);
  out = out.replace(/[*_~`#<>[\]{}|\\♪♫]/g, '');
  out = out.replace(LEADING_PUNCT_RE, '');
  out = out.replace(/["“”«»]/g, '');
  // Replace mid-sentence ellipses with natural spoken pause space
  out = out.replace(/\s*(?:\.{3,}|…+)\s*(?=[\u1780-\u17FF])/gu, ' ');
  out = out.replace(/(?:\.{3,}|…+)$/gu, '');
  // Fix Edge TTS standalone Latin "A" adjacent to Khmer (read as "S")
  out = out.replace(/([\u1780-\u17FF])\s+A(?![A-Za-z])/gu, '$1 អា');
  out = out.replace(/(?<![A-Za-z])A\s+([\u1780-\u17FF])/gu, 'អា $1');
  // Insert mandatory space between Latin/digits and Khmer
  out = out.replace(/([A-Za-z0-9])([\u1780-\u17D3\u17DD])/gu, '$1 $2');
  out = out.replace(/([\u1780-\u17D3\u17DD])([A-Za-z0-9])/gu, '$1 $2');
  // Soften formal trailing ឬ? -> ទេ?
  out = out.replace(/([\u1780-\u17D3\u17DD])\s*ឬ\s*[?？]+$/u, '$1 ទេ?');
  out = out.replace(/\s{2,}/g, ' ').trim();
  return out;
}

/**
 * Detect authoritative source language ('zh' | 'en' | 'mixed') from cue content statistics.
 * Filename hints are used ONLY as a tiebreak when content is empty or ambiguous; content always wins.
 */
function detectSourceLanguage(cues = [], fileName = '') {
  const list = Array.isArray(cues) ? cues : [];
  let hanziChars = 0;
  let latinWords = 0;

  for (const cue of list) {
    const text = String(cue?.text || '');
    if (!text) continue;
    const hz = text.match(HANZI_GLOBAL_RE);
    if (hz) hanziChars += hz.length;
    const lw = text.match(LATIN_WORD_GLOBAL_RE);
    if (lw) latinWords += lw.length;
  }

  const totalSignal = hanziChars + latinWords;
  if (totalSignal > 0) {
    const hanziRatio = hanziChars / totalSignal;
    const latinRatio = latinWords / totalSignal;
    if (hanziRatio >= 0.72 || (hanziChars >= 4 && latinWords === 0)) return 'zh';
    if (latinRatio >= 0.72 || (latinWords >= 4 && hanziChars === 0)) return 'en';
    if (hanziChars >= 3 && latinWords >= 3) return 'mixed';
    if (hanziChars > 0 && latinWords === 0) return 'zh';
    if (latinWords > 0 && hanziChars === 0) return 'en';
  }

  // Tiebreak only when content is empty or ambiguous
  const lowerName = String(fileName || '').toLowerCase();
  if (/(?:^|[._\-\s])(en|eng|english)(?:[._\-\s]|$)/i.test(lowerName)) return 'en';
  if (/(?:^|[._\-\s])(zh|zh-hans|zh-hant|chs|cht|chinese|cn)(?:[._\-\s]|$)/i.test(lowerName)) return 'zh';
  return totalSignal > 0 && hanziChars > 0 && latinWords > 0 ? 'mixed' : 'zh';
}

function normalizeSourceLanguageOverride(raw) {
  const clean = String(raw || 'auto').trim().toLowerCase();
  if (clean === 'zh' || clean === 'chinese') return 'zh';
  if (clean === 'en' || clean === 'english') return 'en';
  if (clean === 'mixed') return 'mixed';
  return 'auto';
}

function extractAllowedNamesFromProfile(storyProfile = null) {
  const names = [];
  if (!storyProfile || typeof storyProfile !== 'object') return names;
  for (const c of Array.isArray(storyProfile.castVoiceSheet) ? storyProfile.castVoiceSheet : []) {
    if (!c) continue;
    for (const v of [c.sourceName, c.displayName, c.zhName, c.pinyinName]) {
      if (v && typeof v === 'string') names.push(v);
    }
  }
  for (const g of Array.isArray(storyProfile.lockedGlossary) ? storyProfile.lockedGlossary : []) {
    if (!g) continue;
    for (const v of [g.source, g.zh]) {
      if (v && typeof v === 'string') names.push(v);
    }
    // Glossary km is Khmer text; never whitelist it as allowed Latin when it
    // contains a common English / title word (e.g. km="General") — that would
    // let an English title leak into Khmer cues without being flagged.
    if (g.km && typeof g.km === 'string') {
      const latinTokens = g.km.match(/[A-Za-z]{2,}/g) || [];
      const hasCommonWord = latinTokens.some((tok) => ENGLISH_COMMON_NON_NAME_WORDS.has(tok.toLowerCase()));
      if (!hasCommonWord) names.push(g.km);
    }
  }
  return names;
}

/**
 * Builds a cast-name index from the story profile cast sheet: Chinese (Hanzi) source names and
 * the Latin romanizations that belong to each character. Only entries that carry BOTH a Hanzi
 * name (>= 2 chars) and a usable Latin name take part in the deterministic mismatch check.
 */
function buildCastNameIndex(storyProfile = null) {
  const entries = [];
  const sheet = Array.isArray(storyProfile?.castVoiceSheet) ? storyProfile.castVoiceSheet : [];
  for (const c of sheet) {
    if (!c || typeof c !== 'object') continue;
    const hanziNames = new Set();
    const latinNames = new Map();
    for (const v of [c.sourceName, c.zhName]) {
      const s = String(v || '').trim();
      if (s && HANZI_RE.test(s) && (s.match(HANZI_GLOBAL_RE) || []).length >= 2) hanziNames.add(s);
    }
    for (const v of [c.displayName, c.pinyinName]) {
      const s = String(v || '').replace(/\s+/g, ' ').trim();
      if (!s || HANZI_RE.test(s) || !/^[A-Za-z][A-Za-z' -]*$/.test(s)) continue;
      if (s.replace(/[^A-Za-z]/g, '').length < 3) continue;
      if (!s.includes(' ') && ENGLISH_COMMON_NON_NAME_WORDS.has(s.toLowerCase())) continue;
      latinNames.set(s.toLowerCase(), s);
    }
    if (hanziNames.size > 0 && latinNames.size > 0) {
      entries.push({ hanziNames: [...hanziNames], latinNames: [...latinNames.values()] });
    }
  }
  return entries;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textHasLatinName(text, name) {
  const pattern = escapeRegExp(name).replace(/ /g, '\\s+');
  return new RegExp(`(?<![A-Za-z])${pattern}(?![A-Za-z])`, 'i').test(text);
}

/**
 * Deterministic, conservative check: the source cue names cast character A in Chinese, but the
 * Khmer output uses the Latin name of a DIFFERENT cast character B (whose Chinese name is not in
 * the source cue) and never uses A's own name. Returns an error object or null.
 */
function findCastNameMismatch(castIndex, srcText, khmerText, expectedNum) {
  if (!Array.isArray(castIndex) || castIndex.length < 2) return null;
  const src = String(srcText || '');
  const km = String(khmerText || '');
  if (!src || !km || !HANZI_RE.test(src) || !/[A-Za-z]/.test(km)) return null;

  const inSource = castIndex.filter((e) => e.hanziNames.some((h) => src.includes(h)));
  if (inSource.length === 0) return null;

  for (const wanted of inSource) {
    if (wanted.latinNames.some((n) => textHasLatinName(km, n))) continue;
    for (const other of castIndex) {
      if (other === wanted || inSource.includes(other)) continue;
      const sameName = other.latinNames.some((n) => wanted.latinNames.some((w) => w.toLowerCase() === n.toLowerCase()));
      if (sameName) continue;
      const used = other.latinNames.find((n) => textHasLatinName(km, n));
      if (!used) continue;
      return {
        cue: expectedNum,
        code: 'CAST_NAME_MISMATCH',
        detail: `Source names ${wanted.hanziNames.find((h) => src.includes(h))} => "${wanted.latinNames[0]}" but output uses a different character's name "${used}". The name written in the source cue wins: romanize it as "${wanted.latinNames[0]}" and never substitute another cast name.`,
      };
    }
  }
  return null;
}

function extractCapitalizedSourceNames(srcText = '') {
  const names = [];
  const matches = String(srcText || '').match(/\b[A-Z][a-z]{1,20}\b/g) || [];
  for (const tok of matches) {
    if (!ENGLISH_COMMON_NON_NAME_WORDS.has(tok.toLowerCase())) {
      names.push(tok);
    }
  }
  return names;
}

function checkSingleCueErrors(text, srcText, expectedNum, verifyContext = {}) {
  const errs = [];
  const srcEmpty = !String(srcText || '').trim();
  if (srcEmpty) {
    if (!text) return [];
    return [{ cue: expectedNum, code: 'NON_EMPTY_FOR_EMPTY_SOURCE', detail: `Empty source cue must stay empty, got "${text}"` }];
  }
  if (!text) return [{ cue: expectedNum, code: 'EMPTY_CUE', detail: 'Empty Khmer cue text' }];
  if (text.includes('\n')) errs.push({ cue: expectedNum, code: 'MULTI_LINE_CUE', detail: text });
  if (HANZI_RE.test(text)) errs.push({ cue: expectedNum, code: 'HANZI_LEAK', detail: text });
  if (THAI_LAO_RE.test(text)) errs.push({ cue: expectedNum, code: 'THAI_LAO_LEAK', detail: text });
  if (GREEK_RE.test(text)) errs.push({ cue: expectedNum, code: 'GREEK_LEAK', detail: text });
  if (VIET_DIACRITIC_RE.test(text)) errs.push({ cue: expectedNum, code: 'VIETNAMESE_LEAK', detail: text });
  if (PINYIN_TONE_RE.test(text)) errs.push({ cue: expectedNum, code: 'PINYIN_DIACRITIC', detail: text });
  if (DIRTY_SYMBOL_RE.test(text)) errs.push({ cue: expectedNum, code: 'TTS_DIRTY_SYMBOL', detail: text });
  if (LEADING_PUNCT_RE.test(text)) errs.push({ cue: expectedNum, code: 'TTS_LEADING_PUNCT', detail: text });
  if (STANDALONE_RANK_A_RE.test(text)) errs.push({ cue: expectedNum, code: 'TTS_RANK_A_BUG', detail: text });
  if (GLUED_SCRIPT_RE.test(text)) errs.push({ cue: expectedNum, code: 'MISSING_SCRIPT_SPACE', detail: text });

  const sourceLanguage = verifyContext.sourceLanguage || 'zh';
  const baseAllowed = Array.isArray(verifyContext.allowedNames) ? verifyContext.allowedNames : [];
  const cueAllowed = sourceLanguage === 'en' || sourceLanguage === 'mixed'
    ? [...baseAllowed, ...extractCapitalizedSourceNames(srcText)]
    : baseAllowed;
  const speakerCtx = {
    sourceLanguage,
    allowedNames: cueAllowed,
  };

  const quality = validateKhmerTranslationQuality(text, srcText, speakerCtx);
  if (!quality.valid) {
    errs.push({ cue: expectedNum, code: quality.code || 'QUALITY_FAIL', detail: quality.reason || text });
  }
  const badLatin = findDisallowedLatinWords(text, srcText, speakerCtx);
  if (Array.isArray(badLatin) && badLatin.length > 0) {
    errs.push({ cue: expectedNum, code: 'DISALLOWED_LATIN', detail: `[${badLatin.join(', ')}] in "${text}"` });
  }
  const bookish = detectBookishKhmerIssues(text, {
    genre: verifyContext.genre || '',
    isRecap: false,
    durationSec: verifyContext.durationSec,
  });
  for (const issue of bookish.hard) {
    errs.push({
      cue: expectedNum,
      code: 'BOOKISH_KHMER',
      detail: formatBookishRepairFeedback([issue]),
    });
  }
  return errs;
}

function checkLipSyncOverflowError(text, durationSec, expectedNum) {
  if (!text || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const hardLimit = Math.max(20, durationSec * 16 * 1.8);
  if (text.length > hardLimit) {
    return {
      cue: expectedNum,
      code: 'LIP_SYNC_LONG',
      detail: `${text.length} chars in ${durationSec.toFixed(2)}s exceeds hard limit ~${Math.floor(hardLimit)} chars — shorten to fit cue duration`,
    };
  }
  return null;
}

function checkSingleCueWarnings(text, durationSec, expectedNum, verifyContext = {}) {
  const warns = [];
  if (!text) return warns;
  const bookish = detectBookishKhmerIssues(text, {
    genre: verifyContext.genre || '',
    isRecap: false,
    durationSec,
  });
  for (const issue of bookish.context) {
    warns.push({
      cue: expectedNum,
      code: 'BOOKISH_KHMER_CONTEXT',
      detail: formatBookishRepairFeedback([issue]),
    });
  }
  if (Number.isFinite(durationSec) && durationSec > 0) {
    const budgetChars = computeHardKhmerCharBudget(durationSec);
    if (text.length > Math.max(budgetChars + 16, 48) && !checkLipSyncOverflowError(text, durationSec, expectedNum)) {
      warns.push({
        cue: expectedNum,
        code: 'LIP_SYNC_LONG',
        detail: `${text.length} chars in ${durationSec.toFixed(2)}s (budget ~${budgetChars})`,
      });
    }
  }
  return warns;
}

/**
 * Verify a list of translated cues against source cues (same hard/warning rules as verify_srt_khmer.cjs).
 */
function verifyTranslatedCues(srcCues = [], kmByIndex = {}, options = {}) {
  const errors = [];
  const warnings = [];
  const failedCueIndices = new Set();
  const pseudoSegments = [];
  const sourceLanguage = options.sourceLanguage || 'zh';
  const genre = options.genre || options.storyProfile?.primaryGenre || '';
  const allowedNames = [
    ...(Array.isArray(options.allowedNames) ? options.allowedNames : []),
    ...extractAllowedNamesFromProfile(options.storyProfile),
  ];
  const verifyContext = { sourceLanguage, allowedNames, genre };
  const castIndex = buildCastNameIndex(options.storyProfile);

  for (let i = 0; i < srcCues.length; i++) {
    const src = srcCues[i];
    const expectedNum = src.index || i + 1;
    const text = String(kmByIndex[expectedNum] ?? kmByIndex[String(expectedNum)] ?? '').trim();

    const cueErrs = checkSingleCueErrors(text, src.text || '', expectedNum, { ...verifyContext, durationSec: src.durationSec });
    const castMismatch = findCastNameMismatch(castIndex, src.text || '', text, expectedNum);
    if (castMismatch) cueErrs.push(castMismatch);
    if (cueErrs.length > 0) {
      errors.push(...cueErrs);
      failedCueIndices.add(expectedNum);
    }
    const lipSyncErr = checkLipSyncOverflowError(text, src.durationSec, expectedNum);
    if (lipSyncErr && String(src.text || '').trim()) {
      errors.push(lipSyncErr);
      failedCueIndices.add(expectedNum);
    }
    const cueWarns = checkSingleCueWarnings(text, src.durationSec, expectedNum, verifyContext);
    if (cueWarns.length > 0) {
      warnings.push(...cueWarns);
    }
    if (String(src.text || '').trim()) {
      pseudoSegments.push({
        index: expectedNum,
        text,
        khmerText: text,
        chineseText: src.text || '',
      });
    }
  }

  const repeatedSet = typeof findRepeatedJunkKhmerSet === 'function'
    ? findRepeatedJunkKhmerSet(pseudoSegments)
    : new Set();
  const repeatedCueIndices = [];
  if (repeatedSet && repeatedSet.size > 0) {
    for (const junkText of repeatedSet) {
      const matching = pseudoSegments.filter((s) => s.khmerText === junkText);
      const bySource = new Map();
      for (const m of matching) {
        if (!bySource.has(m.chineseText)) bySource.set(m.chineseText, []);
        bySource.get(m.chineseText).push(m.index);
      }
      // Keep the most frequent source mapping untouched; flag minority cues for targeted variation
      const groups = [...bySource.entries()].sort((a, b) => b[1].length - a[1].length);
      for (let g = 1; g < groups.length; g++) {
        for (const idx of groups[g][1]) {
          failedCueIndices.add(idx);
          repeatedCueIndices.push(idx);
        }
      }
      errors.push({
        cue: groups[1]?.[1]?.[0] || 0,
        code: 'REPEATED_JUNK_KHMER',
        detail: `Repeated >=5 times across different source lines: "${junkText}"`,
        text: junkText,
      });
    }
  }

  return {
    passed: errors.length === 0,
    totalCues: srcCues.length,
    cleanCues: srcCues.length - failedCueIndices.size,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    failedCueIndices: [...failedCueIndices].sort((a, b) => a - b),
    repeatedCueIndices,
  };
}

/**
 * Format translated cues into UTF-8 (no BOM) LF SRT text with strict 1:1 timestamps.
 */
function buildKhmerSrtText(srcCues = [], kmByIndex = {}) {
  const blocks = srcCues.map((src, i) => {
    const num = src.index || i + 1;
    const km = sanitizeKhmerCueForTts(kmByIndex[num] ?? kmByIndex[String(num)] ?? '');
    return `${num}\n${src.timing}\n${km}`;
  });
  return `${blocks.join('\n\n')}\n`;
}

module.exports = {
  parseRawSrtCues,
  selectBestSourceSrt,
  detectSourceLanguage,
  normalizeSourceLanguageOverride,
  extractAllowedNamesFromProfile,
  buildCastNameIndex,
  findCastNameMismatch,
  sanitizeKhmerCueForTts,
  verifyTranslatedCues,
  buildKhmerSrtText,
};
