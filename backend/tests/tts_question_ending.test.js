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
