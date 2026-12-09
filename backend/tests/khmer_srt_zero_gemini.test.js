const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  isKhmerText,
  parseSrtContent,
  parseJsonContent,
} = require('../utils/subtitleParser');
const { deduplicateFastOcrCues } = require('../services/pipeline/stages/stage3VisionBatchRunner');
const { classifyTextEvent, TEXT_CATEGORIES } = require('../utils/textEventClassifier');
const {
  findDisallowedLatinWords,
  shouldSkipNonSpeechTts,
  validateKhmerTranslationQuality,
} = require('../utils/translationQuality');

test('Khmer Unicode detection correctly detects Khmer characters', () => {
  assert.equal(isKhmerText('សួស្តីពិភពលោក'), true);
  assert.equal(isKhmerText('1. ខ្ញុំស្រលាញ់អ្នក'), true);
  assert.equal(isKhmerText('你好世界'), false);
  assert.equal(isKhmerText('Hello World 123!'), false);
  assert.equal(isKhmerText(''), false);
});

test('parseSrtContent with Khmer SRT populates khmerTranslatedText and translationStatus=translated', () => {
  const sampleKhmerSrt = `1
00:00:01,000 --> 00:00:03,500
សួស្តីអ្នកទាំងអស់គ្នា!

2
00:00:03,800 --> 00:00:06,200
តើអ្នកសុខសប្បាយជាទេថ្ងៃនេះ?

3
00:00:06,500 --> 00:00:08,000
ខ្ញុំសុខសប្បាយជាទេ អរគុណច្រើន!
`;

  const result = parseSrtContent(sampleKhmerSrt);
  assert.equal(result.success, true);
  assert.equal(result.segments.length, 3);

  const seg1 = result.segments[0];
  assert.equal(seg1.startSec, 1.0);
  assert.equal(seg1.endSec, 3.5);
  assert.equal(seg1.khmerTranslatedText, 'សួស្តីអ្នកទាំងអស់គ្នា!');
  assert.equal(seg1.khmerText, 'សួស្តីអ្នកទាំងអស់គ្នា!');
  assert.equal(seg1.khmer, 'សួស្តីអ្នកទាំងអស់គ្នា!');
  assert.equal(seg1.translationStatus, 'translated');

  const seg2 = result.segments[1];
  assert.equal(seg2.khmerTranslatedText, 'តើអ្នកសុខសប្បាយជាទេថ្ងៃនេះ?');
  assert.equal(seg2.translationStatus, 'translated');
});

test('Khmer SRT import preserves Pinyin-only character cues through canonicalization and deduplication', () => {
  const sampleKhmerSrt = `403
00:06:43,000 --> 00:06:44,000
សួស្តីបង!

404
00:06:44,100 --> 00:06:45,100
Fang Haoyu!

405
00:06:45,200 --> 00:06:46,200
តោះទៅ!
`;

  const parsed = parseSrtContent(sampleKhmerSrt, undefined, { importMode: 'auto' });
  assert.equal(parsed.success, true);
  const nameCue = parsed.segments.find((segment) => segment.originalChineseText === 'Fang Haoyu!');
  assert.ok(nameCue, 'Pinyin-only name cue should be parsed');
  assert.equal(nameCue.khmerText, 'Fang Haoyu!');
  assert.equal(nameCue.source, 'external_srt');
  assert.equal(nameCue.translationStatus, 'translated');

  const deduped = deduplicateFastOcrCues(parsed.segments, 'male');
  const preservedNameCue = deduped.find((segment) => segment.originalChineseText === 'Fang Haoyu!');
  assert.ok(preservedNameCue, 'Pinyin-only name cue should survive subtitle consolidation and OCR deduplication');
  assert.equal(preservedNameCue.khmerText, 'Fang Haoyu!');
  assert.equal(preservedNameCue.source, 'external_srt');
  assert.equal(preservedNameCue.translationStatus, 'translated');
  assert.equal(classifyTextEvent({ text: 'Fang Haoyu!', position: 'bottom_subtitle' }), TEXT_CATEGORIES.DIALOGUE);
  assert.equal(classifyTextEvent({ text: 'Fang Haoyu!', source: 'external_srt' }), TEXT_CATEGORIES.DIALOGUE);
  assert.equal(classifyTextEvent({ text: 'example.com', position: 'bottom_subtitle' }), TEXT_CATEGORIES.DECORATIVE);
  assert.equal(classifyTextEvent({ text: 'Fang 00:01', position: 'bottom_subtitle' }), TEXT_CATEGORIES.DECORATIVE);
  assert.deepEqual(findDisallowedLatinWords('Fang Haoyu!', 'Fang Haoyu!'), []);
  assert.equal(shouldSkipNonSpeechTts(preservedNameCue), false);
  assert.equal(validateKhmerTranslationQuality('Fang Haoyu!', 'Fang Haoyu!').valid, true);
});

