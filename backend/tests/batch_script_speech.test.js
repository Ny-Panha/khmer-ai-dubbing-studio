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

test('coarse ASR uses only measured outer edges across three separate subtitles', async () => {
  const cues = ['等一下', '你说什么', '我知道'].map((chineseText, i) => ({
    chineseText, startSec: 7194 + i, endSec: 7195 + i, sourceCueId: String(i),
  }));
  const aligned = alignSubtitleSpeech(cues, [
    { startSec: 7194.23, endSec: 7196.42, spokenChineseText: '额外的字' },
  ]);
  const { validateSubtitleTiming } = require('../services/pipeline/stages/stage8_validateSubtitleTiming');
  const { timedSegments } = await validateSubtitleTiming({
    segments: aligned.map((s, i) => createCanonicalSegment({ ...s, khmerText: 'ចាំបន្តិចសិន' }, i)),
    sourceCues: aligned, durationSec: 7200,
  });
  assert.deepEqual(timedSegments.map(s => [s.startSec, s.endSec, s.timingSource]), [
    [7194.23, 7195, 'asr_partial'], [7195, 7196, 'ocr'], [7196, 7196.42, 'asr_partial'],
  ]);
  assert.ok(timedSegments.every(s => s.uncertainTiming));
  assert.deepEqual(timedSegments.map(s => s.chineseText), cues.map(c => c.chineseText));
});
