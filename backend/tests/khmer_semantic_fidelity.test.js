const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  KHMER_TRANSLATION_POLICY_VERSION,
  KHMER_SEMANTIC_FIDELITY_RULES,
  isSuspiciouslyShortKhmerTranslation,
} = require('../utils/translationQuality');
const {
  condenseKhmerDialogue,
  getCueDurationBucket,
  getTranslationCacheKey,
} = require('../services/pipeline/stages/stage6PromptAndConsistency');
const { translateAndValidateKhmer } = require('../services/pipeline/stages/stage7_translateAndValidateKhmer');

const source = '一会让你家司机送我们出去好不好';
const incomplete = 'ជូនទៅទេ?';
const faithful = 'បន្តិចទៀត ឱ្យអ្នកបើកឡានផ្ទះឯងជូនពួកយើងចេញទៅ បានទេ?';

test('compaction never deletes meaningful lexical content even with tiny budget', () => {
  for (const text of [
    faithful,
    'កុំបារម្ភអី ពួកយើងទៅភ្លាម',
    'ខ្ញុំមិនដឹងទាល់តែសោះ',
    'ដូច្នេះហើយ យើងត្រូវតែទៅ',
    'គាត់ពិតជាខ្លាំងណាស់',
    'ឯងដឹងទេថា គាត់ទៅណា?',
    'ហាហាហាហា!',
  ]) {
    assert.equal(condenseKhmerDialogue(text, 1), text);
  }
});

test('extreme compression is a review signal, not a general length limit', () => {
  assert.equal(isSuspiciouslyShortKhmerTranslation(source, incomplete), true);
  assert.equal(isSuspiciouslyShortKhmerTranslation(source, faithful), false);
  assert.equal(isSuspiciouslyShortKhmerTranslation('快走', 'ឆាប់ទៅ!'), false);
  assert.equal(isSuspiciouslyShortKhmerTranslation('哈哈哈哈哈哈哈哈哈哈哈哈', 'ហាហាហា!'), false);
});

test('Stage 7 preserves text, cue IDs and timing while flagging extreme compression', async () => {
  const input = [
    { sourceCueId: 'cue_148', startSec: 252.38, endSec: 253.2, originalChineseText: source, khmerText: incomplete },
    { sourceCueId: 'cue_149', startSec: 254, endSec: 255, originalChineseText: source, khmerText: faithful },
    { sourceCueId: 'cue_manual', startSec: 256, endSec: 257, originalChineseText: source, khmerText: incomplete, manualTextOverridden: true },
  ];
  const { validatedSegments, validationReport } = await translateAndValidateKhmer({ scriptSegments: input });
  assert.deepEqual(validatedSegments.map(s => s.sourceCueId), input.map(s => s.sourceCueId));
  assert.deepEqual(validatedSegments.map(s => s.khmerText), input.map(s => s.khmerText));
  assert.deepEqual(validatedSegments.map(s => [s.startSec, s.endSec]), input.map(s => [s.startSec, s.endSec]));
  assert.equal(validatedSegments[0].reviewNeeded, true);
  assert.ok(validatedSegments[0].validationWarnings.some(w => w.includes('POTENTIAL_SEMANTIC_LOSS')));
  assert.deepEqual(validationReport.semanticReviewCueIds, ['cue_148']);
  assert.equal(validationReport.semanticReviewCount, 1);
  assert.equal(validationReport.oneToOneMappingValid, true);
});

test('old cache revision cannot match the current default cache key', () => {
  const opts = { seriesId: 'test_series', speaker: 'test', voiceGender: 'female' };
  assert.equal(getTranslationCacheKey(source, opts), getTranslationCacheKey(source, { ...opts, schemaVersion: KHMER_TRANSLATION_POLICY_VERSION }));
  assert.notEqual(getTranslationCacheKey(source, opts), getTranslationCacheKey(source, { ...opts, schemaVersion: 'v3_ctx' }));
  assert.notEqual(getTranslationCacheKey(source, opts), getTranslationCacheKey(source, { ...opts, schemaVersion: 'v4_semantic_fidelity' }));
});

test('cache key isolates translationStyle and cue duration buckets to prevent verbose reuse in short windows', () => {
  const base = { seriesId: 'test_series', speaker: 'តួអង្គ', voiceGender: 'male' };
  assert.equal(getCueDurationBucket(1.2), 'short');
  assert.equal(getCueDurationBucket(2.5), 'medium');
  assert.equal(getCueDurationBucket(4.2), 'long');
  assert.equal(getCueDurationBucket(null), 'any');

  const shortCompact = getTranslationCacheKey('全市公开通报', { ...base, translationStyle: 'compact', durationSec: 1.2 });
  const longCompact = getTranslationCacheKey('全市公开通报', { ...base, translationStyle: 'compact', durationSec: 4.5 });
  const shortNormal = getTranslationCacheKey('全市公开通报', { ...base, translationStyle: 'normal', durationSec: 1.2 });

  assert.notEqual(shortCompact, longCompact);
  assert.notEqual(shortCompact, shortNormal);
});

test('all generation and retranslation paths reference the shared fidelity policy', () => {
  assert.match(KHMER_SEMANTIC_FIDELITY_RULES, /SOFT TARGETS/);
  const stage6 = fs.readFileSync(path.join(__dirname, '../services/pipeline/stages/stage6_generateModeSpecificScript.js'), 'utf8');
  const gemini = fs.readFileSync(path.join(__dirname, '../services/geminiService.js'), 'utf8');
  const stage9 = fs.readFileSync(path.join(__dirname, '../services/pipeline/stages/stage9_generateSegmentTTS.js'), 'utf8');
  assert.ok((stage6.match(/\$\{KHMER_SEMANTIC_FIDELITY_RULES\}/g) || []).length >= 3);
  assert.ok((gemini.match(/\$\{KHMER_SEMANTIC_FIDELITY_RULES\}/g) || []).length >= 4);
  assert.match(stage9, /\$\{KHMER_SEMANTIC_FIDELITY_RULES\}/);
  assert.doesNotMatch(gemini, /HARD LIMIT|STRICT COMPACT WORD BUDGET/);
  assert.doesNotMatch(stage9, /៣០%–៥០%/);
  assert.match(stage6, /epCkpt\.policyVersion === KHMER_TRANSLATION_POLICY_VERSION/);
});