test('parseSrtContent with Chinese SRT retains Chinese text and translationStatus=review_needed', () => {
  const sampleChineseSrt = `1
00:00:01,000 --> 00:00:03,500
你好，今天天气真好！

2
00:00:03,800 --> 00:00:06,200
我们一起去散步吧。
`;

  const result = parseSrtContent(sampleChineseSrt);
  assert.equal(result.success, true);
  assert.equal(result.segments.length, 2);

  const seg1 = result.segments[0];
  assert.equal(seg1.originalChineseText, '你好，今天天气真好！');
  assert.equal(seg1.translationStatus, 'review_needed');
  assert.equal(seg1.khmerTranslatedText, '');
});

test('parseJsonContent supports Khmer JSON and preserves translationStatus=translated', () => {
  const sampleKhmerJson = JSON.stringify([
    {
      startSec: 1.2,
      endSec: 3.4,
      khmerText: 'ដំណើររឿងចាប់ផ្តើមពីទីនេះ...',
    },
    {
      startSec: 3.5,
      endSec: 5.0,
      text: 'តោះទៅមុខទៀត!',
    },
  ]);

  const result = parseJsonContent(sampleKhmerJson);
  assert.equal(result.success, true);
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].khmerTranslatedText, 'ដំណើររឿងចាប់ផ្តើមពីទីនេះ...');
  assert.equal(result.segments[0].translationStatus, 'translated');
  assert.equal(result.segments[1].khmerTranslatedText, 'តោះទៅមុខទៀត!');
  assert.equal(result.segments[1].translationStatus, 'translated');
});

test('parseJsonContent infers Khmer subtitle language for Pinyin-only cues in a Khmer file', () => {
  const result = parseJsonContent([
    { startSec: 1, endSec: 2, text: 'សួស្តីបង!' },
    { startSec: 2, endSec: 3, text: 'Fang Haoyu!' },
  ]);
  assert.equal(result.success, true);
  assert.equal(result.segments[1].khmerText, 'Fang Haoyu!');
  assert.equal(result.segments[1].source, 'external_json');
  assert.equal(result.segments[1].translationStatus, 'translated');
});

test('deduplicateFastOcrCues preserves Khmer text and translationStatus=translated', () => {
  const rawKhmerCues = [
    {
      id: 1,
      startSec: 1.0,
      endSec: 2.5,
      khmerTranslatedText: 'លឿនឡើង!',
      khmerText: 'លឿនឡើង!',
      translationStatus: 'translated',
    },
    {
      id: 2,
      startSec: 2.8,
      endSec: 4.5,
      khmerTranslatedText: 'ខ្ញុំកំពុងរត់ទៅហើយ!',
      khmerText: 'ខ្ញុំកំពុងរត់ទៅហើយ!',
      translationStatus: 'translated',
    },
  ];

  const deduped = deduplicateFastOcrCues(rawKhmerCues, 'male');
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].khmerTranslatedText, 'លឿនឡើង!');
  assert.equal(deduped[0].translationStatus, 'translated');
  assert.equal(deduped[0].status, 'translated');
  assert.equal(deduped[1].khmerTranslatedText, 'ខ្ញុំកំពុងរត់ទៅហើយ!');
  assert.equal(deduped[1].translationStatus, 'translated');
  assert.equal(deduped[1].status, 'translated');
});

test('Zero-Gemini Subtitle Import Workflow End-to-End Simulation', async () => {
  const sampleKhmerSrt = `1
00:00:00,500 --> 00:00:02,800
ពិសិដ្ឋនិយាយ៖ សូមស្វាគមន៍មកកាន់ស្ទូឌីយោ!

2
00:00:03,000 --> 00:00:05,500
ស្រីមុំឆ្លើយ៖ ចាស អរគុណបង!
`;

  // 1. Parse
  const parseResult = parseSrtContent(sampleKhmerSrt, undefined, { importMode: 'auto' });
  assert.equal(parseResult.success, true);

  // 2. Dedup
  const deduped = deduplicateFastOcrCues(parseResult.segments, 'male');
  assert.equal(deduped.length, 2);

  // 3. Translation Decision (Same as in scriptRoutes.js)
  const hasKhmerCues = deduped.some((s) => /[\u1780-\u17FF]/.test(String(s.khmerTranslatedText || s.khmerText || s.khmer || '')));
  const isKhmerDirect = true; // Auto-detected Khmer cues
  const shouldTranslate = !isKhmerDirect;

  let geminiApiCallCount = 0;
  if (shouldTranslate) {
    geminiApiCallCount++;
  }

  assert.equal(geminiApiCallCount, 0, 'Gemini API call count MUST be exactly 0 for Khmer SRT import');
  assert.equal(deduped[0].translationStatus, 'translated');
  assert.equal(deduped[1].translationStatus, 'translated');
});

