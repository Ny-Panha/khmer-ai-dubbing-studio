const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');

async function loadBridgeModule() {
  const modPath = path.resolve(__dirname, '../../frontend/src/utils/chatgptSrtBridge.js');
  return import(pathToFileURL(modPath).href);
}

test('ChatGPT SRT Bridge splits 700 cues (1-hour video) into 8 chunks of 90 cues with prev context', async () => {
  const bridge = await loadBridgeModule();
  const cues = Array.from({ length: 700 }, (_, i) => ({
    index: i + 1,
    startSec: i * 5,
    endSec: i * 5 + 3.5,
    startTimecode: bridge.formatSecondsToSrtTimecode(i * 5),
    endTimecode: bridge.formatSecondsToSrtTimecode(i * 5 + 3.5),
    sourceText: `第${i + 1}句台词`,
    text: `第${i + 1}句台词`,
  }));

  const chunks = bridge.buildBridgeChunks(cues, 90);
  assert.equal(chunks.length, 8);
  assert.equal(chunks[0].startIndex, 1);
  assert.equal(chunks[0].endIndex, 90);
  assert.equal(chunks[0].prevContextCues.length, 0);

  assert.equal(chunks[1].startIndex, 91);
  assert.equal(chunks[1].endIndex, 180);
  assert.equal(chunks[1].prevContextCues.length, 2);
  assert.equal(chunks[1].prevContextCues[0].index, 89);
  assert.equal(chunks[1].prevContextCues[1].index, 90);

  assert.equal(chunks[7].startIndex, 631);
  assert.equal(chunks[7].endIndex, 700);
  assert.equal(chunks[7].cues.length, 70);
});

