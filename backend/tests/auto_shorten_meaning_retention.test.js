const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { autoShortenOverflowingSegments } = require('../services/pipeline/stages/stage9_generateSegmentTTS');

async function shortenOnce(originalText, rewrittenText) {
  const audioDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-shorten-retention-'));
  const synthesizedPath = path.join(audioDir, 'shortened.mp3');
  let synthCalls = 0;

  try {
    const result = await autoShortenOverflowingSegments({
      audioDir,
      aiClient: {
        models: {
          generateContent: async () => ({
            text: JSON.stringify({
              segments: [{ index: 1, segmentId: 1, khmerText: rewrittenText }],
            }),
          }),
        },
      },
      segments: [{
        id: 1,
        segmentId: 1,
        startSec: 0,
        availableSlotDuration: 0.5,
        chineseText: '你好',
        khmerText: originalText,
        finalAudioDuration: 1.5,
        audioDurationSec: 1.5,
        ttsStatus: 'ready',
      }],
      generateSingleFn: async (segment) => {
        synthCalls += 1;
        fs.writeFileSync(synthesizedPath, Buffer.from('fake mp3'));
        return {
          ...segment,
          audioPath: synthesizedPath,
          finalAudioDuration: 0.4,
          audioDurationSec: 0.4,
        };
      },
    });

    return { result, synthCalls };
  } finally {
    fs.rmSync(audioDir, { recursive: true, force: true });
  }
}

test('auto-shortening rejects a rewrite that retains less than 40% of non-Hanzi Khmer text', async () => {
  const originalText = 'ខ'.repeat(26);
  const { result, synthCalls } = await shortenOnce(originalText, 'ខ'.repeat(8));

  assert.equal(synthCalls, 0, 'Unsafe rewrites must be rejected before re-synthesis');
  assert.equal(result.shortenedCount, 0);
  assert.equal(result.segments[0].khmerText, originalText);
  assert.equal(result.segments[0].autoShortenedFrom, undefined);
});

test('auto-shortening accepts a rewrite at the minimum retention boundary', async () => {
  const originalText = 'ខ'.repeat(20);
  const rewrittenText = 'ខ'.repeat(8);
  const { result, synthCalls } = await shortenOnce(originalText, rewrittenText);

  assert.equal(synthCalls, 1);
  assert.equal(result.shortenedCount, 1);
  assert.equal(result.segments[0].khmerText, rewrittenText);
  assert.equal(result.segments[0].autoShortenedFrom, originalText);
});

test('auto-shortening keeps the Hanzi cleanup path exempt from the retention guard', async () => {
  const originalText = '这是一句尚未翻译完成的中文文本';
  const rewrittenText = 'ខ'.repeat(4);
  const { result, synthCalls } = await shortenOnce(originalText, rewrittenText);

  assert.equal(synthCalls, 1);
  assert.equal(result.shortenedCount, 1);
  assert.equal(result.segments[0].khmerText, rewrittenText);
});
