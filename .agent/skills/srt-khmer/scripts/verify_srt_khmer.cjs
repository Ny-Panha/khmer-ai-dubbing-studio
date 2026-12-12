#!/usr/bin/env node
/**
 * Studio Verifier for Khmer Dubbing SRT files (SRT-KHMER/*.km.srt)
 *
 * Usage:
 *   node .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs <khmer.km.srt> [source.zh.srt]
 *
 * Hard Error Checks (Exit Code 1 if any fail):
 *  1. UTF-8 without BOM & LF (\n) line endings
 *  2. Valid sequential cue numbering (1..N) and SRT timestamp syntax
 *  3. Exact 1:1 cue count & timestamp parity against source SRT (if provided)
 *  4. Single-line cue enforcement (no multi-line subtitles)
 *  5. Zero empty cues, zero Hanzi/Thai/Lao/Greek/Vietnamese/Pinyin-diacritic leaks
 *  6. Edge TTS clean-speech checks:
 *     - No markdown/decorative symbols (* _ ~ ` # < > [ ] { } | \ ♪ ♫)
 *     - No leading dashes/ellipses/quotes (- — ... « ")
 *     - No standalone Latin "A" adjacent to Khmer (Edge TTS reads "A" as "S"; use "អា" or "អេ")
 *     - Space required between Latin/Pinyin and Khmer scripts
 *  7. Studio backend/utils/translationQuality.js gates:
 *     - validateKhmerTranslationQuality(km, src)
 *     - findDisallowedLatinWords(km, src)
 *     - findRepeatedJunkKhmerSet (when source SRT is provided)
 *
 * Advisory Spoken-Quality Warnings (Non-blocking, printed for polish):
 *  - Lip-sync overrun vs. Stage 6 slot budget (~16 Khmer chars/sec, max 82 chars)
 *  - Bookish/written Khmer phrasing (e.g., តើអ្នក, ហេតុអ្វីបានជា, យ៉ាងណាក៏ដោយ, ប្រសិនបើអ្នក)
 *  - Mid-sentence ellipses (...) that cause awkward Edge TTS pauses
 *  - Formal trailing "ឬ?" question particle (Edge TTS prefers spoken ទេ? / មែនអត់? / អត់? / អ្ហេ?)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const translationQuality = require(path.join(REPO_ROOT, 'backend/utils/translationQuality.js'));
const {
  validateKhmerTranslationQuality,
  findDisallowedLatinWords,
  findRepeatedJunkKhmerSet,
} = translationQuality;

const TIMESTAMP_RE = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})\s+-->\s+(\d{2}):(\d{2}):(\d{2}),(\d{3})$/;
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

function parseSrt(rawText) {
  const clean = rawText.replace(/^\uFEFF/, '');
  const blocks = clean.trim().split(/\r?\n\r?\n+/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    if (lines.length < 2) continue;
    const index = Number(lines[0].trim());
    const timing = lines[1].trim();
    const text = lines.slice(2).join('\n').trim();
    cues.push({ index, timing, text });
  }
  return cues;
}

function parseDurationSec(timing) {
  const m = TIMESTAMP_RE.exec(timing);
  if (!m) return null;
  const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
  const end = Number(m[5]) * 3600 + Number(m[6]) * 60 + Number(m[7]) + Number(m[8]) / 1000;
  return Math.max(0.1, end - start);
}

function main() {
  const kmPathArg = process.argv[2];
  const srcPathArg = process.argv[3] || null;

  if (!kmPathArg) {
    console.error('Usage: node .agent/skills/srt-khmer/scripts/verify_srt_khmer.cjs <khmer.km.srt> [source.zh.srt]');
    process.exit(2);
  }

  const kmPath = path.resolve(kmPathArg);
  if (!fs.existsSync(kmPath)) {
    console.error(`[FAIL] File not found: ${kmPath}`);
    process.exit(1);
  }

  const rawBuf = fs.readFileSync(kmPath);
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  const rawText = rawBuf.toString('utf8');
  const hasCrlf = rawText.includes('\r\n');

  const kmCues = parseSrt(rawText);
  let srcCues = null;
  if (srcPathArg) {
    const srcPath = path.resolve(srcPathArg);
    if (!fs.existsSync(srcPath)) {
      console.error(`[FAIL] Source SRT not found: ${srcPath}`);
      process.exit(1);
    }
    srcCues = parseSrt(fs.readFileSync(srcPath, 'utf8'));
  }

  const errors = [];
  const warnings = [];

  if (hasBom) errors.push({ cue: 0, code: 'UTF8_BOM', detail: 'File contains UTF-8 BOM (must be UTF-8 without BOM)' });
  if (hasCrlf) errors.push({ cue: 0, code: 'CRLF_ENDINGS', detail: 'File contains CRLF line endings (must use LF \\n)' });
  if (kmCues.length === 0) errors.push({ cue: 0, code: 'NO_CUES', detail: 'Parsed 0 SRT cues' });

  if (srcCues && kmCues.length !== srcCues.length) {
    errors.push({
      cue: 0,
      code: 'CUE_COUNT_MISMATCH',
      detail: `Khmer cues (${kmCues.length}) !== Source cues (${srcCues.length})`,
    });
  }

  // Studio repeated-junk check across the episode when source cues are available
  if (typeof findRepeatedJunkKhmerSet === 'function' && srcCues && kmCues.length === srcCues.length) {
    const pseudoSegments = kmCues.map((c, idx) => ({
      text: c.text,
      khmerText: c.text,
      chineseText: srcCues[idx] ? srcCues[idx].text : '',
    }));
    const repeatedSet = findRepeatedJunkKhmerSet(pseudoSegments);
    if (repeatedSet && repeatedSet.size > 0) {
      for (const junkText of repeatedSet) {
        errors.push({
          cue: 0,
          code: 'REPEATED_JUNK_KHMER',
          detail: `Repeated >=5 times across different Chinese lines (Studio TEXT-BROKEN): "${junkText}"`,
        });
      }
    }
  }

  for (let i = 0; i < kmCues.length; i++) {
    const cue = kmCues[i];
    const expectedNum = i + 1;
    const srcCue = srcCues ? srcCues[i] : null;
    const srcText = srcCue ? srcCue.text : '';

    if (cue.index !== expectedNum) {
      errors.push({ cue: expectedNum, code: 'BAD_INDEX', detail: `Expected index ${expectedNum}, got ${cue.index}` });
    }
    if (!TIMESTAMP_RE.test(cue.timing)) {
      errors.push({ cue: expectedNum, code: 'BAD_TIMESTAMP', detail: `Invalid timestamp: "${cue.timing}"` });
    } else if (srcCue && cue.timing !== srcCue.timing) {
      errors.push({
        cue: expectedNum,
        code: 'TIMESTAMP_MISMATCH',
        detail: `Expected "${srcCue.timing}", got "${cue.timing}"`,
      });
    }

    const text = cue.text;
    if (!text) {
      errors.push({ cue: expectedNum, code: 'EMPTY_CUE', detail: 'Empty Khmer cue text' });
      continue;
    }
    if (text.includes('\n')) {
      errors.push({ cue: expectedNum, code: 'MULTI_LINE_CUE', detail: `Must be 1 concise line: "${text.replace(/\n/g, ' \\n ')}"` });
    }
    if (HANZI_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'HANZI_LEAK', detail: text });
    }
    if (THAI_LAO_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'THAI_LAO_LEAK', detail: text });
    }
    if (GREEK_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'GREEK_LEAK', detail: text });
    }
    if (VIET_DIACRITIC_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'VIETNAMESE_LEAK', detail: text });
    }
    if (PINYIN_TONE_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'PINYIN_DIACRITIC', detail: `Strip Pinyin tone marks for Edge TTS: "${text}"` });
    }
    if (DIRTY_SYMBOL_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'TTS_DIRTY_SYMBOL', detail: `Remove markdown/decorative symbol: "${text}"` });
    }
    if (LEADING_PUNCT_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'TTS_LEADING_PUNCT', detail: `Strip leading dash/ellipsis/quote: "${text}"` });
    }
    if (STANDALONE_RANK_A_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'TTS_RANK_A_BUG', detail: `Edge TTS reads standalone "A" as "S"; use "អា" or "អេ": "${text}"` });
    }
    if (GLUED_SCRIPT_RE.test(text)) {
      errors.push({ cue: expectedNum, code: 'MISSING_SCRIPT_SPACE', detail: `Add space between Latin and Khmer: "${text}"` });
    }

    const quality = validateKhmerTranslationQuality(text, srcText, {});
    if (!quality.valid) {
      errors.push({ cue: expectedNum, code: quality.code || 'QUALITY_FAIL', detail: `${quality.reason || ''} | "${text}"` });
    }

    const badLatin = findDisallowedLatinWords(text, srcText, {});
    if (Array.isArray(badLatin) && badLatin.length > 0) {
      errors.push({ cue: expectedNum, code: 'DISALLOWED_LATIN', detail: `[${badLatin.join(', ')}] in "${text}"` });
    }

    // Advisory spoken-quality & lip-sync warnings (non-blocking)
    const durSec = parseDurationSec(cue.timing);
    if (durSec !== null) {
      const safeDur = Math.max(0.4, Math.min(4.5, durSec));
      const budgetChars = Math.min(82, Math.max(8, Math.round(safeDur * 16)));
      if (text.length > Math.max(budgetChars + 14, 82)) {
        warnings.push({
          cue: expectedNum,
          code: 'LIP_SYNC_LONG',
          detail: `${text.length} chars in ${durSec.toFixed(2)}s (Stage 6 budget ~${budgetChars} chars): "${text}"`,
        });
      }
    }
    if (BOOKISH_KHMER_RE.test(text)) {
      warnings.push({
        cue: expectedNum,
        code: 'BOOKISH_KHMER',
        detail: `Consider natural spoken Khmer instead of written phrasing: "${text}"`,
      });
    }
    if (MID_ELLIPSIS_RE.test(text)) {
      warnings.push({
        cue: expectedNum,
        code: 'MID_ELLIPSIS_PAUSE',
        detail: `Mid-sentence ellipsis may slow Edge TTS: "${text}"`,
      });
    }
    if (FORMAL_FINAL_OR_Q_RE.test(text)) {
      warnings.push({
        cue: expectedNum,
        code: 'FORMAL_FINAL_OR_Q',
        detail: `Formal trailing "ឬ?" sounds stiff in Edge TTS; prefer spoken ទេ? / មែនអត់? / អត់?: "${text}"`,
      });
    }
  }

  const passed = kmCues.length - new Set(errors.filter((e) => e.cue > 0).map((e) => e.cue)).size;
  console.log(`=== SRT-KHMER Verification: ${path.basename(kmPath)} ===`);
  console.log(`Cues: ${kmCues.length} | Bytes: ${rawBuf.length} | Encoding: ${hasBom ? 'UTF-8 BOM (BAD)' : 'UTF-8'} | EOL: ${hasCrlf ? 'CRLF (BAD)' : 'LF'}`);
  if (srcCues) {
    console.log(`Source parity: ${kmCues.length}/${srcCues.length} cues`);
  }
  console.log(`Result: ${passed}/${kmCues.length} cues clean | Errors: ${errors.length} | Warnings: ${warnings.length}`);

  if (warnings.length > 0) {
    console.log(`--- Advisory Spoken/Lip-Sync Warnings (showing up to 15) ---`);
    for (const warn of warnings.slice(0, 15)) {
      console.log(`  [Cue #${warn.cue}] WARN ${warn.code}: ${warn.detail}`);
    }
    if (warnings.length > 15) {
      console.log(`  ... and ${warnings.length - 15} more warning(s).`);
    }
  }

  if (errors.length > 0) {
    const preview = errors.slice(0, 30);
    for (const err of preview) {
      console.log(`  [Cue #${err.cue}] ${err.code}: ${err.detail}`);
    }
    if (errors.length > preview.length) {
      console.log(`  ... and ${errors.length - preview.length} more error(s).`);
    }
    process.exit(1);
  }

  console.log('PASS (0 errors)');
}

main();
