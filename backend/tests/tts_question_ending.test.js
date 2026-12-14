const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanTextForTts, computeSegmentAudioSignature } = require('../services/ttsService');

test('final Khmer question particles receive a TTS-only audible spelling', () => {
  const cases = [
    ['បងមិនអីទេឬ?', 'បងមិនអីទេមែនទេ?'],
    ['ឯងមិនដឹងទេឬ?', 'ឯងមិនដឹងទេមែនទេ?'],
    ['ពិតឬ?', 'ពិតមែនទេ?'],
    ['អ៊ីចឹងឬ?', 'អ៊ីចឹងមែនទេ?'],
    ['មែនឬ?', 'មែនទេ?'],
    ['ចង់ទៅឬ?', 'ចង់ទៅរឺ?'],
    ['ពិតឬ？', 'ពិតមែនទេ？'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(cleanTextForTts(input), expected, input);
    assert.equal(cleanTextForTts(expected), expected, 'normalization must be idempotent');
  }
});

test('alternatives, existing endings, non-questions and isolated particles are preserved', () => {
  for (const text of ['ប្រុស ឬ ស្រី?', 'ប្រុសឬក៏ស្រី?', 'ឬ?', 'បងមិនអីទេមែនទេ?', 'ពិតឬ', 'ត្រូវឬខុស?', 'ទៅឬនៅឬ?']) {
    assert.equal(cleanTextForTts(text), text);
  }
});

test('cache identity follows normalized spoken text, not stale original pronunciation', () => {
  const voice = 'km-KH-PisethNeural';
  assert.equal(computeSegmentAudioSignature('ពិតឬ?', voice), computeSegmentAudioSignature('ពិតមែនទេ?', voice));
  assert.notEqual(computeSegmentAudioSignature('ពិតឬ?', voice), computeSegmentAudioSignature('ពិត?', voice));
});

test('Khmer repetition sign ៗ expands cleanly for TTS without altering non-ៗ text', () => {
  const cases = [
    ['មកៗ', 'មកមក'],
    ['មកៗ ឆាប់ឡើង', 'មកមក ឆាប់ឡើង'],
    ['យឺតៗបន្តិច', 'យឺតយឺតបន្តិច'],
    ['ក្រុមនីមួយៗឆែករៀងៗខ្លួន', 'ក្រុមនីមួយនីមួយឆែករៀងរៀងខ្លួន'],
    ['សួរឱ្យអស់ម្ដងម្នាក់ៗ', 'សួរឱ្យអស់ម្ដងម្នាក់ម្នាក់'],
    ['មើលកូនៗទៅ រញ៉េរញ៉ៃអស់ហើយ!', 'មើលកូនកូនទៅ រញ៉េរញ៉ៃអស់ហើយ!'],
    ['បានហើយៗ', 'បានហើយ បានហើយ'],
    ['សម្គាល់ទីតាំងសំខាន់ៗ', 'សម្គាល់ទីតាំងសំខាន់សំខាន់'],
    ['យើងគិតសន្សឹមៗទៅ', 'យើងគិតសន្សឹមសន្សឹមទៅ'],
    ['តាមធម្មតា ពួកទូលបង្គំឆែកម្ដងមួយកន្លែងៗ', 'តាមធម្មតា ពួកទូលបង្គំឆែកម្ដងមួយកន្លែង មួយកន្លែង'],
    ['បើនាងមិនមកឆាប់ៗ', 'បើនាងមិនមកឆាប់ឆាប់'],
    ['ធម្មតាគ្មានលេខទោទេ', 'ធម្មតាគ្មានលេខទោទេ'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(cleanTextForTts(input), expected, input);
    assert.equal(cleanTextForTts(expected), expected, 'ៗ expansion must be idempotent');
  }

  // Audio signature for "មកៗ" matches "មកមក" (so VoiceBank caches the 2x spoken pronunciation separately from single "មក")
  const voice = 'km-KH-PisethNeural';
  assert.equal(computeSegmentAudioSignature('មកៗ', voice), computeSegmentAudioSignature('មកមក', voice));
  assert.notEqual(computeSegmentAudioSignature('មកៗ', voice), computeSegmentAudioSignature('មក', voice));
});
