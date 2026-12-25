const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  KHMER_TRANSLATION_POLICY_VERSION,
  KHMER_SEMANTIC_FIDELITY_RULES,
  isSuspiciouslyShortKhmerTranslation,
  validateKhmerTranslationQuality,
} = require('../utils/translationQuality');
const {
  DEFAULT_TRANSLATION_CACHE_SCHEMA_VERSION,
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
  assert.equal(getTranslationCacheKey(source, opts), getTranslationCacheKey(source, { ...opts, schemaVersion: DEFAULT_TRANSLATION_CACHE_SCHEMA_VERSION }));
  assert.notEqual(getTranslationCacheKey(source, opts), getTranslationCacheKey(source, { ...opts, schemaVersion: KHMER_TRANSLATION_POLICY_VERSION }));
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

test('all generation and retranslation paths reference the shared dialogue prompt and fidelity policy', () => {
  assert.match(KHMER_SEMANTIC_FIDELITY_RULES, /SOFT TARGETS/);
  const stage6 = fs.readFileSync(path.join(__dirname, '../services/pipeline/stages/stage6_generateModeSpecificScript.js'), 'utf8');
  const gemini = fs.readFileSync(path.join(__dirname, '../services/geminiService.js'), 'utf8');
  const dialoguePrompt = fs.readFileSync(path.join(__dirname, '../services/dialoguePrompt.js'), 'utf8');
  const stage9 = fs.readFileSync(path.join(__dirname, '../services/pipeline/stages/stage9_generateSegmentTTS.js'), 'utf8');
  assert.match(stage6, /buildDialoguePrompt/);
  assert.match(stage6, /verifyDialogue/);
  assert.match(gemini, /buildDialoguePrompt/);
  assert.match(gemini, /KHMER_SEMANTIC_FIDELITY_RULES/);
  assert.match(dialoguePrompt, /NEVER drop pronouns, negation, key nouns, emotion, quantity or units/);
  assert.match(stage9, /\$\{KHMER_SEMANTIC_FIDELITY_RULES\}/);
  assert.doesNotMatch(gemini, /HARD LIMIT|STRICT COMPACT WORD BUDGET/);
  assert.doesNotMatch(stage9, /៣០%–៥០%/);
  assert.match(stage6, /epCkpt\.policyVersion === effectiveCacheSchemaVersion/);
});


test('known 服气 question meaning mismatch is rejected without banning legitimate necessity translations', () => {
  for (const source of ['服气了没', '服气了没？', '服氣了沒', '服气了吗']) {
    const result = validateKhmerTranslationQuality('ចាំបាច់ហើយឬនៅ?', source);
    assert.equal(result.valid, false);
    assert.equal(result.code, 'KNOWN_IDIOM_MEANING_MISMATCH');
    assert.equal(validateKhmerTranslationQuality('ព្រមចាញ់នៅ?', source).valid, true);
    assert.equal(validateKhmerTranslationQuality('ព្រមទទួលស្គាល់នៅ?', source).valid, true);
  }
  assert.equal(validateKhmerTranslationQuality('ចាំបាច់ទេ?', '有必要吗').valid, true);
});

test('Stage 6 retranslates the known bad idiom with adjacent context in one pending-only request', async () => {
  const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
  const cues = [
    { sourceCueId: 'before', startSec: 0, endSec: 2, duration: 2, originalChineseText: '你输了', khmerTranslatedText: 'ឯងចាញ់ហើយ។', speaker: 'តួអង្គ', voiceGender: 'female' },
    { sourceCueId: 'idiom', startSec: 2, endSec: 3.5, duration: 1.5, originalChineseText: '服气了没', khmerTranslatedText: 'ចាំបាច់ហើយឬនៅ?', speaker: 'តួអង្គ', voiceGender: 'female' },
    { sourceCueId: 'after', startSec: 3.5, endSec: 5, duration: 1.5, originalChineseText: '我认输', khmerTranslatedText: 'ខ្ញុំសុំចាញ់។', speaker: 'តួអង្គ', voiceGender: 'male' },
  ];
  const requests = [];
  const fakeAiClient = { models: { generateContent: async ({ contents }) => {
    const prompt = String(contents[0] || '');
    const match = prompt.match(/INPUT SEGMENTS TO TRANSLATE[^\n]*\n(\[[\s\S]*?\])\n\nReturn JSON ONLY/);
    assert.ok(match, 'Expected initial batch request');
    const payload = JSON.parse(match[1]);
    requests.push(payload);
    assert.deepEqual(payload.map(p => p.sourceCueId), ['idiom']);
    assert.match(prompt, /Previous \d+ \+ next \d+ cues/);
    assert.ok(prompt.includes('你输了'), 'Expected previous neighbor cue in shared ±5 context');
    assert.ok(prompt.includes('我认输'), 'Expected next neighbor cue in shared ±5 context');
    return { text: JSON.stringify({ summary: 'ok', detectedGenre: 'modern', segments: payload.map(p => ({
      index: p.index, segmentId: p.segmentId, sourceCueId: p.sourceCueId,
      speaker: 'តួអង្គ', gender: 'female', khmerText: 'ព្រមចាញ់នៅ?',
    })) }) };
  } } };
  const res = await generateModeSpecificScript({
    mode: 'dialogue', generationMode: 'fast_ocr', reconciledSegments: cues,
    durationSec: 5, aiClient: fakeAiClient, useTranslationCache: false,
    retryDelayMs: 0, concurrency: 1,
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(res.scriptSegments.map(s => s.sourceCueId), cues.map(s => s.sourceCueId));
  assert.deepEqual(res.scriptSegments.map(s => s.khmerText), ['ឯងចាញ់ហើយ។', 'ព្រមចាញ់នៅ?', 'ខ្ញុំសុំចាញ់។']);
});

test('Stage 7 flags known semantic mismatch while preserving cue identity and text', async () => {
  const input = [{ sourceCueId: 'idiom', startSec: 2, endSec: 3.5,
    originalChineseText: '服气了没', khmerText: 'ចាំបាច់ហើយឬនៅ?' }];
  const result = await translateAndValidateKhmer({ scriptSegments: input });
  assert.equal(result.validatedSegments[0].sourceCueId, 'idiom');
  assert.equal(result.validatedSegments[0].khmerText, input[0].khmerText);
  assert.equal(result.validatedSegments[0].reviewNeeded, true);
  assert.equal(result.validatedSegments[0].translationStatus, 'review_needed');
});
