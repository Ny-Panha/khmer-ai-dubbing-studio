const test = require('node:test');
const assert = require('node:assert/strict');
const { alignSubtitleSpeech } = require('../services/pipeline/subtitleSpeechTiming');
const { deduplicateFastOcrCues } = require('../services/pipeline/stages/stage3VisionBatchRunner');
const { createCanonicalSegment } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');

test('late chunk uses absolute speech boundaries and only cleaned OCR for translation', async () => {
  const cues = deduplicateFastOcrCues([
    { startSec: 3600, endSec: 3601, originalChineseText: '♪你好吗♫', sourceCueId: 'late' },
    { startSec: 3602, endSec: 3603, originalChineseText: '广告', position: 'top' },
  ]);
  const aligned = alignSubtitleSpeech(cues, [
    { startSec: 3600.22, endSec: 3600.58, spokenChineseText: '你好多余字符' },
    { startSec: 3604, endSec: 3605, spokenChineseText: '额外' },
  ]);
  assert.equal(aligned.length, 1);
  const result = createCanonicalSegment(deduplicateFastOcrCues(aligned)[0]);
  assert.equal(result.originalChineseText, '你好吗');
  assert.equal(result.sourceCueId, 'late');
  assert.equal(result.spokenAudioText, '');
  assert.equal(result.startSec, 3600.22);
  assert.equal(result.endSec, 3600.58);
  assert.equal(result.ocrStartSec, 3600);
  assert.equal(result.duration, 0.36);
  const { validateSubtitleTiming } = require('../services/pipeline/stages/stage8_validateSubtitleTiming');
  const { timedSegments } = await validateSubtitleTiming({
    segments: [{ ...result, khmerTranslatedText: 'សុខសប្បាយទេ' }], sourceCues: aligned, durationSec: 7200,
  });
  assert.equal(timedSegments[0].endSec, 3600.58);
});

test('shared speech or missing ASR keeps distinct subtitles and flags uncertain timing', () => {
  const cues = ['你好吗', '我很好'].map((originalChineseText, i) => ({
    originalChineseText, startSec: i, endSec: i + 1,
  }));
  for (const speech of [[], [{ startSec: 0, endSec: 2 }]]) {
    const out = alignSubtitleSpeech(cues, speech);
    assert.deepEqual(out.map(c => [c.startSec, c.endSec, c.uncertainTiming]), [[0, 1, true], [1, 2, true]]);
  }
  assert.equal(cues[0].uncertainTiming, undefined);
});