test('buildChatGptChunkPrompt bundles Master Prompt, Brand-English, Spaced-Pinyin, Series Glossary & SRT', async () => {
  const bridge = await loadBridgeModule();
  const cues = [
    { index: 1, startSec: 1.0, endSec: 3.2, sourceText: '林峰，加一下我的微信！' },
    { index: 2, startSec: 3.5, endSec: 5.0, sourceText: '好的，章菁菁。' },
  ];
  const [chunk] = bridge.buildBridgeChunks(cues, 90);
  const prompt = bridge.buildChatGptChunkPrompt(chunk, {
    totalChunks: 8,
    glossaryLines: ['林峰 -> Lin Feng (male)', '章菁菁 -> Zhang Jingjing (female)'],
    genre: 'modern',
    customDirection: 'សង្សារប្រើ បង/អូន',
  });

  assert.match(prompt, /ខ្លីចំអត្ថន័យ/);
  assert.match(prompt, /WeChat/);
  assert.match(prompt, /Spaced Hanyu Pinyin/);
  assert.match(prompt, /林峰 -> Lin Feng/);
  assert.match(prompt, /00:00:01,000 --> 00:00:03,200/);
  assert.match(prompt, /```srt/);
});

test('matchAndValidatePastedChunk parses fenced ChatGPT reply, allows Brand/Pinyin, and flags Hanzi leaks', async () => {
  const bridge = await loadBridgeModule();
  const cues = [
    { index: 1, startSec: 1.0, endSec: 3.0, sourceText: '林峰，加一下我的微信！' },
    { index: 2, startSec: 3.5, endSec: 5.5, sourceText: '章菁菁，别走！' },
    { index: 3, startSec: 6.0, endSec: 8.0, sourceText: '我马上回来。' },
  ];
  const [chunk] = bridge.buildBridgeChunks(cues, 90);

  const chatGptReplyClean = `នេះជាការបកប្រែដុំទី 1៖
\`\`\`srt
1
00:00:01,000 --> 00:00:03,000
Lin Feng បន្ថែម WeChat អូនផង!

2
00:00:03,500 --> 00:00:05,500
Zhang Jingjing កុំអាលទៅ!

3
00:00:06,000 --> 00:00:08,000
បងត្រឡប់មកវិញភ្លាម!
\`\`\`
សង្ឃឹមថាពេញចិត្ត!`;

  const resClean = bridge.matchAndValidatePastedChunk(chunk, chatGptReplyClean);
  assert.equal(resClean.ok, true);
  assert.equal(resClean.matchedCount, 3);
  assert.equal(resClean.qualityIssues.length, 0);
  assert.equal(resClean.translatedByIndex[1], 'Lin Feng បន្ថែម WeChat អូនផង!');

  const chatGptReplyLeaky = `\`\`\`srt
1
00:00:01,000 --> 00:00:03,000
បន្ថែម 微信 ផង!

2
00:00:03,500 --> 00:00:05,500
កុំអាលទៅ!
\`\`\``;
  const resLeaky = bridge.matchAndValidatePastedChunk(chunk, chatGptReplyLeaky);
  assert.equal(resLeaky.ok, false);
  assert.deepEqual(resLeaky.missingIndices, [3]);
  assert.equal(resLeaky.qualityIssues.length, 1);
  assert.equal(resLeaky.qualityIssues[0].index, 1);
});

test('matchAndValidatePastedChunk auto-recovers when ChatGPT renumbers Chunk 2 (#91..#92) as #1..#2', async () => {
  const bridge = await loadBridgeModule();
  const chunk2 = {
    chunkIndex: 1,
    chunkNumber: 2,
    startIndex: 91,
    endIndex: 92,
    cues: [
      { index: 91, startSec: 120.0, endSec: 122.5, sourceText: '你去哪了？' },
      { index: 92, startSec: 123.0, endSec: 125.0, sourceText: '我刚才在外面。' },
    ],
  };

  const renumberedReply = `\`\`\`srt
1
00:02:00,000 --> 00:02:02,500
បងទៅណាមក?

2
00:02:03,000 --> 00:02:05,000
អម្បាញ់មិញបងនៅខាងក្រៅ។
\`\`\``;

  const res = bridge.matchAndValidatePastedChunk(chunk2, renumberedReply);
  assert.equal(res.ok, true);
  assert.equal(res.renumberedFallback, true);
  assert.equal(res.translatedByIndex[91], 'បងទៅណាមក?');
  assert.equal(res.translatedByIndex[92], 'អម្បាញ់មិញបងនៅខាងក្រៅ។');
});

test('mergeBridgeTranslationsToSegments preserves existing episode speaker & voice metadata 1:1', async () => {
  const bridge = await loadBridgeModule();
  const baseSegments = [
    {
      id: 1,
      startSec: 1.0,
      endSec: 3.0,
      originalChineseText: '你别走',
      khmerText: 'ចាស់',
      speaker: 'Lin Feng',
      voiceId: 'km-KH-PisethNeural',
      voiceGender: 'male',
    },
    {
      id: 2,
      startSec: 3.5,
      endSec: 5.5,
      originalChineseText: '我回来了',
      khmerText: 'អូនមកវិញហើយ',
      speaker: 'Su Mei',
      voiceId: 'km-KH-SreymomNeural',
      voiceGender: 'female',
      audioOutdated: false,
    },
  ];
  const cues = bridge.segmentsToBridgeCues(baseSegments);
  const merged = bridge.mergeBridgeTranslationsToSegments('episode', baseSegments, cues, {
    1: 'កុំអាលទៅ!',
  });

  assert.equal(merged.length, 2);
  assert.equal(merged[0].khmerText, 'កុំអាលទៅ!');
  assert.equal(merged[0].speaker, 'Lin Feng');
  assert.equal(merged[0].voiceId, 'km-KH-PisethNeural');
  assert.equal(merged[0].audioOutdated, true);
  assert.equal(merged[0].translationSource, 'chatgpt_srt_bridge');

  // Untouched segment #2 keeps original text & audioOutdated=false
  assert.equal(merged[1].khmerText, 'អូនមកវិញហើយ');
  assert.equal(merged[1].voiceId, 'km-KH-SreymomNeural');
  assert.equal(merged[1].audioOutdated, false);
});

test('buildBridgeChunks with chunkSize="all" puts all 131 cues into 1 single copy-paste chunk', async () => {
  const bridge = await loadBridgeModule();
  const cues = Array.from({ length: 131 }, (_, i) => ({
    index: i + 1,
    startSec: i * 2,
    endSec: i * 2 + 1.8,
    sourceText: `台词${i + 1}`,
    text: `台词${i + 1}`,
  }));
  const chunks = bridge.buildBridgeChunks(cues, 'all');
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].startIndex, 1);
  assert.equal(chunks[0].endIndex, 131);
  assert.equal(chunks[0].cues.length, 131);

  const prompt = bridge.buildChatGptChunkPrompt(chunks[0], { totalChunks: chunks.length });
  assert.match(prompt, /សូមបកប្រែ SRT ទាំងអស់/);
  assert.doesNotMatch(prompt, /ដុំទី 1\/1/);
});