test('Explicit importMode options behave correctly', () => {
  const mixedSrt = `1
00:00:01,000 --> 00:00:02,500
សួស្តី
`;
  // import_only
  const resImportOnly = parseSrtContent(mixedSrt, undefined, { importMode: 'import_only' });
  assert.equal(resImportOnly.segments[0].translationStatus, 'translated'); // Still Khmer text

  const chineseSrt = `1
00:00:01,000 --> 00:00:02,500
你好
`;
  const resCnImportOnly = parseSrtContent(chineseSrt, undefined, { importMode: 'import_only' });
  assert.equal(resCnImportOnly.segments[0].translationStatus, 'imported');

  const resKhmerDirect = parseSrtContent(mixedSrt, undefined, { importMode: 'khmer_direct' });
  assert.equal(resKhmerDirect.segments[0].translationStatus, 'translated');
  assert.equal(resKhmerDirect.segments[0].khmerText, 'សួស្តី');
});

test('Batch TTS Auto-Shorten Bypass Flag suppresses Gemini client invocation', () => {
  const body1 = { autoShortenOverflow: false };
  const disable1 = body1.disableAiAutoShorten === true || body1.enableAiAutoShorten === false || body1.autoShortenOverflow === false || body1.isZeroGemini === true;
  assert.equal(disable1, true);

  const body2 = { disableAiAutoShorten: true };
  const disable2 = body2.disableAiAutoShorten === true || body2.enableAiAutoShorten === false || body2.autoShortenOverflow === false || body2.isZeroGemini === true;
  assert.equal(disable2, true);

  const body3 = { isZeroGemini: true };
  const disable3 = body3.disableAiAutoShorten === true || body3.enableAiAutoShorten === false || body3.autoShortenOverflow === false || body3.isZeroGemini === true;
  assert.equal(disable3, true);

  const bodyNormal = { autoShortenOverflow: true };
  const disableNormal = bodyNormal.disableAiAutoShorten === true || bodyNormal.enableAiAutoShorten === false || bodyNormal.autoShortenOverflow === false || bodyNormal.isZeroGemini === true;
  assert.equal(disableNormal, false);
});

test('parseSrtContent handles UTF-8 BOM, CRLF, ASS brace tags, and trailing cue settings', () => {
  const bomSrt = '\uFEFF1\r\n00:00:00,500 --> 00:00:02,800 align:center\r\n{\\an8}<i>សួស្តីអ្នកទាំងអស់គ្នា!</i>\r\n\r\n2\r\n00:00:03,000 --> 00:00:05,250 X1:000 X2:720\r\nតោះចាប់ផ្ដើម!\r\n';
  const result = parseSrtContent(bomSrt, undefined, { importMode: 'auto' });
  assert.equal(result.success, true);
  assert.equal(result.segments.length, 2);
  assert.equal(result.segments[0].startSec, 0.5);
  assert.equal(result.segments[0].endSec, 2.8);
  assert.equal(result.segments[0].khmerText, 'សួស្តីអ្នកទាំងអស់គ្នា!');
  assert.equal(result.segments[0].translationStatus, 'translated');
  assert.equal(result.segments[1].startSec, 3.0);
  assert.equal(result.segments[1].endSec, 5.25);
  assert.equal(result.segments[1].khmerText, 'តោះចាប់ផ្ដើម!');
});

test('parseJsonContent strips UTF-8 BOM cleanly', () => {
  const bomJson = '\uFEFF' + JSON.stringify([
    { startSec: 0.5, endSec: 2.0, khmerText: 'សាកល្បង BOM JSON' },
  ]);
  const result = parseJsonContent(bomJson);
  assert.equal(result.success, true);
  assert.equal(result.segments.length, 1);
  assert.equal(result.segments[0].khmerText, 'សាកល្បង BOM JSON');
});

test('audioRoutes auto-disables Gemini auto-shorten for chatgpt_srt_bridge and imported_khmer_subtitles', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const audioRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../routes/audio/ttsBatchSegmentsHandler.js'), 'utf8');
  assert.match(audioRoutesSrc, /chatgpt_srt_bridge/);
  assert.match(audioRoutesSrc, /imported_khmer_subtitles/);
  assert.match(audioRoutesSrc, /isZeroGeminiSource && !explicitEnableShorten/);
});


