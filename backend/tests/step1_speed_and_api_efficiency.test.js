const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateModeSpecificScript } = require('../services/pipeline/stages/stage6_generateModeSpecificScript');
const {
  saveSpeakerIdCache,
  loadSpeakerIdCache,
} = require('../services/pipeline/speakerIdentificationService');

test('Stage 6 sends ONLY pending/untranslated cues in a partially cached batch (never re-translates valid cues)', async () => {
  const reconciledSegments = [
    { sourceCueId: 'c1', startSec: 0, endSec: 2, duration: 2, originalChineseText: '另外每人300字检讨', khmerTranslatedText: 'ម្នាក់ៗសរសេរសារភាពកំហុស ៣០០ អក្សរទៀត។', speaker: 'មន្ត្រី', voiceGender: 'male' },
    { sourceCueId: 'c2', startSec: 2, endSec: 4, duration: 2, originalChineseText: '全市公开通报', khmerTranslatedText: '', speaker: 'មន្ត្រី', voiceGender: 'male' },
    { sourceCueId: 'c3', startSec: 4, endSec: 6, duration: 2, originalChineseText: '我们是进化者', khmerTranslatedText: 'យើងជាអ្នកវិវឌ្ឍន៍។', speaker: 'វិវត្តជន', voiceGender: 'male' },
    { sourceCueId: 'c4', startSec: 6, endSec: 8, duration: 2, originalChineseText: '預估47分鐘', khmerTranslatedText: '៤៧', speaker: 'ប្រព័ន្ធ', voiceGender: 'female' },
  ];

  const sentPayloads = [];
  const fakeAiClient = {
    models: {
      generateContent: async ({ contents }) => {
        const prompt = String(contents[0] || '');
        const match = prompt.match(/INPUT SEGMENTS TO TRANSLATE[^\n]*\n(\[[\s\S]*?\])\n\nReturn JSON ONLY/);
        const payload = match ? JSON.parse(match[1]) : [];
        sentPayloads.push(payload);
        return {
          text: JSON.stringify({
            summary: 'ok',
            detectedGenre: 'modern',
            segments: payload.map((p) => ({
              index: p.index,
              segmentId: p.segmentId,
              sourceCueId: p.sourceCueId,
              speaker: p.speakerHint || 'តួអង្គ',
              gender: p.detectedGender || 'male',
              khmerText: p.sourceCueId === 'c2' ? 'ប្រកាសជាសាធារណៈទូទាំងក្រុង។' : 'ប៉ាន់ស្មានថាសល់ ៤៧ នាទី។',
            })),
          }),
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, totalTokenCount: 140 },
        };
      },
    },
  };

  const res = await generateModeSpecificScript({
    mode: 'dialogue',
    generationMode: 'fast_ocr',
    reconciledSegments,
    durationSec: 8,
    aiClient: fakeAiClient,
    useTranslationCache: false,
    force: false,
  });

  // Must make exactly 1 batch request containing ONLY the 2 pending cues (c2 empty, c4 invalid numeric-only)
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].map((p) => p.sourceCueId), ['c2', 'c4']);
  assert.equal(res.scriptSegments.length, 4);
  assert.equal(res.scriptSegments[0].khmerText, 'ម្នាក់ៗសរសេរសារភាពកំហុស ៣០០ អក្សរទៀត។');
  assert.equal(res.scriptSegments[1].khmerText, 'ប្រកាសជាសាធារណៈទូទាំងក្រុង។');
  assert.equal(res.scriptSegments[2].khmerText, 'យើងជាអ្នកវិវឌ្ឍន៍។');
  assert.equal(res.scriptSegments[3].khmerText, 'ប៉ាន់ស្មានថាសល់ ៤៧ នាទី។');
});

test('Speaker ID disk cache reuses verified speakers with 0 Gemini calls while preserving manual overrides', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spkid_cache_test_'));
  const cachePath = path.join(tmpDir, 'spkid_test.json');
  try {
    const verifiedCues = [
      { sourceCueId: 'c1', chineseText: '你好', speaker: 'នាយក ចិន', speakerName: 'នាយក ចិន', speakerGender: 'MALE', voiceGender: 'male', voiceId: 'km-KH-PisethNeural', speakerStatus: 'verified', speakerVerified: true },
      { sourceCueId: 'c2', chineseText: '知道了', speaker: 'តួឯកស្រី', speakerName: 'តួឯកស្រី', speakerGender: 'FEMALE', voiceGender: 'female', voiceId: 'km-KH-SreymomNeural', speakerStatus: 'verified', speakerVerified: true },
    ];
    saveSpeakerIdCache(cachePath, verifiedCues, [{ name: 'នាយក ចិន', gender: 'male' }]);

    const incomingCues = [
      { sourceCueId: 'c1', chineseText: '你好' },
      { sourceCueId: 'c2', chineseText: '知道了', userOverridden: true, speaker: 'ឈ្មោះកែដៃ', voiceId: 'km-KH-PisethNeural' },
    ];
    const hit = loadSpeakerIdCache(cachePath, incomingCues);
    assert.ok(hit, 'Expected Speaker ID cache hit');
    assert.equal(hit.fromCache, true);
    assert.equal(hit.geminiCallsCount, 0);
    assert.equal(hit.cues[0].speaker, 'នាយក ចិន');
    assert.equal(hit.cues[0].voiceId, 'km-KH-PisethNeural');
    // Manual override on c2 MUST be preserved untouched
    assert.equal(hit.cues[1].speaker, 'ឈ្មោះកែដៃ');
    assert.equal(hit.cues[1].voiceId, 'km-KH-PisethNeural');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
