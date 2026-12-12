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

const TIMESTAMP_RE = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s+-->\s+(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/;
const HANZI_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;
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

function checkSingleCueErrors(text, srcText, expectedNum) {
  const errs = [];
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

  const quality = validateKhmerTranslationQuality(text, srcText, {});
  if (!quality.valid) {
    errs.push({ cue: expectedNum, code: quality.code || 'QUALITY_FAIL', detail: quality.reason || text });
  }
  const badLatin = findDisallowedLatinWords(text, srcText, {});
  if (Array.isArray(badLatin) && badLatin.length > 0) {
    errs.push({ cue: expectedNum, code: 'DISALLOWED_LATIN', detail: `[${badLatin.join(', ')}] in "${text}"` });
  }
  return errs;
}

function checkSingleCueWarnings(text, durationSec, expectedNum) {
  const warns = [];
  if (!text) return warns;
  if (BOOKISH_KHMER_RE.test(text)) warns.push({ cue: expectedNum, code: 'BOOKISH_KHMER', detail: text });
  if (MID_ELLIPSIS_RE.test(text)) warns.push({ cue: expectedNum, code: 'MID_ELLIPSIS_PAUSE', detail: text });
  if (FORMAL_FINAL_OR_Q_RE.test(text)) warns.push({ cue: expectedNum, code: 'FORMAL_FINAL_OR_Q', detail: text });
  if (Number.isFinite(durationSec) && durationSec > 0) {
    const safeDur = Math.max(0.4, Math.min(4.5, durationSec));
    const budgetChars = Math.min(82, Math.max(8, Math.round(safeDur * 16)));
    if (text.length > Math.max(budgetChars + 14, 82)) {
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
function verifyTranslatedCues(srcCues = [], kmByIndex = {}) {
  const errors = [];
  const warnings = [];
  const failedCueIndices = new Set();
  const pseudoSegments = [];

  for (let i = 0; i < srcCues.length; i++) {
    const src = srcCues[i];
    const expectedNum = src.index || i + 1;
    const text = String(kmByIndex[expectedNum] ?? kmByIndex[String(expectedNum)] ?? '').trim();

    const cueErrs = checkSingleCueErrors(text, src.text || '', expectedNum);
    if (cueErrs.length > 0) {
      errors.push(...cueErrs);
      failedCueIndices.add(expectedNum);
    }
    const cueWarns = checkSingleCueWarnings(text, src.durationSec, expectedNum);
    if (cueWarns.length > 0) {
      warnings.push(...cueWarns);
    }
    pseudoSegments.push({
      index: expectedNum,
      text,
      khmerText: text,
      chineseText: src.text || '',
    });
  }

  const repeatedSet = typeof findRepeatedJunkKhmerSet === 'function'
    ? findRepeatedJunkKhmerSet(pseudoSegments)
    : new Set();
  const repeatedCueIndices = [];
  if (repeatedSet && repeatedSet.size > 0) {
    for (const junkText of repeatedSet) {
      const matching = pseudoSegments.filter((s) => s.khmerText === junkText);
      const byZh = new Map();
      for (const m of matching) {
        if (!byZh.has(m.chineseText)) byZh.set(m.chineseText, []);
        byZh.get(m.chineseText).push(m.index);
      }
      // Keep the most frequent Chinese mapping untouched; flag minority Chinese cues for targeted variation
      const groups = [...byZh.entries()].sort((a, b) => b[1].length - a[1].length);
      for (let g = 1; g < groups.length; g++) {
        for (const idx of groups[g][1]) {
          failedCueIndices.add(idx);
          repeatedCueIndices.push(idx);
        }
      }
      errors.push({
        cue: groups[1]?.[1]?.[0] || 0,
        code: 'REPEATED_JUNK_KHMER',
        detail: `Repeated >=5 times across different Chinese lines: "${junkText}"`,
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
  sanitizeKhmerCueForTts,
  verifyTranslatedCues,
  buildKhmerSrtText,
};
