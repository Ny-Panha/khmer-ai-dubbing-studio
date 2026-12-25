const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const backendTq = require('../utils/translationQuality');
const {
  isPlaceholderTranslationText,
  applyTranslatedSegmentResult,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const {
  translateAndValidateKhmer,
} = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');
const {
  validateStrictSourceCueMapping,
} = require('../services/pipeline/pipelineTypes');

const CLIP7_ZH = '全球70億人類已强制传送至';
const CLIP7_BAD_ASCII = ',000';
const CLIP7_BAD_KHMER_DIGITS = ',០០០';
const CLIP7_GOOD_KH = 'មនុស្ស ៧ ពាន់លាននាក់នៅទូទាំងពិភពលោក ត្រូវបង្ខំបញ្ជូនទៅកាន់។';

test('Clip #7 exact reproduction fails shared validation, Stage 7, 1:1 mapping, and cannot produce 100% completion', async () => {
  const frontendTq = await import(
    pathToFileURL(path.resolve(__dirname, '../../frontend/src/utils/translationQuality.js')).href
  );

  for (const badKh of [CLIP7_BAD_ASCII, CLIP7_BAD_KHMER_DIGITS, '7000', '៧០០០']) {
    const q = backendTq.validateKhmerTranslationQuality(badKh, CLIP7_ZH);
    assert.equal(q.valid, false, `Backend must reject ${JSON.stringify(badKh)}`);
    assert.equal(frontendTq.validateKhmerTranslationQuality(badKh, CLIP7_ZH).valid, false, `Frontend mirror must reject ${JSON.stringify(badKh)}`);

    const seg = {
      id: 7,
      segmentId: 7,
      sourceCueId: 'cue_0_2740_7',
      startSec: 27.4,
      endSec: 30.2,
      originalChineseText: CLIP7_ZH,
      chineseText: CLIP7_ZH,
      khmerText: badKh,
      khmerTranslatedText: badKh,
    };

    assert.equal(backendTq.isSegmentTextBroken(seg), true);
    assert.equal(frontendTq.isSegmentTextBroken(seg), true);
    assert.equal(isPlaceholderTranslationText(badKh, CLIP7_ZH), true);

    const { validatedSegments, validationReport } = await translateAndValidateKhmer({
      scriptSegments: [seg],
      sourceCues: [{ sourceCueId: 'cue_0_2740_7', originalChineseText: CLIP7_ZH }],
    });

    assert.equal(validatedSegments[0].translationStatus, 'review_needed');
    assert.equal(validatedSegments[0].reviewNeeded, true);
    assert.equal(validationReport.translationCompletenessPct, 0);
    assert.equal(validationReport.oneToOneMappingValid, false);
    assert.equal(validationReport.missingTranslationCount, 1);

    const strict = validateStrictSourceCueMapping(
      [{ sourceCueId: 'cue_0_2740_7', originalChineseText: CLIP7_ZH }],
      validatedSegments
    );
    assert.equal(strict.valid, false);
    assert.deepEqual(strict.invalidTranslationCueIds, ['cue_0_2740_7']);
  }
});

test('Stage 6 rejects Thai-stripped numeric remnants and non-Khmer fragments for Chinese dialogue', () => {
  const cases = [
    { zh: CLIP7_ZH, raw: 'มนุษย์ทั่วโลก 7,០០០ ล้านคน' },
    { zh: '預估47分鐘', raw: 'คาดว่า ៤៧ นาที' },
    { zh: '警告！宿主当前存活时间预估四十七分钟，请尽快寻找热源！', raw: 'คำเตือน! โฮสต์เหลือเวลา 47 นาที!' },
    { zh: CLIP7_ZH, raw: '7 billion humans have been transferred' },
    { zh: CLIP7_ZH, raw: 'ក' },
  ];

  for (const c of cases) {
    const seg = {
      id: 1,
      sourceCueId: 'cue_test',
      originalChineseText: c.zh,
      chineseText: c.zh,
      khmerTranslatedText: '',
    };
    const ok = applyTranslatedSegmentResult(seg, { khmerText: c.raw, speaker: 'អ្នករៀបរាប់', voiceGender: 'male' }, 12, 0);
    assert.equal(ok, false, `Stage 6 must reject raw=${JSON.stringify(c.raw)} for zh=${JSON.stringify(c.zh)}`);
    assert.equal(seg.khmerTranslatedText, '');
    assert.equal(seg.translationStatus, 'review_needed');
    assert.equal(seg.reviewNeeded, true);
  }
});

test('Correct Khmer translation, large numbers, names, incomplete clauses, expressive sounds, and normal dialogue pass', async () => {
  const validPairs = [
    { id: 1, cue: 'c1', zh: CLIP7_ZH, km: CLIP7_GOOD_KH },
    { id: 2, cue: 'c2', zh: '預估47分鐘', km: 'ប៉ាន់ស្មានថាសល់ពេលសែសិបប្រាំពីរនាទី' },
    { id: 3, cue: 'c3', zh: '林凡', km: 'លីន ហ្វាន' },
    { id: 4, cue: 'c4', zh: '我不是', km: 'ខ្ញុំមិនមែនទេ' },
    { id: 5, cue: 'c5', zh: '哈哈哈', km: 'ហាហាហា!' },
    { id: 6, cue: 'c6', zh: '哼', km: 'ហ៊ឹស!' },
    { id: 7, cue: 'c7', zh: '這', km: 'នេះ' },
    { id: 8, cue: 'c8', zh: '唯一目標努力存活下去', km: 'គោលដៅតែមួយគត់គឺត្រូវខិតខំរស់បន្តទៀត។' },
  ];

  const scriptSegments = validPairs.map((p, idx) => ({
    id: p.id,
    segmentId: p.id,
    sourceCueId: p.cue,
    startSec: idx * 5,
    endSec: idx * 5 + 4.5,
    originalChineseText: p.zh,
    chineseText: p.zh,
    khmerText: p.km,
    khmerTranslatedText: p.km,
  }));
  const sourceCues = validPairs.map((p) => ({ sourceCueId: p.cue, originalChineseText: p.zh }));

  for (const seg of scriptSegments) {
    assert.equal(backendTq.isSegmentTextBroken(seg), false, `Must pass valid translation: ${seg.khmerText}`);
  }

  const { validatedSegments, validationReport } = await translateAndValidateKhmer({
    scriptSegments,
    sourceCues,
  });
  assert.equal(validationReport.translationCompletenessPct, 100);
  assert.equal(validationReport.oneToOneMappingValid, true);
  assert.equal(validationReport.missingTranslationCount, 0);
  assert.equal(
    validatedSegments.every((s) => s.translationStatus === 'translated' || s.translationStatus === 'skipped_non_speech'),
    true
  );
});

test('Legitimate numeric-only source cues remain supported', async () => {
  const numericCues = [
    { zh: '47', km: '៤៧' },
    { zh: '1,000', km: '១,០០០' },
    { zh: '100%', km: '១០០%' },
    { zh: '2025', km: '២០២៥' },
    { zh: '3:00', km: '3:00' },
  ];

  for (const c of numericCues) {
    assert.equal(backendTq.isNumericOnlySource(c.zh), true, `Expected numeric-only source: ${c.zh}`);
    assert.equal(backendTq.validateKhmerTranslationQuality(c.km, c.zh).valid, true, `Expected valid numeric cue: ${c.zh} -> ${c.km}`);
    assert.equal(backendTq.isSegmentTextBroken({ originalChineseText: c.zh, khmerText: c.km }), false);
  }
});
